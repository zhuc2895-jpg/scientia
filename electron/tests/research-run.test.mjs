import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createResearchRunRecord,
  isTerminalResearchRun,
  isUnfinishedResearchRun,
  recoverInterruptedResearchRun,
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

test('restart recovery marks every unfinished run interrupted without marking it failed', () => {
  for (const status of ['queued', 'running', 'waiting-checkpoint']) {
    const recovered = recoverInterruptedResearchRun(
      { ...runRecord(), status },
      { recoveredAt: '2026-11-17T01:00:00.000Z' },
    );
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.interruptedAt, '2026-11-17T01:00:00.000Z');
    assert.notEqual(recovered.status, 'failed');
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
