const CHECKPOINT_DECISIONS = new Set(['continued', 'cancelled', 'allowed-once', 'rejected']);

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}不能为空。`);
  return value.trim();
}

export function createResearchRunCheckpoint(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Checkpoint 无效。');
  const checkpoint = {
    id: requiredText(value.id, 'Checkpoint ID '),
    type: requiredText(value.type, 'Checkpoint type '),
    trigger: requiredText(value.trigger, 'Checkpoint trigger '),
    risk: requiredText(value.risk, 'Checkpoint risk '),
    recommendation: requiredText(value.recommendation, 'Checkpoint recommendation '),
    estimatedTimeCost: requiredText(value.estimatedTimeCost, 'Checkpoint estimatedTimeCost '),
  };
  const options = Array.isArray(value.options)
    ? value.options.map((option) => requiredText(option, 'Checkpoint options')).slice(0, 8)
    : [];
  if (options.length < 2) throw new Error('Checkpoint options 至少需要两个可选项。');
  return {
    ...checkpoint,
    options,
    requestedAt: requiredText(value.requestedAt || new Date().toISOString(), 'Checkpoint requestedAt '),
  };
}

export function resolveResearchRunCheckpoint(checkpoint, {
  decision,
  rationale,
  decidedAt = new Date().toISOString(),
} = {}) {
  const current = createResearchRunCheckpoint(checkpoint);
  if (!CHECKPOINT_DECISIONS.has(decision)) throw new Error('Checkpoint decision 无效。');
  return {
    ...current,
    decision,
    rationale: requiredText(rationale, 'Checkpoint rationale '),
    decidedAt: requiredText(decidedAt, 'Checkpoint decidedAt '),
  };
}

export function researchRunCheckpointPrompt(checkpoint) {
  const current = createResearchRunCheckpoint(checkpoint);
  return [
    `Checkpoint: ${current.id} (${current.type})`,
    `Trigger: ${current.trigger}`,
    `Risk: ${current.risk}`,
    `Options: ${current.options.join(' / ')}`,
    `Recommendation: ${current.recommendation}`,
    `Estimated time/cost: ${current.estimatedTimeCost}`,
    `Requested at: ${current.requestedAt}`,
  ].join('\n');
}
