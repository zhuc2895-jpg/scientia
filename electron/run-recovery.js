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

async function transitionRunManifest({
  workspace,
  conversationId,
  runId,
  status,
  at,
  shouldTransition = () => true,
  patch = () => ({}),
}) {
  const current = await readRunManifest({ workspace, conversationId, runId });
  if (!shouldTransition(current.manifest.status)) return current;
  const manifest = {
    ...current.manifest,
    ...patch(current.manifest),
    status,
    updatedAt: at,
    budgetUse: budgetUseOrUnknown(current.manifest),
    statusHistory: [
      ...(Array.isArray(current.manifest.statusHistory) ? current.manifest.statusHistory : []),
      { status, at },
    ],
  };
  return writeRunManifest({ workspace, conversationId, runId, manifest });
}

export async function recoverRunManifest({
  workspace,
  conversationId,
  runId,
  recoveredAt = new Date().toISOString(),
}) {
  return transitionRunManifest({
    workspace,
    conversationId,
    runId,
    status: 'interrupted',
    at: recoveredAt,
    shouldTransition: isUnfinishedResearchRun,
    patch: () => ({
      interruptedAt: recoveredAt,
      recoveryReason: 'application-restart',
      sideEffectLedgerStatus: 'uncertain',
    }),
  });
}

export async function cancelRunManifest({
  workspace,
  conversationId,
  runId,
  cancelledAt = new Date().toISOString(),
  reason = 'User cancelled the interrupted Research Run.',
}) {
  return transitionRunManifest({
    workspace,
    conversationId,
    runId,
    status: 'cancelled',
    at: cancelledAt,
    shouldTransition: (status) => !isTerminalResearchRun(status),
    patch: (manifest) => ({
      finishedAt: cancelledAt,
      resolution: 'cancelled',
      error: manifest.error || reason,
      sideEffectLedgerStatus: 'uncertain',
    }),
  });
}

export async function checkpointRunManifest({
  workspace,
  conversationId,
  runId,
  checkpoint,
  checkpointedAt = new Date().toISOString(),
}) {
  return transitionRunManifest({
    workspace,
    conversationId,
    runId,
    status: 'waiting-checkpoint',
    at: checkpointedAt,
    shouldTransition: (status) => !isTerminalResearchRun(status),
    patch: () => ({ checkpoint, checkpointedAt, sideEffectLedgerStatus: 'uncertain' }),
  });
}

export async function failRunManifest({
  workspace,
  conversationId,
  runId,
  failedAt = new Date().toISOString(),
  error = 'Research Run failed before finalization.',
}) {
  return transitionRunManifest({
    workspace,
    conversationId,
    runId,
    status: 'failed',
    at: failedAt,
    shouldTransition: (status) => !isTerminalResearchRun(status),
    patch: () => ({ finishedAt: failedAt, error, sideEffectLedgerStatus: 'uncertain' }),
  });
}
