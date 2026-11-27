import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openProductRepository } from '../product-repository.js';

function temporaryDatabase() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'scientia-runs-'));
  return { directory, databasePath: path.join(directory, 'product.sqlite3') };
}

function openRepository(databasePath) {
  const repository = openProductRepository({ databasePath });
  repository.bindPendingBootstrapResearchProject({ workspacePath: 'C:/Research/Test Project' });
  if (!repository.loadState().conversations.some((item) => item.id === 'conversation-1')) {
    repository.createConversation({
      id: 'conversation-1',
      title: 'Persistent run lifecycle',
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-17T00:00:00.000Z',
      messages: [],
      activities: [],
    });
  }
  return repository;
}

function createRun(repository, overrides = {}) {
  return repository.createResearchRun({
    runId: 'run-1',
    conversationId: 'conversation-1',
    manifestPath: '.science/runs/conversation-1/run-1/manifest.json',
    auditMetadata: {
      modelRouting: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      promptVersion: 'sha256:abc123',
      budget: { maxTokens: 49152 },
      projectContext: { projectId: 'scientia-default-project', stageKey: 'evidence' },
    },
    createdAt: '2026-11-17T00:00:00.000Z',
    ...overrides,
  });
}

test('research run lifecycle and manifest metadata survive repository restart', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  let repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository);
  repository.transitionResearchRun({
    runId: 'run-1',
    status: 'running',
    at: '2026-11-17T00:01:00.000Z',
  });
  repository.transitionResearchRun({
    runId: 'run-1',
    status: 'waiting-checkpoint',
    at: '2026-11-17T00:02:00.000Z',
    checkpoint: {
      id: 'checkpoint-external-transmission',
      type: 'external-transmission',
      trigger: 'The Research Run requests an external transmission.',
      risk: 'Project content may leave the local workspace.',
      options: ['Allow once', 'Reject'],
      recommendation: 'Allow only when the policy permits this transmission.',
      estimatedTimeCost: 'One external request.',
      requestedAt: '2026-11-17T00:02:00.000Z',
    },
  });
  repository.transitionResearchRun({
    runId: 'run-1',
    status: 'running',
    at: '2026-11-17T00:03:00.000Z',
  });
  repository.transitionResearchRun({
    runId: 'run-1',
    status: 'completed',
    at: '2026-11-17T00:04:00.000Z',
    usage: { totalTokens: 900 },
  });
  repository.close();

  repository = openRepository(databasePath);
  const [run] = repository.listResearchRuns({ conversationId: 'conversation-1' });
  assert.equal(run.status, 'completed');
  assert.equal(run.startedAt, '2026-11-17T00:01:00.000Z');
  assert.equal(run.finishedAt, '2026-11-17T00:04:00.000Z');
  assert.equal(run.manifestPath, '.science/runs/conversation-1/run-1/manifest.json');
  assert.equal(run.modelRouting.model, 'deepseek-v4-flash');
  assert.equal(run.promptVersion, 'sha256:abc123');
  assert.equal(run.budget.maxTokens, 49152);
  assert.deepEqual(run.usage, { totalTokens: 900 });
  assert.equal(run.projectContext.stageKey, 'evidence');
});

test('repository restart recovery interrupts executing runs but preserves Checkpoint waits', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'queued-run' });
  repository.recoverResearchRunsAfterRestart({ recoveredAt: '2026-11-17T00:30:00.000Z' });
  repository.resolvePendingResearchRun({
    runId: 'queued-run',
    resolution: 'cancelled',
    resolvedAt: '2026-11-17T00:31:00.000Z',
  });
  createRun(repository, { runId: 'running-run' });
  repository.transitionResearchRun({ runId: 'running-run', status: 'running', at: '2026-11-17T00:01:00.000Z' });
  repository.recoverResearchRunsAfterRestart({ recoveredAt: '2026-11-17T00:40:00.000Z' });
  repository.resolvePendingResearchRun({
    runId: 'running-run',
    resolution: 'cancelled',
    resolvedAt: '2026-11-17T00:41:00.000Z',
  });
  createRun(repository, { runId: 'checkpoint-run' });
  repository.transitionResearchRun({ runId: 'checkpoint-run', status: 'running', at: '2026-11-17T00:01:00.000Z' });
  repository.transitionResearchRun({ runId: 'checkpoint-run', status: 'waiting-checkpoint', at: '2026-11-17T00:02:00.000Z' });

  const recovered = repository.recoverResearchRunsAfterRestart({ recoveredAt: '2026-11-17T01:00:00.000Z' });

  assert.deepEqual(recovered, []);
  const checkpoint = repository.getResearchRun('checkpoint-run');
  assert.equal(checkpoint.status, 'waiting-checkpoint');
  assert.equal(repository.getResearchRun('queued-run').status, 'cancelled');
  assert.equal(repository.getResearchRun('running-run').status, 'cancelled');
});

test('a Project cannot start a second unfinished Research Run', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'first-run' });
  assert.throws(
    () => createRun(repository, { runId: 'second-run' }),
    /已有未完成的 Research Run/,
  );
});

