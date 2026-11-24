import assert from 'node:assert/strict';
import test from 'node:test';

import {
  auditClaimEvidence,
  EVIDENCE_STATUS_EXPLANATIONS,
  evidenceFreezeState,
  evidenceRecordStatus,
  normalizeEvidenceInput,
  summarizeEvidenceLedger,
} from '../../app/evidence-ledger.js';
import { renderEvidenceLedgerView } from '../../app/evidence-ledger-view.js';

const sources = [
  {
    id: 'source-1',
    title: 'Verified source',
    contentHash: 'a'.repeat(64),
    observedContentHash: 'a'.repeat(64),
    verificationState: 'verified',
    freshnessState: 'current',
  },
];

function record(overrides = {}) {
  return {
    id: 'evidence-1',
    sourceId: 'source-1',
    claim: 'The treatment improved the measured outcome.',
    locator: 'line:12',
    quote: 'The treatment improved the measured outcome.',
    sourceContentHash: 'a'.repeat(64),
    confidence: 'high',
    relation: 'supports',
    verificationState: 'verified',
    createdAt: '2026-11-22T01:00:00.000Z',
    ...overrides,
  };
}

test('evidence input normalization keeps the ledger contract bounded and explicit', () => {
  assert.deepEqual(normalizeEvidenceInput({
    claim: '  A supported claim.  ',
    locator: ' line:7 ',
    quote: '  Exact supporting text.  ',
    confidence: 'HIGH',
    relation: 'refutes',
    citationNumber: '4',
  }), {
    claim: 'A supported claim.',
    locator: 'line:7',
    quote: 'Exact supporting text.',
    confidence: 'high',
    relation: 'refutes',
    citationNumber: 4,
  });

  assert.equal(normalizeEvidenceInput({ claim: 'C', locator: 'line:1', quote: 'Q' }).confidence, 'medium');
  assert.equal(normalizeEvidenceInput({ claim: 'C', locator: 'line:1', quote: 'Q' }).relation, 'supports');
  assert.throws(() => normalizeEvidenceInput({ claim: '', locator: 'line:1', quote: 'Q' }), /claim/);
  assert.throws(() => normalizeEvidenceInput({ claim: 'C', locator: '', quote: 'Q' }), /locator/);
  assert.throws(() => normalizeEvidenceInput({ claim: 'C', locator: 'line:1', quote: '' }), /quote/);
  assert.throws(() => normalizeEvidenceInput({ claim: 'C', locator: 'line:1', quote: 'Q', confidence: 'certain' }), /confidence/);
  assert.throws(() => normalizeEvidenceInput({ claim: 'C', locator: 'line:1', quote: 'Q', relation: 'mentions' }), /relation/);
});

test('evidence status is derived from append-only corrections and the current source snapshot', () => {
  assert.equal(evidenceRecordStatus(record(), sources, []), 'verified');
  assert.equal(evidenceRecordStatus(record(), [{ ...sources[0], freshnessState: 'stale' }], []), 'stale');
  assert.equal(evidenceRecordStatus(record(), [{ ...sources[0], verificationState: 'unverified' }], []), 'unverified');
  assert.equal(evidenceRecordStatus(record(), [], []), 'source-missing');
  assert.equal(evidenceRecordStatus(record(), [{ ...sources[0], observedContentHash: 'b'.repeat(64) }], []), 'hash-mismatch');

  const superseded = record({ id: 'evidence-old' });
  const replacement = record({ id: 'evidence-new', supersedesId: 'evidence-old' });
  assert.equal(evidenceRecordStatus(superseded, sources, [superseded, replacement]), 'superseded');
  assert.equal(evidenceRecordStatus(replacement, sources, [superseded, replacement]), 'verified');

  const retracted = record({ id: 'evidence-retracted' });
  const retraction = record({
    id: 'evidence-retraction',
    claim: 'Retracted because the reported outcome was corrected.',
    locator: 'note:1',
    quote: 'Retracted because the reported outcome was corrected.',
    retractsId: 'evidence-retracted',
  });
  assert.equal(evidenceRecordStatus(retracted, sources, [retracted, retraction]), 'retracted');
  assert.equal(evidenceRecordStatus(retraction, sources, [retracted, retraction]), 'retraction');
});

