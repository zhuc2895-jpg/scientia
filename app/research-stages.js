export const RESEARCH_STAGES = Object.freeze([
  {
    key: 'scoping',
    englishLabel: 'Scoping',
    label: '界定',
    description: '确定研究问题、边界、方法约束与成功标准。',
  },
  {
    key: 'evidence',
    englishLabel: 'Evidence',
    label: '证据',
    description: '建立 Source Library、Active Source Set 与 Evidence Ledger。',
  },
  {
    key: 'inquiry',
    englishLabel: 'Inquiry',
    label: '探究',
    description: '开展文献、数据、计算或实验探究并记录研究轨迹。',
  },
  {
    key: 'synthesis',
    englishLabel: 'Synthesis',
    label: '综合',
    description: '综合证据、处理冲突并收敛可辩护的研究主张。',
  },
  {
    key: 'manuscript',
    englishLabel: 'Manuscript',
    label: '写作',
    description: '组织稿件、图表、引用与可复现的论文源文件。',
  },
  {
    key: 'release',
    englishLabel: 'Release',
    label: '发布',
    description: '执行 Release Audit，形成可核验的 Paper Package。',
  },
]);

const STAGE_KEYS = new Set(RESEARCH_STAGES.map((stage) => stage.key));
const REOPENABLE_STAGE_KEYS = new Set(['evidence', 'inquiry', 'synthesis']);
const TERMINAL_STATUSES = new Set(['completed', 'not-applicable']);
const SCOPING_STAGE_KEY = 'scoping';
const MAX_REASON_LENGTH = 500;

function stageIndex(key) {
  return RESEARCH_STAGES.findIndex((stage) => stage.key === key);
}

function normalizeStageKey(value) {
  if (typeof value !== 'string' || !STAGE_KEYS.has(value)) {
    throw new Error('Research 阶段无效。');
  }
  return value;
}

function normalizeReason(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('将 Research Stage 标记为不适用时必须记录原因。');
  }
  const reason = value.trim();
  if (reason.length > MAX_REASON_LENGTH) {
    throw new Error(`Research Stage 不适用原因不能超过 ${MAX_REASON_LENGTH} 个字符。`);
  }
  return reason;
}

function normalizeStoredTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value;
}

function normalizeVersion(value) {
  const version = Number(value);
  return Number.isInteger(version) && version > 0 ? version : null;
}

function normalizeArtifactVersions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      artifactId: typeof item.artifactId === 'string' ? item.artifactId : '',
      versionId: typeof item.versionId === 'string' ? item.versionId : '',
      versionNumber: normalizeVersion(item.versionNumber),
      contentHash: typeof item.contentHash === 'string' ? item.contentHash.toLowerCase() : '',
    }))
    .filter((item) => item.artifactId && item.versionId && item.versionNumber && item.contentHash);
}

function createResearchStageRecord({
  status,
  updatedAt = null,
  completedAt = null,
  notApplicableReason = null,
  charterVersion = null,
  artifactVersions = [],
}) {
  const normalizedUpdatedAt = normalizeStoredTimestamp(updatedAt);
  return {
    status,
    updatedAt: normalizedUpdatedAt,
    completedAt: status === 'completed'
      ? normalizeStoredTimestamp(completedAt) || normalizedUpdatedAt
      : null,
    notApplicableReason: status === 'not-applicable' ? notApplicableReason : null,
    charterVersion: status === 'completed' ? normalizeVersion(charterVersion) : null,
    artifactVersions: status === 'completed' ? normalizeArtifactVersions(artifactVersions) : [],
  };
}

function normalizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const updatedAt = normalizeStoredTimestamp(record.updatedAt);
  if (record.status === 'completed') {
    return createResearchStageRecord({
      status: 'completed',
      updatedAt,
      completedAt: record.completedAt,
      charterVersion: record.charterVersion,
      artifactVersions: record.artifactVersions,
    });
  }
  if (record.status === 'not-applicable' || record.status === 'not_applicable') {
    let reason = null;
    try {
      reason = normalizeReason(record.notApplicableReason);
    } catch {
      return null;
    }
    return createResearchStageRecord({
      status: 'not-applicable',
      updatedAt,
      notApplicableReason: reason,
    });
  }
  return null;
}

function firstUnresolvedStageKey(stages) {
  return RESEARCH_STAGES.find((stage) => !TERMINAL_STATUSES.has(stages[stage.key]?.status))?.key || null;
}

function nextUnresolvedStageKey(stages, fromIndex) {
  return RESEARCH_STAGES.slice(fromIndex + 1)
    .find((stage) => !TERMINAL_STATUSES.has(stages[stage.key]?.status))?.key || null;
}

