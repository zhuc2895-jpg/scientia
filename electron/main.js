import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell, Tray } from 'electron';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDaemonManager } from './runtime.js';
import { openProductRepository } from './product-repository.js';
import { createAppLifecycle } from './app-lifecycle.js';
import { readRunManifest } from './run-recovery.js';
import { readVerifiedRunEvidence, verifyRunEvidenceEntries } from './run-evidence.js';
import { createStageArtifactStore } from './stage-artifacts.js';
import { captureSecretFromUser } from './native-secret-input.js';
import { createImportAuthorizer } from './import-authorizer.js';
import { resolveWorkspaceEntry } from './workspace-paths.js';
import { removeManagedProjectWorkspace } from './project-workspace.js';
import { isWithin, pathKey } from './path-boundary.js';
import { createConfigStore } from './config-store.js';
import { createResearchProjectLifecycle } from './research-project-lifecycle.js';
import { researchCharterContentString, researchCharterFieldsEqual } from '../app/research-charter.js';
import { evaluateResearchRunPolicy } from '../app/research-run-policy.js';
import { fetchSourceContent, ingestReference, ingestSourceFiles } from './source-ingestion.js';
import { verifySourceEvidence } from './source-verification.js';
import { installSourceRevision, removeStagedSourceRevision, stageSourceRevision } from './source-revision.js';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MODEL = 'deepseek-v4-flash';
const DEFAULT_MAX_TOKENS = 49152;
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.idea', '.vscode']);
let mainWindow = null;
let sessionApiKey = '';
let cachedHarnessStatus = null;
let runtimeManager = null;
let productRepository = null;
let researchProjectLifecycle = null;
let tray = null;
const importAuthorizer = createImportAuthorizer();
const projectWorkspaceAuthorizer = createImportAuthorizer();
const appLifecycle = createAppLifecycle({
  app,
  getWindow: () => mainWindow,
  stopRuntime: () => runtimeManager?.stop(),
});

function configPath() {
  return path.join(app.getPath('userData'), 'science-agent.json');
}

function productDatabasePath() {
  return path.join(app.getPath('userData'), 'scientia-product.sqlite3');
}

function defaultWorkspace() {
  return path.join(os.homedir(), 'ScienceAgent');
}

function emptyConfig() {
  return {
    baseUrl: '',
    model: DEFAULT_MODEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    workspace: defaultWorkspace(),
    apiKeyEncrypted: '',
  };
}

let configStore = null;

function getConfigStore() {
  if (!configStore) configStore = createConfigStore({ filePath: configPath(), defaults: emptyConfig });
  return configStore;
}

async function hydrateSecret(config) {
  if (!config.apiKeyEncrypted) return '';
  if (!safeStorage.isEncryptionAvailable()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(config.apiKeyEncrypted, 'base64'));
  } catch {
    return '';
  }
}

function publicConfig(config, harness) {
  return {
    baseUrl: config.baseUrl || '',
    model: config.model || DEFAULT_MODEL,
    maxTokens: Number(config.maxTokens) || DEFAULT_MAX_TOKENS,
    workspace: productRepository?.getActiveResearchWorkspacePath() || '',
    apiKeyPresent: Boolean(sessionApiKey),
    apiKeyPersisted: Boolean(config.apiKeyEncrypted),
    safeStorageAvailable: safeStorage.isEncryptionAvailable(),
    harnessInstalled: Boolean(harness?.installed),
    harnessError: harness?.error || '',
    daemon: runtimeManager?.getState() || { state: 'unconfigured', activeRunId: null, pid: null },
  };
}

function normalizeWorkspace(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new Error('Research Workspace 必须是绝对路径。');
  }
  return path.resolve(value);
}

async function ensureResearchWorkspace(workspace) {
  await fs.mkdir(workspace, { recursive: true });
  return fs.realpath(workspace);
}

function currentProjectWorkspace() {
  const researchWorkspace = productRepository?.getActiveResearchWorkspacePath();
  if (!researchWorkspace) throw new Error('Research Project 尚未绑定 Research Workspace。');
  return normalizeWorkspace(researchWorkspace);
}

function managedWorkspacesRoot() {
  return path.join(app.getPath('userData'), 'managed-workspaces');
}

function assertNoActiveResearchRun() {
  const daemon = runtimeManager?.getState();
  if (daemon?.activeRunId || daemon?.state === 'running') {
    throw new Error('当前 Research Project 有 Research Run，请先停止。');
  }
}

async function assertWorkspaceDirectory(workspacePath) {
  const resolved = normalizeWorkspace(workspacePath);
  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) throw new Error('导入路径不是目录。');
  return fs.realpath(resolved);
}

function pythonExecutable() {
  const candidates = [
    process.env.SCIENTIA_PYTHON,
    path.join(ROOT, '.venv', 'Scripts', 'python.exe'),
    path.join(ROOT, '.venv', 'bin', 'python'),
    path.join(process.resourcesPath || '', 'python', 'python.exe'),
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

async function checkHarness() {
  if (cachedHarnessStatus) return cachedHarnessStatus;
  const python = pythonExecutable();
  if (!python) {
    cachedHarnessStatus = { installed: false, error: '未找到 Python 环境，请先运行 npm run setup:python。' };
    return cachedHarnessStatus;
  }
  cachedHarnessStatus = await new Promise((resolve) => {
    const child = spawn(python, ['-c', 'import deepseek_harness; print("ok")'], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      resolve({ installed: false, error: 'DeepSeek Harness 检查超时。' });
    }, 10000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ installed: false, error: error.message });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0
        ? { installed: true, error: '' }
        : { installed: false, error: stderr.trim() || 'DeepSeek Harness SDK 未安装。' });
    });
  });
  return cachedHarnessStatus;
}

async function currentPublicConfig() {
  const config = await getConfigStore().read();
  const harness = await checkHarness();
  return publicConfig(config, harness);
}

