import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseEvidenceLedger, readVerifiedRunEvidence } from '../run-evidence.js';

test('evidence JSONL parsing keeps valid entries and ignores malformed lines', () => {
  const entries = parseEvidenceLedger([
    '{"claim":"A","source":"doi:10.1000/a"}',
    'not-json',
    '[]',
    '{"claim":"B","source":"doi:10.1000/b"}',
  ].join('\n')).entries;
  assert.deepEqual(entries.map((entry) => entry.claim), ['A', 'B']);
});

test('verified run evidence is read only from the matching completed manifest', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-'));
  const runDir = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  const evidenceDir = path.join(workspace, '.science', 'evidence');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(path.join(evidenceDir, 'conversation-1.jsonl'), '{"claim":"A","source":"doi:10.1000/a"}\n');
  writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    projectId: 'project-1',
    status: 'completed',
    evidencePath: '.science/evidence/conversation-1.jsonl',
  }));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const result = await readVerifiedRunEvidence({
    workspace,
    runId: 'run-1',
    projectId: 'project-1',
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].claim, 'A');

  await assert.rejects(() => readVerifiedRunEvidence({
    workspace,
    runId: 'run-1',
    projectId: 'another-project',
  }), /Research Project/);
  await assert.rejects(() => readVerifiedRunEvidence({
    workspace,
    runId: 'missing-run',
    projectId: 'project-1',
  }), /Manifest/);
});

test('run evidence import returns only entries appended by the current run', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-window-'));
  const runDir = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-2');
  const evidenceDir = path.join(workspace, '.science', 'evidence');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(path.join(evidenceDir, 'conversation-1.jsonl'), [
    '{"claim":"Old evidence","source":"doi:10.1000/a"}',
    '{"claim":"New evidence","source":"doi:10.1000/b"}',
  ].join('\n'));
  writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({
    runId: 'run-2',
    projectId: 'project-1',
    status: 'completed',
    evidenceBefore: 1,
    evidencePath: '.science/evidence/conversation-1.jsonl',
  }));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const result = await readVerifiedRunEvidence({
    workspace,
    runId: 'run-2',
    projectId: 'project-1',
  });
  assert.deepEqual(result.entries.map((entry) => entry.claim), ['New evidence']);
});

test('verified run evidence reports malformed ledger lines', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-malformed-'));
  const runDir = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-3');
  const evidenceDir = path.join(workspace, '.science', 'evidence');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(path.join(evidenceDir, 'conversation-1.jsonl'), [
    '{"claim":"Valid evidence","source":"doi:10.1000/a"}',
    'not-json',
  ].join('\n'));
  writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({
    runId: 'run-3',
    projectId: 'project-1',
    status: 'completed',
    evidenceBefore: 0,
    evidencePath: '.science/evidence/conversation-1.jsonl',
  }));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const result = await readVerifiedRunEvidence({
    workspace,
    runId: 'run-3',
    projectId: 'project-1',
  });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].claim, 'Valid evidence');
  assert.equal(result.malformedLines, 1);
});
