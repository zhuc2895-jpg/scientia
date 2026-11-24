import fs from 'node:fs/promises';
import path from 'node:path';

import { evidenceSourceStatus } from '../app/evidence-ledger.js';
import { sourceReferenceMatches } from '../app/source-library.js';
import { isWithin } from './path-boundary.js';
import { findRunManifestByRunId } from './run-recovery.js';
import { verifySourceEvidence } from './source-verification.js';

export function parseEvidenceLedger(value, limit = 10000) {
  const entries = [];
  let malformedLines = 0;
  for (const line of String(value || '').split(/\r?\n/).slice(0, limit)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed);
      else malformedLines += 1;
    } catch {
      malformedLines += 1;
    }
  }
  return { entries, malformedLines };
}

export async function readVerifiedRunEvidence({ workspace, runId, projectId }) {
  const root = path.resolve(workspace);
  const normalizedRunId = typeof runId === 'string' ? runId.trim() : '';
  const normalizedProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  if (!normalizedRunId || !normalizedProjectId) throw new Error('Run 与 Research Project 身份不完整。');
  const { manifest } = await findRunManifestByRunId({ workspace: root, runId: normalizedRunId });
  if (manifest.projectId !== normalizedProjectId) {
    throw new Error('Run Manifest 不属于当前 Research Project。');
  }
  if (manifest.status !== 'completed') throw new Error('只有已完成的 Research Run 才能提交 Evidence Ledger。');
  const relative = typeof manifest.evidencePath === 'string' ? manifest.evidencePath.trim() : '';
  if (!relative || !relative.endsWith('.jsonl')) throw new Error('Run Manifest 的 Evidence Ledger 路径无效。');
  const evidencePath = path.resolve(root, relative);
  if (!isWithin(root, evidencePath) || evidencePath === root) {
    throw new Error('Evidence Ledger 必须位于当前 Research Workspace 内。');
  }
  let text;
  try {
    text = await fs.readFile(evidencePath, 'utf8');
  } catch {
    throw new Error('无法读取 Run Manifest 指向的 Evidence Ledger。');
  }
  const parsed = parseEvidenceLedger(text);
  const evidenceBefore = Number.isInteger(manifest.evidenceBefore) && manifest.evidenceBefore >= 0
    ? manifest.evidenceBefore
    : 0;
  return {
    entries: parsed.entries.slice(evidenceBefore),
    malformedLines: parsed.malformedLines,
  };
}

function sourceStatusError(status) {
  if (status === 'stale') return 'Source 已过期；请刷新内容并重新核验后再引用。';
  if (status === 'unverified') return 'Source 尚未完成元数据与全文核验。';
  if (status === 'hash-mismatch') return 'Source 当前内容哈希与登记版本不一致。';
  return 'Source 不可用于核验。';
}

function baseMetadata(entry) {
  const { deterministicVerification, verificationError, ...metadata } = entry?.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
    ? entry.metadata
    : {};
  return metadata;
}

function requestedVerificationState(entry) {
  return ['verified', 'partial', 'unverified'].includes(entry?.verificationState)
    ? entry.verificationState
    : 'verified';
}

function verifiedEntry(entry, source, verification) {
  const requested = requestedVerificationState(entry);
  return {
    ...entry,
    sourceId: source.id,
    sourceContentHash: verification.contentHash,
    verificationState: requested === 'partial' || requested === 'unverified' ? requested : 'verified',
    metadata: {
      ...baseMetadata(entry),
      deterministicVerification: verification,
    },
  };
}

function unverifiedEntry(entry, source, message) {
  return {
    ...entry,
    ...(source ? {
      sourceId: source.id,
      sourceContentHash: String(source.observedContentHash || source.contentHash || '').trim().toLowerCase(),
    } : {}),
    verificationState: 'unverified',
    metadata: {
      ...baseMetadata(entry),
      verificationError: message,
    },
  };
}

export async function verifyRunEvidenceEntries({ workspace, sources = [], entries = [] } = {}) {
  if (!Array.isArray(sources)) throw new Error('Source Library 快照格式无效。');
  if (!Array.isArray(entries)) throw new Error('Evidence Ledger 条目格式无效。');
  const verifiedEntries = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      verifiedEntries.push(unverifiedEntry(entry, null, 'Evidence 条目必须是对象。'));
      continue;
    }
    const reference = typeof entry.source === 'string' ? entry.source.trim() : '';
    if (!reference) {
      verifiedEntries.push(unverifiedEntry(entry, null, 'Evidence source 不能为空。'));
      continue;
    }
    const matches = sources.filter((source) => sourceReferenceMatches(reference, source));
    if (matches.length !== 1) {
      verifiedEntries.push(unverifiedEntry(
        entry,
        null,
        matches.length ? 'Evidence source 引用存在歧义，请使用 DOI、URL、citekey 或完整路径。' : 'Evidence source 未登记在当前 Research Project 的 Source Library 中。',
      ));
      continue;
    }
    const source = matches[0];
    const sourceStatus = evidenceSourceStatus(source, entry.sourceContentHash);
    if (sourceStatus !== 'valid') {
      verifiedEntries.push(unverifiedEntry(entry, source, sourceStatusError(sourceStatus)));
      continue;
    }
    try {
      const verification = await verifySourceEvidence({
        workspacePath: workspace,
        source,
        locator: entry.locator,
        quote: entry.quote,
        claim: entry.claim,
      });
      verifiedEntries.push(verifiedEntry(entry, source, verification));
    } catch (error) {
      verifiedEntries.push(unverifiedEntry(entry, source, error.message || 'Evidence 未能通过确定性核验。'));
    }
  }
  return verifiedEntries;
}

export async function reverifyRunEvidenceRecord({ workspace, sources = [], record } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('要重新核验的 Evidence Record 不存在。');
  const source = sources.find((candidate) => candidate?.id === record.sourceId);
  if (!source) throw new Error('依赖的 Source Record 已移除，无法重新核验。');
  if (source.freshnessState !== 'current') throw new Error('Source 内容仍为 stale；请先刷新并接受当前版本。');
  if (source.verificationState !== 'verified') throw new Error('Source 尚未重新核验；请先完成 Source 核验。');
  const [entry] = await verifyRunEvidenceEntries({
    workspace,
    sources: [source],
    entries: [{
      claim: record.claim,
      locator: record.locator,
      quote: record.quote,
      confidence: record.confidence,
      relation: record.relation,
      citationNumber: record.citationNumber,
      sourceId: source.id,
      source: source.id,
      sourceContentHash: source.observedContentHash || source.contentHash,
      supersedesId: record.id,
      metadata: {
        ...record.metadata,
        reverifiedAt: new Date().toISOString(),
      },
    }],
  });
  return entry;
}
