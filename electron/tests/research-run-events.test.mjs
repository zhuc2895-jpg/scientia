import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyRuntimeLifecycleEvent } from '../../app/conversation-state.js';
import { openProductRepository } from '../product-repository.js';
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

test('bridge lifecycle events persist and render with one transition contract', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-events-'));
  const repository = openProductRepository({ databasePath: path.join(directory, 'product.sqlite3') });
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  repository.bindPendingBootstrapResearchProject({ workspacePath: 'C:/Research/Events' });
  let conversation = {
    id: 'conversation-events',
    title: 'Lifecycle events',
    messages: [{ id: 'assistant-events', role: 'assistant', status: 'running', runId: 'run-events' }],
    activeRun: { runId: 'run-events', assistantId: 'assistant-events', status: 'queued' },
    activities: [],
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:00:00.000Z',
  };
  repository.createConversation(conversation);
  repository.createResearchRun({ runId: 'run-events', conversationId: conversation.id });

  const ready = { type: 'ready', runId: 'run-events', research: { manifestPath: '.science/runs/conversation-events/run-events/manifest.json' } };
  await persistResearchRunRuntimeEvent({ event: ready, repository, failManifest: async () => {} });
  conversation = applyRuntimeLifecycleEvent(conversation, ready, { at: '2026-11-17T00:01:00.000Z' });
  assert.equal(repository.getResearchRun('run-events').status, 'running');
  assert.equal(conversation.activeRun.status, 'running');

  const checkpoint = {
    type: 'checkpoint',
    runId: 'run-events',
    checkpoint: { id: 'checkpoint-events', type: 'user-requested' },
  };
  await persistResearchRunRuntimeEvent({ event: checkpoint, repository, failManifest: async () => {} });
  conversation = applyRuntimeLifecycleEvent(conversation, checkpoint, { at: '2026-11-17T00:02:00.000Z' });
  assert.equal(repository.getResearchRun('run-events').status, 'waiting-checkpoint');
  assert.equal(conversation.activeRun.status, 'waiting-checkpoint');
  assert.equal(conversation.messages[0].status, 'waiting-checkpoint');
  assert.equal(conversation.activeRun.manifestPath, '.science/runs/conversation-events/run-events/manifest.json');
});
