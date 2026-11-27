import path from 'node:path';

function safeIdentifier(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value.length > 200) {
    throw new Error(`${label}无效。`);
  }
  return value;
}

export function createRunManifestRef({ workspace, conversationId, runId } = {}) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) {
    throw new Error('Research Workspace 无效。');
  }
  return {
    workspace: path.resolve(workspace),
    conversationId: safeIdentifier(conversationId, 'Conversation ID '),
    runId: safeIdentifier(runId, 'Research Run ID '),
  };
}

export function runManifestRelativePath(ref) {
  const current = createRunManifestRef(ref);
  return path.posix.join('.science', 'runs', current.conversationId, current.runId, 'manifest.json');
}

export function runManifestAbsolutePath(ref) {
  const current = createRunManifestRef(ref);
  return path.join(current.workspace, ...runManifestRelativePath(current).split('/'));
}
