import assert from 'node:assert/strict';
import test from 'node:test';

import {
  archiveRecoveredRunForContinuation,
  buildRunContinuationPrompt,
  buildRunReplayGuard,
  canContinueRecoveredRun,
  cancelRecoveredRun,
  conversationSnapshot,
  markRunInterrupted,
  markRunRunning,
  markRunWaitingForCheckpoint,
  normalizeConversation,
  reconcileRunManifest,
  prepareConversationForNextRun,
  recoverInterruptedRuns,
} from '../../app/conversation-state.js';

test('restart recovery marks a running message needs-review and preserves its run association', () => {
  const conversation = {
    id: 'conversation-1',
    title: 'Running research',
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:05:00.000Z',
    messages: [
      { id: 'user-message', role: 'user', content: 'Review this claim.', createdAt: '2026-11-17T00:01:00.000Z' },
      {
        id: 'assistant-message',
        role: 'assistant',
        content: 'Partial result',
        status: 'running',
        statusText: '正在研究',
        runId: 'research-run-1',
        createdAt: '2026-11-17T00:01:01.000Z',
      },
    ],
    activities: [{ id: 'activity-1', label: '正在执行检索', status: 'active', time: '2026-11-17T00:02:00.000Z' }],
    activeRun: {
      runId: 'research-run-1',
      assistantId: 'assistant-message',
      startedAt: '2026-11-17T00:01:01.000Z',
      status: 'running',
    },
    evidenceMode: true,
    researchMode: 'literature',
  };

  const result = recoverInterruptedRuns([conversation], { recoveredAt: '2026-11-17T00:20:00.000Z' });
  const recovered = result.conversations[0];
  const message = recovered.messages.find((item) => item.id === 'assistant-message');

  assert.equal(result.changed, true);
  assert.deepEqual(result.conversationIds, ['conversation-1']);
  assert.equal(message.status, 'needs-review');
  assert.equal(message.statusText, '应用重启，运行已中断，需要复核后可继续');
  assert.equal(message.runId, 'research-run-1');
  assert.equal(recovered.activeRun.runId, 'research-run-1');
  assert.equal(recovered.activeRun.assistantId, 'assistant-message');
  assert.equal(recovered.activeRun.status, 'interrupted');
  assert.equal(recovered.activeRun.interruptedAt, '2026-11-17T00:20:00.000Z');
  assert.equal(recovered.activeRun.recoveryStatus, 'needs-review');
  assert.equal(recovered.activeRun.recoveredAt, '2026-11-17T00:20:00.000Z');
  assert.equal(recovered.activities.at(-1).label, '应用重启，研究运行需要复核后可继续');
  assert.equal(conversation.messages[1].status, 'running');
});

test('run recovery is idempotent after the first review marker is persisted', () => {
  const conversation = {
    id: 'conversation-idempotent',
    title: 'Recovered once',
    messages: [{ id: 'assistant-idempotent', role: 'assistant', status: 'running', runId: 'run-idempotent' }],
    activeRun: { runId: 'run-idempotent', assistantId: 'assistant-idempotent', status: 'running' },
    activities: [],
  };

  const first = recoverInterruptedRuns([conversation], { recoveredAt: '2026-11-17T00:20:00.000Z' });
  const second = recoverInterruptedRuns(first.conversations, { recoveredAt: '2026-11-17T00:30:00.000Z' });

  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.deepEqual(second.manifestReviewIds, ['conversation-idempotent']);
  assert.equal(second.conversations[0].activities.length, 1);
});

test('restart recovery retries manifest review when only the running message has a run ID', () => {
  const conversation = {
    id: 'conversation-message-run',
    title: 'Legacy running message',
    messages: [{
      id: 'assistant-message-run',
      role: 'assistant',
      status: 'running',
      runId: 'run-from-message',
      createdAt: '2026-11-17T00:10:00.000Z',
    }],
  };

  const result = recoverInterruptedRuns([conversation], { recoveredAt: '2026-11-17T00:20:00.000Z' });
  const recovered = result.conversations[0];

  assert.deepEqual(result.manifestReviewIds, ['conversation-message-run']);
  assert.equal(recovered.activeRun.runId, 'run-from-message');
  assert.equal(recovered.activeRun.assistantId, 'assistant-message-run');
});

