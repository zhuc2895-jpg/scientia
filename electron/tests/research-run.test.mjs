import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createResearchRunRecord,
  createRunAuditMetadata,
  isRunAwaitingResolution,
  isTerminalResearchRun,
  isUnfinishedResearchRun,
  recoverInterruptedResearchRun,
  resolveModelRouting,
  requiresModelApiKey,
  runtimeEventTransition,
  transitionResearchRun,
} from '../../app/research-run.js';

function runRecord(overrides = {}) {
  return createResearchRunRecord({
    runId: 'run-1',
    conversationId: 'conversation-1',
    projectId: 'project-1',
    createdAt: '2026-11-17T00:00:00.000Z',
    ...overrides,
  });
}

test('research runs move through queued, running, waiting-checkpoint, and completed states', () => {
  let run = runRecord();
  assert.equal(run.status, 'queued');
  assert.equal(isUnfinishedResearchRun(run.status), true);

  run = transitionResearchRun(run, 'running', { at: '2026-11-17T00:01:00.000Z' });
  run = transitionResearchRun(run, 'waiting-checkpoint', { at: '2026-11-17T00:02:00.000Z' });
  run = transitionResearchRun(run, 'running', { at: '2026-11-17T00:03:00.000Z' });
  run = transitionResearchRun(run, 'completed', {
    at: '2026-11-17T00:04:00.000Z',
    usage: { totalTokens: 1200 },
  });

  assert.equal(run.status, 'completed');
  assert.equal(run.startedAt, '2026-11-17T00:01:00.000Z');
  assert.equal(run.finishedAt, '2026-11-17T00:04:00.000Z');
  assert.deepEqual(run.usage, { totalTokens: 1200 });
  assert.equal(isTerminalResearchRun(run.status), true);
});

test('terminal research runs cannot be reopened', () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    const run = { ...runRecord(), status };
    assert.throws(
      () => transitionResearchRun(run, 'running'),
      /不能从/,
    );
  }
});

test('failed, cancelled, and interrupted transitions are explicit', () => {
  const running = { ...runRecord(), status: 'running' };
  assert.equal(transitionResearchRun(running, 'failed', { error: 'runtime error' }).status, 'failed');
  assert.equal(transitionResearchRun(running, 'cancelled').status, 'cancelled');
  assert.equal(transitionResearchRun({ ...runRecord(), status: 'queued' }, 'cancelled').status, 'cancelled');

  const interrupted = recoverInterruptedResearchRun(running, {
    recoveredAt: '2026-11-17T01:00:00.000Z',
  });
  assert.equal(transitionResearchRun(interrupted, 'cancelled').status, 'cancelled');
});

test('restart recovery interrupts executing runs without marking them failed', () => {
  for (const status of ['queued', 'running']) {
    const recovered = recoverInterruptedResearchRun(
      { ...runRecord(), status },
      { recoveredAt: '2026-11-17T01:00:00.000Z' },
    );
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.interruptedAt, '2026-11-17T01:00:00.000Z');
    assert.notEqual(recovered.status, 'failed');
  }
});

test('restart recovery preserves Checkpoint waits and already interrupted runs', () => {
  for (const status of ['waiting-checkpoint', 'interrupted']) {
    const run = { ...runRecord(), status };
    assert.equal(
      recoverInterruptedResearchRun(run, { recoveredAt: '2026-11-17T01:00:00.000Z' }),
      run,
    );
  }
});

test('recovery is idempotent and leaves terminal runs untouched', () => {
  const interrupted = { ...runRecord(), status: 'interrupted' };
  assert.equal(
    recoverInterruptedResearchRun(interrupted, { recoveredAt: '2026-11-17T01:00:00.000Z' }),
    interrupted,
  );

  const completed = { ...runRecord(), status: 'completed' };
  assert.equal(
    recoverInterruptedResearchRun(completed, { recoveredAt: '2026-11-17T01:00:00.000Z' }),
    completed,
  );
});

