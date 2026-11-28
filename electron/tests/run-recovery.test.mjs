import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findRunManifestByRunId, readRunManifest } from '../run-recovery.js';

test('run recovery reads the manifest for the matching conversation and run', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const runDirectory = path.join(workspace, '.science', 'runs', 'conversation-1', 'run-1');
  mkdirSync(runDirectory, { recursive: true });
  const manifest = {
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'running',
    startedAt: '2026-11-17T00:00:00.000Z',
  };
  writeFileSync(path.join(runDirectory, 'manifest.json'), JSON.stringify(manifest), 'utf8');

  const recovered = await readRunManifest({ workspace, conversationId: 'conversation-1', runId: 'run-1' });

  assert.deepEqual(recovered.manifest, manifest);
  assert.equal(recovered.manifestPath, '.science/runs/conversation-1/run-1/manifest.json');
});

test('run recovery rejects a runs directory that escapes the Research Workspace', async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-link-workspace-'));
  const outside = mkdtempSync(path.join(os.tmpdir(), 'scientia-run-recovery-link-outside-'));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const outsideRun = path.join(outside, 'conversation-1', 'run-1');
  mkdirSync(outsideRun, { recursive: true });
  writeFileSync(path.join(outsideRun, 'manifest.json'), JSON.stringify({
    runId: 'run-1',
    conversationId: 'conversation-1',
    status: 'completed',
  }));
  mkdirSync(path.join(workspace, '.science'));
  try {
    symlinkSync(outside, path.join(workspace, '.science', 'runs'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`symlink unavailable: ${error.code}`);
  }

  await assert.rejects(
    () => readRunManifest({ workspace, conversationId: 'conversation-1', runId: 'run-1' }),
    /ENOENT|研究目录|Workspace/,
  );
  await assert.rejects(
    () => findRunManifestByRunId({ workspace, runId: 'run-1' }),
    /运行记录|研究目录|Workspace/,
  );
});
