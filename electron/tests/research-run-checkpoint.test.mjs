import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createResearchRunCheckpoint,
  researchRunCheckpointPrompt,
  resolveResearchRunCheckpoint,
} from '../../app/research-run-checkpoint.js';

const completeCheckpoint = {
  id: 'checkpoint-1',
  type: 'tool-authorization',
  trigger: 'The Science Agent requests file_write.',
  risk: 'The operation may overwrite an existing artifact.',
  options: ['Allow once', 'Reject'],
  recommendation: 'Allow once only if the target path is expected.',
  estimatedTimeCost: 'One tool operation; model usage continues.',
  requestedAt: '2026-11-28T01:00:00.000Z',
};

test('a Research Run Checkpoint requires the complete decision contract', () => {
  assert.throws(
    () => createResearchRunCheckpoint({ id: 'checkpoint-1', type: 'tool-authorization' }),
    /trigger/,
  );
  assert.throws(
    () => createResearchRunCheckpoint({ ...completeCheckpoint, options: ['Only one'] }),
    /options/,
  );
  assert.deepEqual(createResearchRunCheckpoint(completeCheckpoint), completeCheckpoint);
});

test('resolving a Checkpoint records the choice and rationale', () => {
  const resolved = resolveResearchRunCheckpoint(completeCheckpoint, {
    decision: 'allowed-once',
    rationale: 'The output path is the intended report.',
    decidedAt: '2026-11-28T01:02:00.000Z',
  });

  assert.equal(resolved.decision, 'allowed-once');
  assert.equal(resolved.rationale, 'The output path is the intended report.');
  assert.equal(resolved.decidedAt, '2026-11-28T01:02:00.000Z');
  assert.throws(
    () => resolveResearchRunCheckpoint(completeCheckpoint, { decision: 'allowed-once', rationale: '' }),
    /rationale/,
  );
});

test('the Checkpoint prompt exposes every required decision fact', () => {
  const prompt = researchRunCheckpointPrompt(completeCheckpoint);
  const facts = Object.values(completeCheckpoint).flatMap((value) => Array.isArray(value) ? value : [value]);
  for (const value of facts) {
    assert.match(prompt, new RegExp(String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});
