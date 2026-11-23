import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { isWithin } from './path-boundary.js';

function normalizeArtifactPath(value) {
  const normalized = path.posix.normalize(String(value || '').replace(/\\/g, '/')).replace(/^\.\//, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function assertRealParentWithin(workspaceRoot, targetPath) {
  const realRoot = realpathSync(workspaceRoot);
  let existingAncestor = path.dirname(targetPath);
  while (!existsSync(existingAncestor)) existingAncestor = path.dirname(existingAncestor);
  if (!isWithin(realRoot, realpathSync(existingAncestor))) {
    throw new Error('Artifact storage path 必须位于 Research Workspace 内。');
  }
}

export function assertCompletedArtifactRun({
  workspacePath,
  runId,
  projectId,
  artifactKey = null,
  contentHash = null,
}) {
  const runsRoot = path.join(workspacePath, '.science', 'runs');
  if (!existsSync(runsRoot)) throw new Error('Artifact Version 找不到生成 Run 的 Manifest。');
  let found = null;
  for (const conversation of readdirSync(runsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).slice(0, 500)) {
    const conversationPath = path.join(runsRoot, conversation.name);
    for (const run of readdirSync(conversationPath, { withFileTypes: true }).filter((entry) => entry.isDirectory()).slice(0, 500)) {
      const manifestPath = path.join(conversationPath, run.name, 'manifest.json');
      if (!existsSync(manifestPath)) continue;
      let manifest;
      try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { continue; }
      if (manifest?.runId !== runId) continue;
      if (found) throw new Error('Artifact Version 的生成 Run Manifest 重复。');
      found = manifest;
    }
  }
  if (!found) throw new Error('Artifact Version 找不到生成 Run 的 Manifest。');
  if (found.status !== 'completed') throw new Error('Artifact Version 只能绑定已完成的 Run。');
  if (found.projectId !== projectId) throw new Error('Artifact Version 的生成 Run 不属于当前 Research Project。');
  if (artifactKey === null && contentHash === null) return found;

  const expectedPath = normalizeArtifactPath(artifactKey);
  const expectedHash = String(contentHash || '').trim().toLowerCase();
  const manifestArtifacts = Array.isArray(found.artifacts)
    ? found.artifacts.filter((artifact) => artifact && typeof artifact === 'object')
    : [];
  const matchingPath = manifestArtifacts.filter((artifact) => (
    normalizeArtifactPath(artifact.path || artifact.relativePath || artifact.name) === expectedPath
  ));
  if (!matchingPath.length) throw new Error('Artifact Version 不在生成 Run 的 Manifest 中。');
  if (!matchingPath.some((artifact) => (
    String(artifact.sha256 || artifact.contentHash || '').trim().toLowerCase() === expectedHash
  ))) {
    throw new Error('Artifact Version 内容 hash 与生成 Run 的 Manifest 不一致。');
  }
  return found;
}

export function writeArtifactVersionFile({ workspacePath, artifactId, artifactKey, versionNumber, content }) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
  const contentHash = createHash('sha256').update(body).digest('hex');
  const suffix = path.extname(artifactKey).toLowerCase().replace(/[^.a-z0-9]/g, '') || '.txt';
  const storageLocator = `.science/artifacts/${artifactId}/v${versionNumber}-${contentHash.slice(0, 12)}${suffix}`;
  const root = path.resolve(workspacePath);
  const storagePath = path.resolve(root, storageLocator);
  if (!isWithin(root, storagePath) || storagePath === root) {
    throw new Error('Artifact storage path 必须位于 Research Workspace 内。');
  }
  assertRealParentWithin(root, storagePath);
  mkdirSync(path.dirname(storagePath), { recursive: true });
  if (!isWithin(realpathSync(root), realpathSync(path.dirname(storagePath)))) {
    throw new Error('Artifact storage path 必须位于 Research Workspace 内。');
  }
  writeFileSync(storagePath, body, { flag: 'wx' });
  return { body, contentHash, storageLocator, storagePath };
}

export function removeArtifactVersionFile(storagePath) {
  try { unlinkSync(storagePath); } catch { /* file may not exist */ }
}

export async function readVerifiedArtifactVersion({ workspacePath, storageLocator, contentHash }) {
  const root = path.resolve(workspacePath);
  const sourcePath = path.resolve(root, storageLocator);
  if (!isWithin(root, sourcePath) || sourcePath === root) throw new Error('Artifact storage path 必须位于 Research Workspace 内。');
  const [realRoot, realSource] = await Promise.all([fs.realpath(root), fs.realpath(sourcePath)]);
  if (!isWithin(realRoot, realSource)) throw new Error('Artifact storage path 必须位于 Research Workspace 内。');
  const body = await fs.readFile(realSource);
  if (createHash('sha256').update(body).digest('hex') !== contentHash) {
    throw new Error('Artifact Version 文件已被覆盖，拒绝恢复。');
  }
  return body;
}
