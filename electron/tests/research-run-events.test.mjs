import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { applyRuntimeLifecycleEvent } from '../../app/conversation-state.js';
import { openProductRepository } from '../product-repository.js';
import { persistResearchRunRuntimeEvent } from '../research-run-events.js';

const completeCheckpoint = {
  id: 'checkpoint-1',
  type: 'user-requested',
  trigger: 'The user requested a durable Research Run Checkpoint.',
  risk: 'Continuing may repeat work that is not yet complete.',
  options: ['Continue Research Run', 'Cancel Research Run'],
  recommendation: 'Continue from the last recorded step.',
  estimatedTimeCost: 'One continuation turn.',
  requestedAt: '2026-11-17T00:02:00.000Z',
};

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
      checkpoint: completeCheckpoint,
    },
    repository,
    workspace: 'C:/Research/Example',
    failManifest: async () => {},
  });
  assert.equal(repository.transitions.at(-1).status, 'waiting-checkpoint');
  assert.deepEqual(repository.transitions.at(-1).checkpoint, completeCheckpoint);

  await persistResearchRunRuntimeEvent({
    event: { type: 'timeout', runId: 'run-1', message: 'timed out' },
    repository,
    workspace: 'C:/Research/Example',
    failManifest: async (ref, payload) => { failedManifest = { ref, payload }; },
  });

  assert.equal(repository.transitions.at(-1).status, 'failed');
  assert.deepEqual(failedManifest, {
    ref: {
      workspace: path.resolve('C:/Research/Example'),
      conversationId: 'conversation-1',
      runId: 'run-1',
    },
    payload: { error: 'timed out' },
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
    checkpoint: { ...completeCheckpoint, id: 'checkpoint-events' },
  };
  await persistResearchRunRuntimeEvent({ event: checkpoint, repository, failManifest: async () => {} });
  conversation = applyRuntimeLifecycleEvent(conversation, checkpoint, { at: '2026-11-17T00:02:00.000Z' });
  assert.equal(repository.getResearchRun('run-events').status, 'waiting-checkpoint');
  assert.equal(conversation.activeRun.status, 'waiting-checkpoint');
  assert.equal(conversation.messages[0].status, 'waiting-checkpoint');
  assert.equal(conversation.activeRun.manifestPath, '.science/runs/conversation-events/run-events/manifest.json');
});

test('application shutdown leaves an active Research Run continueable after restart', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-quit-'));
  const repository = openProductRepository({ databasePath: path.join(directory, 'product.sqlite3') });
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  repository.bindPendingBootstrapResearchProject({ workspacePath: 'C:/Research/Quit' });
  let conversation = {
    id: 'conversation-quit',
    title: 'Quit recovery',
    messages: [{ id: 'assistant-quit', role: 'assistant', status: 'running', runId: 'run-quit' }],
    activeRun: { runId: 'run-quit', assistantId: 'assistant-quit', status: 'running' },
    activities: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  };
  repository.createConversation(conversation);
  repository.createResearchRun({ runId: 'run-quit', conversationId: conversation.id, status: 'running' });

  const interrupted = { type: 'interrupted', runId: 'run-quit', message: 'Application shutdown.' };
  await persistResearchRunRuntimeEvent({ event: interrupted, repository, failManifest: async () => {} });
  conversation = applyRuntimeLifecycleEvent(conversation, interrupted, { at: '2026-11-28T00:01:00.000Z' });

  assert.equal(repository.getResearchRun('run-quit').status, 'interrupted');
  assert.equal(conversation.activeRun.status, 'interrupted');
  assert.equal(conversation.messages[0].status, 'needs-review');

  const continued = repository.createResearchRun({
    runId: 'run-after-quit',
    conversationId: conversation.id,
    continuationOfRunId: 'run-quit',
    createdAt: '2026-11-28T00:02:00.000Z',
  });
  assert.equal(continued.status, 'queued');
  assert.equal(repository.getResearchRun('run-quit').resolution, 'continued');
});

test('application shutdown preserves a pending Checkpoint decision state', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-checkpoint-quit-'));
  const repository = openProductRepository({ databasePath: path.join(directory, 'product.sqlite3') });
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  repository.bindPendingBootstrapResearchProject({ workspacePath: 'C:/Research/CheckpointQuit' });
  repository.createConversation({
    id: 'conversation-checkpoint-quit',
    title: 'Checkpoint quit',
    messages: [],
    activities: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  });
  repository.createResearchRun({
    runId: 'run-checkpoint-quit',
    conversationId: 'conversation-checkpoint-quit',
  });
  repository.transitionResearchRun({ runId: 'run-checkpoint-quit', status: 'running' });
  repository.transitionResearchRun({
    runId: 'run-checkpoint-quit',
    status: 'waiting-checkpoint',
    checkpoint: { ...completeCheckpoint, id: 'checkpoint-quit' },
  });

  await persistResearchRunRuntimeEvent({
    event: { type: 'interrupted', runId: 'run-checkpoint-quit', message: 'Application shutdown.' },
    repository,
    failManifest: async () => {},
  });

  assert.equal(repository.getResearchRun('run-checkpoint-quit').status, 'waiting-checkpoint');
});
