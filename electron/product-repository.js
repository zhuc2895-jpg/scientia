import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { normalizeConversation } from '../app/conversation-state.js';
import {
  EVIDENCE_RELATIONS,
  auditClaimEvidence,
  evidenceSourceStatus,
  normalizeEvidenceInput,
  summarizeEvidenceLedger,
} from '../app/evidence-ledger.js';
import {
  approveResearchCharter as approveCharterState,
  charterNeedsReapproval,
  createInitialResearchCharterState,
  currentApprovedResearchCharter,
  currentResearchCharter,
  normalizeResearchCharterState,
  researchCharterContentString,
  saveResearchCharterDraft as saveCharterDraftState,
  setCurrentResearchCharterContentHash,
} from '../app/research-charter.js';
import {
  buildResearchStageGraph,
  completeResearchStage,
  markResearchStageNotApplicable,
  normalizeResearchStageState,
  reopenResearchStage,
} from '../app/research-stages.js';
import { isWithin } from './path-boundary.js';
import { assertCompletedArtifactRun, removeArtifactVersionFile, writeArtifactVersionFile } from './artifact-storage.js';
import {
  findDuplicateSource,
  normalizeDoi,
  normalizeSourceTitle,
  normalizeSourceUrl,
  normalizeSourceYear,
  stableIdentifierForSource,
  sourceMetadataIsResolved,
  sourceReferenceMatches,
} from '../app/source-library.js';

const ACTIVE_PROJECT_KEY = 'active_project_id';
const ACTIVE_CONVERSATION_KEY = 'active_conversation_id';
const CONVERSATION_MIGRATION_KEY = 'conversation_local_storage_v1';
const DEFAULT_PROJECT_BOOTSTRAP_KEY = 'default_project_bootstrap_v1';
const DEFAULT_PROJECT_ID = 'scientia-default-project';
const WORKSPACE_KINDS = new Set(['managed', 'imported']);
const SOURCE_KINDS = new Set(['pdf', 'markdown', 'tex', 'bibtex', 'ris', 'doi', 'url']);
const VERIFICATION_STATES = new Set(['verified', 'partial', 'unverified']);
const FRESHNESS_STATES = new Set(['current', 'stale']);
const SOURCE_CHECKPOINT_TYPES = new Set(['source-revision-accepted', 'source-removal', 'source-verification']);
const RECOVERABLE_CHECKPOINT_TYPES = new Set([...SOURCE_CHECKPOINT_TYPES, 'external-source-fetch']);
const SOURCE_CHECKPOINT_DECISIONS = new Set(['approved', 'cancelled']);

function parseJsonObject(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function sourceMetadataResolved(row) {
  let authors = [];
  try {
    const parsed = JSON.parse(row?.authors_json || '[]');
    if (Array.isArray(parsed)) authors = parsed.filter(Boolean);
  } catch {
    authors = [];
  }
  return sourceMetadataIsResolved({
    title: row?.title,
    authors,
    year: row?.year,
    venue: row?.venue,
    doi: row?.doi,
    url: row?.url,
    stableIdentifier: row?.stable_identifier,
  });
}

function deserializeSource(row) {
  let authors = [];
  try {
    const parsed = JSON.parse(row.authors_json || '[]');
    if (Array.isArray(parsed)) authors = parsed.filter((author) => typeof author === 'string');
  } catch {
    // Invalid author metadata remains recoverable through the source title and locator.
  }
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    authors,
    year: row.year ?? null,
    doi: row.doi || null,
    url: row.url || null,
    venue: row.venue || '',
    stableIdentifier: row.stable_identifier || null,
    localLocator: row.local_locator,
    contentHash: row.content_hash,
    observedContentHash: row.observed_content_hash || row.content_hash,
    acquiredAt: row.acquired_at,
    citekey: row.citekey || null,
    bibtex: row.bibtex || null,
    cslJson: parseJsonObject(row.csl_json),
    verificationState: VERIFICATION_STATES.has(row.verification_state) ? row.verification_state : 'unverified',
    freshnessState: FRESHNESS_STATES.has(row.freshness_state) ? row.freshness_state : 'current',
    metadata: parseJsonObject(row.metadata_json),
  };
}

function normalizeSourceRecord(value = {}) {
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!id || id.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error('Source ID 无效。');
  const kind = typeof value.kind === 'string' ? value.kind.trim().toLowerCase() : '';
  if (!SOURCE_KINDS.has(kind)) throw new Error('Source 类型无效。');
  const title = typeof value.title === 'string' ? value.title.replace(/\s+/g, ' ').trim() : '';
  if (!title || title.length > 500) throw new Error('Source 标题无效。');
  const authors = Array.isArray(value.authors)
    ? [...new Set(value.authors.map((author) => String(author || '').trim()).filter(Boolean))].slice(0, 100)
    : [];
  const doi = normalizeDoi(value.doi);
  const url = normalizeSourceUrl(value.url);
  const stableIdentifier = stableIdentifierForSource({
    stableIdentifier: value.stableIdentifier,
    doi,
    url,
  });
  const localLocator = typeof value.localLocator === 'string' ? value.localLocator.trim().replace(/\\/g, '/') : '';
  if (!localLocator || path.isAbsolute(localLocator) || localLocator.startsWith('../') || localLocator.includes('/../')) {
    throw new Error('Source local locator 必须是 Research Workspace 内的相对路径。');
  }
  const contentHash = typeof value.contentHash === 'string' ? value.contentHash.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(contentHash)) throw new Error('Source content hash 无效。');
  const acquiredAt = typeof value.acquiredAt === 'string' && !Number.isNaN(Date.parse(value.acquiredAt))
    ? new Date(value.acquiredAt).toISOString()
    : new Date().toISOString();
  return {
    id,
    kind,
    title,
    normalizedTitle: normalizeSourceTitle(title),
    authors,
    year: normalizeSourceYear(value.year),
    doi,
    url,
    venue: typeof value.venue === 'string' ? value.venue.replace(/\s+/g, ' ').trim().slice(0, 500) : '',
    stableIdentifier: stableIdentifier ? stableIdentifier.slice(0, 1000) : null,
    localLocator: localLocator.slice(0, 2000),
    contentHash,
    observedContentHash: typeof value.observedContentHash === 'string' && /^[a-f0-9]{64}$/.test(value.observedContentHash)
      ? value.observedContentHash
      : contentHash,
    acquiredAt,
    citekey: typeof value.citekey === 'string' && value.citekey.trim() ? value.citekey.trim().slice(0, 200) : null,
    bibtex: typeof value.bibtex === 'string' && value.bibtex.trim() ? value.bibtex.trim().slice(0, 50000) : null,
    cslJson: value.cslJson && typeof value.cslJson === 'object' && !Array.isArray(value.cslJson) ? value.cslJson : {},
    verificationState: VERIFICATION_STATES.has(value.verificationState) ? value.verificationState : 'unverified',
    freshnessState: FRESHNESS_STATES.has(value.freshnessState) ? value.freshnessState : 'current',
    metadata: value.metadata && typeof value.metadata === 'object' && !Array.isArray(value.metadata) ? value.metadata : {},
  };
}

function evidenceSourceReference(source) {
  return String(
    source?.stableIdentifier
    || source?.doi
    || source?.url
    || source?.localLocator
    || source?.id
    || '',
  ).trim();
}


function deserializeEvidence(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    sourceId: row.source_id || null,
    sourceReference: row.source_reference,
    sourceTitle: row.source_title,
    sourceContentHash: row.source_content_hash,
    claim: row.claim,
    locator: row.locator,
    quote: row.quote,
    confidence: row.confidence,
    relation: row.relation,
    citationNumber: row.citation_number ?? null,
    verificationState: row.verification_state || 'verified',
    supersedesId: row.supersedes_id || null,
    retractsId: row.retracts_id || null,
    runId: row.run_id || null,
    runEntryIndex: row.run_entry_index ?? null,
    metadata: parseJsonObject(row.metadata_json),
    createdAt: row.created_at,
  };
}

function deserializeConversation(row) {
  const parsed = JSON.parse(row.payload_json);
  return normalizeConversation(parsed);
}

function normalizeProjectId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.length > 200) {
    throw new Error('Research Project ID 无效。');
  }
  return value;
}

function normalizeProjectName(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Research Project 名称不能为空。');
  const name = value.trim();
  if (name.length > 120) throw new Error('Research Project 名称过长。');
  return name;
}

function normalizeWorkspaceKind(value) {
  if (!WORKSPACE_KINDS.has(value)) throw new Error('Research Workspace 类型无效。');
  return value;
}

function researchCharterContentHash(revision) {
  return createHash('sha256')
    .update(researchCharterContentString(revision), 'utf8')
    .digest('hex');
}