async function saveApiKey(apiKey) {
  const next = await getConfigStore().update((previous) => ({
    ...previous,
    apiKeyEncrypted: apiKey && safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(apiKey).toString('base64')
      : '',
  }));
  sessionApiKey = apiKey;
  cachedHarnessStatus = null;
  if (runtimeManager) await runtimeManager.restart();
  return publicConfig(next, await checkHarness());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 680,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    title: 'SCIENTIA — Science Agent',
    icon: path.join(ROOT, 'app', 'assets', 'icon.png'),
    backgroundColor: '#e7e9ed',
    webPreferences: {
      preload: path.join(ROOT, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  appLifecycle.attachWindow(mainWindow);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow?.webContents.getURL()) event.preventDefault();
  });
  mainWindow.loadFile(path.join(ROOT, 'app', 'index.html'));
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  tray = new Tray(path.join(ROOT, 'app', 'assets', 'icon.png'));
  tray.setToolTip('SCIENTIA — Science Agent');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 SCIENTIA', click: showMainWindow },
    { type: 'separator' },
    { label: '退出 SCIENTIA', click: () => appLifecycle.requestQuit() },
  ]));
  tray.on('click', showMainWindow);
}

function classifyExtension(ext) {
  if (['.pdf', '.doc', '.docx', '.md', '.txt', '.tex', '.rtf'].includes(ext)) return 'documents';
  if (['.csv', '.tsv', '.xlsx', '.xls', '.json', '.jsonl', '.parquet', '.h5', '.hdf5', '.nc', '.mat', '.rds', '.sav'].includes(ext)) return 'data';
  if (['.py', '.r', '.m', '.jl', '.js', '.ts', '.ipynb', '.sql', '.sh', '.ps1'].includes(ext)) return 'code';
  if (['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.svg'].includes(ext)) return 'images';
  return 'other';
}

async function readResearchSummary(workspace, files) {
  const outputFiles = files.filter((file) => file.relativePath.startsWith('.science/outputs/'));
  const inputFiles = files.filter((file) => file.relativePath.startsWith('.science/inputs/'));
  const evidenceFiles = files.filter((file) => file.relativePath.startsWith('.science/evidence/') && file.relativePath.endsWith('.jsonl'));
  let evidenceCount = 0;
  for (const file of evidenceFiles.slice(0, 24)) {
    try {
      const text = await fs.readFile(path.join(workspace, file.relativePath), 'utf8');
      evidenceCount += text.split(/\r?\n/).filter((line) => line.trim()).length;
    } catch { /* unreadable ledgers are omitted from the summary */ }
  }

  const runFiles = files
    .filter((file) => file.relativePath.startsWith('.science/runs/') && file.relativePath.endsWith('/manifest.json'))
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  let latestRun = null;
  if (runFiles[0]) {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(workspace, runFiles[0].relativePath), 'utf8'));
      latestRun = {
        runId: manifest.runId || null,
        status: manifest.status || 'unknown',
        mode: manifest.mode || 'auto',
        startedAt: manifest.startedAt || null,
        finishedAt: manifest.finishedAt || null,
        outputDir: manifest.outputDir || null,
        evidenceAdded: Number(manifest.evidenceAdded) || 0,
        warnings: Number(manifest.quality?.warnings) || 0,
      };
    } catch { /* ignore malformed historic run records */ }
  }

  return {
    inputCount: inputFiles.length,
    outputCount: outputFiles.length,
    evidenceCount,
    latestRun,
    outputs: outputFiles.slice(0, 12),
  };
}
async function inspectWorkspace(workspaceInput) {
  const workspace = normalizeWorkspace(workspaceInput);
  await ensureResearchWorkspace(workspace);
  const counts = { documents: 0, data: 0, code: 0, images: 0, other: 0 };
  const files = [];
  const stack = [workspace];
  let totalFiles = 0;
  let totalBytes = 0;

  while (stack.length && totalFiles < 6000) {
    const directory = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.science') continue;
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) stack.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try { stat = await fs.stat(absolute); } catch { continue; }
      const ext = path.extname(entry.name).toLowerCase();
      const kind = classifyExtension(ext);
      counts[kind] += 1;
      totalFiles += 1;
      totalBytes += stat.size;
      if (files.length < 1200) {
        files.push({
          name: entry.name,
          relativePath: path.relative(workspace, absolute).split(path.sep).join('/'),
          kind,
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
          generated: path.relative(workspace, absolute).split(path.sep).join('/').startsWith('.science/outputs/'),
        });
      }
    }
  }

  files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  const research = await readResearchSummary(workspace, files);
  return {
    workspace,
    counts,
    totalFiles,
    totalBytes,
    recent: files.slice(0, 16),
    research,
  };
}

async function uniqueDestination(directory, filename) {
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120) || 'file';
  let candidate = path.join(directory, `${stem}${ext}`);
  let index = 2;
  while (existsSync(candidate)) {
    candidate = path.join(directory, `${stem}-${index}${ext}`);
    index += 1;
  }
  return candidate;
}

async function importFiles(workspaceInput, tokens) {
  const filePaths = importAuthorizer.consume(tokens);
  const workspace = await ensureResearchWorkspace(normalizeWorkspace(workspaceInput));
  if (filePaths.length === 0) return [];
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const destinationDir = path.join(workspace, '.science', 'inputs', stamp);
  await fs.mkdir(destinationDir, { recursive: true });
  const imported = [];
  for (const source of filePaths) {
    if (typeof source !== 'string' || !path.isAbsolute(source)) continue;
    let stat;
    try { stat = await fs.stat(source); } catch { continue; }
    if (!stat.isFile()) continue;
    const destination = await uniqueDestination(destinationDir, path.basename(source));
    await fs.copyFile(source, destination);
    imported.push({
      name: path.basename(destination),
      relativePath: path.relative(workspace, destination).split(path.sep).join('/'),
      size: stat.size,
    });
  }
  return imported;
}

async function removeSourceCopies(workspacePath, locators) {
  const root = path.resolve(workspacePath);
  for (const locator of new Set(locators)) {
    if (typeof locator !== 'string' || !locator.startsWith('.science/sources/')) continue;
    const absolute = path.resolve(root, locator.split('#')[0]);
    if (!isWithin(root, absolute)) continue;
    await fs.rm(absolute, { force: true });
  }
}

async function removeDuplicateSourceCopies(workspacePath, duplicates, inserted) {
  const retained = new Set(inserted.map((source) => source.localLocator.split('#')[0]));
  const candidates = duplicates
    .map((duplicate) => duplicate.incoming?.localLocator)
    .filter((locator) => !retained.has(locator?.split('#')[0]));
  await removeSourceCopies(workspacePath, candidates);
}

