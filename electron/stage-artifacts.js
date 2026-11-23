import { readVerifiedArtifactVersion } from './artifact-storage.js';

export function createStageArtifactStore({ workspacePath, repository }) {
  const root = workspacePath;

  async function writeVersion(payload) {
    return repository.recordArtifactVersion(payload);
  }

  async function restoreVersion({ artifactId, versionId, generatedByRunId }) {
    const artifact = repository.getStageArtifactById({ artifactId });
    if (!artifact) throw new Error('Stage Artifact 不存在。');
    const version = artifact.versions.find((item) => item.id === versionId);
    if (!version) throw new Error('Artifact Version 不属于当前 Stage Artifact。');
    const body = await readVerifiedArtifactVersion({
      workspacePath: root,
      storageLocator: version.storageLocator,
      contentHash: version.contentHash,
    });
    return repository.recordArtifactVersion({
      stageKey: artifact.stageKey,
      artifactKey: artifact.artifactKey,
      title: artifact.title,
      content: body,
      generatedByRunId,
      restoredFromVersionId: version.id,
    });
  }

  return { writeVersion, restoreVersion };
}
