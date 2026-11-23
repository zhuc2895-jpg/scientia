import fs from 'node:fs/promises';
import path from 'node:path';

export class DuplicateRunManifestError extends Error {
  constructor() {
    super('Run Manifest 身份重复，拒绝猜测。');
    this.code = 'duplicate_run_manifest';
  }
}

function safeIdentifier(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`${label}无效。`);
  }
  return value;
}

export async function readRunManifest({ workspace, conversationId, runId }) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('研究工作区无效。');
  const safeConversationId = safeIdentifier(conversationId, '会话 ID');
  const safeRunId = safeIdentifier(runId, '运行 ID');
  const relativePath = path.posix.join('.science', 'runs', safeConversationId, safeRunId, 'manifest.json');
  const manifestPath = path.join(workspace, ...relativePath.split('/'));
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.runId !== safeRunId || manifest.conversationId !== safeConversationId) {
    throw new Error('Run Manifest 与当前会话或运行不匹配。');
  }
  return { manifest, manifestPath: relativePath };
}


export async function findRunManifestByRunId({ workspace, runId }) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw new Error('研究工作区无效。');
  const safeRunId = safeIdentifier(runId, '运行 ID');
  const runsRoot = path.join(workspace, '.science', 'runs');
  let conversations;
  try {
    conversations = await fs.readdir(runsRoot, { withFileTypes: true });
  } catch {
    throw new Error('无法读取 Run Manifest：Research Workspace 中没有运行记录。');
  }
  let found = null;
  for (const conversation of conversations.filter((entry) => entry.isDirectory()).slice(0, 500)) {
    const conversationPath = path.join(runsRoot, conversation.name);
    let runs;
    try {
      runs = await fs.readdir(conversationPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const run of runs.filter((entry) => entry.isDirectory()).slice(0, 500)) {
      try {
        const manifestPath = path.join(conversationPath, run.name, 'manifest.json');
        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
        if (manifest?.runId !== safeRunId) continue;
        if (found) throw new DuplicateRunManifestError();
        found = { manifest, manifestPath };
      } catch (error) {
        if (error instanceof DuplicateRunManifestError) throw error;
      }
    }
  }
  if (!found) throw new Error('无法从已完成的 Run Manifest 验证请求。');
  return found;
}