function hasUnresolvedPrerequisites(stages, currentStageKey) {
  const currentIndex = stageIndex(currentStageKey);
  return currentIndex > 0 && RESEARCH_STAGES.slice(0, currentIndex)
    .some((stage) => !TERMINAL_STATUSES.has(stages[stage.key]?.status));
}

export function createInitialResearchStageState() {
  return {
    currentStageKey: 'scoping',
    stages: {},
  };
}

export function normalizeResearchStageState(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const sourceStages = source.stages && typeof source.stages === 'object' && !Array.isArray(source.stages)
    ? source.stages
    : {};
  const stages = {};
  for (const stage of RESEARCH_STAGES) {
    const record = normalizeRecord(sourceStages[stage.key]);
    if (record) stages[stage.key] = record;
  }

  let currentStageKey = typeof source.currentStageKey === 'string' && STAGE_KEYS.has(source.currentStageKey)
    ? source.currentStageKey
    : firstUnresolvedStageKey(stages);
  if (currentStageKey && (
    stages[currentStageKey]?.status === 'not-applicable'
    || hasUnresolvedPrerequisites(stages, currentStageKey)
  )) {
    currentStageKey = firstUnresolvedStageKey(stages);
  }
  if (currentStageKey && stages[currentStageKey]?.status !== 'completed') {
    // A non-terminal current stage invalidates every downstream completion record.
    for (const stage of RESEARCH_STAGES.slice(stageIndex(currentStageKey))) delete stages[stage.key];
  }
  if (!currentStageKey) currentStageKey = null;

  return { currentStageKey, stages };
}

function advanceAfterStage(state, completedIndex) {
  return {
    ...state,
    currentStageKey: nextUnresolvedStageKey(state.stages, completedIndex),
  };
}

export function completeResearchStage(state, stageKey, {
  completedAt = new Date().toISOString(),
  charterApproved = false,
  charterVersion = null,
  artifactVersions = [],
} = {}) {
  const key = normalizeStageKey(stageKey);
  if (key === SCOPING_STAGE_KEY && !charterApproved) {
    throw new Error('Scoping 必须基于已批准的 Research Charter 才能完成。');
  }
  const normalized = normalizeResearchStageState(state);
  if (normalized.currentStageKey !== key) {
    const current = RESEARCH_STAGES.find((stage) => stage.key === normalized.currentStageKey);
    throw new Error(`只能推进当前阶段；当前阶段是 ${current?.englishLabel || '无'}。`);
  }
  const updatedAt = normalizeStoredTimestamp(completedAt) || new Date().toISOString();
  const updated = {
    ...normalized,
    stages: {
      ...normalized.stages,
      [key]: createResearchStageRecord({
        status: 'completed',
        updatedAt,
        charterVersion: key === SCOPING_STAGE_KEY ? charterVersion : null,
        artifactVersions,
      }),
    },
  };
  return advanceAfterStage(updated, stageIndex(key));
}

export function markResearchStageNotApplicable(state, stageKey, reason, { markedAt = new Date().toISOString() } = {}) {
  const key = normalizeStageKey(stageKey);
  if (key === SCOPING_STAGE_KEY) {
    throw new Error('Scoping 需要批准的 Research Charter，不能标记为不适用。');
  }
  if (key === 'evidence') {
    throw new Error('Evidence Freeze 是强制 Gate，Evidence 不能标记为不适用。');
  }
  const normalizedReason = normalizeReason(reason);
  const normalized = normalizeResearchStageState(state);
  if (normalized.currentStageKey !== key) {
    const current = RESEARCH_STAGES.find((stage) => stage.key === normalized.currentStageKey);
    throw new Error(`只能跳过当前阶段；当前阶段是 ${current?.englishLabel || '无'}。`);
  }
  if (normalized.stages[key]?.status === 'completed') {
    throw new Error('已完成阶段不能标记为不适用。');
  }
  const updatedAt = normalizeStoredTimestamp(markedAt) || new Date().toISOString();
  const updated = {
    ...normalized,
    stages: {
      ...normalized.stages,
      [key]: createResearchStageRecord({
        status: 'not-applicable',
        updatedAt,
        notApplicableReason: normalizedReason,
      }),
    },
  };
  return advanceAfterStage(updated, stageIndex(key));
}

