import { runtimeEventTransition } from '../app/research-run.js';
import { createRunManifestRef } from './run-manifest-ref.js';

export async function persistResearchRunRuntimeEvent({
  event,
  repository,
  workspace,
  failManifest,
}) {
  const transition = runtimeEventTransition(event);
  if (!transition) return false;
  const current = repository.getResearchRun(event.runId);
  if (!current) return false;
  if (event.type === 'interrupted' && current.status === 'waiting-checkpoint') return false;

  repository.transitionResearchRun({
    runId: event.runId,
    status: transition.status || current.status,
    ...transition.patch,
  });

  if (event.type === 'timeout' && workspace) {
    await failManifest(
      createRunManifestRef({ workspace, conversationId: current.conversationId, runId: event.runId }),
      { error: event.message || 'Research Run timed out.' },
    );
  }
  return true;
}