test('conversation snapshots preserve an in-flight run instead of downgrading it', () => {
  const conversation = {
    id: 'conversation-2',
    title: '  In-flight research  ',
    messages: [{ id: 'message-2', status: 'running', content: 'Partial answer' }],
    activeRun: { runId: 'run-2', assistantId: 'message-2', status: 'running' },
  };

  const snapshot = conversationSnapshot(conversation);

  assert.equal(snapshot.title, 'In-flight research');
  assert.equal(snapshot.messages[0].status, 'running');
  assert.equal(snapshot.activeRun.runId, 'run-2');
  assert.equal(snapshot.activeRun.status, 'running');
  assert.equal(conversation.title, '  In-flight research  ');
});

test('a terminal Run Manifest overrides provisional review state', () => {
  const conversation = {
    id: 'conversation-3',
    title: 'Recovered research',
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:10:00.000Z',
    messages: [{
      id: 'assistant-3',
      role: 'assistant',
      status: 'needs-review',
      statusText: '应用重启，运行已中断，需要复核后可继续',
      runId: 'run-3',
    }],
    activeRun: {
      runId: 'run-3',
      assistantId: 'assistant-3',
      status: 'running',
      recoveryStatus: 'needs-review',
    },
  };

  const reconciled = reconcileRunManifest(conversation, {
    manifest: {
      runId: 'run-3',
      conversationId: 'conversation-3',
      status: 'completed',
      outputDir: '.science/outputs/run-3',
      result: 'Completed evidence summary',
      artifacts: [{ name: 'report.md', relativePath: '.science/outputs/run-3/report.md' }],
      quality: { warnings: 0, checks: [] },
      usage: { totalTokens: 1234 },
      finishedAt: '2026-11-17T00:19:00.000Z',
    },
    manifestPath: '.science/runs/conversation-3/run-3/manifest.json',
    reconciledAt: '2026-11-17T00:20:00.000Z',
  });

  assert.equal(reconciled.messages[0].status, 'done');
  assert.equal(reconciled.activeRun, null);
  assert.equal(reconciled.messages[0].content, 'Completed evidence summary');
  assert.equal(reconciled.messages[0].artifacts[0].name, 'report.md');
  assert.deepEqual(reconciled.messages[0].quality, { warnings: 0, checks: [] });
  assert.deepEqual(reconciled.messages[0].usage, { totalTokens: 1234 });
  assert.equal(reconciled.lastRecoveredRun.status, 'completed');
  assert.equal(reconciled.lastRecoveredRun.manifestPath, '.science/runs/conversation-3/run-3/manifest.json');
});

test('continuing a recovered run archives the old run before the next run starts', () => {
  const conversation = {
    id: 'conversation-4',
    title: 'Continue research',
    messages: [{
      id: 'assistant-4',
      role: 'assistant',
      status: 'needs-review',
      statusText: '应用重启，运行已中断，需要复核后可继续',
      runId: 'run-4',
    }],
    activeRun: {
      runId: 'run-4',
      assistantId: 'assistant-4',
      status: 'running',
      recoveryStatus: 'needs-review',
      manifestPath: '.science/runs/conversation-4/run-4/manifest.json',
    },
  };

  const continued = archiveRecoveredRunForContinuation(conversation, {
    continuedAt: '2026-11-17T01:00:00.000Z',
    nextRunId: 'run-5',
  });

  assert.equal(continued.activeRun, null);
  assert.equal(continued.recoveredRuns.length, 1);
  assert.equal(continued.recoveredRuns[0].runId, 'run-4');
  assert.equal(continued.recoveredRuns[0].resolution, 'continued');
  assert.equal(continued.recoveredRuns[0].continuedByRunId, 'run-5');
  assert.equal(continued.messages[0].continuationRunId, 'run-5');
  assert.match(continued.messages[0].statusText, /已转入新一轮继续研究/);
  assert.equal(conversation.activeRun.runId, 'run-4');
});

