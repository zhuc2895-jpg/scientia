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
    checkpoint: { type: 'external-transmission' },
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

test('repository restart recovery marks unfinished runs interrupted rather than failed', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'queued-run' });
  repository.recoverUnfinishedResearchRuns({ recoveredAt: '2026-11-17T00:30:00.000Z' });
  createRun(repository, { runId: 'running-run' });
  repository.transitionResearchRun({ runId: 'running-run', status: 'running', at: '2026-11-17T00:01:00.000Z' });
  repository.recoverUnfinishedResearchRuns({ recoveredAt: '2026-11-17T00:40:00.000Z' });
  createRun(repository, { runId: 'checkpoint-run' });
  repository.transitionResearchRun({ runId: 'checkpoint-run', status: 'running', at: '2026-11-17T00:01:00.000Z' });
  repository.transitionResearchRun({ runId: 'checkpoint-run', status: 'waiting-checkpoint', at: '2026-11-17T00:02:00.000Z' });

  const recovered = repository.recoverUnfinishedResearchRuns({ recoveredAt: '2026-11-17T01:00:00.000Z' });

  assert.deepEqual(recovered.map((run) => run.status), ['interrupted']);
  assert.equal(repository.listResearchRuns().every((run) => run.status === 'interrupted'), true);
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

test('continuing or cancelling an interrupted run records its resolution', (t) => {
  const { directory, databasePath } = temporaryDatabase();
  const repository = openRepository(databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });

  createRun(repository, { runId: 'continued-run' });
  repository.recoverUnfinishedResearchRuns({ recoveredAt: '2026-11-17T01:00:00.000Z' });

  const continued = createRun(repository, {
    runId: 'next-run',
    continuationOfRunId: 'continued-run',
    createdAt: '2026-11-17T01:01:00.000Z',
  });
  repository.recoverUnfinishedResearchRuns({ recoveredAt: '2026-11-17T01:02:00.000Z' });
  const cancelled = repository.resolveInterruptedResearchRun({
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
  const waitingTerminated = repository.resolveInterruptedResearchRun({
    runId: 'waiting-run',
    resolution: 'cancelled',
    resolvedAt: '2026-11-17T01:05:00.000Z',
  });
  assert.equal(waitingTerminated.status, 'cancelled');
});
