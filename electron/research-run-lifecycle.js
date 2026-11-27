import { isUnfinishedResearchRun } from '../app/research-run.js';
import { resolveResearchRunCheckpoint } from '../app/research-run-checkpoint.js';
import { persistResearchRunRuntimeEvent } from './research-run-events.js';
import { createRunManifestRef } from './run-manifest-ref.js';
import {
  cancelRunManifest,
  checkpointRunManifest,
  failRunManifest,
  readRunManifest,
  recoverRunManifest,
  writeRunManifest,
} from './run-recovery.js';

export function createResearchRunLifecycle({
  getRepository,
  getRuntime,
  getWorkspace,
}) {
  function repository() {
    const current = getRepository();
    if (!current) throw new Error('Research Project repository is not ready.');
    return current;
  }

  function runtime() {
    return getRuntime();
  }

  function manifestRef(run, workspace = getWorkspace()) {
    return createRunManifestRef({
      workspace,
      conversationId: run.conversationId,
      runId: run.runId,
    });
  }

  async function createRun(value) {
    const prior = value?.continuationOfRunId
      ? repository().getResearchRun(value.continuationOfRunId)
      : null;
    const created = repository().createResearchRun(value);
    if (prior?.checkpoint && value.checkpointDecision && getWorkspace()) {
      try {
        const ref = manifestRef(prior);
        const current = await readRunManifest(ref);
        await writeRunManifest(ref, {
          ...current.manifest,
          checkpoint: resolveResearchRunCheckpoint(prior.checkpoint, {
            decision: value.checkpointDecision.decision || 'continued',
            rationale: value.checkpointDecision.rationale,
            decidedAt: created.createdAt,
          }),
          resolution: 'continued',
          continuedByRunId: created.runId,
          updatedAt: created.createdAt,
        });
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          console.error('[science-agent] Run Manifest continuation update failed:', error);
        }
      }
    }
    return created;
  }

  function markRunning(runId) {
    if (repository().getResearchRun(runId)?.status === 'queued') {
      repository().transitionResearchRun({ runId, status: 'running' });
    }
  }

  function markFailed(runId, error) {
    try {
      repository().transitionResearchRun({
        runId,
        status: 'failed',
        error: error?.message || 'Unable to start the Research Run.',
      });
    } catch {
      // Preserve the original startup error.
    }
  }

  async function cancelRun(runId) {
    const manager = runtime();
    if (!manager) return { cancelled: false };
    const result = await manager.cancel(runId);
    const run = repository().getResearchRun(runId);
    if (run) {
      const workspace = getWorkspace();
      if (workspace) {
        await cancelRunManifest(manifestRef(run, workspace), {
          reason: 'Research Run cancelled by the user.',
        }).catch((error) => {
          if (error?.code !== 'ENOENT') console.error('[science-agent] Run Manifest cancellation failed:', error);
        });
      }
      if (isUnfinishedResearchRun(run.status)) {
        repository().transitionResearchRun({ runId, status: 'cancelled', error: 'Cancelled by the user.' });
      }
    }
    return result;
  }

  async function checkpointRun(payload) {
    const manager = runtime();
    if (!manager) return { checkpointed: false };
    const runId = payload?.runId;
    const result = await manager.checkpoint(payload);
    if (!result.checkpointed) return result;
    const run = repository().getResearchRun(runId);
    const workspace = getWorkspace();
    if (run && workspace) {
      await checkpointRunManifest(manifestRef(run, workspace), { checkpoint: payload.checkpoint });
    }
    return result;
  }

  function persistRuntimeEvent(event) {
    if (!getRepository() || !event?.runId) return;
    void persistResearchRunRuntimeEvent({
      event,
      repository: repository(),
      workspace: getWorkspace(),
      failManifest: failRunManifest,
    }).catch((error) => console.error('[science-agent] Research Run persistence failed:', error));
  }

  async function recoverRun(payload) {
    const recovered = await recoverRunManifest(createRunManifestRef(payload));
    const existing = repository().getResearchRun(payload.runId);
    if (existing) {
      repository().transitionResearchRun({
        runId: payload.runId,
        status: recovered.manifest.status,
        manifestPath: recovered.manifestPath,
        usage: recovered.manifest.usage || null,
        error: recovered.manifest.error || null,
      });
    }
    return recovered;
  }

  async function cancelPendingRun(payload) {
    const existing = repository().getResearchRun(payload.runId);
    let cancelled;
    try {
      cancelled = await cancelRunManifest(createRunManifestRef(payload), {
        reason: 'User cancelled the pending Research Run.',
        rationale: payload.rationale,
      });
    } catch (error) {
      if (error?.code !== 'ENOENT' || !existing) throw error;
      cancelled = {
        manifest: { runId: payload.runId, status: 'cancelled', resolution: 'cancelled' },
        manifestPath: null,
        missingManifest: true,
      };
    }
    if (isUnfinishedResearchRun(existing?.status) || existing?.status === 'waiting-checkpoint') {
      repository().resolvePendingResearchRun({
        runId: payload.runId,
        resolution: 'cancelled',
        rationale: payload.rationale,
      });
    }
    return cancelled;
  }

  async function resolveCheckpoint(payload) {
    const manager = runtime();
    if (!manager) return { forwarded: false };
    return manager.resolveCheckpoint(payload);
  }

  return {
    createRun,
    markRunning,
    markFailed,
    cancelRun,
    checkpointRun,
    persistRuntimeEvent,
    recoverRun,
    cancelPendingRun,
    resolveCheckpoint,
  };
}
