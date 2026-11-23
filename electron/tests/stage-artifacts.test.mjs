import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openProductRepository } from '../product-repository.js';
import { createStageArtifactStore } from '../stage-artifacts.js';

function temporaryWorkspace() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'scientia-artifacts-'));
  const workspacePath = path.join(directory, 'workspace');
  const databasePath = path.join(directory, 'product.sqlite3');
  return { directory, workspacePath, databasePath };
}

function openRepository(workspacePath, databasePath) {
  const repository = openProductRepository({ databasePath });
  repository.bindPendingBootstrapResearchProject({ workspacePath });
  for (const runId of ['run-1', 'run-2', 'run-3']) {
    const runDir = path.join(workspacePath, '.science', 'runs', 'conversation-1', runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({
      runId,
      projectId: repository.loadState().activeProjectId,
      status: 'completed',
    }));
  }
  return repository;
}

function recordRunArtifact(workspacePath, projectId, runId, artifactKey, content) {
  const runDir = path.join(workspacePath, '.science', 'runs', 'conversation-1', runId);
  mkdirSync(runDir, { recursive: true });
  const manifestPath = path.join(runDir, 'manifest.json');
  let manifest = {
    runId,
    projectId,
    status: 'completed',
    artifacts: [],
  };
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { /* create the fixture manifest */ }
  const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');
  const nextArtifact = {
    path: String(artifactKey || '').replace(/\\/g, '/'),
    sha256: createHash('sha256').update(body).digest('hex'),
  };
  manifest.artifacts = [
    ...(Array.isArray(manifest.artifacts) ? manifest.artifacts : []).filter((artifact) => artifact?.path !== nextArtifact.path),
    nextArtifact,
  ];
  writeFileSync(manifestPath, JSON.stringify(manifest));
}
test('artifact writes create immutable versions and advance the current pointer', async (t) => {
  const { directory, workspacePath, databasePath } = temporaryWorkspace();
  const repository = openRepository(workspacePath, databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = createStageArtifactStore({ workspacePath, repository });

  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-1', 'evidence-matrix.md', 'Claim A | supported\n');
  const first = await store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Claim A | supported\n',
    generatedByRunId: 'run-1',
  });
  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-2', 'evidence-matrix.md', 'Claim A | supported by two sources\n');
  const second = await store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Claim A | supported by two sources\n',
    generatedByRunId: 'run-2',
  });

  assert.equal(first.version.versionNumber, 1);
  assert.equal(second.version.versionNumber, 2);
  assert.notEqual(first.version.storageLocator, second.version.storageLocator);
  assert.equal(second.artifact.currentVersionId, second.version.id);
  assert.equal(second.artifact.versions.length, 2);
  assert.equal(readFileSync(path.join(workspacePath, first.version.storageLocator), 'utf8'), 'Claim A | supported\n');
  assert.equal(readFileSync(path.join(workspacePath, second.version.storageLocator), 'utf8'), 'Claim A | supported by two sources\n');
});

test('restoring an artifact version appends a new immutable version', async (t) => {
  const { directory, workspacePath, databasePath } = temporaryWorkspace();
  const repository = openRepository(workspacePath, databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = createStageArtifactStore({ workspacePath, repository });
  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-1', 'evidence-matrix.md', 'Version one\n');
  const first = await store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Version one\n',
    generatedByRunId: 'run-1',
  });
  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-2', 'evidence-matrix.md', 'Version two\n');
  const second = await store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Version two\n',
    generatedByRunId: 'run-2',
  });

  const restored = await store.restoreVersion({
    artifactId: second.artifact.id,
    versionId: first.version.id,
    generatedByRunId: 'run-3',
  });
  assert.equal(restored.version.versionNumber, 3);
  assert.equal(restored.version.restoredFromVersionId, first.version.id);
  assert.equal(restored.artifact.currentVersionId, restored.version.id);
  assert.equal(restored.artifact.versions.length, 3);
  assert.equal(readFileSync(path.join(workspacePath, restored.version.storageLocator), 'utf8'), 'Version one\n');
  assert.equal(readFileSync(path.join(workspacePath, first.version.storageLocator), 'utf8'), 'Version one\n');
});

test('restore rejects an artifact version whose stored bytes were overwritten', async (t) => {
  const { directory, workspacePath, databasePath } = temporaryWorkspace();
  const repository = openRepository(workspacePath, databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = createStageArtifactStore({ workspacePath, repository });
  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-1', 'evidence-matrix.md', 'Immutable content\n');
  const saved = await store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Immutable content\n',
    generatedByRunId: 'run-1',
  });
  const storagePath = path.join(workspacePath, saved.version.storageLocator);
  await import('node:fs/promises').then(({ writeFile }) => writeFile(storagePath, 'Tampered\n'));

  await assert.rejects(() => store.restoreVersion({
    artifactId: saved.artifact.id,
    versionId: saved.version.id,
    generatedByRunId: 'run-2',
  }), /覆盖|hash|不可变/);
});