test('an interrupted Research Run still blocks unrelated runs in the Project', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'interrupted-run' });
  repository.transitionResearchRun({ runId: 'interrupted-run', status: 'running' });
  repository.transitionResearchRun({ runId: 'interrupted-run', status: 'interrupted' });
  repository.createConversation({
    id: 'conversation-2',
    title: 'Another Conversation',
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:00:00.000Z',
    messages: [],
    activities: [],
  });

  assert.throws(
    () => createRun(repository, { runId: 'second-run', conversationId: 'conversation-2' }),
    /已有未完成的 Research Run/,
  );
});

test('continuing or cancelling an interrupted run records its resolution', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'continued-run' });
  repository.recoverResearchRunsAfterRestart({ recoveredAt: '2026-11-17T01:00:00.000Z' });

  const continued = createRun(repository, {
    runId: 'next-run',
    continuationOfRunId: 'continued-run',
    createdAt: '2026-11-17T01:01:00.000Z',
  });
  repository.recoverResearchRunsAfterRestart({ recoveredAt: '2026-11-17T01:02:00.000Z' });
  const cancelled = repository.resolvePendingResearchRun({
    runId: 'next-run',
    resolution: 'cancelled',
    resolvedAt: '2026-11-17T01:02:00.000Z',
  });
  const prior = repository.listResearchRuns().find((run) => run.runId === 'continued-run');

  assert.equal(continued.continuationOfRunId, 'continued-run');
  assert.equal(prior.status, 'interrupted');
  assert.equal(prior.resolution, 'continued');
  assert.equal(prior.continuedByRunId, 'next-run');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.resolution, 'cancelled');

  createRun(repository, { runId: 'waiting-run' });
  repository.transitionResearchRun({ runId: 'waiting-run', status: 'running', at: '2026-11-17T01:03:00.000Z' });
  repository.transitionResearchRun({ runId: 'waiting-run', status: 'waiting-checkpoint', at: '2026-11-17T01:04:00.000Z' });
  const waitingTerminated = repository.resolvePendingResearchRun({
    runId: 'waiting-run',
    resolution: 'cancelled',
    resolvedAt: '2026-11-17T01:05:00.000Z',
  });
  assert.equal(waitingTerminated.status, 'cancelled');
});

test('a waiting Checkpoint can be continued with a recorded decision', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'checkpoint-run' });
  repository.transitionResearchRun({ runId: 'checkpoint-run', status: 'running' });
  repository.transitionResearchRun({
    runId: 'checkpoint-run',
    status: 'waiting-checkpoint',
    checkpoint: {
      id: 'checkpoint-1',
      type: 'user-requested',
      trigger: 'The user requested a durable Research Run Checkpoint.',
      risk: 'Continuing may repeat work that is not yet complete.',
      options: ['Continue Research Run', 'Cancel Research Run'],
      recommendation: 'Continue from the last recorded step.',
      estimatedTimeCost: 'One continuation turn.',
      requestedAt: '2026-11-17T01:00:00.000Z',
    },
  });

  const continued = createRun(repository, {
    runId: 'after-checkpoint',
    continuationOfRunId: 'checkpoint-run',
    checkpointDecision: {
      decision: 'continued',
      rationale: 'The partial analysis is reliable enough to continue.',
    },
    createdAt: '2026-11-17T02:00:00.000Z',
  });
  const prior = repository.getResearchRun('checkpoint-run');

  assert.equal(continued.continuationOfRunId, 'checkpoint-run');
  assert.equal(prior.status, 'waiting-checkpoint');
  assert.equal(prior.resolution, 'continued');
  assert.equal(prior.continuedByRunId, 'after-checkpoint');
  assert.equal(prior.checkpoint.decision, 'continued');
  assert.equal(prior.checkpoint.rationale, 'The partial analysis is reliable enough to continue.');
});

test('cancelling a waiting Checkpoint records its decision and rationale', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'cancel-checkpoint-run' });
  repository.transitionResearchRun({ runId: 'cancel-checkpoint-run', status: 'running' });
  repository.transitionResearchRun({
    runId: 'cancel-checkpoint-run',
    status: 'waiting-checkpoint',
    checkpoint: {
      id: 'checkpoint-cancel',
      type: 'user-requested',
      trigger: 'The user requested a durable Research Run Checkpoint.',
      risk: 'Continuing may repeat work that is not yet complete.',
      options: ['Continue Research Run', 'Cancel Research Run'],
      recommendation: 'Continue from the last recorded step.',
      estimatedTimeCost: 'One continuation turn.',
      requestedAt: '2026-11-17T01:00:00.000Z',
    },
  });

  const cancelled = repository.resolvePendingResearchRun({
    runId: 'cancel-checkpoint-run',
    resolution: 'cancelled',
    rationale: 'The current direction is no longer useful.',
    resolvedAt: '2026-11-17T02:00:00.000Z',
  });

  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.checkpoint.decision, 'cancelled');
  assert.equal(cancelled.checkpoint.rationale, 'The current direction is no longer useful.');
});