test('continuation brief carries manifest context without asking to replay side effects', () => {
  const conversation = {
    id: 'conversation-5',
    title: 'Continuation brief',
    messages: [{ id: 'assistant-5', role: 'assistant', content: 'Partial evidence summary', status: 'needs-review' }],
    activeRun: {
      runId: 'run-5',
      assistantId: 'assistant-5',
      status: 'running',
      recoveryStatus: 'needs-review',
      manifestPath: '.science/runs/conversation-5/run-5/manifest.json',
      manifest: {
        status: 'running',
        lastStep: 'Searching literature',
        sideEffects: [{
          kind: 'write',
          toolName: 'file_write',
          callId: 'call-1',
          status: 'completed',
        }],
      },
    },
  };

  const prompt = buildRunContinuationPrompt(conversation, 'assistant-5');

  assert.match(prompt, /run-5/);
  assert.match(prompt, /\.science\/runs\/conversation-5\/run-5\/manifest\.json/);
  assert.match(prompt, /Searching literature/);
  assert.match(prompt, /Partial evidence summary/);
  assert.match(prompt, /Do not repeat completed tool actions/);
  assert.match(prompt, /Never automatically replay file writes, installs, or external calls/);
  assert.match(prompt, /\[completed\] write · file_write · call-1/);
});

test('Checkpoint continuation brief records the user decision', () => {
  const conversation = {
    id: 'conversation-checkpoint-prompt',
    messages: [{ id: 'assistant-checkpoint-prompt', role: 'assistant', status: 'waiting-checkpoint', runId: 'run-checkpoint-prompt' }],
    activeRun: {
      runId: 'run-checkpoint-prompt',
      assistantId: 'assistant-checkpoint-prompt',
      status: 'waiting-checkpoint',
      manifestPath: '.science/runs/conversation-checkpoint-prompt/run-checkpoint-prompt/manifest.json',
      checkpoint: { id: 'checkpoint-prompt', type: 'user-requested' },
      manifest: {
        status: 'waiting-checkpoint',
        checkpoint: { id: 'checkpoint-prompt', type: 'user-requested' },
        lastStep: 'Awaiting user decision',
      },
    },
  };

  const prompt = buildRunContinuationPrompt(conversation, 'assistant-checkpoint-prompt');

  assert.match(prompt, /Checkpoint checkpoint-prompt/);
  assert.match(prompt, /continued by the user/);
});

test('continuation replay guard carries side-effect receipts for deterministic call matching', () => {
  const guard = buildRunReplayGuard({
    activeRun: {
      manifest: {
        sideEffects: [
          { kind: 'write', toolName: 'file_write', callId: 'call-1', status: 'started' },
          { kind: 'external', toolName: 'web_fetch', callId: 'call-2', status: 'unknown' },
          { kind: 'write', toolName: 'file_write', callId: 'call-3', status: 'completed' },
        ],
      },
    },
  });

  assert.deepEqual(guard, {
    ledgerStatus: 'uncertain',
    receipts: [
      { kind: 'write', toolName: 'file_write', callId: 'call-1', status: 'started' },
      { kind: 'external', toolName: 'web_fetch', callId: 'call-2', status: 'unknown' },
      { kind: 'write', toolName: 'file_write', callId: 'call-3', status: 'completed' },
    ],
  });
});

test('continuation without a manifest marks the side-effect ledger unknown', () => {
  const guard = buildRunReplayGuard({
    activeRun: { manifestError: 'manifest unavailable' },
  });

  assert.deepEqual(guard, { ledgerStatus: 'unknown', receipts: [] });
});

test('continuation preserves whether the prior side-effect ledger was complete', () => {
  const legacy = buildRunReplayGuard({
    activeRun: { manifest: { status: 'interrupted', sideEffects: [] } },
  });
  assert.equal(legacy.ledgerStatus, 'unknown');

  const complete = buildRunReplayGuard({
    activeRun: {
      manifest: {
        status: 'interrupted',
        sideEffectLedgerStatus: 'complete',
        sideEffects: [],
      },
    },
  });
  assert.deepEqual(complete, {
    ledgerStatus: 'complete',
    receipts: [],
  });
});

test('a normal new run cannot replace an unresolved recovered run', () => {
  const conversation = {
    id: 'conversation-6',
    title: 'Protected recovery',
    messages: [{ id: 'assistant-6', role: 'assistant', status: 'needs-review' }],
    activeRun: {
      runId: 'run-6',
      assistantId: 'assistant-6',
      status: 'running',
      recoveryStatus: 'needs-review',
      manifestPath: '.science/runs/conversation-6/run-6/manifest.json',
      manifest: { status: 'running' },
    },
  };

  assert.throws(() => prepareConversationForNextRun(conversation, {
    nextRunId: 'run-7',
    continuedAt: '2026-11-17T01:10:00.000Z',
  }), /显式继续/);
});

