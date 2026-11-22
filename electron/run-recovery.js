import fs from 'node:fs/promises';
import path from 'node:path';

import { isTerminalResearchRun, isUnfinishedResearchRun } from '../app/research-run.js';

function safeIdentifier(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`${label}无效。`);
  }
  return value;
}

function budgetUseOrUnknown(manifest) {
  return manifest.budgetUse || {
    maxTokens: typeof manifest.budget?.maxTokens === 'number' ? manifest.budget.maxTokens : null,
    tokens: null,
    usageStatus: 'unknown',
  };
}

export async function readRunManifest({ workspace, conversationId, runId }) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('研究工作区无效。');
  const safeConversationId = safeIdentifier(conversationId, '会话 ID');
  const safeRunId = safeIdentifier(runId, '运行 ID');
  const relativePath = path.posix.join('.science', 'runs', safeConversationId, safeRunId, 'manifest.json');
  const manifestPath = path.join(workspace, ...relativePath.split('/'));
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.runId !== safeRunId || manifest.conversationId !== safeConversationId) {
    throw new Error('Run Manifest 与当前会话或运行不匹配。');
  }
  return { manifest, manifestPath: relativePath };
}

export async function writeRunManifest({
  workspace,
  conversationId,
  runId,
  manifest,
}) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('研究工作区无效。');
  const safeConversationId = safeIdentifier(conversationId, '会话 ID');
  const safeRunId = safeIdentifier(runId, '运行 ID');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Run Manifest 无效。');
  if (manifest.runId !== safeRunId || manifest.conversationId !== safeConversationId) {
    throw new Error('Run Manifest 与当前会话或运行不匹配。');
  }
  const relativePath = path.posix.join('.science', 'runs', safeConversationId, safeRunId, 'manifest.json');
  const manifestPath = path.join(workspace, ...relativePath.split('/'));
  const temporaryPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporaryPath, JSON.stringify(manifest, null, 2), 'utf8');
  try {
    await fs.rename(temporaryPath, manifestPath);
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
  }
  return { manifest, manifestPath: relativePath };
}

export async function recoverRunManifest({
  workspace,
  conversationId,
  runId,
  recoveredAt = new Date().toISOString(),
}) {
  const recovered = await readRunManifest({ workspace, conversationId, runId });
  if (!isUnfinishedResearchRun(recovered.manifest.status)) return recovered;
  const manifest = {
    ...recovered.manifest,
    status: 'interrupted',
    interruptedAt: recoveredAt,
    updatedAt: recoveredAt,
    recoveryReason: 'application-restart',
    budgetUse: budgetUseOrUnknown(recovered.manifest),
    statusHistory: [
      ...(Array.isArray(recovered.manifest.statusHistory) ? recovered.manifest.statusHistory : []),
      { status: 'interrupted', at: recoveredAt },
    ],
  };
  return writeRunManifest({ workspace, conversationId, runId, manifest });
}

export async function cancelRunManifest({
  workspace,
  conversationId,
  runId,
  cancelledAt = new Date().toISOString(),
  reason = 'User cancelled the interrupted Research Run.',
}) {
  const current = await readRunManifest({ workspace, conversationId, runId });
  if (isTerminalResearchRun(current.manifest.status)) return current;
  const manifest = {
    ...current.manifest,
    status: 'cancelled',
    finishedAt: cancelledAt,
    updatedAt: cancelledAt,
    resolution: 'cancelled',
    error: current.manifest.error || reason,
    budgetUse: budgetUseOrUnknown(current.manifest),
    statusHistory: [
      ...(Array.isArray(current.manifest.statusHistory) ? current.manifest.statusHistory : []),
      { status: 'cancelled', at: cancelledAt },
    ],
  };
  return writeRunManifest({ workspace, conversationId, runId, manifest });
}

export async function checkpointRunManifest({
  workspace,
  conversationId,
  runId,
  checkpoint,
  checkpointedAt = new Date().toISOString(),
}) {
  const current = await readRunManifest({ workspace, conversationId, runId });
  if (isTerminalResearchRun(current.manifest.status)) return current;
  const manifest = {
    ...current.manifest,
    status: 'waiting-checkpoint',
    checkpoint,
    checkpointedAt,
    updatedAt: checkpointedAt,
    budgetUse: budgetUseOrUnknown(current.manifest),
    statusHistory: [
      ...(Array.isArray(current.manifest.statusHistory) ? current.manifest.statusHistory : []),
      { status: 'waiting-checkpoint', at: checkpointedAt },
    ],
  };
  return writeRunManifest({ workspace, conversationId, runId, manifest });
}

export async function failRunManifest({
  workspace,
  conversationId,
  runId,
  failedAt = new Date().toISOString(),
  error = 'Research Run failed before finalization.',
}) {
  const current = await readRunManifest({ workspace, conversationId, runId });
  if (isTerminalResearchRun(current.manifest.status)) return current;
  const manifest = {
    ...current.manifest,
    status: 'failed',
    finishedAt: failedAt,
    updatedAt: failedAt,
    error,
    budgetUse: budgetUseOrUnknown(current.manifest),
    statusHistory: [
      ...(Array.isArray(current.manifest.statusHistory) ? current.manifest.statusHistory : []),
      { status: 'failed', at: failedAt },
    ],
  };
  return writeRunManifest({ workspace, conversationId, runId, manifest });
}
