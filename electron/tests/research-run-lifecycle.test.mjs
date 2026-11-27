import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createResearchRunLifecycle } from '../research-run-lifecycle.js';
import { openProductRepository } from '../product-repository.js';
import { checkpointRunManifest, readRunManifest, writeRunManifest } from '../run-recovery.js';
import { createRunManifestRef } from '../run-manifest-ref.js';

test('the Research Run lifecycle service owns run creation and terminal updates', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-lifecycle-'));
  const repository = openProductRepository({ databasePath: path.join(directory, 'product.sqlite3') });
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  repository.bindPendingBootstrapResearchProject({ workspacePath: 'C:/Research/Lifecycle' });
  repository.createConversation({
    id: 'conversation-1',
    title: 'Lifecycle service',
    messages: [],
    activities: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  });
  const lifecycle = createResearchRunLifecycle({
    getRepository: () => repository,
    getRuntime: () => null,
    getWorkspace: () => repository.getActiveResearchWorkspacePath(),
  });

  await lifecycle.createRun({ runId: 'run-1', conversationId: 'conversation-1' });
  assert.equal(repository.getResearchRun('run-1').status, 'queued');
  lifecycle.markRunning('run-1');
  assert.equal(repository.getResearchRun('run-1').status, 'running');
  lifecycle.markFailed('run-1', new Error('Could not start.'));
  assert.equal(repository.getResearchRun('run-1').status, 'failed');
  assert.equal(repository.getResearchRun('run-1').error, 'Could not start.');
});

test('continuing from a Checkpoint records the decision in the prior Run Manifest', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-continuation-'));
  const workspace = path.join(directory, 'workspace');
  mkdirSync(workspace);
  mkdirSync(path.join(workspace, '.science', 'runs', 'conversation-continuation', 'run-checkpoint'), { recursive: true });
  const repository = openProductRepository({ databasePath: path.join(directory, 'product.sqlite3') });
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  repository.bindPendingBootstrapResearchProject({ workspacePath: workspace });
  repository.createConversation({
    id: 'conversation-continuation',
    title: 'Checkpoint continuation',
    messages: [],
    activities: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  });
  repository.createResearchRun({ runId: 'run-checkpoint', conversationId: 'conversation-continuation' });
  repository.transitionResearchRun({ runId: 'run-checkpoint', status: 'running' });
  const checkpoint = {
    id: 'checkpoint-1',
    type: 'user-requested',
    trigger: 'The user requested a durable Research Run Checkpoint.',
    risk: 'Continuing may repeat incomplete work.',
    options: ['Continue Research Run', 'Cancel Research Run'],
    recommendation: 'Continue from the last recorded step.',
    estimatedTimeCost: 'One continuation turn.',
    requestedAt: '2026-11-28T00:01:00.000Z',
  };
  const ref = createRunManifestRef({ workspace, conversationId: 'conversation-continuation', runId: 'run-checkpoint' });
  await writeRunManifest(ref, {
    runId: 'run-checkpoint',
    conversationId: 'conversation-continuation',
    status: 'running',
    startedAt: '2026-11-28T00:00:00.000Z',
  });
  repository.transitionResearchRun({ runId: 'run-checkpoint', status: 'waiting-checkpoint', checkpoint });
  await checkpointRunManifest(ref, { checkpoint });

  const lifecycle = createResearchRunLifecycle({
    getRepository: () => repository,
    getRuntime: () => null,
    getWorkspace: () => workspace,
  });
  await lifecycle.createRun({
    runId: 'run-after-checkpoint',
    conversationId: 'conversation-continuation',
    continuationOfRunId: 'run-checkpoint',
    checkpointDecision: { decision: 'continued', rationale: 'The partial result is reliable enough.' },
    createdAt: '2026-11-28T00:02:00.000Z',
  });

  const priorManifest = (await readRunManifest(ref)).manifest;
  assert.equal(priorManifest.checkpoint.decision, 'continued');
  assert.equal(priorManifest.checkpoint.rationale, 'The partial result is reliable enough.');
  assert.equal(priorManifest.resolution, 'continued');
  assert.equal(priorManifest.continuedByRunId, 'run-after-checkpoint');
});
