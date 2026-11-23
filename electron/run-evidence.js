import fs from 'node:fs/promises';
import path from 'node:path';

import { isWithin } from './path-boundary.js';
import { findRunManifestByRunId } from './run-recovery.js';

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