export function reopenResearchStage(state, stageKey, { reopenedAt = new Date().toISOString() } = {}) {
  const key = normalizeStageKey(stageKey);
  const normalized = normalizeResearchStageState(state);
  if (!REOPENABLE_STAGE_KEYS.has(key)) {
    throw new Error('只有 Evidence、Inquiry 和 Synthesis 可以重新进入。');
  }
  if (normalized.stages[key]?.status !== 'completed') {
    throw new Error('只有已完成阶段可以重新进入。');
  }
  if (normalized.currentStageKey === SCOPING_STAGE_KEY) {
    throw new Error('Research Charter 必须在 Scoping Gate 重新批准后才能进入后续阶段。');
  }
  return {
    ...normalized,
    currentStageKey: key,
    stages: {
      ...normalized.stages,
      [key]: {
        ...normalized.stages[key],
        updatedAt: normalizeStoredTimestamp(reopenedAt) || new Date().toISOString(),
      },
    },
  };
}

export function buildResearchStageGraph(value, { charterApproved = false, charterVersion = null } = {}) {
  const state = normalizeResearchStageState(value);
  const currentIndex = stageIndex(state.currentStageKey);
  const currentStageDefinition = RESEARCH_STAGES[currentIndex] || null;
  const stages = RESEARCH_STAGES.map((definition, index) => {
    const record = state.stages[definition.key] || null;
    const isCurrent = definition.key === state.currentStageKey;
    const isCompleted = record?.status === 'completed';
    const isNotApplicable = record?.status === 'not-applicable';
    const status = isCurrent ? 'current' : isCompleted ? 'completed' : isNotApplicable ? 'not-applicable' : 'pending';
    let lockReason = '';
    if (status === 'pending') {
      if (currentStageDefinition) {
        lockReason = index > currentIndex
          ? `需先完成或标记不适用 ${currentStageDefinition.englishLabel}。`
          : `需重新处理 ${definition.englishLabel} 的缺失完成记录。`;
      } else {
        lockReason = 'Research Stage 图中没有当前阶段，请先重新进入一个已完成阶段。';
      }
    }
    return {
      ...definition,
      index,
      status,
      isCurrent,
      isCompleted,
      isNotApplicable,
      canReopen: isCompleted
        && REOPENABLE_STAGE_KEYS.has(definition.key)
        && state.currentStageKey !== SCOPING_STAGE_KEY,
      isLocked: status === 'pending',
      lockReason,
      completedAt: record?.completedAt || null,
      notApplicableReason: record?.notApplicableReason || null,
      charterVersion: record?.charterVersion || null,
      artifactVersions: record?.artifactVersions || [],
    };
  });
  const currentStage = stages.find((stage) => stage.isCurrent) || null;
  const nextUnresolvedKey = currentIndex >= 0 ? nextUnresolvedStageKey(state.stages, currentIndex) : null;
  const nextUnresolved = RESEARCH_STAGES.find((stage) => stage.key === nextUnresolvedKey) || null;
  const nextAction = currentStage?.key === SCOPING_STAGE_KEY
    ? {
        type: 'charter',
        stageKey: currentStage.key,
        allowedActions: ['review-charter'],
        label: charterApproved
          ? `批准 Research Charter${charterVersion ? ` v${charterVersion}` : ''} 并进入 Evidence`
          : '审阅 Research Charter',
        description: charterApproved
          ? `Research Charter${charterVersion ? ` v${charterVersion}` : ''} 已批准。通过 Scoping Gate 后，Evidence 才会解锁。`
          : 'Science Agent 会根据自然语言研究请求起草 Research Charter；你必须审阅并批准后，Research Project 才能进入 Evidence。',
      }
    : currentStage
      ? {
          type: 'advance',
          stageKey: currentStage.key,
          allowedActions: currentStage.isCompleted ? ['complete'] : ['complete', 'not-applicable'],
          label: currentStage.isCompleted ? `完成 ${currentStage.englishLabel} 复核` : `完成 ${currentStage.englishLabel}`,
          description: currentStage.isCompleted
            ? `该阶段保留完成记录。完成本次复核后，${nextUnresolved?.englishLabel || 'Research Stage 图'}将成为下一步。`
            : `完成 ${currentStage.englishLabel} 后，${nextUnresolved?.englishLabel || 'Research Stage 图'}将成为当前阶段；也可以记录原因并将此阶段标记为不适用。`,
        }
      : {
        type: 'complete',
        stageKey: null,
        allowedActions: [],
        label: '所有阶段已处理',
        description: '所有 Research Stage 均已完成或标记为不适用。',
      };

  return {
    currentStageKey: state.currentStageKey,
    currentStage,
    stages,
    nextAction,
    progress: {
      completed: stages.filter((stage) => stage.isCompleted).length,
      notApplicable: stages.filter((stage) => stage.isNotApplicable).length,
      pending: stages.filter((stage) => stage.status === 'pending').length,
      total: stages.length,
    },
  };
}
