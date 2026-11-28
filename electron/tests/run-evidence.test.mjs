import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  parseEvidenceLedger,
  readVerifiedRunEvidence,
  reverifyRunEvidenceRecord,
  verifyRunEvidenceEntries,
} from '../run-evidence.js';

function verifiedSource(contentHash, overrides = {}) {
  return {
    id: 'source-1',
    kind: 'markdown',
    title: 'A Resolved Paper',
    authors: ['Jane Smith'],
    year: 2024,
    doi: '10.1000/run-evidence',
    url: null,
    venue: 'Journal of Reproducibility',
    stableIdentifier: 'doi:10.1000/run-evidence',
    localLocator: '.science/sources/paper.md',
    contentHash,
    observedContentHash: contentHash,
    verificationState: 'verified',
    freshnessState: 'current',
    ...overrides,
  };
}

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

test('run evidence rejects a ledger symlink escaping the Research Workspace', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-link-workspace-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-link-outside-'));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const runDir = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  const evidenceDir = path.join(workspace, '.science', 'evidence');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  const outsideLedger = path.join(outside, 'ledger.jsonl');
  writeFileSync(outsideLedger, '{"claim":"Outside evidence","source":"doi:10.1000/a"}\n');
  try {
    symlinkSync(outsideLedger, path.join(evidenceDir, 'conversation-1.jsonl'), 'file');
  } catch (error) {
    t.skip(`symlink unavailable: ${error.code}`);
  }
  writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    projectId: 'project-1',
    status: 'completed',
    evidencePath: '.science/evidence/conversation-1.jsonl',
  }));

  await assert.rejects(() => readVerifiedRunEvidence({
    workspace,
    runId: 'run-1',
    projectId: 'project-1',
  }), /Research Workspace|Evidence Ledger/);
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

test('run evidence only marks exact locator and quotation matches as verified', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-verify-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, '.science', 'sources'), { recursive: true });
  const content = '# Paper\n\nThe trial reports a reproducible improvement.\n';
  writeFileSync(path.join(workspace, '.science', 'sources', 'paper.md'), content, 'utf8');
  const contentHash = createHash('sha256').update(content).digest('hex');
  const source = verifiedSource(contentHash);

  const entries = await verifyRunEvidenceEntries({
    workspace,
    sources: [source],
    entries: [
      {
        claim: 'The trial reports a reproducible improvement.',
        source: source.doi,
        sourceContentHash: contentHash,
        locator: 'line:3',
        quote: 'reproducible improvement',
        confidence: 'high',
      },
      {
        claim: 'The trial reports an unsupported result.',
        source: source.doi,
        sourceContentHash: contentHash,
        locator: 'line:3',
        quote: 'unsupported result',
        confidence: 'high',
      },
    ],
  });

  assert.equal(entries[0].verificationState, 'verified');
  assert.equal(entries[0].sourceId, source.id);
  assert.equal(entries[0].sourceContentHash, contentHash);
  assert.equal(entries[0].metadata.deterministicVerification.contentHash, contentHash);
  assert.equal(entries[1].verificationState, 'unverified');
  assert.match(entries[1].metadata.verificationError, /短引文/);
});

test('run evidence reports missing full text instead of trusting the model', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-missing-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, '.science', 'sources'), { recursive: true });
  const source = verifiedSource('a'.repeat(64), {
    localLocator: '.science/sources/missing.md',
  });

  const [entry] = await verifyRunEvidenceEntries({
    workspace,
    sources: [source],
    entries: [{
      claim: 'A claim whose full text is unavailable.',
      source: source.doi,
      sourceContentHash: source.contentHash,
      locator: 'line:1',
      quote: 'unavailable evidence',
      confidence: 'medium',
    }],
  });

  assert.equal(entry.verificationState, 'unverified');
  assert.match(entry.metadata.verificationError, /全文|读取/);
});

test('run evidence refuses stale or unverified Sources', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-stale-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, '.science', 'sources'), { recursive: true });
  const content = 'Current bytes with an old Source binding.';
  writeFileSync(path.join(workspace, '.science', 'sources', 'paper.md'), content, 'utf8');
  const contentHash = createHash('sha256').update(content).digest('hex');

  const entries = await verifyRunEvidenceEntries({
    workspace,
    sources: [verifiedSource(contentHash, { freshnessState: 'stale' })],
    entries: [{
      claim: 'The stale source supports this claim.',
      source: 'doi:10.1000/run-evidence',
      sourceContentHash: contentHash,
      locator: 'line:1',
      quote: 'Current bytes',
      confidence: 'high',
    }],
  });

  assert.equal(entries[0].verificationState, 'unverified');
  assert.match(entries[0].metadata.verificationError, /stale|过期/i);
});

test('re-verification checks the current full text and supersedes the stale record', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-reverify-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, '.science', 'sources'), { recursive: true });
  const content = '# Paper\n\nThe trial reports a reproducible improvement.\n';
  writeFileSync(path.join(workspace, '.science', 'sources', 'paper.md'), content, 'utf8');
  const contentHash = createHash('sha256').update(content).digest('hex');
  const source = verifiedSource(contentHash);
  const record = {
    id: 'evidence-old',
    sourceId: source.id,
    claim: 'The trial reports a reproducible improvement.',
    locator: 'line:3',
    quote: 'reproducible improvement',
    confidence: 'high',
    relation: 'supports',
    metadata: { verificationError: 'Earlier verification failed.' },
  };

  const entry = await reverifyRunEvidenceRecord({ workspace, sources: [source], record });

  assert.equal(entry.verificationState, 'verified');
  assert.equal(entry.supersedesId, record.id);
  assert.equal(entry.metadata.deterministicVerification.contentHash, contentHash);
  assert.equal(entry.metadata.verificationError, undefined);
});

test('failed re-verification records an unverified superseding version', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-evidence-reverify-fail-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, '.science', 'sources'), { recursive: true });
  const content = '# Paper\n\nThe trial reports a reproducible improvement.\n';
  writeFileSync(path.join(workspace, '.science', 'sources', 'paper.md'), content, 'utf8');
  const contentHash = createHash('sha256').update(content).digest('hex');
  const source = verifiedSource(contentHash);
  const record = {
    id: 'evidence-old',
    sourceId: source.id,
    claim: 'The trial reports an unsupported result.',
    locator: 'line:3',
    quote: 'unsupported result',
    confidence: 'high',
    relation: 'supports',
    metadata: {},
  };

  const entry = await reverifyRunEvidenceRecord({ workspace, sources: [source], record });

  assert.equal(entry.verificationState, 'unverified');
  assert.equal(entry.supersedesId, record.id);
  assert.match(entry.metadata.verificationError, /短引文/);
});