test('ledger summary distinguishes evidence that may still authorize a citation', () => {
  const summary = summarizeEvidenceLedger([
    record({ id: 'verified-1' }),
    record({ id: 'partial-1', verificationState: 'partial' }),
    record({ id: 'missing-1', sourceId: 'missing-source' }),
    record({ id: 'old-1' }),
    record({ id: 'new-1', supersedesId: 'old-1' }),
    record({ id: 'withdrawn-1' }),
    record({ id: 'retraction-1', retractsId: 'withdrawn-1' }),
  ], sources);

  assert.deepEqual(summary, {
    total: 7,
    active: 3,
    verified: 2,
    partial: 1,
    unverified: 0,
    stale: 0,
    sourceMissing: 1,
    hashMismatch: 0,
    superseded: 1,
    retracted: 1,
    retraction: 1,
  });
});

test('Evidence Freeze is visible only when the Evidence stage is completed', () => {
  const graph = (status) => ({
    stages: [{ key: 'evidence', status }],
  });

  assert.equal(evidenceFreezeState(graph('completed')).frozen, true);
  assert.equal(evidenceFreezeState(graph('completed')).label, 'Evidence Freeze 已锁定');
  assert.equal(evidenceFreezeState(graph('current')).frozen, false);
  assert.equal(evidenceFreezeState(graph('current')).label, 'Evidence 可继续变更');
  assert.equal(evidenceFreezeState(graph('not-applicable')).state, 'not-applicable');
});

test('ledger view displays confidence and actionable verification explanations', () => {
  const view = renderEvidenceLedgerView({
    evidence: [record({
      verificationState: 'unverified',
      metadata: { verificationError: '短引文未出现在 locator 指向的来源内容中。' },
    })],
    sources,
    claims: [],
  });

  assert.match(view.html, /未核验/);
  assert.match(view.html, /高置信/);
  assert.match(view.html, /短引文未出现在 locator/);
  assert.match(view.html, /data-reverify-evidence/);
  assert.match(EVIDENCE_STATUS_EXPLANATIONS.stale, /刷新|重新核验/);
});


test('claim audit flags active one-sided relations including context', () => {
  const sources = [{
    id: 'source-1', contentHash: 'a'.repeat(64), observedContentHash: 'a'.repeat(64),
    verificationState: 'verified', freshnessState: 'current',
  }];
  const evidence = [
    record({ id: 'e1' }),
    record({ id: 'e2' }),
    record({ id: 'e3' }),
    record({ id: 'e4' }),
    record({ id: 'e5' }),
    record({ id: 'stale', sourceId: 'missing-source' }),
  ];
  const audit = auditClaimEvidence([
    { id: 'support-context', text: 'Support plus context.', evidenceLinks: [{ evidenceId: 'e1', relation: 'supports' }, { evidenceId: 'e5', relation: 'context' }] },
    { id: 'refute-context', text: 'Refute plus context.', evidenceLinks: [{ evidenceId: 'e2', relation: 'refutes' }, { evidenceId: 'e5', relation: 'context' }] },
    { id: 'balanced', text: 'Both sides.', evidenceLinks: [{ evidenceId: 'e3', relation: 'supports' }, { evidenceId: 'e4', relation: 'refutes' }] },
    { id: 'stale-only', text: 'Stale evidence only.', evidenceLinks: [{ evidenceId: 'stale', relation: 'supports' }] },
    { id: 'context-only', text: 'Context only.', evidenceLinks: [{ evidenceId: 'e5', relation: 'context' }] },
  ], evidence, sources);
  assert.deepEqual(audit.oneSided.map((claim) => claim.claimId), ['support-context', 'refute-context']);
});