async function registerImportedSources(workspacePath, sources) {
  let result;
  try {
    result = productRepository.registerSources({ sources });
  } catch (error) {
    await removeSourceCopies(workspacePath, sources.map((source) => source.localLocator));
    throw error;
  }
  await removeDuplicateSourceCopies(workspacePath, result.duplicates, result.inserted);
  return {
    productState: productRepository.loadState(),
    imported: result.inserted,
    duplicates: result.duplicates.map((duplicate) => ({
      title: duplicate.incoming.title,
      existingTitle: duplicate.existing.title,
    })),
  };
}

async function authorizeExternalSourceFetch(actionLabel, { action, payload } = {}) {
  const state = productRepository.loadState();
  const policyDecision = evaluateResearchRunPolicy({
    stageKey: null,
    charter: state.project?.charter,
  });
  if (policyDecision.allowed) return null;
  if (!policyDecision.requiresConfirmation) throw new Error(policyDecision.message);
  const pendingCheckpoint = productRepository.beginCheckpoint({
    type: 'external-source-fetch',
    rationale: `Awaiting user decision on ${actionLabel} through an external source service.`,
    metadata: {
      action,
      payload,
      policy: policyDecision.policy,
      charterVersion: state.project?.charter?.currentVersion || null,
      trigger: 'DOI/URL source content must be retrieved externally.',
      risk: 'The requested source locator and project context may leave this machine.',
      options: ['Fetch source content', 'Cancel'],
      recommendation: 'Fetch only when the selected source is appropriate for sensitive processing.',
      estimatedTimeCost: 'One source retrieval; network latency only.',
    },
  });
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Confirm external source retrieval',
    message: 'The Research Charter requires sensitive-data confirmation.',
    detail: `This action will contact an external source service for ${actionLabel}.`,
    buttons: ['Cancel', 'Continue'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  const decision = confirmation.response === 1 ? 'approved' : 'cancelled';
  if (decision !== 'approved') {
    productRepository.resolveCheckpoint({
      id: pendingCheckpoint.id,
      decision,
      rationale: `User cancelled external source retrieval for ${actionLabel}.`,
      metadata: { executionState: 'cancelled' },
    });
    throw new Error('User cancelled external source retrieval.');
  }
  productRepository.resolveCheckpoint({
    id: pendingCheckpoint.id,
    decision: 'approved',
    rationale: `User confirmed external source retrieval for ${actionLabel}.`,
    metadata: { executionState: 'pending-execution' },
  });
  return pendingCheckpoint.id;
}

async function refreshProjectSource(id, { skipAuthorization = false } = {}) {
  const source = productRepository.getSource(id);
  if (!source) throw new Error('Source Record 不存在或不属于当前 Research Project。');
  const workspace = path.resolve(currentProjectWorkspace());
  const localLocator = source.localLocator.split('#')[0];
  const sourcePath = await resolveWorkspaceEntry(workspace, localLocator);
  let bytes;
  let observedRevisionLocator = null;
  let authorizationCheckpointId = null;
  if (source.url || source.doi) {
    authorizationCheckpointId = skipAuthorization
      ? null
      : await authorizeExternalSourceFetch('refreshing the DOI or URL Source', {
        action: 'refresh-source',
        payload: { sourceId: id },
      });
    const fetched = await fetchSourceContent({ reference: source.url || source.doi });
    bytes = fetched.bytes;
    const observedContentHash = createHash('sha256').update(bytes).digest('hex');
    if (observedContentHash !== (source.observedContentHash || source.contentHash)) {
      const staged = await stageSourceRevision({ workspacePath: workspace, sourceId: id, bytes });
      observedRevisionLocator = staged.stagedLocator;
    }
  } else {
    bytes = await fs.readFile(sourcePath);
  }
  const contentHash = createHash('sha256').update(bytes).digest('hex');
  const previousStagedLocator = source.metadata?.observedRevisionLocator || null;
  const nextState = productRepository.refreshSourceIntegrity({ id, contentHash, observedRevisionLocator });
  if (authorizationCheckpointId) {
    productRepository.resolveCheckpoint({
      id: authorizationCheckpointId,
      decision: 'approved',
      rationale: 'External source refresh completed after user approval.',
      metadata: { executionState: 'completed' },
    });
  }
  if (
    previousStagedLocator
    && observedRevisionLocator
    && previousStagedLocator !== observedRevisionLocator
  ) {
    await removeStagedSourceRevision({ workspacePath: workspace, stagedLocator: previousStagedLocator });
  }
  return nextState;
}

async function acceptProjectSourceRevision(id) {
  const source = productRepository.getSource(id);
  if (!source) throw new Error('Source Record 不存在或不属于当前 Research Project。');
  const workspace = path.resolve(currentProjectWorkspace());
  const localLocator = source.localLocator.split('#')[0];
  const sourcePath = await resolveWorkspaceEntry(workspace, localLocator);
  const stagedLocator = source.metadata?.observedRevisionLocator || null;
  let contentHash = source.observedContentHash;
  if (!stagedLocator) {
    const bytes = await fs.readFile(sourcePath);
    contentHash = createHash('sha256').update(bytes).digest('hex');
  }
  const checkpointMetadata = buildSourceRevisionCheckpointMetadata({ ...source, observedContentHash: contentHash });
  const pendingCheckpoint = productRepository.beginCheckpoint({
    type: 'source-revision-accepted',
    rationale: 'Awaiting user decision on accepting the observed Source revision.',
    metadata: checkpointMetadata,
  });
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Accept Source Revision',
    message: `Accept the changed content for “${source.title}”?`,
    detail: 'Prior Evidence remains invalid until the Source is re-verified.',
    buttons: ['Cancel', 'Accept revision'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  const decision = confirmation.response === 1 ? 'approved' : 'cancelled';
  const nextState = await resolveProjectSourceCheckpoint({
    id: pendingCheckpoint.id,
    decision,
    rationale: decision === 'approved'
      ? 'User accepted the observed Source revision.'
      : 'User cancelled accepting the observed Source revision.',
  });
  if (decision !== 'approved') throw new Error('User cancelled Source revision acceptance.');
  return nextState;
}

async function resolveProjectSourceCheckpoint({ id, decision, rationale } = {}) {
  const checkpoint = productRepository.listCheckpoints().find((item) => item.id === id);
  if (!checkpoint) throw new Error('无法处理不存在的 Checkpoint。');
  if (checkpoint.type === 'external-source-fetch') {
    if (decision !== 'approved') {
      productRepository.resolveCheckpoint({
        id,
        decision,
        rationale,
        metadata: { executionState: 'cancelled' },
      });
      return productRepository.loadState();
    }
    const state = productRepository.loadState();
    const policyDecision = evaluateResearchRunPolicy({
      stageKey: null,
      charter: state.project?.charter,
      sensitiveTransmissionConfirmed: true,
    });
    if (!policyDecision.allowed) throw new Error(policyDecision.message);
    productRepository.resolveCheckpoint({
      id,
      decision: 'approved',
      rationale,
      metadata: { executionState: 'pending-execution' },
    });
    const action = checkpoint.metadata?.action;
    const payload = checkpoint.metadata?.payload || {};
    let resumedState;
    if (action === 'register-reference') {
      resumedState = (await importSourceReference(payload, { skipAuthorization: true })).productState;
    } else if (action === 'refresh-source') {
      resumedState = await refreshProjectSource(payload.sourceId, { skipAuthorization: true });
    } else {
      throw new Error('External-fetch Checkpoint 缺少可恢复动作。');
    }
    productRepository.resolveCheckpoint({
      id,
      decision: 'approved',
      rationale: 'External source action resumed and completed after user approval.',
      metadata: { executionState: 'completed' },
    });
    return resumedState;
  }
  const stagedLocator = checkpoint.metadata?.observedRevisionLocator || null;
  let installation = null;
  let state;
  try {
    if (decision === 'approved' && checkpoint.type === 'source-revision-accepted' && stagedLocator) {
      const source = productRepository.getSource(checkpoint.metadata?.sourceId);
      if (!source) throw new Error('Source Record 不存在或不属于当前 Research Project。');
      installation = await installSourceRevision({
        workspacePath: currentProjectWorkspace(),
        source,
        stagedLocator,
        expectedContentHash: checkpoint.metadata?.observedContentHash,
      });
    }
    state = productRepository.resolveSourceCheckpoint({ id, decision, rationale });
  } catch (error) {
    if (installation) await installation.rollback();
    throw error;
  }
  if (checkpoint.type === 'source-revision-accepted' && stagedLocator) {
    await removeStagedSourceRevision({ workspacePath: currentProjectWorkspace(), stagedLocator });
  }
  return state;
}

async function verifyProjectSource({ id, locator, quote, claim } = {}) {
  const source = productRepository.getSource(id);
  if (!source) throw new Error('Source Record 不存在或不属于当前 Research Project。');
  const verification = await verifySourceEvidence({
    workspacePath: currentProjectWorkspace(),
    source,
    locator,
    quote,
    claim,
  });
  const metadata = {
    sourceId: id,
    ...verification,
    trigger: 'User requested Source verification.',
    risk: 'Verification affects whether this Source may support cited claims.',
    options: ['Verify Source', 'Leave Source unverified'],
    recommendation: 'Verify only when the locator and quotation support the limited claim.',
    estimatedTimeCost: 'Local review; no model cost.',
  };
  const pendingCheckpoint = productRepository.beginCheckpoint({
    type: 'source-verification',
    rationale: 'Awaiting user confirmation that the quotation supports the limited claim.',
    metadata,
  });
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Verify Source Evidence',
    message: 'Does the located quotation support the recorded limited claim?',
    detail: `Locator: ${verification.locator}\nQuote: ${verification.quote}\nClaim: ${verification.claim}`,
    buttons: ['Cancel', 'Confirm verification'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  const decision = confirmation.response === 1 ? 'approved' : 'cancelled';
  const state = await resolveProjectSourceCheckpoint({
    id: pendingCheckpoint.id,
    decision,
    rationale: decision === 'approved'
      ? 'User confirmed that the quotation supports the limited claim.'
      : 'User declined Source verification.',
  });
  if (decision !== 'approved') throw new Error('User cancelled Source verification.');
  return state;
}

async function removeProjectSource(id) {
  const source = productRepository.getSource(id);
  if (!source) throw new Error('Source Record 不存在或不属于当前 Research Project。');
  const checkpointMetadata = buildSourceRemovalCheckpointMetadata(source);
  const pendingCheckpoint = productRepository.beginCheckpoint({
    type: 'source-removal',
    rationale: 'Awaiting user decision on removing the Source Record.',
    metadata: checkpointMetadata,
  });
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Remove Source Record',
    message: `Remove “${source.title}” from the Source Library?`,
    detail: 'The Source Record and its Active Source Set memberships will be removed. The local source file is preserved.',
    buttons: ['Cancel', 'Remove'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  const decision = confirmation.response === 1 ? 'approved' : 'cancelled';
  const nextState = await resolveProjectSourceCheckpoint({
    id: pendingCheckpoint.id,
    decision,
    rationale: decision === 'approved'
      ? 'User approved removing a Source Record from the Project Source Library.'
      : 'User cancelled removing a Source Record from the Project Source Library.',
  });
  if (decision !== 'approved') throw new Error('User cancelled Source Record removal.');
  return nextState;
}

async function pickAndImportSourceFiles() {
  const workspace = currentProjectWorkspace();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '导入 Project Source Library',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Research Sources', extensions: ['pdf', 'md', 'markdown', 'tex', 'latex', 'bib', 'ris'] },
      { name: 'PDF', extensions: ['pdf'] },
      { name: 'Bibliographies', extensions: ['bib', 'ris'] },
    ],
  });
  if (result.canceled || !result.filePaths.length) return { productState: productRepository.loadState(), imported: [], duplicates: [] };
  const sources = await ingestSourceFiles({ workspacePath: workspace, filePaths: result.filePaths });
  return registerImportedSources(workspace, sources);
}

async function importSourceReference(payload = {}, { skipAuthorization = false } = {}) {
  const workspace = currentProjectWorkspace();
  const authorizationCheckpointId = skipAuthorization
    ? null
    : await authorizeExternalSourceFetch('registering the DOI or URL', {
      action: 'register-reference',
      payload,
    });
  const source = await ingestReference({
    workspacePath: workspace,
    reference: payload.reference,
    title: payload.title,
    year: payload.year,
    allowExternalFetch: true,
  });
  const result = await registerImportedSources(workspace, [source]);
  if (authorizationCheckpointId) {
    productRepository.resolveCheckpoint({
      id: authorizationCheckpointId,
      decision: 'approved',
      rationale: 'External source registration completed after user approval.',
      metadata: { executionState: 'completed' },
    });
  }
  return result;
}

async function findVerifiedCharterDraftArtifact({ runId, projectId }) {
  if (typeof runId !== 'string' || !runId || typeof projectId !== 'string' || !projectId) return false;
  // ponytail: bounded run-directory scan; index Charter drafts by run ID if run volume grows.
  const runsRoot = path.join(currentProjectWorkspace(), '.science', 'runs');
  let conversations;
  try {
    conversations = await fs.readdir(runsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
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
        const manifest = JSON.parse(await fs.readFile(path.join(conversationPath, run.name, 'manifest.json'), 'utf8'));
        if (manifest.runId !== runId) continue;
        const charterArtifact = Array.isArray(manifest.artifacts) && manifest.artifacts.find((artifact) => (
          String(artifact.path || artifact.relativePath || artifact.name || '').endsWith('research-charter.json')
        ));
        if (
          manifest.status === 'completed'
          && manifest.stageKey === 'scoping'
          && manifest.projectId === projectId
          && manifest.charterDraftMode === true
          && !manifest.researchCharter
          && charterArtifact
        ) {
          return {
            artifactPath: String(charterArtifact.path || charterArtifact.relativePath || charterArtifact.name),
          };
        }
        return null;
      } catch {
        // Ignore malformed or unrelated run records.
      }
    }
  }
  return null;
}

