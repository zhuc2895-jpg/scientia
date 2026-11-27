import fs from 'node:fs/promises';

import { isTerminalResearchRun, requiresRestartRecovery } from '../app/research-run.js';
import {
  createResearchRunCheckpoint,
  resolveResearchRunCheckpoint,
} from '../app/research-run-checkpoint.js';
import {
  createRunManifestRef,
  runManifestAbsolutePath,
  runManifestRelativePath,
} from './run-manifest-ref.js';

function budgetUseOrUnknown(manifest) {
  return manifest.budgetUse || {
    maxTokens: typeof manifest.budget?.maxTokens === 'number' ? manifest.budget.maxTokens : null,
    tokens: null,
    usageStatus: 'unknown',
  };
}

export async function readRunManifest(ref) {
  const current = createRunManifestRef(ref);
  const relativePath = runManifestRelativePath(current);
  const manifestPath = runManifestAbsolutePath(current);
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.runId !== current.runId || manifest.conversationId !== current.conversationId) {
    throw new Error('Run Manifest 与当前会话或运行不匹配。');
  }
  return { manifest, manifestPath: relativePath };
}

export async function writeRunManifest(ref, manifest) {
  const current = createRunManifestRef(ref);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Run Manifest 无效。');
  if (manifest.runId !== current.runId || manifest.conversationId !== current.conversationId) {
    throw new Error('Run Manifest 与当前会话或运行不匹配。');
  }
  const relativePath = runManifestRelativePath(current);
  const manifestPath = runManifestAbsolutePath(current);
  const temporaryPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporaryPath, JSON.stringify(manifest, null, 2), 'utf8');
  try {
    await fs.rename(temporaryPath, manifestPath);
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
  }
  return { manifest, manifestPath: relativePath };
}

async function transitionRunManifest(ref, {
  status,
  at,
  shouldTransition = () => true,
  patch = () => ({}),
}) {
  const current = await readRunManifest(ref);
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
  return writeRunManifest(ref, manifest);
}

export async function recoverRunManifest(ref, {
  recoveredAt = new Date().toISOString(),
}) {
  return transitionRunManifest(ref, {
    status: 'interrupted',
    at: recoveredAt,
    shouldTransition: requiresRestartRecovery,
    patch: () => ({
      interruptedAt: recoveredAt,
      recoveryReason: 'application-restart',
      sideEffectLedgerStatus: 'uncertain',
    }),
  });
}

export async function cancelRunManifest(ref, {
  cancelledAt = new Date().toISOString(),
  reason = 'User cancelled the interrupted Research Run.',
  rationale = reason,
}) {
  return transitionRunManifest(ref, {
    status: 'cancelled',
    at: cancelledAt,
    shouldTransition: (status) => !isTerminalResearchRun(status),
    patch: (manifest) => ({
      checkpoint: manifest.checkpoint
        ? resolveResearchRunCheckpoint(manifest.checkpoint, {
            decision: 'cancelled',
            rationale,
            decidedAt: cancelledAt,
          })
        : manifest.checkpoint,
      finishedAt: cancelledAt,
      resolution: 'cancelled',
      error: manifest.error || reason,
      sideEffectLedgerStatus: 'uncertain',
    }),
  });
}

export async function checkpointRunManifest(ref, {
  checkpoint,
  checkpointedAt = new Date().toISOString(),
}) {
  const normalizedCheckpoint = createResearchRunCheckpoint(checkpoint);
  return transitionRunManifest(ref, {
    status: 'waiting-checkpoint',
    at: checkpointedAt,
    shouldTransition: (status) => !isTerminalResearchRun(status),
    patch: () => ({ checkpoint: normalizedCheckpoint, checkpointedAt, sideEffectLedgerStatus: 'uncertain' }),
  });
}

export async function failRunManifest(ref, {
  failedAt = new Date().toISOString(),
  error = 'Research Run failed before finalization.',
}) {
  return transitionRunManifest(ref, {
    status: 'failed',
    at: failedAt,
    shouldTransition: (status) => !isTerminalResearchRun(status),
    patch: () => ({ finishedAt: failedAt, error, sideEffectLedgerStatus: 'uncertain' }),
  });
}