export function openProductRepository({ databasePath }) {
  if (typeof databasePath !== 'string' || !databasePath) {
    throw new Error('产品数据库路径无效。');
  }

  mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  const now = new Date().toISOString();
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      workspace_path TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'imported',
      current_stage_key TEXT NOT NULL DEFAULT 'scoping',
      research_stage_states_json TEXT NOT NULL DEFAULT '{}',
      research_charter_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}',
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id)
    );

    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL,
      decision TEXT NOT NULL,
      rationale TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      normalized_title TEXT NOT NULL,
      authors_json TEXT NOT NULL DEFAULT '[]',
      year INTEGER,
      doi TEXT,
      url TEXT,
      venue TEXT NOT NULL DEFAULT '',
      stable_identifier TEXT,
      local_locator TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      observed_content_hash TEXT,
      acquired_at TEXT NOT NULL,
      citekey TEXT,
      bibtex TEXT,
      csl_json TEXT NOT NULL DEFAULT '{}',
      verification_state TEXT NOT NULL DEFAULT 'unverified',
      freshness_state TEXT NOT NULL DEFAULT 'current',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS sources_project_updated
      ON sources(project_id, acquired_at DESC, id ASC);
    CREATE UNIQUE INDEX IF NOT EXISTS sources_project_stable_identifier
      ON sources(project_id, stable_identifier)
      WHERE stable_identifier IS NOT NULL;

    CREATE TABLE IF NOT EXISTS evidence_records (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      source_id TEXT,
      source_reference TEXT NOT NULL,
      source_title TEXT NOT NULL,
      source_content_hash TEXT NOT NULL,
      claim TEXT NOT NULL,
      locator TEXT NOT NULL,
      quote TEXT NOT NULL,
      confidence TEXT NOT NULL DEFAULT 'medium',
      relation TEXT NOT NULL DEFAULT 'supports',
      citation_number INTEGER,
      verification_state TEXT NOT NULL DEFAULT 'verified',
      supersedes_id TEXT,
      retracts_id TEXT,
      run_id TEXT,
      run_entry_index INTEGER,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS evidence_project_created
      ON evidence_records(project_id, created_at ASC, id ASC);
    CREATE UNIQUE INDEX IF NOT EXISTS evidence_project_run_entry
      ON evidence_records(project_id, run_id, run_entry_index);

    CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS claims_project_created
      ON claims(project_id, created_at ASC, id ASC);

    CREATE TABLE IF NOT EXISTS claim_evidence_links (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY(claim_id) REFERENCES claims(id) ON DELETE CASCADE,
      FOREIGN KEY(evidence_id) REFERENCES evidence_records(id) ON DELETE CASCADE,
      UNIQUE(claim_id, evidence_id)
    );
    CREATE INDEX IF NOT EXISTS claim_evidence_project
      ON claim_evidence_links(project_id, claim_id, evidence_id);

    CREATE TABLE IF NOT EXISTS stage_artifacts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      stage_key TEXT NOT NULL,
      artifact_key TEXT NOT NULL,
      title TEXT NOT NULL,
      current_version_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
      UNIQUE(project_id, stage_key, artifact_key)
    );
    CREATE TABLE IF NOT EXISTS artifact_versions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      version_number INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      storage_locator TEXT NOT NULL,
      generated_by_run_id TEXT NOT NULL,
      restored_from_version_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY(artifact_id) REFERENCES stage_artifacts(id) ON DELETE CASCADE,
      UNIQUE(artifact_id, version_number),
      UNIQUE(project_id, storage_locator)
    );
    CREATE INDEX IF NOT EXISTS artifact_versions_artifact
      ON artifact_versions(project_id, artifact_id, version_number ASC);
  `);
  const evidenceRunIndex = database.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'evidence_project_run_entry'",
  ).get();
  if (evidenceRunIndex?.sql?.includes(' WHERE ')) {
    database.exec('DROP INDEX evidence_project_run_entry');
    database.exec('CREATE UNIQUE INDEX evidence_project_run_entry ON evidence_records(project_id, run_id, run_entry_index)');
  }
  const conversationColumns = database.prepare('PRAGMA table_info(conversations)').all();
  if (!conversationColumns.some((column) => column.name === 'project_id')) {
    database.exec(`ALTER TABLE conversations ADD COLUMN project_id TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}'`);
  }
  const sourceColumns = database.prepare('PRAGMA table_info(sources)').all();
  if (!sourceColumns.some((column) => column.name === 'observed_content_hash')) {
    database.exec('ALTER TABLE sources ADD COLUMN observed_content_hash TEXT');
  }
  if (!sourceColumns.some((column) => column.name === 'citekey')) {
    database.exec('ALTER TABLE sources ADD COLUMN citekey TEXT');
  }
  if (!sourceColumns.some((column) => column.name === 'bibtex')) {
    database.exec('ALTER TABLE sources ADD COLUMN bibtex TEXT');
  }
  if (!sourceColumns.some((column) => column.name === 'csl_json')) {
    database.exec("ALTER TABLE sources ADD COLUMN csl_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!sourceColumns.some((column) => column.name === 'verification_state')) {
    database.exec("ALTER TABLE sources ADD COLUMN verification_state TEXT NOT NULL DEFAULT 'unverified'");
  }
  if (!sourceColumns.some((column) => column.name === 'freshness_state')) {
    database.exec("ALTER TABLE sources ADD COLUMN freshness_state TEXT NOT NULL DEFAULT 'current'");
  }
  const projectColumns = database.prepare('PRAGMA table_info(projects)').all();
  if (!projectColumns.some((column) => column.name === 'workspace_kind')) {
    database.exec("ALTER TABLE projects ADD COLUMN workspace_kind TEXT NOT NULL DEFAULT 'imported'");
  }
  if (!projectColumns.some((column) => column.name === 'archived_at')) {
    database.exec('ALTER TABLE projects ADD COLUMN archived_at TEXT');
  }
  if (!projectColumns.some((column) => column.name === 'current_stage_key')) {
    database.exec("ALTER TABLE projects ADD COLUMN current_stage_key TEXT NOT NULL DEFAULT 'scoping'");
  }
  if (!projectColumns.some((column) => column.name === 'research_stage_states_json')) {
    database.exec("ALTER TABLE projects ADD COLUMN research_stage_states_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!projectColumns.some((column) => column.name === 'research_charter_json')) {
    database.exec("ALTER TABLE projects ADD COLUMN research_charter_json TEXT NOT NULL DEFAULT '{}'");
  }
  const bootstrapState = database.prepare('SELECT value FROM app_state WHERE key = ?').get(DEFAULT_PROJECT_BOOTSTRAP_KEY);
  if (!bootstrapState) {
    const projectCount = database.prepare('SELECT COUNT(*) AS count FROM projects').get().count;
    if (projectCount === 0) {
      database.prepare(`
        INSERT INTO projects (id, name, workspace_path, workspace_kind, created_at, updated_at, archived_at)
        VALUES (?, ?, NULL, 'imported', ?, ?, NULL)
      `).run(DEFAULT_PROJECT_ID, 'Research Project', now, now);
    }
    database.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)').run(DEFAULT_PROJECT_BOOTSTRAP_KEY, '1');
  }

  const insertConversation = database.prepare(`
    INSERT INTO conversations (id, project_id, title, created_at, updated_at, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertConversationIfAbsent = database.prepare(`
    INSERT OR IGNORE INTO conversations (id, project_id, title, created_at, updated_at, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const updateConversation = database.prepare(`
    UPDATE conversations
    SET title = ?, created_at = ?, updated_at = ?, payload_json = ?
    WHERE id = ? AND project_id = ?
  `);
  const deleteConversation = database.prepare('DELETE FROM conversations WHERE id = ? AND project_id = ?');
  const deleteProjectConversations = database.prepare('DELETE FROM conversations WHERE project_id = ?');
  const selectConversations = database.prepare(`
    SELECT id, payload_json FROM conversations WHERE project_id = ? ORDER BY updated_at DESC, id ASC
  `);
  const selectConversationById = database.prepare('SELECT payload_json, project_id FROM conversations WHERE id = ?');
  const insertProject = database.prepare(`
    INSERT INTO projects (id, name, workspace_path, workspace_kind, created_at, updated_at, archived_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL)
  `);
  const selectProject = database.prepare(`
    SELECT id, name, workspace_path, workspace_kind, current_stage_key, research_stage_states_json,
           research_charter_json, created_at, updated_at, archived_at
    FROM projects WHERE id = ?
  `);
  const selectProjects = database.prepare(`
    SELECT id, name, workspace_path, workspace_kind, current_stage_key, research_stage_states_json,
           research_charter_json, created_at, updated_at, archived_at
    FROM projects
    ORDER BY (archived_at IS NOT NULL) ASC, updated_at DESC, id ASC
  `);
  const updateProjectWorkspace = database.prepare(`
    UPDATE projects SET workspace_path = ?, workspace_kind = ?, updated_at = ? WHERE id = ?
  `);
  const archiveProject = database.prepare('UPDATE projects SET archived_at = ?, updated_at = ? WHERE id = ?');
  const restoreProject = database.prepare('UPDATE projects SET archived_at = NULL, updated_at = ? WHERE id = ?');
  const updateResearchStageState = database.prepare(`
    UPDATE projects
    SET current_stage_key = ?, research_stage_states_json = ?, updated_at = ?
    WHERE id = ?
  `);
  const updateResearchProjectState = database.prepare(`
    UPDATE projects
    SET research_charter_json = ?, current_stage_key = ?, research_stage_states_json = ?, updated_at = ?
    WHERE id = ?
  `);
  const deleteProject = database.prepare('DELETE FROM projects WHERE id = ?');
  const selectActiveState = database.prepare('SELECT value FROM app_state WHERE key = ?');
  const setAppState = database.prepare(`
    INSERT INTO app_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const insertCheckpoint = database.prepare(`
    INSERT INTO checkpoints (id, project_id, type, decision, rationale, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const selectCheckpoints = database.prepare(`
    SELECT id, project_id, type, decision, rationale, metadata_json, created_at
    FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC, id DESC
  `);
  const selectCheckpointById = database.prepare(`
    SELECT id, project_id, type, decision, rationale, metadata_json, created_at
    FROM checkpoints WHERE id = ? AND project_id = ?
  `);
  const updateCheckpoint = database.prepare(`
    UPDATE checkpoints SET decision = ?, rationale = ?, metadata_json = ?
    WHERE id = ? AND project_id = ?
  `);
  const insertSource = database.prepare(`
    INSERT INTO sources (
      id, project_id, kind, title, normalized_title, authors_json, year, doi, url, venue,
      stable_identifier, local_locator, content_hash, observed_content_hash, acquired_at,
      citekey, bibtex, csl_json, verification_state, freshness_state, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectSources = database.prepare(`
    SELECT id, project_id, kind, title, normalized_title, authors_json, year, doi, url, venue,
           stable_identifier, local_locator, content_hash, observed_content_hash, acquired_at,
           citekey, bibtex, csl_json, verification_state, freshness_state, metadata_json
    FROM sources WHERE project_id = ? ORDER BY acquired_at DESC, title ASC, id ASC
  `);
  const selectSourceForProject = database.prepare(`
    SELECT id, project_id, kind, title, normalized_title, authors_json, year, doi, url, venue,
           stable_identifier, local_locator, content_hash, observed_content_hash, acquired_at,
           citekey, bibtex, csl_json, verification_state, freshness_state, metadata_json
    FROM sources WHERE id = ? AND project_id = ?
  `);
  const selectSourceById = database.prepare('SELECT id, project_id FROM sources WHERE id = ?');
  const deleteSource = database.prepare('DELETE FROM sources WHERE id = ? AND project_id = ?');
  const updateSourceVerification = database.prepare(
    'UPDATE sources SET verification_state = ?, metadata_json = ? WHERE id = ? AND project_id = ?',
  );
  const updateSourceIntegrity = database.prepare(
    'UPDATE sources SET observed_content_hash = ?, freshness_state = ?, verification_state = ?, metadata_json = ? WHERE id = ? AND project_id = ?',
  );
  const acceptSourceRevisionStatement = database.prepare(
    'UPDATE sources SET observed_content_hash = ?, freshness_state = \'current\', verification_state = \'unverified\' WHERE id = ? AND project_id = ?',
  );
  const insertEvidence = database.prepare(`
    INSERT INTO evidence_records (
      id, project_id, source_id, source_reference, source_title, source_content_hash,
      claim, locator, quote, confidence, relation, citation_number, verification_state,
      supersedes_id, retracts_id, run_id, run_entry_index, metadata_json, created_at
    ) VALUES (
      :id, :projectId, :sourceId, :sourceReference, :sourceTitle, :sourceContentHash,
      :claim, :locator, :quote, :confidence, :relation, :citationNumber, :verificationState,
      :supersedesId, :retractsId, :runId, :runEntryIndex, :metadataJson, :createdAt
    )
  `);
  const selectEvidence = database.prepare(`
    SELECT id, project_id, source_id, source_reference, source_title, source_content_hash,
           claim, locator, quote, confidence, relation, citation_number, verification_state,
           supersedes_id, retracts_id, run_id, run_entry_index, metadata_json, created_at
    FROM evidence_records WHERE project_id = ? ORDER BY created_at ASC, rowid ASC
  `);
  const selectEvidenceById = database.prepare(`
    SELECT id, project_id, source_id, source_reference, source_title, source_content_hash,
           claim, locator, quote, confidence, relation, citation_number, verification_state,
           supersedes_id, retracts_id, run_id, run_entry_index, metadata_json, created_at
    FROM evidence_records WHERE id = ? AND project_id = ?
  `);
  const selectEvidenceByRunEntry = database.prepare(`
    SELECT id FROM evidence_records WHERE project_id = ? AND run_id = ? AND run_entry_index = ?
  `);
  const insertClaim = database.prepare(`
    INSERT INTO claims (id, project_id, text, created_at) VALUES (?, ?, ?, ?)
  `);
  const selectClaimById = database.prepare(`
    SELECT id, project_id, text, created_at FROM claims WHERE id = ? AND project_id = ?
  `);
  const selectClaims = database.prepare(`
    SELECT id, project_id, text, created_at FROM claims WHERE project_id = ? ORDER BY created_at ASC, id ASC
  `);
  const insertClaimEvidenceLink = database.prepare(`
    INSERT INTO claim_evidence_links (id, project_id, claim_id, evidence_id, relation, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(claim_id, evidence_id) DO UPDATE SET relation = excluded.relation
  `);
  const selectClaimEvidenceLinks = database.prepare(`
    SELECT id, project_id, claim_id, evidence_id, relation, created_at
    FROM claim_evidence_links WHERE project_id = ? ORDER BY created_at ASC, id ASC
  `);
  const insertStageArtifact = database.prepare(`
    INSERT INTO stage_artifacts (id, project_id, stage_key, artifact_key, title, current_version_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
  `);
  const selectStageArtifactById = database.prepare(`
    SELECT id, project_id, stage_key, artifact_key, title, current_version_id, created_at, updated_at
    FROM stage_artifacts WHERE id = ? AND project_id = ?
  `);
  const selectStageArtifactByKey = database.prepare(`
    SELECT id, project_id, stage_key, artifact_key, title, current_version_id, created_at, updated_at
    FROM stage_artifacts WHERE project_id = ? AND stage_key = ? AND artifact_key = ?
  `);
  const selectStageArtifacts = database.prepare(`
    SELECT id, project_id, stage_key, artifact_key, title, current_version_id, created_at, updated_at
    FROM stage_artifacts WHERE project_id = ? ORDER BY created_at ASC, id ASC
  `);
  const insertArtifactVersion = database.prepare(`
    INSERT INTO artifact_versions (
      id, project_id, artifact_id, version_number, content_hash, storage_locator,
      generated_by_run_id, restored_from_version_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectArtifactVersions = database.prepare(`
    SELECT id, project_id, artifact_id, version_number, content_hash, storage_locator,
           generated_by_run_id, restored_from_version_id, created_at
    FROM artifact_versions WHERE project_id = ? ORDER BY artifact_id ASC, version_number ASC
  `);
  const updateStageArtifactCurrentVersion = database.prepare(`
    UPDATE stage_artifacts SET current_version_id = ?, title = ?, updated_at = ? WHERE id = ? AND project_id = ?
  `);

  let closed = false;

  function assertOpen() {
    if (closed) throw new Error('产品数据库已关闭。');
  }

  function isBoundResearchProjectRow(row) {
    return typeof row?.workspace_path === 'string' && row.workspace_path.trim() !== '';
  }

  function researchCharterStateForRow(row) {
    try {
      return normalizeResearchCharterState(JSON.parse(row?.research_charter_json || '{}'));
    } catch {
      return createInitialResearchCharterState();
    }
  }

  function researchStageStateForRow(row, charterState = researchCharterStateForRow(row)) {
    let stages = {};
    try {
      const parsed = JSON.parse(row?.research_stage_states_json || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stages = parsed;
    } catch {
      // Corrupt derived stage records recover to the beginning of the project stage graph.
    }
    const normalized = normalizeResearchStageState({
      currentStageKey: row?.current_stage_key || null,
      stages,
    });
    const approved = currentApprovedResearchCharter(charterState);
    if (!approved && normalized.stages.scoping?.status === 'not-applicable') {
      return { currentStageKey: 'scoping', stages: {} };
    }
    if (!approved && normalized.currentStageKey !== 'scoping') {
      return { ...normalized, currentStageKey: 'scoping' };
    }
    return normalized;
  }

  function serializeProject(row) {
    if (!row) return null;
    const charterState = researchCharterStateForRow(row);
    const approved = currentApprovedResearchCharter(charterState);
    const current = currentResearchCharter(charterState);
    return {
      id: row.id,
      name: row.name,
      workspacePath: row.workspace_path || '',
      workspaceKind: row.workspace_kind || 'imported',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at || null,
      charter: {
        currentVersion: charterState.currentVersion,
        approvedVersion: charterState.approvedVersion,
        needsReapproval: charterNeedsReapproval(charterState),
        current,
        approved,
        revisions: charterState.revisions,
      },
      stageGraph: buildResearchStageGraph(researchStageStateForRow(row, charterState), {
        charterApproved: Boolean(approved),
        charterVersion: approved?.version || current?.version || null,
      }),
    };
  }

  function getProjectRow(id) {
    if (typeof id !== 'string' || !id) return null;
    return selectProject.get(id) || null;
  }

  function findFirstUnarchivedBoundResearchProjectRow() {
    return selectProjects.all().find((row) => !row.archived_at && isBoundResearchProjectRow(row)) || null;
  }

  function getActiveProjectRow({ persist = true } = {}) {
    const requestedId = selectActiveState.get(ACTIVE_PROJECT_KEY)?.value || null;
    const requested = getProjectRow(requestedId);
    if (requested && !requested.archived_at && isBoundResearchProjectRow(requested)) return requested;

    const fallback = findFirstUnarchivedBoundResearchProjectRow();
    if (persist && (fallback?.id || null) !== requestedId) setAppState.run(ACTIVE_PROJECT_KEY, fallback?.id || null);
    return fallback;
  }

  function assertActiveProject() {
    const row = getActiveProjectRow();
    if (!row?.workspace_path) throw new Error('Research Project 尚未绑定 Research Workspace。');
    return row;
  }

  function activeConversationStateKey(projectId) {
    return `${ACTIVE_CONVERSATION_KEY}:${projectId}`;
  }

  function activeConversationId(projectId) {
    const projectKey = activeConversationStateKey(projectId);
    const projectValue = selectActiveState.get(projectKey)?.value || null;
    if (projectValue) return projectValue;
    const legacyValue = selectActiveState.get(ACTIVE_CONVERSATION_KEY)?.value || null;
    if (!legacyValue) return null;
    const row = selectConversationById.get(legacyValue);
    if (row?.project_id !== projectId) return null;
    setAppState.run(projectKey, legacyValue);
    return legacyValue;
  }

  function setActiveConversationId(projectId, id) {
    setAppState.run(activeConversationStateKey(projectId), id);
    setAppState.run(ACTIVE_CONVERSATION_KEY, id);
  }

  function assertWorkspaceAvailable(workspacePath, { exceptProjectId = null } = {}) {
    const conflict = selectProjects.all().find((row) => (
      row.id !== exceptProjectId
      && isBoundResearchProjectRow(row)
      && (isWithin(row.workspace_path, workspacePath) || isWithin(workspacePath, row.workspace_path))
    ));
    if (conflict) throw new Error(`该 Research Workspace 与现有 Research Project“${conflict.name}”的目录重叠。`);
  }

  function bindPendingBootstrapResearchProject({ workspacePath }) {
    assertOpen();
    if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath)) throw new Error('Research Workspace 必须是绝对路径。');
    const row = getProjectRow(DEFAULT_PROJECT_ID);
    if (!row) throw new Error('默认 Research Project 不存在。');
    if (!isBoundResearchProjectRow(row)) {
      assertWorkspaceAvailable(workspacePath, { exceptProjectId: DEFAULT_PROJECT_ID });
      updateProjectWorkspace.run(workspacePath.trim(), 'imported', new Date().toISOString(), DEFAULT_PROJECT_ID);
    }
    setAppState.run(ACTIVE_PROJECT_KEY, DEFAULT_PROJECT_ID);
    return serializeProject(getProjectRow(DEFAULT_PROJECT_ID));
  }

  function serializeClaims(projectId) {
    const links = selectClaimEvidenceLinks.all(projectId);
    return selectClaims.all(projectId).map((claim) => ({
      id: claim.id,
      projectId: claim.project_id,
      text: claim.text,
      createdAt: claim.created_at,
      evidenceLinks: links
        .filter((link) => link.claim_id === claim.id)
        .map((link) => ({ evidenceId: link.evidence_id, relation: link.relation })),
    }));
  }

  function serializeStageArtifacts(projectId) {
    const versions = selectArtifactVersions.all(projectId);
    return selectStageArtifacts.all(projectId).map((artifact) => ({
      id: artifact.id,
      projectId: artifact.project_id,
      stageKey: artifact.stage_key,
      artifactKey: artifact.artifact_key,
      title: artifact.title,
      currentVersionId: artifact.current_version_id || null,
      createdAt: artifact.created_at,
      updatedAt: artifact.updated_at,
      versions: versions
        .filter((version) => version.artifact_id === artifact.id)
        .map((version) => ({
          id: version.id,
          artifactId: version.artifact_id,
          versionNumber: version.version_number,
          contentHash: version.content_hash,
          storageLocator: version.storage_locator,
          generatedByRunId: version.generated_by_run_id,
          restoredFromVersionId: version.restored_from_version_id || null,
          createdAt: version.created_at,
        })),
    }));
  }

  function loadState() {
    assertOpen();
    const projects = selectProjects.all().filter(isBoundResearchProjectRow).map(serializeProject);
    const activeRow = getActiveProjectRow();
    const pendingBootstrapRow = getProjectRow(DEFAULT_PROJECT_ID);
    const activeProjectId = activeRow?.id || null;
    const conversations = activeRow ? selectConversations.all(activeRow.id).map(deserializeConversation) : [];
    const requestedActiveId = activeRow ? activeConversationId(activeRow.id) : null;
    const activeId = conversations.some((item) => item.id === requestedActiveId)
      ? requestedActiveId
      : conversations[0]?.id || null;
    if (activeRow && activeId !== requestedActiveId) setActiveConversationId(activeRow.id, activeId);
    const migrationComplete = selectActiveState.get(CONVERSATION_MIGRATION_KEY)?.value === '1';
    const sources = activeRow ? selectSources.all(activeRow.id).map(deserializeSource) : [];
    const evidence = activeRow ? selectEvidence.all(activeRow.id).map(deserializeEvidence) : [];
    const claims = activeRow ? serializeClaims(activeRow.id) : [];
    return {
      projects,
      activeProjectId,
      project: activeRow ? serializeProject(activeRow) : null,
      sources,
      evidence,
      evidenceSummary: summarizeEvidenceLedger(evidence, sources),
      claims,
      claimAudit: auditClaimEvidence(claims, evidence, sources),
      stageArtifacts: activeRow ? serializeStageArtifacts(activeRow.id) : [],
      conversations,
      activeId,
      migrationComplete,
      requiresResearchWorkspaceBinding: !activeRow && Boolean(pendingBootstrapRow && !isBoundResearchProjectRow(pendingBootstrapRow)),
    };
  }

  function createProject(value = {}) {
    assertOpen();
    const id = normalizeProjectId(value.id);
    const name = normalizeProjectName(value.name);
    const workspacePath = typeof value.workspacePath === 'string' ? value.workspacePath.trim() : '';
    if (!workspacePath || !path.isAbsolute(workspacePath)) throw new Error('Research Workspace 必须是绝对路径。');
    const workspaceKind = normalizeWorkspaceKind(value.workspaceKind || 'imported');
    if (getProjectRow(id)) throw new Error('Research Project ID 已存在。');
    assertWorkspaceAvailable(workspacePath);
    const timestamp = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      insertProject.run(id, name, workspacePath, workspaceKind, timestamp, timestamp);
      setAppState.run(ACTIVE_PROJECT_KEY, id);
      setActiveConversationId(id, null);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return serializeProject(getProjectRow(id));
  }

  function setActiveProject(id) {
    assertOpen();
    const row = getProjectRow(id);
    if (!row) throw new Error('无法选择不存在的 Research Project。');
    if (row.archived_at) throw new Error('已归档的 Research Project 需要先恢复。');
    setAppState.run(ACTIVE_PROJECT_KEY, id);
    return serializeProject(row);
  }

  function archiveProjectRecord(id) {
    assertOpen();
    const row = getProjectRow(id);
    if (!row) throw new Error('无法归档不存在的 Research Project。');
    if (row.archived_at) return serializeProject(row);
    const timestamp = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      archiveProject.run(timestamp, timestamp, id);
      if (selectActiveState.get(ACTIVE_PROJECT_KEY)?.value === id) {
        const next = findFirstUnarchivedBoundResearchProjectRow();
        setAppState.run(ACTIVE_PROJECT_KEY, next?.id || null);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return serializeProject(getProjectRow(id));
  }

  function restoreProjectRecord(id) {
    assertOpen();
    const row = getProjectRow(id);
    if (!row) throw new Error('无法恢复不存在的 Research Project。');
    const timestamp = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      restoreProject.run(timestamp, id);
      if (!getActiveProjectRow({ persist: false })) setAppState.run(ACTIVE_PROJECT_KEY, id);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return serializeProject(getProjectRow(id));
  }

  function deleteProjectRecord({ id, confirmationName } = {}) {
    assertOpen();
    const row = getProjectRow(id);
    if (!row) throw new Error('无法删除不存在的 Research Project。');
    if (confirmationName !== row.name) throw new Error('项目名称确认不一致，未删除 Research Project。');
    const deletedProject = serializeProject(row);
    database.exec('BEGIN IMMEDIATE');
    try {
      deleteProjectConversations.run(id);
      deleteProject.run(id);
      if (selectActiveState.get(ACTIVE_PROJECT_KEY)?.value === id) {
        const next = findFirstUnarchivedBoundResearchProjectRow();
        setAppState.run(ACTIVE_PROJECT_KEY, next?.id || null);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return { deletedProject };
  }

  function getProject(id) {
    assertOpen();
    const row = getProjectRow(id);
    return isBoundResearchProjectRow(row) ? serializeProject(row) : null;
  }

  function getActiveResearchWorkspacePath() {
    assertOpen();
    return getActiveProjectRow()?.workspace_path || '';
  }

  function getBoundResearchWorkspacePaths() {
    assertOpen();
    return selectProjects.all().filter(isBoundResearchProjectRow).map((row) => row.workspace_path);
  }

  function mutateResearchStageState(transform) {
    assertOpen();
    const project = assertActiveProject();
    const nextState = transform(researchStageStateForRow(project), project);
    const timestamp = new Date().toISOString();
    updateResearchStageState.run(
      nextState.currentStageKey || '',
      JSON.stringify(nextState.stages),
      timestamp,
      project.id,
    );
    return loadState();
  }

  function saveResearchCharterDraftRecord({ charter, revisionOrigin = 'user', generatedByRunId = null } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const previousCharter = researchCharterStateForRow(project);
    const previousCurrent = currentResearchCharter(previousCharter);
    const nextCharter = saveCharterDraftState(previousCharter, charter, {
      revisionOrigin,
      updatedAt: new Date().toISOString(),
      generatedByRunId,
    });
    const nextCurrent = currentResearchCharter(nextCharter);
    const revisionCreated = nextCurrent?.version !== previousCurrent?.version;
    const persistedCharter = revisionCreated
      ? setCurrentResearchCharterContentHash(nextCharter, researchCharterContentHash(nextCurrent))
      : nextCharter;
    const currentStageState = researchStageStateForRow(project, previousCharter);
    const stageState = previousCurrent?.status === 'approved' && revisionCreated
      ? { ...currentStageState, currentStageKey: 'scoping' }
      : currentStageState;
    const timestamp = new Date().toISOString();
    updateResearchProjectState.run(
      JSON.stringify(persistedCharter),
      stageState.currentStageKey || '',
      JSON.stringify(stageState.stages),
      timestamp,
      project.id,
    );
    return loadState();
  }

  function restoreResearchCharterRevisionRecord({ version } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const charterState = researchCharterStateForRow(project);
    const selected = charterState.revisions.find((revision) => revision.version === Number(version));
    if (!selected) throw new Error('无法恢复不存在的 Research Charter 版本。');
    return saveResearchCharterDraftRecord({
      charter: selected,
      revisionOrigin: 'user',
      generatedByRunId: selected.generatedByRunId,
    });
  }

  function approveResearchCharterRecord({ charter } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const previousCharter = researchCharterStateForRow(project);
    const previousStageState = researchStageStateForRow(project, previousCharter);
    const timestamp = new Date().toISOString();
    const drafted = saveCharterDraftState(previousCharter, charter, {
      revisionOrigin: 'user',
      updatedAt: timestamp,
    });
    if (!currentResearchCharter(drafted)?.generatedByRunId) {
      throw new Error('Research Charter 必须由 Science Agent 起草后才能批准。');
    }
    let approvedCharter = approveCharterState(drafted, { approvedAt: timestamp });
    const approvedContent = currentApprovedResearchCharter(approvedCharter);
    approvedCharter = setCurrentResearchCharterContentHash(
      approvedCharter,
      researchCharterContentHash(approvedContent),
    );
    if (previousStageState.currentStageKey !== 'scoping') {
      throw new Error('Research Charter 只能在 Scoping Gate 中批准。');
    }
    const approvedCurrent = currentApprovedResearchCharter(approvedCharter);
    const nextStageState = completeResearchStage(previousStageState, 'scoping', {
      completedAt: timestamp,
      charterApproved: true,
      charterVersion: approvedCurrent?.version || null,
    });
    updateResearchProjectState.run(
      JSON.stringify(approvedCharter),
      nextStageState.currentStageKey || '',
      JSON.stringify(nextStageState.stages),
      timestamp,
      project.id,
    );
    return loadState();
  }

  function completeResearchStageRecord(stageKey) {
    return mutateResearchStageState((state, project) => {
      const approvedCharter = currentApprovedResearchCharter(researchCharterStateForRow(project));
      const currentArtifacts = serializeStageArtifacts(project.id)
        .filter((artifact) => artifact.stageKey === stageKey && artifact.currentVersionId);
      const artifactVersions = currentArtifacts
        .map((artifact) => {
          const version = artifact.versions.find((item) => item.id === artifact.currentVersionId);
          return version ? {
            artifactId: artifact.id,
            versionId: version.id,
            versionNumber: version.versionNumber,
            contentHash: version.contentHash,
          } : null;
        })
        .filter(Boolean)
        .sort((left, right) => left.artifactId.localeCompare(right.artifactId));
      const nextState = completeResearchStage(state, stageKey, {
        completedAt: new Date().toISOString(),
        charterApproved: Boolean(approvedCharter),
        charterVersion: approvedCharter?.version || null,
        artifactVersions,
      });
      if (stageKey === 'evidence') {
        const sources = selectSources.all(project.id).map(deserializeSource);
        const evidence = selectEvidence.all(project.id).map(deserializeEvidence);
        if (summarizeEvidenceLedger(evidence, sources).active === 0) {
          throw new Error('Evidence Freeze 需要至少一条可核验的 Evidence Ledger 记录。');
        }
        const keys = new Set(currentArtifacts.map((artifact) => path.posix.basename(artifact.artifactKey.toLowerCase())));
        if (!keys.has('search-protocol.md') && !keys.has('search_protocol.md')) {
          throw new Error('Evidence Freeze 需要当前 Search Protocol Artifact。');
        }
        if (!keys.has('evidence-matrix.md') && !keys.has('evidence_matrix.md')) {
          throw new Error('Evidence Freeze 需要当前 Evidence Matrix Artifact。');
        }
      }
      if (stageKey === 'release') {
        const sources = selectSources.all(project.id).map(deserializeSource);
        const evidence = selectEvidence.all(project.id).map(deserializeEvidence);
        const claims = serializeClaims(project.id);
        const oneSided = auditClaimEvidence(claims, evidence, sources).oneSided;
        if (oneSided.length) {
          throw new Error(`Release Audit 发现 ${oneSided.length} 条单侧主张，需要人工复核。`);
        }
      }
      return nextState;
    });
  }

  function markResearchStageNotApplicableRecord({ stageKey, reason } = {}) {
    return mutateResearchStageState((state) => markResearchStageNotApplicable(state, stageKey, reason, {
      markedAt: new Date().toISOString(),
    }));
  }

  function reopenResearchStageRecord(stageKey) {
    return mutateResearchStageState((state) => reopenResearchStage(state, stageKey, {
      reopenedAt: new Date().toISOString(),
    }));
  }

  function serializeCheckpoint(row) {
    let metadata = {};
    try {
      const parsed = JSON.parse(row.metadata_json || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
    } catch {
      // Corrupt checkpoint metadata remains available through its other fields.
    }
    return {
      id: row.id,
      projectId: row.project_id,
      type: row.type,
      decision: row.decision,
      rationale: row.rationale,
      metadata,
      createdAt: row.created_at,
    };
  }

  function recordCheckpointRecord({ type, decision, rationale, metadata = {} } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const normalizedType = typeof type === 'string' ? type.trim() : '';
    const normalizedDecision = typeof decision === 'string' ? decision.trim() : '';
    const normalizedRationale = typeof rationale === 'string' ? rationale.trim() : '';
    if (!normalizedType || !normalizedDecision || !normalizedRationale) {
      throw new Error('Checkpoint 类型、决定和理由不能为空。');
    }
    const normalizedMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    insertCheckpoint.run(
      id,
      project.id,
      normalizedType,
      normalizedDecision,
      normalizedRationale,
      JSON.stringify(normalizedMetadata),
      createdAt,
    );
    return {
      id,
      projectId: project.id,
      type: normalizedType,
      decision: normalizedDecision,
      rationale: normalizedRationale,
      metadata: normalizedMetadata,
      createdAt,
    };
  }

  function beginCheckpointRecord({ type, rationale, metadata = {} } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const normalizedType = typeof type === 'string' ? type.trim() : '';
    const normalizedRationale = typeof rationale === 'string' ? rationale.trim() : '';
    if (!normalizedType || !normalizedRationale) throw new Error('Checkpoint 类型和理由不能为空。');
    const normalizedMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    insertCheckpoint.run(id, project.id, normalizedType, 'pending', normalizedRationale, JSON.stringify(normalizedMetadata), createdAt);
    return serializeCheckpoint(selectCheckpointById.get(id, project.id));
  }

  function resolveCheckpointRecord({ id, decision, rationale, metadata = {} } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const normalizedDecision = typeof decision === 'string' ? decision.trim() : '';
    const normalizedRationale = typeof rationale === 'string' ? rationale.trim() : '';
    if (!normalizedDecision || !normalizedRationale) throw new Error('Checkpoint 决定和理由不能为空。');
    const existing = selectCheckpointById.get(id, project.id);
    if (!existing) throw new Error('无法处理不存在的 Checkpoint。');
    const providedMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    const normalizedMetadata = { ...parseJsonObject(existing.metadata_json), ...providedMetadata };
    updateCheckpoint.run(normalizedDecision, normalizedRationale, JSON.stringify(normalizedMetadata), id, project.id);
    return serializeCheckpoint(selectCheckpointById.get(id, project.id));
  }

  function listCheckpointRecords() {
    assertOpen();
    const project = assertActiveProject();
    return selectCheckpoints.all(project.id).map(serializeCheckpoint);
  }

  function listPendingCheckpointRecords() {
    return listCheckpointRecords().filter((checkpoint) => (
      RECOVERABLE_CHECKPOINT_TYPES.has(checkpoint.type)
      && (
        checkpoint.decision === 'pending'
        || (
          checkpoint.type === 'external-source-fetch'
          && checkpoint.decision === 'approved'
          && checkpoint.metadata.executionState === 'pending-execution'
        )
      )
    ));
  }

  function resolveSourceCheckpointRecord({ id, decision, rationale } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const existing = selectCheckpointById.get(id, project.id);
    if (!existing) throw new Error('无法处理不存在的 Checkpoint。');
    if (existing.decision !== 'pending') throw new Error('Checkpoint 已经处理。');
    const type = existing.type;
    if (!RECOVERABLE_CHECKPOINT_TYPES.has(type)) {
      throw new Error('该 Checkpoint 不是可恢复的来源决策。');
    }
    const normalizedDecision = typeof decision === 'string' ? decision.trim() : '';
    const normalizedRationale = typeof rationale === 'string' ? rationale.trim() : '';
    if (!SOURCE_CHECKPOINT_DECISIONS.has(normalizedDecision) || !normalizedRationale) {
      throw new Error('Source Checkpoint 决定必须是 approved 或 cancelled，并提供理由。');
    }
    const normalizedMetadata = parseJsonObject(existing.metadata_json);
    const sourceId = String(normalizedMetadata.sourceId || '').trim();
    const timestamp = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      updateCheckpoint.run(normalizedDecision, normalizedRationale, JSON.stringify(normalizedMetadata), id, project.id);
      if (normalizedDecision === 'approved') {
        if (type === 'source-revision-accepted') {
          applySourceRevisionMutation({
            id: sourceId,
            projectId: project.id,
            contentHash: normalizedMetadata.observedContentHash,
          });
        } else if (type === 'source-removal') {
          applySourceRemovalMutation(project, sourceId, timestamp);
        } else if (type === 'source-verification') {
          applySourceVerificationMutation({
            id: sourceId,
            projectId: project.id,
            verification: normalizedMetadata,
          });
        }
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return loadState();
  }

  function getConversationProjectId(id) {
    assertOpen();
    if (typeof id !== 'string' || !id) return null;
    return selectConversationById.get(id)?.project_id || null;
  }

  function normalizeConversationActiveSources(conversation, project) {
    if (conversation.activeSourceIds === undefined) return conversation;
    if (!Array.isArray(conversation.activeSourceIds)) {
      throw new Error('Active Source Set 格式无效。');
    }
    const uniqueIds = [...new Set(
      conversation.activeSourceIds
        .filter((id) => typeof id === 'string' && id.trim())
        .map((id) => id.trim()),
    )];
    if (uniqueIds.length > 500) throw new Error('Active Source Set 最多包含 500 个 Source Record。');
    for (const sourceId of uniqueIds) {
      if (selectSourceForProject.get(sourceId, project.id)) continue;
      if (selectSourceById.get(sourceId)) throw new Error('Source 不属于当前 Research Project。');
      throw new Error('Source Record 不存在。');
    }
    return { ...conversation, activeSourceIds: uniqueIds };
  }

  function createConversation(value) {
    assertOpen();
    const project = assertActiveProject();
    const conversation = normalizeConversationActiveSources(normalizeConversation(value), project);
    insertConversation.run(
      conversation.id,
      project.id,
      conversation.title,
      conversation.createdAt,
      conversation.updatedAt,
      JSON.stringify(conversation),
    );
    return conversation;
  }

  function updateConversationRecord(value) {
    assertOpen();
    const project = assertActiveProject();
    const conversation = normalizeConversationActiveSources(normalizeConversation(value), project);
    const result = updateConversation.run(
      conversation.title,
      conversation.createdAt,
      conversation.updatedAt,
      JSON.stringify(conversation),
      conversation.id,
      project.id,
    );
    if (result.changes !== 1) throw new Error('无法更新不存在的会话。');
    return conversation;
  }

  function deleteConversationRecord(id) {
    assertOpen();
    const project = assertActiveProject();
    const result = deleteConversation.run(id, project.id);
    if (result.changes !== 1) throw new Error('无法删除不存在的会话。');
    const currentActiveId = activeConversationId(project.id);
    if (currentActiveId === id) {
      const next = selectConversations.all(project.id)[0]?.id || null;
      setActiveConversationId(project.id, next);
      return next;
    }
    return currentActiveId || null;
  }

  function migrateLegacyState({ conversations, activeId }) {
    assertOpen();
    const project = assertActiveProject();
    if (selectActiveState.get(CONVERSATION_MIGRATION_KEY)?.value === '1') {
      return { ...loadState(), migrated: false };
    }
    if (!Array.isArray(conversations)) throw new Error('旧会话数据格式无效。');
    const normalized = conversations.map((conversation) => normalizeConversationActiveSources(normalizeConversation(conversation), project));
    const uniqueById = new Map();
    for (const conversation of normalized) {
      const existing = uniqueById.get(conversation.id);
      if (existing && JSON.stringify(existing) !== JSON.stringify(conversation)) {
        throw new Error(`旧会话数据包含重复 ID：${conversation.id}`);
      }
      uniqueById.set(conversation.id, conversation);
    }
    const uniqueConversations = [...uniqueById.values()];

    database.exec('BEGIN IMMEDIATE');
    try {
      for (const conversation of uniqueConversations) {
        const existing = selectConversationById.get(conversation.id);
        if (existing) {
          if (existing.project_id !== project.id || JSON.stringify(deserializeConversation(existing)) !== JSON.stringify(conversation)) {
            throw new Error(`旧会话与本地数据库中的同名 ID 冲突：${conversation.id}`);
          }
          continue;
        }
        insertConversationIfAbsent.run(
          conversation.id,
          project.id,
          conversation.title,
          conversation.createdAt,
          conversation.updatedAt,
          JSON.stringify(conversation),
        );
      }
      const knownIds = new Set(selectConversations.all(project.id).map((row) => row.id));
      const existingActiveId = activeConversationId(project.id);
      const nextActiveId = knownIds.has(activeId)
        ? activeId
        : knownIds.has(existingActiveId)
          ? existingActiveId
          : selectConversations.all(project.id)[0]?.id || null;
      setActiveConversationId(project.id, nextActiveId);
      setAppState.run(CONVERSATION_MIGRATION_KEY, '1');
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }

    return { ...loadState(), migrated: true };
  }

  function setActiveConversation(id) {
    assertOpen();
    const project = assertActiveProject();
    if (id !== null && !selectConversations.all(project.id).some((row) => row.id === id)) {
      throw new Error('无法选择不存在的会话。');
    }
    setActiveConversationId(project.id, id);
    return id;
  }

  function assertConversationInActiveProject(conversationId) {
    const project = assertActiveProject();
    const conversationRow = selectConversationById.get(conversationId);
    if (!conversationRow) throw new Error('无法读取不存在的 Conversation。');
    if (conversationRow.project_id !== project.id) {
      throw new Error('只能访问当前 Research Project 中的 Conversation。');
    }
    return { project, conversationRow };
  }

  function revokeEvidenceFreeze(project, timestamp) {
    const stageState = researchStageStateForRow(project);
    if (
      stageState.stages.evidence?.status === 'completed'
      && (
        stageState.currentStageKey === null
        || ['inquiry', 'synthesis', 'manuscript', 'release'].includes(stageState.currentStageKey)
      )
    ) {
      const reopened = reopenResearchStage(stageState, 'evidence', { reopenedAt: timestamp });
      const stages = { ...reopened.stages };
      for (const key of ['inquiry', 'synthesis', 'manuscript', 'release']) delete stages[key];
      updateResearchStageState.run(
        reopened.currentStageKey || '',
        JSON.stringify(stages),
        timestamp,
        project.id,
      );
    }
  }

  function assertEvidenceSource(source, expectedContentHash = null) {
    const status = evidenceSourceStatus(source, expectedContentHash);
    if (status === 'source-missing') throw new Error('Evidence 必须引用当前 Research Project 中的 Source Record。');
    if (status === 'stale') throw new Error('Evidence 只能引用 freshnessState=current 的 Source Record。');
    if (status === 'unverified') throw new Error('Evidence 只能引用 verified Source Record。');
    if (status === 'hash-mismatch') throw new Error('Evidence sourceContentHash 必须与 Source 当前内容 hash 一致。');
    return String(source.observedContentHash || source.contentHash).trim().toLowerCase();
  }

  function deterministicVerificationMatches(entry, contentHash) {
    const verification = entry?.metadata?.deterministicVerification;
    if (!verification || typeof verification !== 'object' || Array.isArray(verification)) return false;
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    return String(verification.contentHash || '').trim().toLowerCase() === contentHash
      && normalize(verification.locator) === normalize(entry.locator)
      && normalize(verification.quote) === normalize(entry.quote)
      && normalize(verification.claim) === normalize(entry.claim);
  }

  function importedEvidenceVerificationState(entry, contentHash) {
    const requested = ['verified', 'partial', 'unverified'].includes(entry.verificationState)
      ? entry.verificationState
      : 'unverified';
    if (requested === 'partial' || requested === 'unverified') return requested;
    return deterministicVerificationMatches(entry, contentHash) ? 'verified' : 'unverified';
  }

  function evidenceRecordForProject(projectId, id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const row = selectEvidenceById.get(id.trim(), projectId);
    return row ? deserializeEvidence(row) : null;
  }

  function claimIdForText(projectId, text) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return `claim-${createHash('sha256').update(`${projectId}\n${normalized}`, 'utf8').digest('hex').slice(0, 32)}`;
  }

  function ensureClaim(projectId, text) {
    const id = claimIdForText(projectId, text);
    const existing = selectClaimById.get(id, projectId);
    if (!existing) insertClaim.run(id, projectId, text, new Date().toISOString());
    return id;
  }

  function ensureClaimEvidenceLink(projectId, claimId, evidenceId, relation) {
    insertClaimEvidenceLink.run(
      randomUUID(),
      projectId,
      claimId,
      evidenceId,
      relation,
      new Date().toISOString(),
    );
  }

  function insertEvidenceRecord(record) {
    const { metadata, sourceBinding, ...parameters } = record;
    insertEvidence.run({
      ...parameters,
      sourceId: sourceBinding.sourceId,
      sourceReference: sourceBinding.sourceReference,
      sourceTitle: sourceBinding.sourceTitle,
      sourceContentHash: sourceBinding.sourceContentHash,
      metadataJson: JSON.stringify(metadata),
    });
  }

  function appendEvidenceInternal(project, value = {}) {
    const existing = selectEvidence.all(project.id).map(deserializeEvidence);
    const supersedesId = typeof value.supersedesId === 'string' && value.supersedesId.trim()
      ? value.supersedesId.trim()
      : null;
    let sourceId = typeof value.sourceId === 'string' ? value.sourceId.trim() : '';
    let target = null;
    if (supersedesId) {
      target = evidenceRecordForProject(project.id, supersedesId);
      if (!target) throw new Error('要更正的 Evidence Record 不存在。');
      if (target.retractsId || existing.some((record) => record.retractsId === target.id)) {
        throw new Error('已撤回的 Evidence Record 不能被更正。');
      }
      if (existing.some((record) => record.supersedesId === target.id)) {
        throw new Error('Evidence Record 已经被更正的版本替代。');
      }
      sourceId ||= target.sourceId || '';
    }
    if (!sourceId) throw new Error('Evidence 必须绑定 Source Record。');
    const sourceRow = selectSourceForProject.get(sourceId, project.id);
    const source = sourceRow ? deserializeSource(sourceRow) : null;
    const contentHash = assertEvidenceSource(source, value.sourceContentHash);
    const normalized = normalizeEvidenceInput(value);
    const id = randomUUID();
    const createdAt = typeof value.createdAt === 'string' && !Number.isNaN(Date.parse(value.createdAt))
      ? new Date(value.createdAt).toISOString()
      : new Date().toISOString();
    const sourceReference = typeof value.sourceReference === 'string' && value.sourceReference.trim()
      ? value.sourceReference.trim().slice(0, 2000)
      : evidenceSourceReference(source);
    const sourceTitle = target?.sourceTitle || source.title;
    const verificationState = value.verificationState === 'partial'
      ? 'partial'
      : value.verificationState === 'unverified'
        ? 'unverified'
        : deterministicVerificationMatches(value, contentHash)
          ? 'verified'
          : 'unverified';
    const metadata = value.metadata && typeof value.metadata === 'object' && !Array.isArray(value.metadata)
      ? value.metadata
      : {};
    insertEvidenceRecord({
      id,
      projectId: project.id,
      sourceBinding: {
        sourceId: source.id,
        sourceReference,
        sourceTitle: sourceTitle.slice(0, 500),
        sourceContentHash: contentHash,
      },
      claim: normalized.claim,
      locator: normalized.locator,
      quote: normalized.quote,
      confidence: normalized.confidence,
      relation: normalized.relation,
      citationNumber: normalized.citationNumber,
      verificationState,
      supersedesId,
      retractsId: null,
      runId: typeof value.runId === 'string' && value.runId.trim() ? value.runId.trim().slice(0, 200) : null,
      runEntryIndex: Number.isInteger(value.runEntryIndex) && value.runEntryIndex >= 0 ? value.runEntryIndex : null,
      metadata,
      createdAt,
    });
    const record = deserializeEvidence(selectEvidenceById.get(id, project.id));
    const claimId = ensureClaim(project.id, normalized.claim);
    ensureClaimEvidenceLink(project.id, claimId, record.id, normalized.relation);
    return record;
  }

  function appendEvidence(value = {}) {
    assertOpen();
    const project = assertActiveProject();
    database.exec('BEGIN IMMEDIATE');
    try {
      appendEvidenceInternal(project, value);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return loadState();
  }

  function retractEvidenceRecord({ id, rationale } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const target = evidenceRecordForProject(project.id, id);
    if (!target) throw new Error('要撤回的 Evidence Record 不存在。');
    if (target.retractsId) throw new Error('撤回记录本身不能再被撤回。');
    const existing = selectEvidence.all(project.id).map(deserializeEvidence);
    if (existing.some((record) => record.retractsId === target.id)) {
      throw new Error('Evidence Record 已经被撤回。');
    }
    const reason = typeof rationale === 'string' ? rationale.trim() : '';
    if (!reason) throw new Error('撤回 Evidence Record 必须记录理由。');
    const normalized = normalizeEvidenceInput({
      claim: reason,
      locator: `retraction:${target.id}`,
      quote: reason,
      confidence: 'high',
      relation: 'context',
    });
    const createdAt = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      insertEvidenceRecord({
        id: randomUUID(),
        projectId: project.id,
        sourceBinding: {
          sourceId: target.sourceId,
          sourceReference: target.sourceReference,
          sourceTitle: target.sourceTitle,
          sourceContentHash: target.sourceContentHash,
        },
        claim: normalized.claim,
        locator: normalized.locator,
        quote: normalized.quote,
        confidence: normalized.confidence,
        relation: normalized.relation,
        citationNumber: null,
        verificationState: 'verified',
        supersedesId: null,
        retractsId: target.id,
        runId: null,
        runEntryIndex: null,
        metadata: { rationale: reason, retractedAt: createdAt },
        createdAt,
      });
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return loadState();
  }

  function recordClaim({ id, text: claimText } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const claimId = typeof id === 'string' && id.trim() ? id.trim() : randomUUID();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(claimId) || claimId.length > 200) throw new Error('Claim ID 无效。');
    const textValue = typeof claimText === 'string' ? claimText.replace(/\s+/g, ' ').trim() : '';
    if (!textValue || textValue.length > 4000) throw new Error('Claim 文本不能为空且不能超过 4000 个字符。');
    const existing = selectClaimById.get(claimId, project.id);
    if (existing) return loadState();
    insertClaim.run(claimId, project.id, textValue, new Date().toISOString());
    return loadState();
  }

  function linkClaimEvidence({ claimId, evidenceId, relation } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const normalizedClaimId = typeof claimId === 'string' ? claimId.trim() : '';
    const normalizedEvidenceId = typeof evidenceId === 'string' ? evidenceId.trim() : '';
    const normalizedRelation = typeof relation === 'string' ? relation.trim().toLowerCase() : '';
    if (!selectClaimById.get(normalizedClaimId, project.id)) throw new Error('Claim 不存在于当前 Research Project。');
    if (!evidenceRecordForProject(project.id, normalizedEvidenceId)) throw new Error('Evidence Record 不存在于当前 Research Project。');
    if (!EVIDENCE_RELATIONS.includes(normalizedRelation)) {
      throw new Error('Claim–Evidence relation 必须是 supports、refutes、mixed 或 context。');
    }
    insertClaimEvidenceLink.run(
      randomUUID(),
      project.id,
      normalizedClaimId,
      normalizedEvidenceId,
      normalizedRelation,
      new Date().toISOString(),
    );
    return loadState();
  }

  function importRunEvidence({ runId, entries } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const normalizedRunId = typeof runId === 'string' ? runId.trim() : '';
    if (!normalizedRunId || normalizedRunId.length > 200) throw new Error('Evidence Run ID 无效。');
    if (!Array.isArray(entries)) throw new Error('Evidence Ledger 条目格式无效。');
    if (entries.length > 10000) throw new Error('单次最多导入 10000 条 Evidence Record。');
    const sources = selectSources.all(project.id).map(deserializeSource);
    let imported = 0;
    let skipped = 0;
    const rejected = [];
    const timestamp = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      for (let index = 0; index < entries.length; index += 1) {
        if (selectEvidenceByRunEntry.get(project.id, normalizedRunId, index)) {
          skipped += 1;
          continue;
        }
        const entry = entries[index];
        try {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Evidence 条目必须是对象。');
          const reference = typeof entry.source === 'string' ? entry.source.trim() : '';
          if (!reference) throw new Error('Evidence source 不能为空。');
          const sourceMatches = sources.filter((candidate) => sourceReferenceMatches(reference, candidate));
          if (!sourceMatches.length) throw new Error('Evidence source 未登记在当前 Research Project 的 Source Library 中。');
          if (sourceMatches.length > 1) throw new Error('Evidence source 引用存在歧义，请使用 DOI、URL、citekey 或完整路径。');
          const source = sourceMatches[0];
          const contentHash = typeof entry.sourceContentHash === 'string' ? entry.sourceContentHash.trim() : '';
          assertEvidenceSource(source, contentHash);
          const verificationState = importedEvidenceVerificationState(entry, contentHash);
          appendEvidenceInternal(project, {
            ...entry,
            sourceId: source.id,
            sourceReference: reference,
            sourceContentHash: contentHash,
            verificationState,
            runId: normalizedRunId,
            runEntryIndex: index,
            metadata: {
              importedFromRun: normalizedRunId,
              importedAt: timestamp,
            },
          });
          imported += 1;
        } catch (error) {
          rejected.push({ index, message: error.message || 'Evidence Record 无效。' });
        }
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return { state: loadState(), imported, skipped, rejected };
  }

  function registerSources({ sources } = {}) {
    assertOpen();
    const project = assertActiveProject();
    if (!Array.isArray(sources)) throw new Error('Source Library 导入批次无效。');
    if (sources.length > 200) throw new Error('单次最多登记 200 个 Source Record。');
    const existing = selectSources.all(project.id).map(deserializeSource);
    const inserted = [];
    const duplicates = [];
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const value of sources) {
        const source = normalizeSourceRecord(value);
        const duplicate = findDuplicateSource(source, existing);
        if (duplicate) {
          duplicates.push({ incoming: source, existing: duplicate });
          continue;
        }
        const createdAt = new Date().toISOString();
        insertSource.run(
          source.id,
          project.id,
          source.kind,
          source.title,
          source.normalizedTitle,
          JSON.stringify(source.authors),
          source.year,
          source.doi,
          source.url,
          source.venue,
          source.stableIdentifier,
          source.localLocator,
          source.contentHash,
          source.observedContentHash,
          source.acquiredAt,
          source.citekey,
          source.bibtex,
          JSON.stringify(source.cslJson),
          source.verificationState,
          source.freshnessState,
          JSON.stringify(source.metadata),
          createdAt,
        );
        const stored = deserializeSource(selectSourceForProject.get(source.id, project.id));
        inserted.push(stored);
        existing.push(stored);
      }
      if (inserted.length) {
        revokeEvidenceFreeze(project, new Date().toISOString());
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return { inserted, duplicates };
  }

  function applySourceRevisionMutation({ id, projectId, contentHash } = {}) {
    const current = selectSourceForProject.get(id, projectId);
    if (!current) throw new Error('Source Record 不存在或不属于当前 Research Project。');
    if (current.freshness_state !== 'stale') throw new Error('只有 stale Source 才能接受新内容版本。');
    const normalizedHash = typeof contentHash === 'string' ? contentHash.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(normalizedHash)) throw new Error('Source content hash 无效。');
    if (normalizedHash !== current.observed_content_hash) throw new Error('Source 内容已再次变化，请先刷新。');
    acceptSourceRevisionStatement.run(normalizedHash, id, projectId);
  }

  function applySourceRemovalMutation(project, id, timestamp) {
    const source = selectSourceForProject.get(id, project.id);
    if (!source) {
      if (selectSourceById.get(id)) throw new Error('Source 不属于当前 Research Project。');
      throw new Error('Source Record 不存在。');
    }
    deleteSource.run(id, project.id);
    for (const conversationRow of selectConversations.all(project.id)) {
      const conversationState = deserializeConversation(conversationRow);
      if (!Array.isArray(conversationState.activeSourceIds) || !conversationState.activeSourceIds.includes(id)) continue;
      const updated = {
        ...conversationState,
        activeSourceIds: conversationState.activeSourceIds.filter((sourceId) => sourceId !== id),
        updatedAt: timestamp,
      };
      updateConversation.run(
        updated.title,
        updated.createdAt,
        updated.updatedAt,
        JSON.stringify(updated),
        updated.id,
        project.id,
      );
    }
    revokeEvidenceFreeze(project, timestamp);
  }

  function prepareVerifiedSourceMutation(current, verification) {
    if (current.freshness_state === 'stale') {
      throw new Error('过期 Source Record 必须先刷新内容，不能直接标记为 verified。');
    }
    if (!sourceMetadataResolved(current)) {
      throw new Error('Source 元数据尚未解析完整，不能标记为 verified。');
    }
    if (!verification || typeof verification !== 'object' || Array.isArray(verification)) {
      throw new Error('Source 验证必须提供定位、短引文、支持主张与内容哈希。');
    }
    const locator = String(verification.locator || '').trim();
    const quote = String(verification.quote || '').replace(/\s+/g, ' ').trim();
    const claim = String(verification.claim || '').replace(/\s+/g, ' ').trim();
    const contentHash = String(verification.contentHash || '').trim().toLowerCase();
    if (!locator || !quote || !claim) throw new Error('Source 验证必须提供定位、短引文与支持主张。');
    if (!/^[a-f0-9]{64}$/.test(contentHash)) throw new Error('Source 验证内容哈希无效。');
    const currentHash = current.observed_content_hash || current.content_hash;
    if (contentHash !== currentHash) throw new Error('Source 内容哈希已变化，必须重新核验。');
    const record = {
      locator,
      quote,
      claim,
      contentHash,
      verifiedAt: typeof verification.verifiedAt === 'string' && !Number.isNaN(Date.parse(verification.verifiedAt))
        ? new Date(verification.verifiedAt).toISOString()
        : new Date().toISOString(),
    };
    const metadata = parseJsonObject(current.metadata_json);
    const verifications = Array.isArray(metadata.verifications)
      ? metadata.verifications.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      : [];
    const duplicate = verifications.some((item) => (
      String(item.locator || '').trim().toLowerCase() === locator.toLowerCase()
      && String(item.quote || '').replace(/\s+/g, ' ').trim() === quote
      && String(item.claim || '').replace(/\s+/g, ' ').trim() === claim
      && String(item.contentHash || '').trim().toLowerCase() === contentHash
    ));
    return {
      metadata: {
        ...metadata,
        verification: record,
        verifications: duplicate ? verifications : [...verifications, record],
      },
      record,
    };
  }

  function applySourceVerificationMutation({ id, projectId, verification } = {}) {
    const current = selectSourceForProject.get(id, projectId);
    if (!current) throw new Error('Source Record 不存在或不属于当前 Research Project。');
    const prepared = prepareVerifiedSourceMutation(current, verification);
    updateSourceVerification.run('verified', JSON.stringify(prepared.metadata), id, projectId);
    return prepared.record;
  }

  function setSourceVerification({ id, verificationState, verification } = {}) {
    assertOpen();
    const project = assertActiveProject();
    if (!VERIFICATION_STATES.has(verificationState)) throw new Error('Source Verification State 无效。');
    const current = selectSourceForProject.get(id, project.id);
    if (!current) throw new Error('Source Record 不存在或不属于当前 Research Project。');
    if (verificationState === 'verified') {
      applySourceVerificationMutation({ id, projectId: project.id, verification });
    } else {
      updateSourceVerification.run(
        verificationState,
        JSON.stringify(parseJsonObject(current.metadata_json)),
        id,
        project.id,
      );
    }
    return loadState();
  }

  function refreshSourceIntegrity({ id, contentHash, observedRevisionLocator = null } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const current = selectSourceForProject.get(id, project.id);
    if (!current) throw new Error('Source Record 不存在或不属于当前 Research Project。');
    const normalizedHash = typeof contentHash === 'string' ? contentHash.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(normalizedHash)) throw new Error('Source content hash 无效。');
    const normalizedRevisionLocator = typeof observedRevisionLocator === 'string' && observedRevisionLocator.trim()
      ? observedRevisionLocator.trim().replace(/\\/g, '/')
      : null;
    const baseLocator = current.local_locator.split('#')[0];
    const dependentSources = selectSources.all(project.id).filter(
      (source) => source.local_locator.split('#')[0] === baseLocator,
    );
    const timestamp = new Date().toISOString();
    let changedAny = false;
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const source of dependentSources) {
        const baselineHash = source.freshness_state === 'current'
          ? (source.observed_content_hash || source.content_hash)
          : source.content_hash;
        const changed = normalizedHash !== baselineHash;
        changedAny ||= changed;
        const verificationState = changed
          ? 'unverified'
          : (VERIFICATION_STATES.has(source.verification_state) ? source.verification_state : 'unverified');
        const metadata = parseJsonObject(source.metadata_json);
        const observedChanged = normalizedHash !== (source.observed_content_hash || source.content_hash);
        if (changed && observedChanged) metadata.evidenceInvalidBefore = timestamp;
        if (changed && normalizedRevisionLocator) metadata.observedRevisionLocator = normalizedRevisionLocator;
        updateSourceIntegrity.run(
          normalizedHash,
          changed ? 'stale' : 'current',
          verificationState,
          JSON.stringify(metadata),
          source.id,
          project.id,
        );
      }
      if (changedAny) revokeEvidenceFreeze(project, timestamp);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return loadState();
  }

  function getSource(id) {
    assertOpen();
    const project = assertActiveProject();
    const row = selectSourceForProject.get(id, project.id);
    return row ? deserializeSource(row) : null;
  }

  function getEvidence(id) {
    assertOpen();
    const project = assertActiveProject();
    return evidenceRecordForProject(project.id, id);
  }

  function getConversationActiveSourceIds(conversationId) {
    assertOpen();
    const { project, conversationRow } = assertConversationInActiveProject(conversationId);
    const conversationState = deserializeConversation(conversationRow);
    const requested = Array.isArray(conversationState.activeSourceIds) ? conversationState.activeSourceIds : [];
    return [...new Set(requested.filter((id) => typeof id === 'string' && selectSourceForProject.get(id, project.id)))];
  }

  function getConversationActiveSources(conversationId) {
    assertOpen();
    const { project } = assertConversationInActiveProject(conversationId);
    return getConversationActiveSourceIds(conversationId)
      .map((id) => selectSourceForProject.get(id, project.id))
      .filter(Boolean)
      .map(deserializeSource);
  }

  function setActiveSources({ conversationId, sourceIds } = {}) {
    assertOpen();
    const { project, conversationRow } = assertConversationInActiveProject(conversationId);
    if (!Array.isArray(sourceIds)) throw new Error('Active Source Set 格式无效。');
    const uniqueIds = [...new Set(sourceIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
    if (uniqueIds.length > 500) throw new Error('Active Source Set 最多包含 500 个 Source Record。');
    for (const sourceId of uniqueIds) {
      if (selectSourceForProject.get(sourceId, project.id)) continue;
      if (selectSourceById.get(sourceId)) throw new Error('Source 不属于当前 Research Project。');
      throw new Error('Source Record 不存在。');
    }
    const conversationState = deserializeConversation(conversationRow);
    const updated = {
      ...conversationState,
      activeSourceIds: uniqueIds,
      updatedAt: new Date().toISOString(),
    };
    updateConversation.run(
      updated.title,
      updated.createdAt,
      updated.updatedAt,
      JSON.stringify(updated),
      conversationId,
      project.id,
    );
    return loadState();
  }

  function getStageArtifact({ stageKey, artifactKey } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const row = selectStageArtifactByKey.get(project.id, stageKey, artifactKey);
    if (!row) return null;
    return serializeStageArtifacts(project.id).find((artifact) => artifact.id === row.id) || null;
  }

  function getStageArtifactById({ artifactId } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const row = selectStageArtifactById.get(artifactId, project.id);
    if (!row) return null;
    return serializeStageArtifacts(project.id).find((artifact) => artifact.id === row.id) || null;
  }

  function recordArtifactVersion({
    stageKey,
    artifactKey,
    title,
    content,
    generatedByRunId,
    restoredFromVersionId = null,
  } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const normalizedStageKey = typeof stageKey === 'string' ? stageKey.trim() : '';
    const normalizedArtifactKey = typeof artifactKey === 'string' ? artifactKey.trim().replace(/\\/g, '/') : '';
    const normalizedTitle = typeof title === 'string' ? title.trim() : '';
    const normalizedRunId = typeof generatedByRunId === 'string' ? generatedByRunId.trim() : '';
    if (!normalizedStageKey || !normalizedArtifactKey || !normalizedTitle) throw new Error('Stage Artifact 身份与标题不能为空。');
    if (path.isAbsolute(normalizedArtifactKey) || normalizedArtifactKey.startsWith('../') || normalizedArtifactKey.includes('/../')) {
      throw new Error('Stage Artifact 身份无效。');
    }
    if (!normalizedRunId) throw new Error('Artifact Version 必须记录生成 Run。');
    const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
    const contentHash = createHash('sha256').update(body).digest('hex');
    assertCompletedArtifactRun({
      workspacePath: getActiveResearchWorkspacePath(),
      runId: normalizedRunId,
      projectId: project.id,
      artifactKey: restoredFromVersionId ? null : normalizedArtifactKey,
      contentHash: restoredFromVersionId ? null : contentHash,
    });
    const artifactBasename = path.posix.basename(normalizedArtifactKey.toLowerCase());
    if (normalizedStageKey === 'evidence' && ['search-protocol.md', 'search_protocol.md', 'evidence-matrix.md', 'evidence_matrix.md'].includes(artifactBasename) && !body.toString('utf8').trim()) {
      throw new Error('Evidence 必需 Artifact 不能为空。');
    }
    const timestamp = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      let artifactRow = selectStageArtifactByKey.get(project.id, normalizedStageKey, normalizedArtifactKey);
      if (!artifactRow) {
        const artifactId = `artifact-${createHash('sha256').update(`${project.id}\n${normalizedStageKey}\n${normalizedArtifactKey}`, 'utf8').digest('hex').slice(0, 32)}`;
        insertStageArtifact.run(artifactId, project.id, normalizedStageKey, normalizedArtifactKey, normalizedTitle, timestamp, timestamp);
        artifactRow = selectStageArtifactById.get(artifactId, project.id);
      }
      const versions = selectArtifactVersions.all(project.id).filter((version) => version.artifact_id === artifactRow.id);
      const versionId = randomUUID();
      const versionNumber = versions.reduce((max, version) => Math.max(max, version.version_number), 0) + 1;
      const stored = writeArtifactVersionFile({
        workspacePath: getActiveResearchWorkspacePath(),
        artifactId: artifactRow.id,
        artifactKey: normalizedArtifactKey,
        versionNumber,
        content: body,
      });
      try {
        insertArtifactVersion.run(
          versionId,
          project.id,
          artifactRow.id,
          versionNumber,
          stored.contentHash,
          stored.storageLocator,
          normalizedRunId,
          restoredFromVersionId,
          timestamp,
        );
        updateStageArtifactCurrentVersion.run(versionId, normalizedTitle, timestamp, artifactRow.id, project.id);
        database.exec('COMMIT');
      } catch (error) {
        removeArtifactVersionFile(stored.storagePath);
        throw error;
      }
      const artifact = serializeStageArtifacts(project.id).find((item) => item.id === artifactRow.id);
      return {
        artifact,
        version: artifact.versions.find((version) => version.id === versionId),
        state: loadState(),
      };
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }


  function buildPaperPackageReference() {
    assertOpen();
    const project = assertActiveProject();
    const stageState = researchStageStateForRow(project);
    if (stageState.stages.release?.status !== 'completed') {
      throw new Error('Paper Package reference 只能在 Release 完成后生成。');
    }
    const artifacts = serializeStageArtifacts(project.id)
      .filter((artifact) => artifact.currentVersionId)
      .map((artifact) => {
        const version = artifact.versions.find((item) => item.id === artifact.currentVersionId);
        return {
          artifactId: artifact.id,
          artifactKey: artifact.artifactKey,
          stageKey: artifact.stageKey,
          versionId: version.id,
          versionNumber: version.versionNumber,
          contentHash: version.contentHash,
          storageLocator: version.storageLocator,
          generatedByRunId: version.generatedByRunId,
        };
      })
      .sort((left, right) => left.artifactKey.localeCompare(right.artifactKey));
    const claims = serializeClaims(project.id);
    const evidence = selectEvidence.all(project.id).map(deserializeEvidence);
    const sources = selectSources.all(project.id).map(deserializeSource);
    return {
      version: 'paper-package-reference/v1',
      projectId: project.id,
      createdAt: new Date().toISOString(),
      stageArtifacts: artifacts,
      stageSnapshots: Object.fromEntries(
        Object.entries(stageState.stages)
          .filter(([, record]) => record.status === 'completed')
          .map(([key, record]) => [key, record.artifactVersions || []]),
      ),
      claimAudit: auditClaimEvidence(claims, evidence, sources),
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    database.close();
  }

  return {
    loadState,
    getProject,
    getActiveResearchWorkspacePath,
    getBoundResearchWorkspacePaths,
    recordCheckpoint: recordCheckpointRecord,
    beginCheckpoint: beginCheckpointRecord,
    resolveCheckpoint: resolveCheckpointRecord,
    resolveSourceCheckpoint: resolveSourceCheckpointRecord,
    listCheckpoints: listCheckpointRecords,
    listPendingCheckpoints: listPendingCheckpointRecords,
    registerSources,
    getSource,
    getEvidence,
    setSourceVerification,
    refreshSourceIntegrity,
    appendEvidence,
    retractEvidence: retractEvidenceRecord,
    importRunEvidence,
    recordClaim,
    linkClaimEvidence,
    getStageArtifact,
    getStageArtifactById,
    recordArtifactVersion,
    buildPaperPackageReference,
    getConversationActiveSourceIds,
    getConversationActiveSources,
    setActiveSources,
    saveResearchCharterDraft: saveResearchCharterDraftRecord,
    restoreResearchCharterRevision: restoreResearchCharterRevisionRecord,
    approveResearchCharter: approveResearchCharterRecord,
    completeResearchStage: completeResearchStageRecord,
    markResearchStageNotApplicable: markResearchStageNotApplicableRecord,
    reopenResearchStage: reopenResearchStageRecord,
    getConversationProjectId,
    bindPendingBootstrapResearchProject,
    createProject,
    setActiveProject,
    archiveProject: archiveProjectRecord,
    restoreProject: restoreProjectRecord,
    deleteProject: deleteProjectRecord,
    createConversation,
    updateConversation: updateConversationRecord,
    deleteConversation: deleteConversationRecord,
    migrateLegacyState,
    setActiveConversation,
    close,
  };
}