async function confirmApprovedCharterChange(current, nextCharter) {
  if (current?.status !== 'approved'
    || researchCharterFieldsEqual(current, nextCharter)) return;
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Change approved Research Charter',
    message: 'This change creates a new revision and reopens the Scoping Gate.',
    detail: 'Existing results and completed stage records are preserved. Continue?',
    buttons: ['Cancel', 'Continue'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  const decision = confirmation.response === 1 ? 'approved' : 'cancelled';
  productRepository.recordCheckpoint({
    type: 'research-charter-change',
    decision,
    rationale: decision === 'approved'
      ? 'User approved revising the approved Research Charter.'
      : 'User cancelled revising the approved Research Charter.',
    metadata: { charterVersion: current.version },
  });
  if (decision !== 'approved') throw new Error('User cancelled the Research Charter change.');
}

async function runAgent(payload, sender) {
  if (!runtimeManager) throw new Error('Science Agent runtime is not ready.');
  const state = productRepository.loadState();
  const conversationProjectId = productRepository.getConversationProjectId(payload?.conversationId);
  const researchWorkspace = productRepository.getActiveResearchWorkspacePath();
  if (!state.activeProjectId || conversationProjectId !== state.activeProjectId || !researchWorkspace) {
    throw new Error('只能运行当前 Research Project 中的 Conversation。');
  }
  const stageKey = state.project?.stageGraph?.currentStageKey || null;
  const policyDecision = evaluateResearchRunPolicy({
    stageKey,
    charter: state.project?.charter,
  });
  if (!policyDecision.allowed) {
    if (policyDecision.requiresConfirmation) {
      const confirmation = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Confirm external transmission',
        message: 'The Research Charter requires sensitive-data confirmation.',
        detail: 'This run will send task context and selected material to an external Model Provider.',
        buttons: ['Cancel', 'Continue'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      const decision = confirmation.response === 1 ? 'approved' : 'cancelled';
      productRepository.recordCheckpoint({
        type: 'external-transmission',
        decision,
        rationale: decision === 'approved'
          ? 'User confirmed sensitive external transmission.'
          : 'User cancelled sensitive external transmission.',
        metadata: {
          policy: policyDecision.policy,
          charterVersion: state.project?.charter?.currentVersion || null,
        },
      });
      if (decision !== 'approved') throw new Error('User cancelled sensitive external transmission.');
    } else {
      throw new Error(policyDecision.message);
    }
  }
  const approvedCharter = policyDecision.approvedCharter || null;
  const activeSources = productRepository.getConversationActiveSources(payload?.conversationId);
  const projectSources = state.sources.map((source) => ({
    id: source.id,
    kind: source.kind,
    title: source.title,
    authors: source.authors,
    year: source.year,
    doi: source.doi,
    url: source.url,
    venue: source.venue,
    stableIdentifier: source.stableIdentifier,
    citekey: source.citekey,
    localLocator: source.localLocator,
    contentHash: source.contentHash,
    observedContentHash: source.observedContentHash,
    acquiredAt: source.acquiredAt,
    verificationState: source.verificationState,
    freshnessState: source.freshnessState,
  }));
  const enrichedPayload = {
    ...payload,
    projectId: state.activeProjectId,
    stageKey,
    researchCharter: approvedCharter,
    charterDraftMode: stageKey === 'scoping' && !approvedCharter,
    activeSources,
    projectSources,
  };
  return runtimeManager.run(enrichedPayload, sender, researchWorkspace);
}

function activeProjectChanged(projectId) {
  return !projectId || productRepository.loadState().activeProjectId !== projectId;
}

async function importCompletedRunEvidence(message) {
  const projectId = productRepository.loadState().activeProjectId;
  const workspace = productRepository.getActiveResearchWorkspacePath();
  if (!projectId || !workspace) throw new Error('当前 Research Project 尚未绑定 Research Workspace。');
  const evidence = await readVerifiedRunEvidence({
    workspace,
    runId: message?.runId,
    projectId,
  });
  const entries = await verifyRunEvidenceEntries({
    workspace,
    sources: productRepository.loadState().sources,
    entries: evidence.entries,
  });
  if (activeProjectChanged(projectId)) {
    throw new Error('Research Project 在 Evidence 核验期间发生了变化，请重试。');
  }
  const verifiedEntryIndexes = entries
    .map((entry, index) => entry.verificationState === 'verified' ? index : null)
    .filter((index) => index !== null);
  const result = productRepository.importRunEvidence({ runId: message.runId, entries, verifiedEntryIndexes });
  return {
    evidenceImport: {
      imported: result.imported,
      skipped: result.skipped,
      rejected: result.rejected.slice(0, 20),
      malformedLines: evidence.malformedLines,
    },
  };
}

async function appendProjectEvidence(payload = {}) {
  const projectId = productRepository.loadState().activeProjectId;
  const workspace = productRepository.getActiveResearchWorkspacePath();
  if (!workspace) throw new Error('当前 Research Project 尚未绑定 Research Workspace。');
  const source = productRepository.getSource(payload.sourceId);
  if (!source) throw new Error('Evidence 必须引用当前 Research Project 中的 Source Record。');
  const [entry] = await verifyRunEvidenceEntries({
    workspace,
    sources: [source],
    entries: [{
      ...payload,
      source: source.id,
      sourceContentHash: source.observedContentHash || source.contentHash,
    }],
  });
  if (activeProjectChanged(projectId)) {
    throw new Error('Research Project 在 Evidence 核验期间发生了变化，请重试。');
  }
  return entry.verificationState === 'verified'
    ? productRepository.appendVerifiedEvidence(entry)
    : productRepository.appendEvidence(entry);
}

async function reverifyProjectEvidence({ id } = {}) {
  const projectId = productRepository.loadState().activeProjectId;
  const record = productRepository.getEvidence(id);
  if (!record) throw new Error('要重新核验的 Evidence Record 不存在。');
  const source = productRepository.getSource(record.sourceId);
  if (!source) throw new Error('依赖的 Source Record 已移除，无法重新核验。');
  if (source.freshnessState !== 'current') throw new Error('Source 内容仍为 stale；请先刷新并接受当前版本。');
  if (source.verificationState !== 'verified') throw new Error('Source 尚未重新核验；请先完成 Source 核验。');
  const workspace = productRepository.getActiveResearchWorkspacePath();
  if (!workspace) throw new Error('当前 Research Project 尚未绑定 Research Workspace。');
  const [entry] = await verifyRunEvidenceEntries({
    workspace,
    sources: [source],
    entries: [{
      claim: record.claim,
      locator: record.locator,
      quote: record.quote,
      confidence: record.confidence,
      relation: record.relation,
      citationNumber: record.citationNumber,
      sourceId: source.id,
      source: source.id,
      sourceContentHash: source.observedContentHash || source.contentHash,
      supersedesId: record.id,
      metadata: {
        ...record.metadata,
        reverifiedAt: new Date().toISOString(),
      },
    }],
  });
  if (activeProjectChanged(projectId)) {
    throw new Error('Research Project 在 Evidence 核验期间发生了变化，请重试。');
  }
  return entry.verificationState === 'verified'
    ? productRepository.appendVerifiedEvidence(entry)
    : productRepository.appendEvidence(entry);
}

async function importCompletedRunArtifacts(message) {
  const state = productRepository.loadState();
  const workspace = productRepository.getActiveResearchWorkspacePath();
  const stageKey = message?.run?.stageKey || state.project?.stageGraph?.currentStageKey;
  if (!workspace || !stageKey || !Array.isArray(message?.artifacts) || !message.artifacts.length) {
    return { imported: 0, skipped: 0 };
  }
  const store = createStageArtifactStore({ workspacePath: workspace, repository: productRepository });
  let imported = 0;
  let skipped = 0;
  for (const artifact of message.artifacts.slice(0, 120)) {
    const relativePath = String(artifact?.path || artifact?.relativePath || '').replace(/\\/g, '/');
    if (!relativePath) continue;
    const resolved = await resolveWorkspaceEntry(workspace, relativePath);
    const body = await fs.readFile(resolved);
    const contentHash = createHash('sha256').update(body).digest('hex');
    const existing = productRepository.getStageArtifact({ stageKey, artifactKey: relativePath });
    const current = existing?.versions.find((version) => version.id === existing.currentVersionId);
    if (current?.contentHash === contentHash && current.generatedByRunId === message.runId) {
      skipped += 1;
      continue;
    }
    await store.writeVersion({
      stageKey,
      artifactKey: relativePath,
      title: path.basename(relativePath).slice(0, 500),
      content: body,
      generatedByRunId: message.runId,
    });
    imported += 1;
  }
  return { imported, skipped };
}

async function handleCompletedRunResult(message) {
  const result = {};
  try {
    Object.assign(result, await importCompletedRunEvidence(message));
  } catch (error) {
    result.evidenceImportError = error.message || 'Evidence Ledger import failed.';
  }
  try {
    result.artifactImport = await importCompletedRunArtifacts(message);
  } catch (error) {
    result.artifactImportError = error.message || 'Stage Artifact import failed.';
  }
  return result;
}

async function cancelAgent(runId) {
  if (!runtimeManager) return { cancelled: false };
  return runtimeManager.cancel(runId);
}

function installIpc() {
  ipcMain.handle('config:load', currentPublicConfig);

  ipcMain.handle('product:load', () => productRepository.loadState());
  ipcMain.handle('product:migrate', (_event, payload) => productRepository.migrateLegacyState({
    conversations: payload?.conversations,
    activeId: typeof payload?.activeId === 'string' ? payload.activeId : null,
  }));

  ipcMain.handle('project:pick-import', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '导入已有 Research Workspace',
      properties: ['openDirectory'],
    });
    if (result.canceled) return null;
    const workspacePath = result.filePaths[0];
    const [token] = projectWorkspaceAuthorizer.authorize([workspacePath]);
    return { token, path: workspacePath, suggestedName: path.basename(workspacePath) || 'Research Project' };
  });

  ipcMain.handle('project:create-managed', async (_event, payload) => {
    assertNoActiveResearchRun();
    const id = randomUUID();
    const workspacePath = path.join(managedWorkspacesRoot(), id);
    await fs.mkdir(workspacePath, { recursive: true });
    try {
      return await researchProjectLifecycle.createResearchProject({
        id,
        name: payload?.name,
        workspacePath,
        workspaceKind: 'managed',
      });
    } catch (error) {
      try {
        await removeManagedProjectWorkspace({
          managedRoot: managedWorkspacesRoot(),
          project: { workspacePath, workspaceKind: 'managed' },
        });
      } catch { /* preserve the original creation error */ }
      throw error;
    }
  });

  ipcMain.handle('project:create-imported', async (_event, payload) => {
    assertNoActiveResearchRun();
    const token = typeof payload?.token === 'string' ? payload.token : '';
    const [grantedPath] = projectWorkspaceAuthorizer.consume(token ? [token] : []);
    if (!grantedPath) throw new Error('导入目录授权无效或已过期，请重新选择。');
    const workspacePath = await assertWorkspaceDirectory(grantedPath);
    return researchProjectLifecycle.createResearchProject({
      id: randomUUID(),
      name: payload?.name || path.basename(workspacePath),
      workspacePath,
      workspaceKind: 'imported',
    });
  });

  ipcMain.handle('project:activate', async (_event, id) => {
    assertNoActiveResearchRun();
    return researchProjectLifecycle.activateResearchProject(id);
  });

  ipcMain.handle('project:archive', async (_event, id) => {
    assertNoActiveResearchRun();
    return researchProjectLifecycle.archiveResearchProject(id);
  });

  ipcMain.handle('project:restore', async (_event, id) => {
    assertNoActiveResearchRun();
    return researchProjectLifecycle.restoreResearchProject(id);
  });

  ipcMain.handle('project:delete', async (_event, payload) => {
    assertNoActiveResearchRun();
    return researchProjectLifecycle.deleteResearchProject({
      id: payload?.id,
      confirmationName: payload?.confirmationName,
      cleanupManagedResearchWorkspace: (project) => removeManagedProjectWorkspace({
        managedRoot: managedWorkspacesRoot(),
        project,
        protectedPaths: productRepository.getBoundResearchWorkspacePaths(),
      }),
    });
  });

  ipcMain.handle('project:charter-save-draft', async (_event, payload) => {
    const revisionOrigin = payload?.revisionOrigin === 'agent' ? 'agent' : 'user';
    const generatedByRunId = typeof payload?.generatedByRunId === 'string' ? payload.generatedByRunId : null;
    if (revisionOrigin === 'agent') {
      const provenance = await findVerifiedCharterDraftArtifact({
        runId: generatedByRunId,
        projectId: productRepository.loadState().activeProjectId,
      });
      if (!provenance) throw new Error('Science Agent Charter provenance could not be verified from a completed Scoping run.');
      const artifactPath = await resolveWorkspaceEntry(currentProjectWorkspace(), provenance.artifactPath);
      const artifactCharter = JSON.parse(await fs.readFile(artifactPath, 'utf8'));
      if (researchCharterContentString(artifactCharter) !== researchCharterContentString(payload?.charter)) {
        throw new Error('Research Charter content does not match the Science Agent draft artifact.');
      }
    } else {
      assertNoActiveResearchRun();
    }
    const state = productRepository.loadState();
    await confirmApprovedCharterChange(state.project?.charter?.current || null, payload?.charter);
    return productRepository.saveResearchCharterDraft({
      charter: payload?.charter,
      revisionOrigin,
      generatedByRunId,
    });
  });
  ipcMain.handle('project:charter-restore-revision', async (_event, payload) => {
    assertNoActiveResearchRun();
    const state = productRepository.loadState();
    const selected = state.project?.charter?.revisions?.find((revision) => revision.version === Number(payload?.version));
    if (!selected) throw new Error('无法恢复不存在的 Research Charter 版本。');
    await confirmApprovedCharterChange(state.project?.charter?.current || null, selected);
    return productRepository.restoreResearchCharterRevision({ version: payload?.version });
  });
  ipcMain.handle('project:charter-approve', (_event, payload) => {
    assertNoActiveResearchRun();
    return productRepository.approveResearchCharter({ charter: payload?.charter });
  });
  ipcMain.handle('project:stage-complete', (_event, stageKey) => {
    assertNoActiveResearchRun();
    return productRepository.completeResearchStage(stageKey);
  });
  ipcMain.handle('project:stage-not-applicable', (_event, payload) => {
    assertNoActiveResearchRun();
    return productRepository.markResearchStageNotApplicable({
      stageKey: payload?.stageKey,
      reason: payload?.reason,
    });
  });
  ipcMain.handle('project:stage-reopen', (_event, stageKey) => {
    assertNoActiveResearchRun();
    return productRepository.reopenResearchStage(stageKey);
  });

  ipcMain.handle('conversation:create', (_event, conversation) => productRepository.createConversation(conversation));
  ipcMain.handle('conversation:update', (_event, conversation) => productRepository.updateConversation(conversation));
  ipcMain.handle('conversation:delete', (_event, id) => productRepository.deleteConversation(id));
  ipcMain.handle('conversation:set-active', (_event, id) => productRepository.setActiveConversation(id));
  ipcMain.on('product:flush', (event, payload) => {
    try {
      const conversations = Array.isArray(payload?.conversations)
        ? payload.conversations
        : payload?.conversation
          ? [payload.conversation]
          : [];
      for (const conversation of conversations) productRepository.updateConversation(conversation);
      if (Object.hasOwn(payload || {}, 'activeId')) productRepository.setActiveConversation(payload.activeId);
      event.returnValue = { ok: true };
    } catch (error) {
      console.error('[science-agent] product state flush failed:', error);
      dialog.showErrorBox('SCIENTIA 无法保存会话', error.message || '产品状态写入失败。');
      event.returnValue = { ok: false, error: error.message || '无法保存产品状态。' };
    }
  });

  ipcMain.handle('config:save', async (_event, payload) => {
    const result = await researchProjectLifecycle.saveConfiguration({
      requestedResearchWorkspace: payload?.workspace,
      configurationValues: {
        baseUrl: typeof payload?.baseUrl === 'string' ? payload.baseUrl.trim().replace(/\/+$/, '') : '',
        model: typeof payload?.model === 'string' && payload.model.trim() ? payload.model.trim() : DEFAULT_MODEL,
        maxTokens: Math.min(200000, Math.max(4096, Number(payload?.maxTokens) || DEFAULT_MAX_TOKENS)),
      },
      ensureResearchWorkspace,
    });
    cachedHarnessStatus = null;
    if (!result.configError && runtimeManager) await runtimeManager.restart();
    return {
      ...publicConfig(result.configuration || {}, await checkHarness()),
      productState: result.productState,
      configError: result.configError?.message || '',
    };
  });
  ipcMain.handle('secret:set-api-key', async () => {
    const apiKey = await captureSecretFromUser();
    return saveApiKey(apiKey);
  });
  ipcMain.handle('secret:clear-api-key', async () => saveApiKey(''));

  ipcMain.handle('research-workspace:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Research Workspace',
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0] || null;
  });
  ipcMain.handle('workspace:inspect', async () => inspectWorkspace(currentProjectWorkspace()));
  ipcMain.handle('workspace:open', async () => shell.openPath(await ensureResearchWorkspace(currentProjectWorkspace())));
  ipcMain.handle('path:open', async (_event, { relativePath }) => {
    const resolved = await resolveWorkspaceEntry(currentProjectWorkspace(), relativePath);
    return shell.openPath(resolved);
  });
  ipcMain.handle('path:reveal', async (_event, { relativePath }) => {
    const resolved = await resolveWorkspaceEntry(currentProjectWorkspace(), relativePath);
    shell.showItemInFolder(resolved);
  });

  ipcMain.handle('files:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '导入研究资料',
      properties: ['openFile', 'multiSelections'],
    });
    return result.canceled ? [] : importAuthorizer.authorize(result.filePaths);
  });
  ipcMain.handle('files:authorize-dropped', async (_event, { paths }) => importAuthorizer.authorize(paths));
  ipcMain.handle('files:import', async (_event, { tokens }) => importFiles(currentProjectWorkspace(), tokens));
  ipcMain.handle('sources:pick-import', async () => pickAndImportSourceFiles());
  ipcMain.handle('sources:import-reference', async (_event, payload) => importSourceReference(payload));
  ipcMain.handle('sources:set-active', async (_event, payload) => productRepository.setActiveSources(payload));
  ipcMain.handle('sources:remove', async (_event, id) => removeProjectSource(id));
  ipcMain.handle('sources:pending-checkpoints', async () => productRepository.listPendingCheckpoints());
  ipcMain.handle('sources:resolve-checkpoint', async (_event, payload) => resolveProjectSourceCheckpoint(payload));
  ipcMain.handle('sources:refresh-integrity', async (_event, id) => refreshProjectSource(id));
  ipcMain.handle('sources:accept-revision', async (_event, id) => acceptProjectSourceRevision(id));
  ipcMain.handle('sources:verify', async (_event, payload) => verifyProjectSource(payload));
  ipcMain.handle('evidence:append', async (_event, payload) => {
    assertNoActiveResearchRun();
    return appendProjectEvidence(payload);
  });
  ipcMain.handle('evidence:reverify', async (_event, payload) => {
    assertNoActiveResearchRun();
    return reverifyProjectEvidence(payload);
  });
  ipcMain.handle('evidence:retract', (_event, payload) => {
    assertNoActiveResearchRun();
    return productRepository.retractEvidence(payload);
  });
  ipcMain.handle('claims:record', (_event, payload) => {
    assertNoActiveResearchRun();
    return productRepository.recordClaim(payload);
  });
  ipcMain.handle('claims:link-evidence', (_event, payload) => {
    assertNoActiveResearchRun();
    return productRepository.linkClaimEvidence(payload);
  });
  ipcMain.handle('paper-package:build-reference', () => productRepository.buildPaperPackageReference());
  ipcMain.handle('artifacts:write-version', async (_event, payload) => {
    assertNoActiveResearchRun();
    const workspace = productRepository.getActiveResearchWorkspacePath();
    if (!workspace) throw new Error('当前 Research Project 尚未绑定 Research Workspace。');
    const content = Buffer.from(String(payload?.content ?? ''), 'utf8');
    if (content.length > 5 * 1024 * 1024) throw new Error('Artifact 内容不能超过 5 MB。');
    return createStageArtifactStore({ workspacePath: workspace, repository: productRepository }).writeVersion({
      ...payload,
      content,
    });
  });
  ipcMain.handle('agent:run', async (event, payload) => runAgent(payload, event.sender));
  ipcMain.handle('agent:cancel', async (_event, runId) => cancelAgent(runId));
  ipcMain.handle('research:recover-run', async (_event, payload) => {
    const workspace = normalizeWorkspace(payload?.workspace);
    const projectWorkspace = productRepository.getActiveResearchWorkspacePath();
    if (!projectWorkspace || pathKey(workspace) !== pathKey(projectWorkspace)) {
      throw new Error('只能从当前 Research Project 的 Research Workspace 恢复运行。');
    }
    return readRunManifest({
      workspace,
      conversationId: payload?.conversationId,
      runId: payload?.runId,
    });
  });
  ipcMain.handle('app:runtime', async () => ({
    platform: process.platform,
    version: app.getVersion(),
    electron: process.versions.electron,
    workspaceDefault: defaultWorkspace(),
    dshHome: path.join(app.getPath('userData'), 'dsh-home'),
  }));
  ipcMain.handle('app:open-data', async () => shell.openPath(app.getPath('userData')));
  ipcMain.handle('app:quit', () => {
    appLifecycle.requestQuit();
    return true;
  });
  ipcMain.handle('external:open', async (_event, url) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });

  ipcMain.handle('window:control', (_event, action) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'close') mainWindow.close();
    else return false;
    return true;
  });
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    let config = null;
    let configReadError = null;
    try {
      config = await getConfigStore().read();
    } catch (error) {
      configReadError = error;
      console.error('[science-agent] config read failed:', error);
    }
    sessionApiKey = config ? await hydrateSecret(config) : '';
    productRepository = openProductRepository({ databasePath: productDatabasePath() });
    researchProjectLifecycle = createResearchProjectLifecycle({
      productRepository,
      configStore: getConfigStore(),
      validateResearchWorkspace: assertWorkspaceDirectory,
      onConfigSyncError: (error) => console.error('[science-agent] Research Project configuration synchronization failed:', error),
    });
    await researchProjectLifecycle.initializeResearchProjectState({
      configuredResearchWorkspace: config?.workspace || (configReadError ? '' : defaultWorkspace()),
      ensureResearchWorkspace,
    });
    runtimeManager = createDaemonManager({
      app,
      rootPath: ROOT,
      getApiKey: () => sessionApiKey,
      checkHarness,
      pythonExecutable,
      readConfigFile: () => getConfigStore().read(),
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      onRunResult: handleCompletedRunResult,
    });
    installIpc();
    createWindow();
    createTray();
    void runtimeManager.start().catch((error) => console.error('[science-agent] daemon start failed:', error));
    app.on('activate', () => {
      if (mainWindow && !mainWindow.isDestroyed()) showMainWindow();
      else createWindow();
    });
  }).catch((error) => {
    console.error('[science-agent] startup failed:', error);
    dialog.showErrorBox('SCIENTIA 无法启动', error.message || '本地产品数据库初始化失败。');
    app.quit();
  });

  app.on('before-quit', appLifecycle.handleBeforeQuit);

  app.on('will-quit', () => {
    tray?.destroy();
    tray = null;
    productRepository?.close();
    productRepository = null;
    researchProjectLifecycle = null;
  });
}