function charterFields() {
  return {
    question: 'How reproducible is the evidence?',
    contribution: 'Trace artifact versions.',
    scope: 'Project workspace.',
    methodConstraints: 'Preserve immutable versions.',
    successCriteria: 'A versioned evidence matrix.',
    paperType: 'Review',
    citationStyle: 'Vancouver',
    dataPolicy: 'standard',
  };
}

test('Evidence Stage Gate snapshots the exact current artifact versions', async (t) => {
  const { directory, workspacePath, databasePath } = temporaryWorkspace();
  const repository = openRepository(workspacePath, databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const fields = charterFields();
  repository.saveResearchCharterDraft({ charter: fields, revisionOrigin: 'agent', generatedByRunId: 'charter-run' });
  repository.approveResearchCharter({ charter: fields });
  repository.registerSources({
    sources: [{
      id: 'source-1', kind: 'markdown', title: 'Versioned Evidence', authors: ['Jane Smith'], year: 2024,
      stableIdentifier: 'doi:10.1000/versioned', localLocator: '.science/sources/versioned.md',
      contentHash: 'a'.repeat(64), acquiredAt: '2026-11-22T00:00:00.000Z',
    }],
  });
  repository.setSourceVerification({
    id: 'source-1', verificationState: 'verified',
    verification: { locator: 'line:1', quote: 'Exact evidence.', claim: 'Evidence is versioned.', contentHash: 'a'.repeat(64) },
  });
  repository.appendEvidence({
    sourceId: 'source-1', claim: 'Evidence is versioned.', locator: 'line:1', quote: 'Exact evidence.', confidence: 'high',
  });
  const store = createStageArtifactStore({ workspacePath, repository });
  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-1', 'evidence-matrix.md', 'Gate version\n');
  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-1', 'search-protocol.md', 'Search protocol\n');
  const matrixVersion = await store.writeVersion({
    stageKey: 'evidence', artifactKey: 'evidence-matrix.md', title: 'Evidence Matrix',
    content: 'Gate version\n', generatedByRunId: 'run-1',
  });
  const protocolVersion = await store.writeVersion({
    stageKey: 'evidence', artifactKey: 'search-protocol.md', title: 'Search Protocol',
    content: 'Search protocol\n', generatedByRunId: 'run-1',
  });
  const state = repository.completeResearchStage('evidence');
  const evidenceStage = state.project.stageGraph.stages.find((stage) => stage.key === 'evidence');
  assert.deepEqual(evidenceStage.artifactVersions, [
    {
      artifactId: protocolVersion.artifact.id,
      versionId: protocolVersion.version.id,
      versionNumber: 1,
      contentHash: protocolVersion.version.contentHash,
    },
    {
      artifactId: matrixVersion.artifact.id,
      versionId: matrixVersion.version.id,
      versionNumber: 1,
      contentHash: matrixVersion.version.contentHash,
    },
  ]);

  recordRunArtifact(workspacePath, repository.loadState().activeProjectId, 'run-2', 'evidence-matrix.md', 'Post-gate revision\n');
  await store.writeVersion({
    stageKey: 'evidence', artifactKey: 'evidence-matrix.md', title: 'Evidence Matrix',
    content: 'Post-gate revision\n', generatedByRunId: 'run-2',
  });
  const laterStage = repository.loadState().project.stageGraph.stages.find((stage) => stage.key === 'evidence');
  assert.deepEqual(laterStage.artifactVersions, evidenceStage.artifactVersions);
});


test('artifact versions require a completed manifest for the generating run', async (t) => {
  const { directory, workspacePath, databasePath } = temporaryWorkspace();
  const repository = openRepository(workspacePath, databasePath);
  t.after(() => {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = createStageArtifactStore({ workspacePath, repository });

  await assert.rejects(() => store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Version\n',
    generatedByRunId: 'missing-run',
  }), /Run|Manifest/);

  const runDir = path.join(workspacePath, '.science', 'runs', 'conversation-1', 'run-1');
  await import('node:fs/promises').then(({ mkdir, writeFile }) => mkdir(runDir, { recursive: true }).then(() => (
    writeFile(path.join(runDir, 'manifest.json'), JSON.stringify({
      runId: 'run-1',
      projectId: repository.loadState().activeProjectId,
      status: 'completed',
      artifacts: [{
        path: 'evidence-matrix.md',
        sha256: createHash('sha256').update('Version\n').digest('hex'),
      }],
    }))
  )));
  const saved = await store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Version\n',
    generatedByRunId: 'run-1',
  });
  assert.equal(saved.version.generatedByRunId, 'run-1');

  await assert.rejects(() => store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'evidence-matrix.md',
    title: 'Evidence Matrix',
    content: 'Different bytes\n',
    generatedByRunId: 'run-1',
  }), /Manifest|hash/);
  await assert.rejects(() => store.writeVersion({
    stageKey: 'evidence',
    artifactKey: 'search-protocol.md',
    title: 'Search Protocol',
    content: 'Version\n',
    generatedByRunId: 'run-1',
  }), /Manifest/);
});
