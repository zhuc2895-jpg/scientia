import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildResearchStageGraph,
  completeResearchStage,
  createInitialResearchStageState,
  markResearchStageNotApplicable,
  normalizeResearchStageState,
  reopenResearchStage,
} from '../../app/research-stages.js';

const timestamp = '2026-11-18T10:00:00.000Z';

test('the initial stage graph exposes the six ordered research stages and a concrete next action', () => {
  const graph = buildResearchStageGraph(createInitialResearchStageState(), { charterApproved: false });

  assert.deepEqual(
    graph.stages.map((stage) => stage.englishLabel),
    ['Scoping', 'Evidence', 'Inquiry', 'Synthesis', 'Manuscript', 'Release'],
  );
  assert.equal(graph.currentStageKey, 'scoping');
  assert.equal(graph.currentStage.englishLabel, 'Scoping');
  assert.equal(graph.stages[0].status, 'current');
  assert.equal(graph.stages[1].status, 'pending');
  assert.equal(graph.stages[1].isLocked, true);
  assert.match(graph.stages[1].lockReason, /Scoping/);
  assert.deepEqual(graph.nextAction.allowedActions, ['review-charter']);
  assert.equal(graph.nextAction.type, 'charter');
  assert.match(graph.nextAction.description, /Charter/);
  assert.match(graph.nextAction.description, /Evidence/);
});

test('completing the current stage advances the graph and survives serialization', () => {
  const completed = completeResearchStage(createInitialResearchStageState(), 'scoping', {
    completedAt: timestamp,
    charterApproved: true,
    charterVersion: 3,
  });
  const graph = buildResearchStageGraph(completed);

  assert.equal(graph.currentStageKey, 'evidence');
  assert.equal(graph.stages[0].status, 'completed');
  assert.equal(graph.stages[0].completedAt, timestamp);
  assert.equal(graph.stages[0].charterVersion, 3);
  assert.equal(graph.stages[1].status, 'current');
  assert.equal(graph.stages[2].isLocked, true);
  assert.match(graph.stages[2].lockReason, /Evidence/);

  const restored = normalizeResearchStageState(JSON.parse(JSON.stringify(completed)));
  assert.deepEqual(buildResearchStageGraph(restored), graph);
});

test('a stage can be explicitly skipped only with a recorded reason', () => {
  const initial = completeResearchStage(createInitialResearchStageState(), 'scoping', {
    completedAt: timestamp,
    charterApproved: true,
  });

  assert.throws(
    () => markResearchStageNotApplicable(initial, 'evidence', 'No external evidence is available.', { markedAt: timestamp }),
    /Evidence Freeze|不适用/,
  );

  const afterward = completeResearchStage(initial, 'evidence', { completedAt: timestamp });
  assert.throws(
    () => markResearchStageNotApplicable(afterward, 'inquiry', '   ', { markedAt: timestamp }),
    /原因/,
  );
  const skipped = markResearchStageNotApplicable(afterward, 'inquiry', 'No independent inquiry is required.', { markedAt: timestamp });
  const graph = buildResearchStageGraph(skipped);

  assert.equal(graph.currentStageKey, 'synthesis');
  assert.equal(graph.stages[2].status, 'not-applicable');
  assert.equal(graph.stages[2].notApplicableReason, 'No independent inquiry is required.');
  assert.equal(graph.stages[2].isLocked, false);
});

test('iterative stages can be re-entered without erasing completed records', () => {
  let state = completeResearchStage(createInitialResearchStageState(), 'scoping', {
    completedAt: timestamp,
    charterApproved: true,
  });
  state = completeResearchStage(state, 'evidence', { completedAt: timestamp });
  state = reopenResearchStage(state, 'evidence', { reopenedAt: timestamp });

  let graph = buildResearchStageGraph(state);
  assert.equal(graph.currentStageKey, 'evidence');
  assert.equal(graph.currentStage.isCompleted, true);
  assert.equal(graph.stages[1].canReopen, true);
  assert.equal(graph.nextAction.allowedActions.includes('not-applicable'), false);

  state = completeResearchStage(state, 'evidence', { completedAt: timestamp });
  graph = buildResearchStageGraph(state);
  assert.equal(graph.currentStageKey, 'inquiry');
  assert.equal(graph.stages[1].status, 'completed');
});

test('all six stages can reach a terminal graph', () => {
  let state = createInitialResearchStageState();
  for (const key of ['scoping', 'evidence', 'inquiry', 'synthesis', 'manuscript', 'release']) {
    state = completeResearchStage(state, key, { completedAt: timestamp, charterApproved: key === 'scoping' });
  }

  const graph = buildResearchStageGraph(normalizeResearchStageState(JSON.parse(JSON.stringify(state))));
  assert.equal(graph.currentStageKey, null);
  assert.equal(graph.stages.every((stage) => stage.status === 'completed'), true);
  assert.deepEqual(graph.nextAction.allowedActions, []);
  assert.equal(graph.nextAction.type, 'complete');
});

test('out-of-order and unknown stage mutations are rejected', () => {
  const initial = createInitialResearchStageState();

  assert.throws(() => completeResearchStage(initial, 'scoping', { completedAt: timestamp }), /Charter/);
  assert.throws(() => markResearchStageNotApplicable(initial, 'scoping', 'Skip it.', { markedAt: timestamp }), /Charter/);
  assert.throws(() => completeResearchStage(initial, 'evidence', { completedAt: timestamp }), /当前阶段/);
  assert.throws(() => completeResearchStage(initial, 'not-a-stage', { completedAt: timestamp }), /阶段/);
  assert.throws(() => reopenResearchStage(initial, 'scoping', { reopenedAt: timestamp }), /Evidence/);
});
