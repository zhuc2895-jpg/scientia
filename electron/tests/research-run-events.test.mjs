import assert from 'node:assert/strict';
import test from 'node:test';

import { persistResearchRunRuntimeEvent } from '../research-run-events.js';

function fakeRepository() {
  const runs = new Map([
    ['run-1', {
      runId: 'run-1',
      conversationId: 'conversation-1',
      status: 'queued',
    }],
  ]);
  const transitions = [];
  return {
    transitions,
    getResearchRun(runId) {
      return runs.get(runId) || null;
    },
    transitionResearchRun(transition) {
      transitions.push(transition);
      runs.set(transition.runId, { ...runs.get(transition.runId), ...transition });
    },
  };
}

test('runtime events persist lifecycle and audit metadata through one seam', async () => {
  const repository = fakeRepository();
  let failedManifest = null;

  await persistResearchRunRuntimeEvent({
    event: {
      type: 'ready',
      runId: 'run-1',
      research: {
        manifestPath: '.science/runs/conversation-1/run-1/manifest.json',
        modelRouting: { provider: 'local', model: 'model-a' },
        promptVersion: 'sha256:prompt',
        budget: { maxTokens: 1000 },
      },
    },
    repository,
    workspace: 'C:/Research/Example',
    failManifest: async () => {},
  });

  assert.deepEqual(repository.transitions[0], {
    runId: 'run-1',
    status: 'running',
    manifestPath: '.science/runs/conversation-1/run-1/manifest.json',
    auditMetadata: {
      modelRouting: { provider: 'local', model: 'model-a' },
      promptVersion: 'sha256:prompt',
      budget: { maxTokens: 1000 },
    },
  });

  await persistResearchRunRuntimeEvent({
    event: {
      type: 'checkpoint',
      runId: 'run-1',
      checkpoint: { id: 'checkpoint-1', type: 'user-requested' },
    },
    repository,
    workspace: 'C:/Research/Example',
    failManifest: async () => {},
  });
  assert.equal(repository.transitions.at(-1).status, 'waiting-checkpoint');
  assert.deepEqual(repository.transitions.at(-1).checkpoint, {
    id: 'checkpoint-1',
    type: 'user-requested',
  });

  await persistResearchRunRuntimeEvent({
    event: { type: 'timeout', runId: 'run-1', message: 'timed out' },
    repository,
    workspace: 'C:/Research/Example',
    failManifest: async (payload) => { failedManifest = payload; },
  });

  assert.equal(repository.transitions.at(-1).status, 'failed');
  assert.deepEqual(failedManifest, {
    workspace: 'C:/Research/Example',
    conversationId: 'conversation-1',
    runId: 'run-1',
    error: 'timed out',
  });
});