test('continuation requires either a manifest or a recorded manifest error', () => {
  const base = {
    id: 'conversation-7',
    messages: [{ id: 'assistant-7', role: 'assistant', status: 'needs-review' }],
    activeRun: {
      runId: 'run-7',
      assistantId: 'assistant-7',
      recoveryStatus: 'needs-review',
      manifestPath: '.science/runs/conversation-7/run-7/manifest.json',
    },
  };

  assert.equal(canContinueRecoveredRun(base), false);
  assert.equal(canContinueRecoveredRun({
    ...base,
    activeRun: { ...base.activeRun, manifestError: 'manifest unavailable' },
  }), true);
  assert.equal(canContinueRecoveredRun({
    ...base,
    activeRun: { ...base.activeRun, manifest: { status: 'running' } },
  }), true);
  assert.equal(canContinueRecoveredRun({
    ...base,
    activeRun: {
      ...base.activeRun,
      status: 'waiting-checkpoint',
      recoveryStatus: undefined,
      manifest: { status: 'waiting-checkpoint' },
    },
  }), true);
});

test('conversation normalization materializes an explicit active source set', () => {
  const empty = normalizeConversation({ id: 'conversation-empty-sources' });
  assert.deepEqual(empty.activeSourceIds, []);

  const normalized = normalizeConversation({
    id: 'conversation-sources',
    activeSourceIds: ['source-a', 'source-a', '', null, 'source-b'],
  });
  assert.deepEqual(normalized.activeSourceIds, ['source-a', 'source-b']);
});

test('cancelling an interrupted run archives it as cancelled and frees the conversation', () => {
  const conversation = {
    id: 'conversation-cancelled',
    title: 'Cancel interrupted run',
    messages: [{
      id: 'assistant-cancelled',
      role: 'assistant',
      content: 'Partial result',
      status: 'needs-review',
      runId: 'run-cancelled',
    }],
    activeRun: {
      runId: 'run-cancelled',
      assistantId: 'assistant-cancelled',
      status: 'interrupted',
      recoveryStatus: 'needs-review',
      manifestPath: '.science/runs/conversation-cancelled/run-cancelled/manifest.json',
      manifest: { status: 'interrupted' },
    },
    activities: [],
  };

  const cancelled = cancelRecoveredRun(conversation, {
    cancelledAt: '2026-11-22T03:00:00.000Z',
  });

  assert.equal(cancelled.activeRun, null);
  assert.equal(cancelled.messages[0].status, 'cancelled');
  assert.equal(cancelled.recoveredRuns[0].status, 'cancelled');
  assert.equal(cancelled.recoveredRuns[0].resolution, 'cancelled');
  assert.equal(cancelled.recoveredRuns[0].finishedAt, '2026-11-22T03:00:00.000Z');
  assert.equal(conversation.activeRun.status, 'interrupted');
});

test('an interrupted run without a manifest can still be explicitly continued with an unknown-side-effect warning', () => {
  const conversation = {
    id: 'conversation-missing-manifest',
    messages: [{
      id: 'assistant-missing',
      role: 'assistant',
      status: 'needs-review',
      content: 'Partial output',
    }],
    activeRun: {
      runId: 'run-missing',
      assistantId: 'assistant-missing',
      status: 'interrupted',
      recoveryStatus: 'needs-review',
      manifestError: 'manifest missing',
    },
  };

  assert.equal(canContinueRecoveredRun(conversation), true);
  const prompt = buildRunContinuationPrompt(conversation, 'assistant-missing');
  assert.match(prompt, /Run Manifest unavailable/);
  assert.match(prompt, /Treat all prior side effects as unknown/);
});

