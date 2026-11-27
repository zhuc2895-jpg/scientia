import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  cancelRunManifest,
  checkpointRunManifest,
  failRunManifest,
  readRunManifest,
  recoverRunManifest,
} from '../run-recovery.js';
import { createRunManifestRef } from '../run-manifest-ref.js';

function manifestRef(workspace, overrides = {}) {
  return createRunManifestRef({
    workspace,
    conversationId: 'conversation-1',
    runId: 'run-1',
    ...overrides,
  });
}

test('run recovery reads the manifest for the matching conversation and run', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  const manifest = {
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'running',
    startedAt: '2026-11-17T00:00:00.000Z',
  };
  writeFileSync(path.join(runDirectory, 'manifest.json'), JSON.stringify(manifest), 'utf8');

  const recovered = await readRunManifest(manifestRef(workspace));

  assert.deepEqual(recovered.manifest, manifest);
  assert.equal(recovered.manifestPath, '.science/runs/conversation-1/run-1/manifest.json');
});

test('restart recovery marks an unfinished manifest interrupted without changing terminal runs', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  const manifestPath = path.join(runDirectory, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'running',
    startedAt: '2026-11-17T00:00:00.000Z',
  }), 'utf8');

  const recovered = await recoverRunManifest(manifestRef(workspace), {
    recoveredAt: '2026-11-17T01:00:00.000Z',
  });

  assert.equal(recovered.manifest.status, 'interrupted');
  assert.equal(recovered.manifest.interruptedAt, '2026-11-17T01:00:00.000Z');
  assert.deepEqual(recovered.manifest.budgetUse, { maxTokens: null, tokens: null, usageStatus: 'unknown' });
  assert.equal(recovered.manifest.sideEffectLedgerStatus, 'uncertain');
  const persisted = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(persisted.status, 'interrupted');

  const second = await recoverRunManifest(manifestRef(workspace), {
    recoveredAt: '2026-11-17T01:05:00.000Z',
  });
  assert.equal(second.manifest.status, 'interrupted');
  assert.equal(second.manifest.interruptedAt, '2026-11-17T01:00:00.000Z');
});

test('cancelling an interrupted run records a cancelled manifest', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  writeFileSync(path.join(runDirectory, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'interrupted',
    startedAt: '2026-11-17T00:00:00.000Z',
    budget: { maxTokens: 49152 },
  }), 'utf8');

  const result = await cancelRunManifest(manifestRef(workspace), {
    cancelledAt: '2026-11-17T01:10:00.000Z',
    reason: 'User cancelled the interrupted run.',
  });

  assert.equal(result.manifest.status, 'cancelled');
  assert.equal(result.manifest.finishedAt, '2026-11-17T01:10:00.000Z');
  assert.equal(result.manifest.resolution, 'cancelled');
  assert.deepEqual(result.manifest.budgetUse, { maxTokens: 49152, tokens: null, usageStatus: 'unknown' });
  assert.equal(result.manifest.sideEffectLedgerStatus, 'uncertain');
});

test('a timed-out run gets a terminal failed manifest with budget use', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  writeFileSync(path.join(runDirectory, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'running',
    startedAt: '2026-11-17T00:00:00.000Z',
    budget: { maxTokens: 49152 },
  }), 'utf8');

  const result = await failRunManifest(manifestRef(workspace), {
    failedAt: '2026-11-17T01:15:00.000Z',
    error: 'Run timed out.',
  });

  assert.equal(result.manifest.status, 'failed');
  assert.equal(result.manifest.finishedAt, '2026-11-17T01:15:00.000Z');
  assert.equal(result.manifest.error, 'Run timed out.');
  assert.deepEqual(result.manifest.budgetUse, { maxTokens: 49152, tokens: null, usageStatus: 'unknown' });
  assert.equal(result.manifest.sideEffectLedgerStatus, 'uncertain');
});

test('a user-requested checkpoint is persisted without terminating the run', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  writeFileSync(path.join(runDirectory, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'running',
    startedAt: '2026-11-17T00:00:00.000Z',
    budget: { maxTokens: 49152 },
  }), 'utf8');

  const result = await checkpointRunManifest(manifestRef(workspace), {
    checkpoint: {
      id: 'checkpoint-1',
      type: 'user-requested',
      trigger: 'The user requested a durable Research Run Checkpoint.',
      risk: 'Continuing may repeat work that is not yet complete.',
      options: ['Continue Research Run', 'Cancel Research Run'],
      recommendation: 'Continue from the last recorded step.',
      estimatedTimeCost: 'One continuation turn.',
      requestedAt: '2026-11-17T01:20:00.000Z',
    },
    checkpointedAt: '2026-11-17T01:20:00.000Z',
  });

  assert.equal(result.manifest.status, 'waiting-checkpoint');
  assert.equal(result.manifest.checkpoint.id, 'checkpoint-1');
  assert.equal(result.manifest.checkpointedAt, '2026-11-17T01:20:00.000Z');
  assert.equal(result.manifest.finishedAt, undefined);
  assert.deepEqual(result.manifest.budgetUse, { maxTokens: 49152, tokens: null, usageStatus: 'unknown' });
  assert.equal(result.manifest.sideEffectLedgerStatus, 'uncertain');
  await assert.rejects(
    () => checkpointRunManifest(manifestRef(workspace), {
      checkpoint: { id: 'incomplete', type: 'user-requested' },
    }),
    /trigger/,
  );
});

test('restart recovery preserves a waiting Checkpoint instead of interrupting it', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  writeFileSync(path.join(runDirectory, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'waiting-checkpoint',
    checkpoint: { id: 'checkpoint-1', type: 'user-requested' },
    checkpointedAt: '2026-11-17T01:20:00.000Z',
  }), 'utf8');

  const recovered = await recoverRunManifest(manifestRef(workspace), {
    recoveredAt: '2026-11-17T02:00:00.000Z',
  });

  assert.equal(recovered.manifest.status, 'waiting-checkpoint');
  assert.equal(recovered.manifest.checkpoint.id, 'checkpoint-1');
  assert.equal(recovered.manifest.interruptedAt, undefined);
});

test('cancelling a waiting Checkpoint records the user decision in the manifest', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  writeFileSync(path.join(runDirectory, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'waiting-checkpoint',
    checkpoint: {
      id: 'checkpoint-cancel',
      type: 'user-requested',
      trigger: 'The user requested a durable Research Run Checkpoint.',
      risk: 'Continuing may repeat work that is not yet complete.',
      options: ['Continue Research Run', 'Cancel Research Run'],
      recommendation: 'Continue from the last recorded step.',
      estimatedTimeCost: 'One continuation turn.',
      requestedAt: '2026-11-17T01:20:00.000Z',
    },
  }), 'utf8');

  const cancelled = await cancelRunManifest(manifestRef(workspace), {
    cancelledAt: '2026-11-17T02:00:00.000Z',
    rationale: 'The current direction is no longer useful.',
  });

  assert.equal(cancelled.manifest.status, 'cancelled');
  assert.equal(cancelled.manifest.checkpoint.decision, 'cancelled');
  assert.equal(cancelled.manifest.checkpoint.rationale, 'The current direction is no longer useful.');
});
