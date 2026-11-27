import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { normalizeConversation } from '../app/conversation-state.js';
import {
  createResearchRunRecord,
  isRunAwaitingResolution,
  isUnfinishedResearchRun,
  requiresRestartRecovery,
  transitionResearchRun as transitionResearchRunState,
} from '../app/research-run.js';
import { resolveResearchRunCheckpoint } from '../app/research-run-checkpoint.js';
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
import {
  findDuplicateSource,
  normalizeDoi,
  normalizeSourceTitle,
  normalizeSourceUrl,
  normalizeSourceYear,
  stableIdentifierForSource,
  sourceMetadataIsResolved,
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

function deserializeConversation(row) {
  const parsed = JSON.parse(row.payload_json);
  return normalizeConversation(parsed);
}

function deserializeResearchRun(row) {
  const parsed = JSON.parse(row.payload_json);
  return {
    ...parsed,
    runId: row.id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    status: row.status,
    continuationOfRunId: row.continuation_of_run_id || parsed.continuationOfRunId || null,
    resolution: row.resolution || parsed.resolution || null,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at || parsed.finishedAt || null,
  };
}

function researchRunProjection(run) {
  return {
    status: run.status,
    continuationOfRunId: run.continuationOfRunId || null,
    resolution: run.resolution || null,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt || null,
  };
}

function continueCheckpointDecision(run, checkpointDecision, decidedAt) {
  if (run?.status !== 'waiting-checkpoint' || !run.checkpoint) return run?.checkpoint ?? null;
  return resolveResearchRunCheckpoint(run.checkpoint, {
    decision: checkpointDecision?.decision || 'continued',
    rationale: checkpointDecision?.rationale,
    decidedAt,
  });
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

    CREATE TABLE IF NOT EXISTS research_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      status TEXT NOT NULL,
      continuation_of_run_id TEXT,
      resolution TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS research_runs_conversation_created
      ON research_runs(conversation_id, created_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS research_runs_project_status
      ON research_runs(project_id, status, updated_at DESC);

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
  `);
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
  const insertResearchRun = database.prepare(`
    INSERT INTO research_runs (
      id, project_id, conversation_id, status, continuation_of_run_id,
      resolution, payload_json, created_at, updated_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectResearchRunById = database.prepare(`
    SELECT id, project_id, conversation_id, status, continuation_of_run_id,
           resolution, payload_json, created_at, updated_at, finished_at
    FROM research_runs WHERE id = ?
  `);
  const selectResearchRunsByProject = database.prepare(`
    SELECT id, project_id, conversation_id, status, continuation_of_run_id,
           resolution, payload_json, created_at, updated_at, finished_at
    FROM research_runs WHERE project_id = ? ORDER BY created_at ASC, id ASC
  `);
  const selectResearchRunsByConversation = database.prepare(`
    SELECT id, project_id, conversation_id, status, continuation_of_run_id,
           resolution, payload_json, created_at, updated_at, finished_at
    FROM research_runs
    WHERE project_id = ? AND conversation_id = ?
    ORDER BY created_at ASC, id ASC
  `);
  const updateResearchRun = database.prepare(`
    UPDATE research_runs
    SET status = ?, continuation_of_run_id = ?, resolution = ?, payload_json = ?,
        updated_at = ?, finished_at = ?
    WHERE id = ? AND project_id = ?
  `);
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
    return {
      projects,
      activeProjectId,
      project: activeRow ? serializeProject(activeRow) : null,
      sources: activeRow ? selectSources.all(activeRow.id).map(deserializeSource) : [],
      conversations,
      researchRuns: activeRow ? selectResearchRunsByProject.all(activeRow.id).map(deserializeResearchRun) : [],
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
      return completeResearchStage(state, stageKey, {
        completedAt: new Date().toISOString(),
        charterApproved: Boolean(approvedCharter),
        charterVersion: approvedCharter?.version || null,
      });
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

  function getResearchRunRow(id, projectId) {
    const row = selectResearchRunById.get(id);
    return row && row.project_id === projectId ? row : null;
  }

  function persistResearchRunRecord(record, projectId) {
    const projection = researchRunProjection(record);
    const result = updateResearchRun.run(
      projection.status,
      projection.continuationOfRunId,
      projection.resolution,
      JSON.stringify(record),
      projection.updatedAt,
      projection.finishedAt,
      record.runId,
      projectId,
    );
    if (result.changes !== 1) throw new Error('无法更新不存在的 Research Run。');
    return deserializeResearchRun(selectResearchRunById.get(record.runId));
  }

  function insertResearchRunRecord(record, projectId) {
    insertResearchRun.run(
      record.runId,
      projectId,
      record.conversationId,
      record.status,
      record.continuationOfRunId || null,
      record.resolution || null,
      JSON.stringify(record),
      record.createdAt,
      record.updatedAt,
      record.finishedAt || null,
    );
    return deserializeResearchRun(selectResearchRunById.get(record.runId));
  }

  function createResearchRun(value = {}) {
    assertOpen();
    const project = assertActiveProject();
    const conversationRow = selectConversationById.get(value.conversationId);
    if (!conversationRow) throw new Error('无法为不存在的 Conversation 创建 Research Run。');
    if (conversationRow.project_id !== project.id) throw new Error('Research Run 必须属于当前 Research Project。');
    if (selectResearchRunById.get(value.runId)) throw new Error('Research Run ID 已存在。');
    const activeRun = selectResearchRunsByProject.all(project.id)
      .map(deserializeResearchRun)
      .find((run) => (
        isUnfinishedResearchRun(run.status)
        && !run.resolution
        && run.runId !== value.continuationOfRunId
      ));
    if (activeRun) throw new Error('当前 Research Project 已有未完成的 Research Run。');

    const record = createResearchRunRecord({ ...value, projectId: project.id });
    if (!record.continuationOfRunId) return insertResearchRunRecord(record, project.id);

    const priorRow = getResearchRunRow(record.continuationOfRunId, project.id);
    if (!priorRow) throw new Error('无法继续不存在的 Research Run。');
    const prior = deserializeResearchRun(priorRow);
    if (prior.conversationId !== record.conversationId) throw new Error('只能继续同一 Conversation 中的 Research Run。');
    if (!isRunAwaitingResolution(prior.status)) {
      throw new Error('只有已中断或等待 Checkpoint 的 Research Run 才能转入新的继续运行。');
    }
    const resolved = {
      ...prior,
      checkpoint: continueCheckpointDecision(prior, value.checkpointDecision, record.createdAt),
      resolution: 'continued',
      continuedByRunId: record.runId,
      resolvedAt: record.createdAt,
      updatedAt: record.createdAt,
    };
    database.exec('BEGIN IMMEDIATE');
    try {
      persistResearchRunRecord(resolved, project.id);
      insertResearchRunRecord(record, project.id);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return deserializeResearchRun(selectResearchRunById.get(record.runId));
  }

  function transitionResearchRunRecord({ runId, status, ...transition } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const row = getResearchRunRow(runId, project.id);
    if (!row) throw new Error('无法更新不存在的 Research Run。');
    const next = transitionResearchRunState(deserializeResearchRun(row), status, transition);
    return persistResearchRunRecord(next, project.id);
  }

  function listResearchRuns({ conversationId = null } = {}) {
    assertOpen();
    const project = assertActiveProject();
    if (conversationId !== null) {
      const row = selectConversationById.get(conversationId);
      if (!row || row.project_id !== project.id) throw new Error('只能读取当前 Research Project 中的 Research Run。');
      return selectResearchRunsByConversation.all(project.id, conversationId).map(deserializeResearchRun);
    }
    return selectResearchRunsByProject.all(project.id).map(deserializeResearchRun);
  }

  function getResearchRun(runId) {
    assertOpen();
    const project = assertActiveProject();
    const row = getResearchRunRow(runId, project.id);
    return row ? deserializeResearchRun(row) : null;
  }

  function recoverResearchRunsAfterRestart({ recoveredAt = new Date().toISOString() } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const recovered = [];
    for (const row of selectResearchRunsByProject.all(project.id)) {
      const run = deserializeResearchRun(row);
      if (!requiresRestartRecovery(run.status)) continue;
      recovered.push(persistResearchRunRecord(
        transitionResearchRunState(run, 'interrupted', {
          at: recoveredAt,
          metadata: { recoveryReason: 'application-restart' },
        }),
        project.id,
      ));
    }
    return recovered;
  }

  function resolvePendingResearchRun({
    runId,
    resolution,
    checkpointDecision,
    rationale,
    continuedByRunId = null,
    resolvedAt = new Date().toISOString(),
  } = {}) {
    assertOpen();
    const project = assertActiveProject();
    const row = getResearchRunRow(runId, project.id);
    if (!row) throw new Error('无法处理不存在的 Research Run。');
    const run = deserializeResearchRun(row);
    if (!isRunAwaitingResolution(run.status)) {
      throw new Error('只能终止已中断或等待 Checkpoint 的 Research Run。');
    }
    if (resolution === 'continued') {
      if (!isRunAwaitingResolution(run.status)) throw new Error('只有待处理的 Research Run 才能继续。');
      if (typeof continuedByRunId !== 'string' || !continuedByRunId) throw new Error('继续运行 ID 无效。');
      const checkpoint = continueCheckpointDecision(run, checkpointDecision, resolvedAt);
      return persistResearchRunRecord({
        ...run,
        checkpoint,
        resolution: 'continued',
        continuedByRunId,
        resolvedAt,
        updatedAt: resolvedAt,
      }, project.id);
    }
    if (resolution !== 'cancelled') throw new Error('Research Run 处理方式无效。');
    const checkpoint = run.checkpoint
      ? resolveResearchRunCheckpoint(run.checkpoint, {
          decision: 'cancelled',
          rationale,
          decidedAt: resolvedAt,
        })
      : run.checkpoint;
    const cancelled = transitionResearchRunState({ ...run, checkpoint }, 'cancelled', {
      at: resolvedAt,
      metadata: { resolution: 'cancelled' },
    });
    return persistResearchRunRecord({
      ...cancelled,
      resolution: 'cancelled',
      resolvedAt,
    }, project.id);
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

  function revokeEvidenceFreezeAfterSourceMutation(project, timestamp) {
    const stageState = researchStageStateForRow(project);
    if (
      ['inquiry', 'synthesis', 'manuscript', 'release'].includes(stageState.currentStageKey)
      && stageState.stages.evidence?.status === 'completed'
    ) {
      const reopened = reopenResearchStage(stageState, 'evidence', { reopenedAt: timestamp });
      updateResearchStageState.run(
        reopened.currentStageKey || '',
        JSON.stringify(reopened.stages),
        timestamp,
        project.id,
      );
    }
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
        revokeEvidenceFreezeAfterSourceMutation(project, new Date().toISOString());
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
    revokeEvidenceFreezeAfterSourceMutation(project, timestamp);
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
      if (changedAny) revokeEvidenceFreezeAfterSourceMutation(project, timestamp);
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
    setSourceVerification,
    refreshSourceIntegrity,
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
    createResearchRun,
    transitionResearchRun: transitionResearchRunRecord,
    listResearchRuns,
    getResearchRun,
    recoverResearchRunsAfterRestart,
    resolvePendingResearchRun,
    migrateLegacyState,
    setActiveConversation,
    close,
  };
}