test('restart recovery preserves a waiting Checkpoint for the user decision', () => {
  const conversation = {
    id: 'conversation-waiting',
    title: 'Waiting checkpoint',
    messages: [{
      id: 'assistant-waiting',
      role: 'assistant',
      status: 'waiting-checkpoint',
      runId: 'run-waiting',
    }],
    activeRun: {
      runId: 'run-waiting',
      assistantId: 'assistant-waiting',
      status: 'waiting-checkpoint',
    },
    activities: [],
  };

  const result = recoverInterruptedRuns([conversation], {
    recoveredAt: '2026-11-22T04:00:00.000Z',
  });
  const recovered = result.conversations[0];

  assert.equal(recovered.activeRun.status, 'waiting-checkpoint');
  assert.equal(recovered.messages[0].status, 'waiting-checkpoint');
  assert.deepEqual(result.manifestReviewIds, ['conversation-waiting']);
});

test('a waiting Checkpoint manifest keeps the decision state after restart reconciliation', () => {
  const conversation = {
    id: 'conversation-waiting-manifest',
    messages: [{ id: 'assistant-waiting-manifest', role: 'assistant', status: 'waiting-checkpoint', runId: 'run-waiting-manifest' }],
    activeRun: {
      runId: 'run-waiting-manifest',
      assistantId: 'assistant-waiting-manifest',
      status: 'waiting-checkpoint',
      manifestPath: '.science/runs/conversation-waiting-manifest/run-waiting-manifest/manifest.json',
    },
    activities: [],
  };

  const reconciled = reconcileRunManifest(conversation, {
    manifest: {
      runId: 'run-waiting-manifest',
      conversationId: 'conversation-waiting-manifest',
      status: 'waiting-checkpoint',
      checkpoint: {
        id: 'checkpoint-waiting',
        type: 'user-requested',
        trigger: 'The user requested a durable Research Run Checkpoint.',
        risk: 'Continuing may repeat work that is not yet complete.',
        options: ['Continue Research Run', 'Cancel Research Run'],
        recommendation: 'Continue from the last recorded step.',
        estimatedTimeCost: 'One continuation turn.',
        requestedAt: '2026-11-22T04:04:00.000Z',
      },
    },
    manifestPath: conversation.activeRun.manifestPath,
    reconciledAt: '2026-11-22T04:05:00.000Z',
  });

  assert.equal(reconciled.activeRun.status, 'waiting-checkpoint');
  assert.equal(reconciled.activeRun.checkpoint.id, 'checkpoint-waiting');
  assert.equal(reconciled.messages[0].status, 'waiting-checkpoint');
});

test('marking a live run interrupted preserves its identity and recovery controls', () => {
  const conversation = {
    id: 'conversation-live-interrupt',
    messages: [{ id: 'assistant-live', role: 'assistant', status: 'running', runId: 'run-live' }],
    activeRun: { runId: 'run-live', assistantId: 'assistant-live', status: 'running' },
    activities: [{ id: 'active-step', label: 'Searching', status: 'active' }],
  };

  const interrupted = markRunInterrupted(conversation, {
    interruptedAt: '2026-11-22T05:00:00.000Z',
    manifestError: 'manifest unavailable',
  });

  assert.equal(interrupted.activeRun.runId, 'run-live');
  assert.equal(interrupted.activeRun.status, 'interrupted');
  assert.equal(interrupted.activeRun.recoveryStatus, 'needs-review');
  assert.equal(interrupted.messages[0].status, 'needs-review');
  assert.equal(interrupted.activeRun.manifestError, 'manifest unavailable');
  assert.equal(interrupted.activities[0].status, 'done');
});

test('marking a live run as waiting for a Checkpoint keeps the same run identity', () => {
  const conversation = {
    id: 'conversation-checkpoint',
    messages: [{ id: 'assistant-checkpoint', role: 'assistant', status: 'running', runId: 'run-checkpoint' }],
    activeRun: { runId: 'run-checkpoint', assistantId: 'assistant-checkpoint', status: 'running' },
    activities: [],
  };

  const waiting = markRunWaitingForCheckpoint(conversation, {
    checkpoint: {
      id: 'checkpoint-1',
      type: 'user-requested',
      trigger: 'The user requested a durable Research Run Checkpoint.',
      risk: 'Continuing may repeat work that is not yet complete.',
      options: ['Continue Research Run', 'Cancel Research Run'],
      recommendation: 'Continue from the last recorded step.',
      estimatedTimeCost: 'One continuation turn.',
      requestedAt: '2026-11-22T05:59:00.000Z',
    },
    manifestPath: '.science/runs/conversation-checkpoint/run-checkpoint/manifest.json',
    at: '2026-11-22T06:00:00.000Z',
  });

  assert.equal(waiting.activeRun.status, 'waiting-checkpoint');
  assert.equal(waiting.activeRun.checkpoint.id, 'checkpoint-1');
  assert.equal(waiting.activeRun.manifestPath, '.science/runs/conversation-checkpoint/run-checkpoint/manifest.json');
  assert.equal(waiting.messages[0].status, 'waiting-checkpoint');
  assert.throws(
    () => markRunWaitingForCheckpoint(conversation, { checkpoint: { id: 'incomplete', type: 'user-requested' } }),
    /trigger/,
  );
});

