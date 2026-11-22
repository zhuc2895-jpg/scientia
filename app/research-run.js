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

export function isRunAwaitingResolution(status) {
  return status === 'interrupted' || status === 'waiting-checkpoint';
}

export function createRunAuditMetadata({
  modelRouting,
  promptVersion,
  budget,
  projectContext,
} = {}) {
  return {
    modelRouting: modelRouting && typeof modelRouting === 'object' ? { ...modelRouting } : {},
    promptVersion: typeof promptVersion === 'string' && promptVersion ? promptVersion : null,
    budget: budget && typeof budget === 'object' ? { ...budget } : {},
    projectContext: projectContext && typeof projectContext === 'object' ? { ...projectContext } : {},
  };
}

export function mergeRunAuditMetadata(existing = {}, patch = {}) {
  const current = createRunAuditMetadata(existing);
  return {
    modelRouting: patch.modelRouting === undefined ? current.modelRouting : createRunAuditMetadata({ modelRouting: patch.modelRouting }).modelRouting,
    promptVersion: patch.promptVersion === undefined ? current.promptVersion : createRunAuditMetadata({ promptVersion: patch.promptVersion }).promptVersion,
    budget: patch.budget === undefined ? current.budget : createRunAuditMetadata({ budget: patch.budget }).budget,
    projectContext: patch.projectContext === undefined
      ? current.projectContext
      : createRunAuditMetadata({ projectContext: patch.projectContext }).projectContext,
  };
}

export function resolveModelRouting(config = {}, mode = 'auto') {
  const configuredProvider = typeof config.provider === 'string' && config.provider.trim()
    ? config.provider.trim()
    : null;
  const provider = configuredProvider || (config.baseUrl ? 'openai-compatible' : 'deepseek-official');
  return {
    provider,
    model: typeof config.model === 'string' && config.model.trim() ? config.model.trim() : 'deepseek-v4-flash',
    profile: typeof config.harnessProfile === 'string' && config.harnessProfile.trim()
      ? config.harnessProfile.trim()
      : 'sdk-minimal',
    mode: typeof mode === 'string' && mode ? mode : 'auto',
  };
}

function compactPatch(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

export function runtimeEventTransition(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'ready') {
    return {
      status: 'running',
      patch: compactPatch({
        manifestPath: event.research?.manifestPath,
        auditMetadata: {
          modelRouting: event.research?.modelRouting,
          promptVersion: event.research?.promptVersion,
          budget: event.research?.budget,
        },
      }),
    };
  }
  if (event.type === 'step') {
    return { status: null, patch: { lastStep: event.label || null } };
  }
  if (event.type === 'checkpoint') {
    return {
      status: 'waiting-checkpoint',
      patch: compactPatch({
        checkpoint: event.checkpoint,
        usage: event.usage,
        manifestPath: event.run?.manifestPath,
      }),
    };
  }
  const statusByEvent = {
    result: 'completed',
    cancelled: 'cancelled',
    interrupted: 'interrupted',
    error: 'failed',
    timeout: 'failed',
  };
  const status = statusByEvent[event.type];
  if (!status) return null;
  return {
    status,
    patch: compactPatch({
      usage: event.usage,
      error: event.message,
      manifestPath: event.run?.manifestPath,
      budget: event.run?.budget,
    }),
  };
}

export function createResearchRunRecord({
  runId,
  conversationId,
  projectId,
  status = 'queued',
  createdAt = new Date().toISOString(),
  manifestPath = null,
  auditMetadata,
  modelRouting = {},
  promptVersion = null,
  budget = {},
  projectContext = {},
  continuationOfRunId = null,
} = {}) {
  if (!isResearchRunStatus(status)) throw new Error('Research Run 状态无效。');
  const audit = createRunAuditMetadata(auditMetadata || {
    modelRouting,
    promptVersion,
    budget,
    projectContext,
  });
  return {
    runId: requiredIdentifier(runId, 'Research Run ID '),
    conversationId: requiredIdentifier(conversationId, 'Conversation ID '),
    projectId: requiredIdentifier(projectId, 'Research Project ID '),
    status,
    manifestPath,
    ...audit,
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
  auditMetadata,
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
  if (auditMetadata !== undefined) {
    Object.assign(next, mergeRunAuditMetadata(run, auditMetadata));
  } else if (budget !== undefined || modelRouting !== undefined || promptVersion !== undefined || projectContext !== undefined) {
    Object.assign(next, createRunAuditMetadata({
      modelRouting: modelRouting === undefined ? run.modelRouting : modelRouting,
      promptVersion: promptVersion === undefined ? run.promptVersion : promptVersion,
      budget: budget === undefined ? run.budget : budget,
      projectContext: projectContext === undefined ? run.projectContext : projectContext,
    }));
  }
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
