import {
  EVIDENCE_CONFIDENCE_LABELS,
  EVIDENCE_RELATION_LABELS,
  EVIDENCE_STATUS_EXPLANATIONS,
  EVIDENCE_STATUS_LABELS,
  evidenceFreezeState,
  evidenceRecordStatus,
  summarizeEvidenceLedger,
} from './evidence-ledger.js';

export function renderEvidenceLedgerView({
  evidence = [],
  sources = [],
  claims = [],
  claimAudit = { oneSided: [] },
  stageGraph = null,
  escapeHTML = (value) => String(value ?? ''),
}) {
  const summary = summarizeEvidenceLedger(evidence, sources);
  const freeze = evidenceFreezeState(stageGraph);
  const reviewCount = summary.stale + summary.sourceMissing + summary.hashMismatch;
  const oneSidedCount = claimAudit?.oneSided?.length || 0;
  if (!evidence.length) {
    return {
      countText: `${summary.active} active / ${summary.total} total`,
      freeze,
      summaryText: '尚未记录可核验证据。',
      html: '<div class="source-empty">Evidence Ledger 为空。研究运行完成后，通过来源绑定审计的证据会出现在这里。</div>',
    };
  }
  const html = evidence.slice().reverse().map((record) => {
    const status = evidenceRecordStatus(record, sources, evidence);
    const relation = EVIDENCE_RELATION_LABELS[record.relation] || record.relation || '证据';
    const confidence = EVIDENCE_CONFIDENCE_LABELS[record.confidence] || record.confidence || '未标注置信度';
    const explanation = record.metadata?.verificationError
      || EVIDENCE_STATUS_EXPLANATIONS[status]
      || '证据状态不可解释。';
    const locator = record.locator ? ` · ${record.locator}` : '';
    const canRevise = !record.retractsId && !['superseded', 'retracted', 'retraction'].includes(status);
    const canReverify = ['stale', 'hash-mismatch', 'unverified'].includes(status);
    const linkedClaims = claims.flatMap((claim) => claim.evidenceLinks
      .filter((link) => link.evidenceId === record.id)
      .map((link) => ({ claim: claim.text, relation: link.relation })));
    return `
      <article class="evidence-row" data-status="${escapeHTML(status)}">
        <div class="evidence-row-heading">
          <span class="evidence-relation">${escapeHTML(relation)}</span>
          <span class="evidence-confidence">${escapeHTML(confidence)}</span>
          <span class="evidence-status">${escapeHTML(EVIDENCE_STATUS_LABELS[status] || status)}</span>
        </div>
        <p class="evidence-claim">${escapeHTML(record.claim)}</p>
        <p class="evidence-explanation">${escapeHTML(explanation)}</p>
        <div class="evidence-source">${escapeHTML(record.sourceTitle || record.sourceReference || 'Source unavailable')}${escapeHTML(locator)}</div>
        ${record.quote ? `<blockquote class="evidence-quote">${escapeHTML(record.quote)}</blockquote>` : ''}
        ${record.supersedesId ? `<div class="evidence-link">更正 ${escapeHTML(record.supersedesId)}</div>` : ''}
        ${record.retractsId ? `<div class="evidence-link">撤回 ${escapeHTML(record.retractsId)}</div>` : ''}
        ${linkedClaims.map((link) => `<div class="evidence-claim-link">${escapeHTML(EVIDENCE_RELATION_LABELS[link.relation] || link.relation)} · ${escapeHTML(link.claim)}</div>`).join('')}
        ${canRevise ? `<div class="evidence-actions">${canReverify ? `<button type="button" data-reverify-evidence="${escapeHTML(record.id)}">重新核验</button>` : ''}<button type="button" data-correct-evidence="${escapeHTML(record.id)}">更正</button><button type="button" data-retract-evidence="${escapeHTML(record.id)}">撤回</button></div>` : ''}
      </article>
    `;
  }).join('');
  return {
    countText: `${summary.active} active / ${summary.total} total`,
    freeze,
    summaryText: `${summary.verified} 条可引用 · ${summary.partial + summary.unverified} 条待核验 · ${reviewCount} 条需复核${oneSidedCount ? ` · ${oneSidedCount} 条单侧主张` : ''}`,
    html,
  };
}
