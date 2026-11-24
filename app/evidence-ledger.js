export const EVIDENCE_STATUS_LABELS = Object.freeze({
  verified: '可引用',
  partial: '部分支持',
  unverified: '未核验',
  stale: '来源已变更',
  'source-missing': '来源已移除',
  'hash-mismatch': '内容哈希不符',
  superseded: '已被更正',
  retracted: '已撤回',
  retraction: '撤回记录',
  invalid: '无效记录',
});

export const EVIDENCE_STATUS_EXPLANATIONS = Object.freeze({
  verified: '定位、短引文与当前内容哈希均已核验。',
  partial: '目前只有部分证据支持该主张；请核对全文定位或补充证据。',
  unverified: '尚未通过定位、短引文与内容哈希的确定性核验。',
  stale: '来源内容已变化；请刷新来源并重新核验依赖证据。',
  'source-missing': '来源已从 Source Library 移除；请重新登记来源。',
  'hash-mismatch': '证据绑定的是旧内容版本；请重新核验当前版本。',
  superseded: '该证据已被后续更正记录替代。',
  retracted: '该证据已被撤回，不再可用于支持主张。',
  retraction: '这是一条撤回审计记录。',
  invalid: '证据记录结构无效；请重新采集。',
});

export const EVIDENCE_CONFIDENCE_LABELS = Object.freeze({
  high: '高置信',
  medium: '中置信',
  low: '低置信',
});

export const EVIDENCE_RELATIONS = Object.freeze(['supports', 'refutes', 'mixed', 'context']);
export const EVIDENCE_RELATION_LABELS = Object.freeze({
  supports: '支持',
  refutes: '反驳',
  mixed: '混合',
  context: '背景',
});
const CONFIDENCE_VALUES = new Set(['high', 'medium', 'low']);
const RELATION_VALUES = new Set(EVIDENCE_RELATIONS);
const MAX_CLAIM_LENGTH = 4000;
const MAX_LOCATOR_LENGTH = 1000;
const MAX_QUOTE_LENGTH = 4000;

function requiredText(value, name, maxLength) {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (!text) throw new Error(`Evidence ${name} 不能为空。`);
  if (text.length > maxLength) throw new Error(`Evidence ${name} 不能超过 ${maxLength} 个字符。`);
  return text;
}

function normalizeCitationNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 99999) {
    throw new Error('Evidence citationNumber 必须是正整数。');
  }
  return number;
}

export function normalizeEvidenceInput(value = {}) {
  const confidence = typeof value.confidence === 'string' ? value.confidence.trim().toLowerCase() : 'medium';
  if (!CONFIDENCE_VALUES.has(confidence)) {
    throw new Error('Evidence confidence 必须是 high、medium 或 low。');
  }
  const relation = typeof value.relation === 'string' ? value.relation.trim().toLowerCase() : 'supports';
  if (!RELATION_VALUES.has(relation)) {
    throw new Error('Evidence relation 必须是 supports、refutes、mixed 或 context。');
  }
  return {
    claim: requiredText(value.claim, 'claim', MAX_CLAIM_LENGTH),
    locator: requiredText(value.locator, 'locator', MAX_LOCATOR_LENGTH),
    quote: requiredText(value.quote, 'quote', MAX_QUOTE_LENGTH),
    confidence,
    relation,
    citationNumber: normalizeCitationNumber(value.citationNumber),
  };
}

export function evidenceSourceStatus(source, expectedContentHash = null) {
  if (!source) return 'source-missing';
  if (source.freshnessState !== 'current') return 'stale';
  if (source.verificationState !== 'verified') return 'unverified';
  const currentHash = String(source.observedContentHash || source.contentHash || '').trim().toLowerCase();
  if (!currentHash) return 'hash-mismatch';
  if (expectedContentHash && String(expectedContentHash).trim().toLowerCase() !== currentHash) return 'hash-mismatch';
  return 'valid';
}

export function evidenceRecordStatus(record, sources = [], records = []) {
  if (!record || typeof record !== 'object') return 'invalid';
  if (record.retractsId) return 'retraction';
  if (records.some((candidate) => candidate?.retractsId === record.id)) return 'retracted';
  if (records.some((candidate) => candidate?.supersedesId === record.id)) return 'superseded';

  const source = sources.find((candidate) => candidate?.id === record.sourceId);
  const sourceStatus = evidenceSourceStatus(source, record.sourceContentHash);
  if (sourceStatus !== 'valid') return sourceStatus;
  if (record.verificationState === 'partial') return 'partial';
  if (record.verificationState !== 'verified') return 'unverified';
  return 'verified';
}

const ACTIVE_EVIDENCE_STATUSES = new Set(['verified', 'partial', 'unverified']);
const SUMMARY_FIELD_BY_STATUS = Object.freeze({
  verified: 'verified',
  partial: 'partial',
  unverified: 'unverified',
  stale: 'stale',
  'source-missing': 'sourceMissing',
  'hash-mismatch': 'hashMismatch',
  superseded: 'superseded',
  retracted: 'retracted',
  retraction: 'retraction',
});

export function summarizeEvidenceLedger(records = [], sources = []) {
  const normalizedRecords = Array.isArray(records) ? records.filter((record) => record && typeof record === 'object') : [];
  const summary = {
    total: normalizedRecords.length,
    active: 0,
    verified: 0,
    partial: 0,
    unverified: 0,
    stale: 0,
    sourceMissing: 0,
    hashMismatch: 0,
    superseded: 0,
    retracted: 0,
    retraction: 0,
  };
  for (const record of normalizedRecords) {
    const status = evidenceRecordStatus(record, sources, normalizedRecords);
    const summaryField = SUMMARY_FIELD_BY_STATUS[status];
    if (!summaryField) continue;
    summary[summaryField] += 1;
    if (ACTIVE_EVIDENCE_STATUSES.has(status)) summary.active += 1;
  }
  return summary;
}

export function evidenceFreezeState(stageGraph) {
  const evidenceStage = Array.isArray(stageGraph?.stages)
    ? stageGraph.stages.find((stage) => stage?.key === 'evidence')
    : null;
  if (evidenceStage?.status === 'completed') {
    return { state: 'frozen', frozen: true, label: 'Evidence Freeze 已锁定' };
  }
  if (evidenceStage?.status === 'not-applicable') {
    return { state: 'not-applicable', frozen: false, label: 'Evidence 已标记不适用' };
  }
  return { state: 'open', frozen: false, label: 'Evidence 可继续变更' };
}


export function auditClaimEvidence(claims = [], evidence = [], sources = []) {
  const evidenceById = new Map(evidence.map((record) => [record.id, record]));
  const oneSided = [];
  for (const claim of Array.isArray(claims) ? claims : []) {
    const sides = new Set();
    for (const link of claim.evidenceLinks || []) {
      const record = evidenceById.get(link.evidenceId);
      if (!record) continue;
      const status = evidenceRecordStatus(record, sources, evidence);
      if (!['verified', 'partial'].includes(status)) continue;
      if (link.relation === 'supports' || link.relation === 'refutes') sides.add(link.relation);
      if (link.relation === 'mixed') {
        sides.add('supports');
        sides.add('refutes');
      }
    }
    if (sides.size === 1) {
      oneSided.push({
        claimId: claim.id,
        text: claim.text,
        relation: [...sides][0],
      });
    }
  }
  return { oneSided };
}