test('continuing a waiting Checkpoint records the user choice and rationale', () => {
  const conversation = {
    id: 'conversation-checkpoint-continue',
    messages: [{ id: 'assistant-checkpoint-continue', role: 'assistant', status: 'waiting-checkpoint', runId: 'run-checkpoint-continue' }],
    activeRun: {
      runId: 'run-checkpoint-continue',
      assistantId: 'assistant-checkpoint-continue',
      status: 'waiting-checkpoint',
      checkpoint: {
        id: 'checkpoint-continue',
        type: 'user-requested',
        trigger: 'The user requested a durable Research Run Checkpoint.',
        risk: 'Continuing may repeat work that is not yet complete.',
        options: ['Continue Research Run', 'Cancel Research Run'],
        recommendation: 'Continue from the last recorded step.',
        estimatedTimeCost: 'One continuation turn.',
        requestedAt: '2026-11-22T06:00:00.000Z',
      },
    },
  };

  const archived = archiveRecoveredRunForContinuation(conversation, {
    nextRunId: 'run-after-checkpoint',
    continuedAt: '2026-11-22T06:10:00.000Z',
    checkpointDecision: {
      decision: 'continued',
      rationale: 'The partial output is reliable enough to continue.',
    },
  });

  assert.equal(archived.recoveredRuns[0].checkpoint.decision, 'continued');
  assert.equal(archived.recoveredRuns[0].checkpoint.rationale, 'The partial output is reliable enough to continue.');
});

test('cancelling a waiting Checkpoint records the user choice and rationale', () => {
  const conversation = {
    id: 'conversation-checkpoint-cancel',
    messages: [{ id: 'assistant-checkpoint-cancel', role: 'assistant', status: 'waiting-checkpoint', runId: 'run-checkpoint-cancel' }],
    activeRun: {
      runId: 'run-checkpoint-cancel',
      assistantId: 'assistant-checkpoint-cancel',
      status: 'waiting-checkpoint',
      checkpoint: {
        id: 'checkpoint-cancel',
        type: 'user-requested',
        trigger: 'The user requested a durable Research Run Checkpoint.',
        risk: 'Continuing may repeat work that is not yet complete.',
        options: ['Continue Research Run', 'Cancel Research Run'],
        recommendation: 'Continue from the last recorded step.',
        estimatedTimeCost: 'One continuation turn.',
        requestedAt: '2026-11-22T06:00:00.000Z',
      },
    },
  };

  const cancelled = cancelRecoveredRun(conversation, {
    cancelledAt: '2026-11-22T06:10:00.000Z',
    rationale: 'The current direction is no longer useful.',
  });

  assert.equal(cancelled.recoveredRuns[0].checkpoint.decision, 'cancelled');
  assert.equal(cancelled.recoveredRuns[0].checkpoint.rationale, 'The current direction is no longer useful.');
});

test('marking a queued run running is owned by conversation state', () => {
  const conversation = {
    id: 'conversation-running',
    messages: [{ id: 'assistant-running', role: 'assistant', status: 'running', runId: 'run-running' }],
    activeRun: { runId: 'run-running', assistantId: 'assistant-running', status: 'queued' },
    activities: [],
  };

  const running = markRunRunning(conversation, {
    startedAt: '2026-11-22T07:00:00.000Z',
    statusText: 'Research Run is running',
  });

  assert.equal(running.activeRun.status, 'running');
  assert.equal(running.activeRun.startedAt, '2026-11-22T07:00:00.000Z');
  assert.equal(running.messages[0].statusText, 'Research Run is running');
});
