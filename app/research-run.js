export const RESEARCH_RUN_STATUSES = Object.freeze([
  'queued',
  'running',
  'waiting-checkpoint',
  'interrupted',
  'completed',
  'failed',
  'cancelled',
]);

export const TERMINAL_RESEARCH_RUN_STATUSES = Object.freeze([
  'completed',
  'failed',
  'cancelled',
]);

export const UNFINISHED_RESEARCH_RUN_STATUSES = Object.freeze([
  'queued',
  'running',
  'waiting-checkpoint',
]);

const TRANSITIONS = Object.freeze({
  queued: new Set(['running', 'interrupted', 'failed', 'cancelled']),
  running: new Set(['waiting-checkpoint', 'interrupted', 'completed', 'failed', 'cancelled']),
  'waiting-checkpoint': new Set(['running', 'interrupted', 'failed', 'cancelled']),
  interrupted: new Set(['completed', 'failed', 'cancelled']),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
});

function requiredIdentifier(value, label) {
  if (typeof value !== 'string' || !value || value.length > 200) throw new Error(`${label}无效。`);
  return value;
}

export function isResearchRunStatus(value) {
  return RESEARCH_RUN_STATUSES.includes(value);
}

export function isTerminalResearchRun(status) {
  return TERMINAL_RESEARCH_RUN_STATUSES.includes(status);
}

export function isUnfinishedResearchRun(status) {
  return UNFINISHED_RESEARCH_RUN_STATUSES.includes(status);
}

export function createResearchRunRecord({
  runId,
  conversationId,
  projectId,
  status = 'queued',
  createdAt = new Date().toISOString(),
  manifestPath = null,
  modelRouting = {},
  promptVersion = null,
  budget = {},
  projectContext = {},
  continuationOfRunId = null,
} = {}) {
  if (!isResearchRunStatus(status)) throw new Error('Research Run 状态无效。');
  return {
    runId: requiredIdentifier(runId, 'Research Run ID '),
    conversationId: requiredIdentifier(conversationId, 'Conversation ID '),
    projectId: requiredIdentifier(projectId, 'Research Project ID '),
    status,
    manifestPath,
    modelRouting: modelRouting && typeof modelRouting === 'object' ? { ...modelRouting } : {},
    promptVersion: typeof promptVersion === 'string' ? promptVersion : null,
    budget: budget && typeof budget === 'object' ? { ...budget } : {},
    projectContext: projectContext && typeof projectContext === 'object' ? { ...projectContext } : {},
    continuationOfRunId: typeof continuationOfRunId === 'string' ? continuationOfRunId : null,
    continuedByRunId: null,
    resolution: null,
    checkpoint: null,
    lastStep: null,
    usage: null,
    error: null,
    createdAt,
    updatedAt: createdAt,
    queuedAt: status === 'queued' ? createdAt : null,
    startedAt: null,
    checkpointedAt: null,
    interruptedAt: null,
    finishedAt: null,
    statusHistory: [{ status, at: createdAt }],
  };
}

export function transitionResearchRun(run, nextStatus, {
  at = new Date().toISOString(),
  manifestPath,
  lastStep,
  checkpoint,
  usage,
  error,
  budget,
  modelRouting,
  promptVersion,
  projectContext,
  metadata,
} = {}) {
  if (!run || typeof run !== 'object') throw new Error('Research Run 记录无效。');
  if (!isResearchRunStatus(run.status)) throw new Error('Research Run 当前状态无效。');
  if (!isResearchRunStatus(nextStatus)) throw new Error('Research Run 目标状态无效。');
  if (run.status !== nextStatus && !TRANSITIONS[run.status]?.has(nextStatus)) {
    throw new Error(`Research Run 不能从 ${run.status} 转换到 ${nextStatus}。`);
  }

  const next = {
    ...run,
    status: nextStatus,
    updatedAt: at,
    statusHistory: run.status === nextStatus
      ? [...(run.statusHistory || [])]
      : [...(run.statusHistory || []), { status: nextStatus, at }],
  };
  if (manifestPath !== undefined) next.manifestPath = manifestPath;
  if (lastStep !== undefined) next.lastStep = lastStep;
  if (checkpoint !== undefined) next.checkpoint = checkpoint;
  if (usage !== undefined) next.usage = usage;
  if (budget !== undefined) next.budget = budget && typeof budget === 'object' ? { ...budget } : {};
  if (modelRouting !== undefined) next.modelRouting = modelRouting && typeof modelRouting === 'object' ? { ...modelRouting } : {};
  if (promptVersion !== undefined) next.promptVersion = typeof promptVersion === 'string' ? promptVersion : null;
  if (projectContext !== undefined) next.projectContext = projectContext && typeof projectContext === 'object' ? { ...projectContext } : {};
  if (error !== undefined) next.error = error;
  if (metadata && typeof metadata === 'object') next.metadata = { ...(run.metadata || {}), ...metadata };

  if (nextStatus === 'running' && !next.startedAt) next.startedAt = at;
  if (nextStatus === 'waiting-checkpoint') next.checkpointedAt = at;
  if (nextStatus === 'interrupted') next.interruptedAt = at;
  if (isTerminalResearchRun(nextStatus)) next.finishedAt = at;
  return next;
}

export function recoverInterruptedResearchRun(run, { recoveredAt = new Date().toISOString() } = {}) {
  if (!isUnfinishedResearchRun(run?.status)) return run;
  return transitionResearchRun(run, 'interrupted', {
    at: recoveredAt,
    metadata: { recoveryReason: 'application-restart' },
  });
}