test('interrupted and waiting-checkpoint runs share one recoverable predicate', () => {
  assert.equal(isRunAwaitingResolution('interrupted'), true);
  assert.equal(isRunAwaitingResolution('waiting-checkpoint'), true);
  assert.equal(isRunAwaitingResolution('running'), false);
  assert.equal(isRunAwaitingResolution('cancelled'), false);
});

test('runtime events map to one lifecycle transition contract', () => {
  assert.deepEqual(runtimeEventTransition({ type: 'result' }), {
    status: 'completed',
    patch: {},
  });
  assert.deepEqual(runtimeEventTransition({ type: 'checkpoint', checkpoint: { id: 'cp-1' } }), {
    status: 'waiting-checkpoint',
    patch: { checkpoint: { id: 'cp-1' } },
  });
  assert.deepEqual(runtimeEventTransition({ type: 'checkpoint-resolved', checkpoint: { id: 'cp-1', decision: 'allowed-once' } }), {
    status: 'running',
    patch: { checkpoint: { id: 'cp-1', decision: 'allowed-once' } },
  });
  assert.deepEqual(runtimeEventTransition({ type: 'timeout', message: 'timed out' }), {
    status: 'failed',
    patch: { error: 'timed out' },
  });
  assert.deepEqual(runtimeEventTransition({ type: 'step', label: 'Search' }), {
    status: null,
    patch: { lastStep: 'Search' },
  });
  assert.equal(runtimeEventTransition({ type: 'unknown' }), null);
});

test('run audit metadata is normalized as one lifecycle value', () => {
  const audit = createRunAuditMetadata({
    modelRouting: { provider: 'local', model: 'model-a' },
    promptVersion: 'sha256:prompt',
    budget: { maxTokens: 1200 },
    projectContext: { projectId: 'project-1' },
  });

  assert.deepEqual(audit, {
    modelRouting: { provider: 'local', model: 'model-a' },
    promptVersion: 'sha256:prompt',
    budget: { maxTokens: 1200 },
    projectContext: { projectId: 'project-1' },
  });
  assert.deepEqual(createRunAuditMetadata({ promptVersion: 42 }), {
    modelRouting: {},
    promptVersion: null,
    budget: {},
    projectContext: {},
  });
});

test('model routing records configured provider and profile instead of global constants', () => {
  assert.deepEqual(resolveModelRouting({
    provider: 'local-provider',
    model: 'local-model',
    harnessProfile: 'custom-profile',
  }, 'data'), {
    provider: 'local-provider',
    model: 'local-model',
    profile: 'custom-profile',
    mode: 'data',
  });
  assert.deepEqual(resolveModelRouting({ baseUrl: 'http://localhost:8000/v1' }, 'auto'), {
    provider: 'openai-compatible',
    model: 'deepseek-v4-flash',
    profile: 'sdk-minimal',
    mode: 'auto',
  });
});

test('only the DeepSeek provider requires the DeepSeek API key', () => {
  assert.equal(requiresModelApiKey({}), true);
  assert.equal(requiresModelApiKey({ baseUrl: 'http://127.0.0.1:11434/v1' }), false);
  assert.equal(requiresModelApiKey({ provider: 'local-provider' }), false);
  assert.equal(requiresModelApiKey({ provider: 'deepseek-official' }), true);
});

test('partial audit metadata updates preserve existing Project context', () => {
  const run = runRecord({
    auditMetadata: {
      modelRouting: { provider: 'deepseek-official', model: 'old-model' },
      promptVersion: 'sha256:old',
      budget: { maxTokens: 1000 },
      projectContext: { projectId: 'project-1', stageKey: 'evidence' },
    },
  });

  const updated = transitionResearchRun(run, 'running', {
    auditMetadata: {
      modelRouting: { provider: 'local-provider', model: 'new-model' },
    },
  });

  assert.deepEqual(updated.modelRouting, { provider: 'local-provider', model: 'new-model' });
  assert.equal(updated.promptVersion, 'sha256:old');
  assert.deepEqual(updated.budget, { maxTokens: 1000 });
  assert.deepEqual(updated.projectContext, { projectId: 'project-1', stageKey: 'evidence' });
});
