import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { createRunManifestRef } from '../run-manifest-ref.js';

test('a Run Manifest reference validates the Research Workspace and identifiers', () => {
  assert.throws(
    () => createRunManifestRef({ workspace: 'relative', conversationId: 'conversation-1', runId: 'run-1' }),
    /Research Workspace/,
  );
  assert.throws(
    () => createRunManifestRef({ workspace: 'C:/Research', conversationId: '../escape', runId: 'run-1' }),
    /Conversation/,
  );

  const workspace = path.resolve('research-project');
  const ref = createRunManifestRef({
    workspace,
    conversationId: 'conversation-1',
    runId: 'run-1',
  });
  assert.deepEqual(ref, {
    workspace,
    conversationId: 'conversation-1',
    runId: 'run-1',
  });
});
