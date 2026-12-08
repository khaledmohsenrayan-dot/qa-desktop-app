import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { app, BrowserWindow, dialog, ipcMain, net, protocol, shell, type IpcMainInvokeEvent } from 'electron';

// Resolve the Playwright browser location before Playwright is loaded.
const bundledBrowsers = app.isPackaged ? path.join(process.resourcesPath, 'ms-playwright') : '';
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  if (bundledBrowsers && fs.existsSync(bundledBrowsers)) process.env.PLAYWRIGHT_BROWSERS_PATH = bundledBrowsers;
  else if (app.isPackaged) process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(app.getPath('userData'), 'ms-playwright');
}

import { SettingsStore, type SecretName } from './settings';
import { RunStore } from '../core/runStore';
import { loadScript, type LoadedScript } from '../core/script';
import { QaRunner } from '../core/runner';
import { listModels } from '../core/ai/claude';
import { FigmaClient, listFrames, parseFigmaUrl } from '../core/figma/client';
import { FigmaPublisher, prepareCandidates, type PublishCandidate } from '../core/figma/publish';
import { buildReport } from '../core/report/docx';
import { browserAvailability } from '../core/browser/session';
import { redactText } from '../core/util';
import { computeVerdict } from '../core/verdict';
import type { RunInputs, RunRecord } from '../core/types';

const E2E = process.env.QA_E2E === '1';
if (process.env.QA_USER_DATA) app.setPath('userData', process.env.QA_USER_DATA);

protocol.registerSchemesAsPrivileged([{ scheme: 'qa-evidence', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const resourceRoot = () => (app.isPackaged ? process.resourcesPath : app.getAppPath());
let win: BrowserWindow | null = null;
let settings: SettingsStore;
let store: RunStore;
let script: LoadedScript;
let runner: QaRunner | null = null;
let loginResolver: (() => void) | null = null;
let candidates: PublishCandidate[] = [];
let publisher: FigmaPublisher | null = null;
interface FixtureEnv { shopUrl: string; figmaApi: string; figmaFileUrl: string; claudeUrl: string; claudeKey: string; figmaToken: string; close: () => Promise<void> }
let fixtures: FixtureEnv | null = null;

const devFixturesEnabled = () => process.env.QA_DEV_FIXTURES === '1' || settings.settings.devFixtures;

async function startFixtures(): Promise<FixtureEnv> {
  if (fixtures) return fixtures;
  const root = path.join(resourceRoot(), 'fixtures');
  const shopMod = await import(pathToFileURL(path.join(root, 'storefront', 'server.mjs')).href);
  const figMod = await import(pathToFileURL(path.join(root, 'figma', 'server.mjs')).href);
  const aiMod = await import(pathToFileURL(path.join(root, 'anthropic', 'server.mjs')).href);
  const shop = await shopMod.startStorefront();
  const fig = await figMod.startFigmaStub();
  const ai = await aiMod.startAnthropicStub();
  fixtures = {
    shopUrl: shop.url, figmaApi: fig.url, figmaFileUrl: fig.fileUrl, claudeUrl: ai.url, claudeKey: aiMod.FIXTURE_ANTHROPIC_KEY, figmaToken: figMod.FIXTURE_FIGMA_TOKEN,
    close: async () => { await shop.close(); await fig.close(); await ai.close(); },
  };
  return fixtures;
}

function claudeConfig() {
  if (devFixturesEnabled() && fixtures) return { apiKey: fixtures.claudeKey, model: settings.settings.claudeModel, baseURL: fixtures.claudeUrl, serverFallback: false };
  const key = settings.getSecret('anthropicKey');
  return key ? { apiKey: key, model: settings.settings.claudeModel, serverFallback: settings.settings.serverFallback } : null;
}
function figmaConfig() {
  if (devFixturesEnabled() && fixtures) return { token: fixtures.figmaToken, apiBase: fixtures.figmaApi };
  const token = settings.getSecret('figmaToken');
  return token ? { token } : null;
}
const secrets = () => [settings.getSecret('anthropicKey') || '', settings.getSecret('figmaToken') || ''];
const safeError = (e: unknown) => redactText(String((e as Error)?.message || e), secrets());

/** The renderer gets the run record without raw (unredacted) preview URLs. */
function publicRecord(rec: RunRecord | null) {
  if (!rec) return null;
  return { ...rec, inventory: { ...rec.inventory, pages: rec.inventory.pages.map(({ rawUrl: _raw, ...p }) => p) } };
}

function handle<T>(channel: string, fn: (e: IpcMainInvokeEvent, arg: any) => Promise<T> | T) {
  ipcMain.handle(channel, async (e, arg) => {
    if (!win || e.sender.id !== win.webContents.id) throw new Error('Unexpected sender');
    try { return { ok: true, value: await fn(e, arg) }; } catch (err) { return { ok: false, error: safeError(err) }; }
  });
}

async function confirm(message: string, detail: string, okLabel: string): Promise<boolean> {
  if (E2E) return true;
  const r = await dialog.showMessageBox(win!, { type: 'warning', buttons: [okLabel, 'Cancel'], defaultId: 1, cancelId: 1, message, detail });
  return r.response === 0;
}

function registerIpc() {
  handle('app:info', async () => {
    const b = await browserAvailability().catch((e) => ({ chromium: false, webkit: false, chromiumPath: '', detail: String(e) }));
    return { version: app.getVersion(), devFixtures: devFixturesEnabled(), fixtures: fixtures ? { shopUrl: fixtures.shopUrl, figmaFileUrl: fixtures.figmaFileUrl, figmaApi: fixtures.figmaApi } : null, script: { file: path.basename(script.file), sha256: script.sha256, sections: script.sections.length }, platform: process.platform, browser: b };
  });
  handle('settings:get', () => ({ settings: settings.settings, secureStorage: settings.secureAvailable, secrets: { anthropicKey: settings.status('anthropicKey'), figmaToken: settings.status('figmaToken') } }));
  handle('settings:save', async (_e, patch) => {
    const before = devFixturesEnabled();
    const s = settings.save(patch || {});
    if (!before && devFixturesEnabled()) await startFixtures();
    return s;
  });
  handle('secrets:set', (_e, a: { name: SecretName; value: string; sessionOnly: boolean }) => {
    if (a.name !== 'anthropicKey' && a.name !== 'figmaToken') throw new Error('Unknown secret');
    return settings.setSecret(a.name, String(a.value || ''), !!a.sessionOnly);
  });
  handle('secrets:clear', (_e, name: SecretName) => { if (name !== 'anthropicKey' && name !== 'figmaToken') throw new Error('Unknown secret'); settings.clearSecret(name); return true; });
  handle('claude:test', async () => {
    const c = claudeConfig();
    if (!c) throw new Error('Enter a Claude API key first.');
    const models = await listModels(c.apiKey, 'baseURL' in c ? c.baseURL : undefined);
    return { models, selectedAvailable: models.some((m) => m.id === settings.settings.claudeModel) };
  });
  handle('figma:test', async (_e, fileUrl: string) => {
    const c = figmaConfig();
    if (!c) throw new Error('Enter a Figma personal access token first.');
    const client = new FigmaClient(c.token, c.apiBase);
    const me = await client.me();
    const ref = fileUrl ? parseFigmaUrl(fileUrl) : null;
    if (fileUrl && !ref) throw new Error('That is not a Figma file URL.');
    let file: { name: string; frames: number } | null = null;
    if (ref) { const f = await client.getFile(ref.fileKey, 2); file = { name: f.name, frames: listFrames(f.document).length }; }
    return { user: me.handle, file, commentsNote: 'Comment permissions are checked when you post; use a designated test file first.' };
  });
  handle('browser:install', async () => {
    const cli = require.resolve('playwright-core/cli.js');
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, 'install', 'chromium'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      let out = '';
      child.stdout.on('data', (d) => { out += d; win?.webContents.send('browser:installProgress', String(d)); });
      child.stderr.on('data', (d) => { out += d; win?.webContents.send('browser:installProgress', String(d)); });
      child.on('close', (code) => (code === 0 ? resolve({ ok: true }) : reject(new Error(`Browser install failed (exit ${code}). ${out.slice(-400)}`))));
    });
  });
  handle('run:get', () => publicRecord(store.record));
  handle('run:validate', (_e, inputs: RunInputs) => QaRunner.validateInputs(inputs));
  handle('run:start', async (_e, inputs: RunInputs) => {
    if (runner) throw new Error('A run is already in progress.');
    const errs = QaRunner.validateInputs(inputs);
    if (errs.length) throw new Error(errs.join('\n'));
    if (store.record && !(await confirm('Start a new run?', 'Starting a new run discards the current run, its evidence and any saved edits. Export the report first if you need it.', 'Discard and start'))) return { started: false };
    if (devFixturesEnabled()) await startFixtures();
    candidates = []; publisher = null;
    const r = new QaRunner({
      store, script, claude: claudeConfig(), figma: figmaConfig(), tolerancePx: settings.settings.tolerancePx, devFixtures: devFixturesEnabled(),
      onProgress: (ev) => win?.webContents.send('run:progress', ev),
      waitForLogin: () => new Promise<void>((res) => { loginResolver = res; }),
      onAwaitingLogin: () => win?.webContents.send('run:awaitingLogin'),
    });
    runner = r;
    const full: RunInputs = { ...inputs, maxPages: settings.settings.maxPages, includeWebkit: settings.settings.includeWebkit };
    r.run(full).catch((e) => win?.webContents.send('run:error', safeError(e))).finally(() => { runner = null; win?.webContents.send('run:finished', publicRecord(store.record)); });
    return { started: true };
  });
  handle('run:cancel', () => { runner?.cancel(); loginResolver = null; return true; });
  handle('run:continueLogin', () => { loginResolver?.(); loginResolver = null; return true; });
  handle('run:clear', async () => {
    if (runner) throw new Error('Cancel the run first.');
    if (!(await confirm('Clear the current run?', 'This permanently deletes the run’s evidence, findings and edits from this computer.', 'Clear run'))) return false;
    store.clear(); candidates = []; publisher = null;
    return true;
  });
  handle('finding:save', (_e, a: { id: string; note: string; steps: string; status?: string; severity?: string }) => {
    const rec = store.rec;
    const f = rec.findings.find((x) => x.id === a.id);
    if (!f) throw new Error('Finding not found');
    if (typeof a.note !== 'string' || typeof a.steps !== 'string' || !a.note.trim()) throw new Error('Note cannot be empty.');
    f.edited = { note: a.note, steps: a.steps, savedAt: new Date().toISOString() };
    if (a.status && ['CONFIRMED ISSUE', 'NEEDS CONFIRMATION', 'RECOMMENDATION', 'OUT-OF-SCOPE OBSERVATION'].includes(a.status)) f.status = a.status as typeof f.status;
    if (a.severity && ['Critical', 'High', 'Medium', 'Low'].includes(a.severity)) f.severity = a.severity as typeof f.severity;
    store.saveNow();
    return f;
  });
  handle('finding:merge', (_e, a: { keep: string; merge: string[]; reason: string }) => {
    if (runner) throw new Error('Wait for the run to finish.');
    const rec = store.rec;
    if (!rec.findings.some((f) => f.id === a.keep) || !Array.isArray(a.merge) || !a.merge.length) throw new Error('Unknown findings.');
    store.mergeFindings(a.keep, a.merge.filter((m) => typeof m === 'string'), String(a.reason || 'Same root cause (reviewer-approved).'));
    rec.verdict = computeVerdict(rec);
    store.saveNow();
    candidates = [];
    return publicRecord(rec);
  });
  handle('merge:dismiss', (_e, keep: string) => {
    const rec = store.rec;
    rec.mergeSuggestions = (rec.mergeSuggestions ?? []).filter((m) => m.keep !== keep);
    store.saveNow();
    return publicRecord(rec);
  });
  handle('frame:setMatch', async (_e, a: { frameKey: string; nodeId: string | null }) => {
    const rec = store.rec;
    const fm = rec.frames.find((x) => x.key === a.frameKey);
    if (!fm) throw new Error('Frame not found');
    const ref = rec.inputs.figmaUrl ? parseFigmaUrl(rec.inputs.figmaUrl) : null;
    if (!a.nodeId) { if (fm.figma) { fm.figma.status = 'pending'; fm.figma.reason = 'Match cleared by reviewer.'; } }
    else {
      const fr = rec.figmaFrames.find((x) => x.nodeId === a.nodeId);
      if (!fr || !ref) throw new Error('Unknown Figma frame');
      let evidenceId = rec.frames.find((x) => x.figma?.nodeId === fr.nodeId && x.figma.evidenceId)?.figma?.evidenceId ?? null;
      const c = figmaConfig();
      if (!evidenceId && c) {
        // Fetch the newly chosen frame image so the side-by-side shows the confirmed design.
        try {
          const client = new FigmaClient(c.token, c.apiBase);
          const url = (await client.getImageUrls(ref.fileKey, [fr.nodeId], 1))[fr.nodeId];
          if (url) {
            const buf = await client.download(url);
            const file = store.newEvidenceFile('png');
            fs.writeFileSync(file.abs, buf);
            evidenceId = store.addEvidence({ kind: 'figma', file: file.rel, url: `Figma ${ref.fileKey} node ${fr.nodeId}`, viewport: `${fr.width}px frame`, state: 'Approved design', browser: 'Figma', fullPage: true, size: { width: fr.width, height: fr.height }, description: `Approved Figma frame “${fr.name}”` }).id;
          }
        } catch (e) { store.log('warn', `Figma image for manual match could not be loaded: ${safeError(e)}`); }
      }
      fm.figma = { fileKey: ref.fileKey, nodeId: fr.nodeId, frameName: fr.name, evidenceId, width: fr.width, height: fr.height, status: 'manual', reason: 'Match confirmed by reviewer. Measured comparison ran only for automatically verified matches; review this pair visually.' };
    }
    store.saveNow();
    return publicRecord(rec);
  });
  handle('report:export', async (_e, a: { pendingEdits: number }) => {
    if (a?.pendingEdits > 0) throw new Error('Save or discard pending edits before exporting.');
    const rec = store.rec;
    if (rec.status === 'running') throw new Error('Wait for the run to finish or cancel it first.');
    const buf = await buildReport(rec, { runDir: store.dir, appVersion: app.getVersion() });
    const name = `QA-Report-${new Date().toISOString().slice(0, 10)}-${rec.id}.docx`;
    let target: string | undefined;
    if (E2E && process.env.QA_E2E_EXPORT_DIR) target = path.join(process.env.QA_E2E_EXPORT_DIR, name);
    else {
      const r = await dialog.showSaveDialog(win!, { defaultPath: path.join(app.getPath('documents'), name), filters: [{ name: 'Word document', extensions: ['docx'] }] });
      target = r.canceled ? undefined : r.filePath;
    }
    if (!target) return { saved: false };
    fs.writeFileSync(target, buf);
    return { saved: true, path: target };
  });
  handle('figma:prepare', async () => {
    const c = figmaConfig();
    if (!c) throw new Error('Connect Figma in Settings first.');
    const client = new FigmaClient(c.token, c.apiBase);
    const res = await prepareCandidates(store.rec, client);
    candidates = res.candidates;
    if (!publisher) publisher = new FigmaPublisher(client, () => store.saveNow());
    return { ...res, mentionsVerified: false };
  });
  handle('figma:publish', async (_e, a: { findingIds: string[]; confirmed: boolean; pendingEdits: number }) => {
    if (!a?.confirmed) throw new Error('Confirm the selected batch first.');
    if (a.pendingEdits > 0) throw new Error('Save or discard pending edits before posting.');
    if (!publisher || !candidates.length) throw new Error('Open the review list first.');
    if (publisher.busy) throw new Error('Posting is already in progress.');
    const results = await publisher.publish(store.rec, a.findingIds, candidates);
    store.saveNow();
    return { results, record: publicRecord(store.record) };
  });
  handle('figma:resolve', (_e, a: { findingId: string; posted: boolean }) => { FigmaPublisher.resolveVerification(store.rec, a.findingId, a.posted); store.saveNow(); return publicRecord(store.record); });
  handle('shell:openExternal', async (_e, url: string) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !/(^|\.)figma\.com$/.test(u.hostname)) throw new Error('Only Figma links can be opened from the app.');
    await shell.openExternal(u.toString());
    return true;
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 900, minWidth: 900, minHeight: 640, title: 'QA Workspace', backgroundColor: '#f4f6fa', show: !process.env.QA_HIDE_WINDOW,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: true },
  });
  win.removeMenu();
  // The renderer only ever shows the bundled UI: target sites run in Playwright's separate browser.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

app.whenReady().then(async () => {
  settings = new SettingsStore(app.getPath('userData'));
  store = new RunStore(app.getPath('userData'));
  store.load();
  script = loadScript(path.join(resourceRoot(), 'Website_and_Ecommerce_QA_Script.txt'));
  protocol.handle('qa-evidence', (req) => {
    const u = new URL(req.url);
    const rel = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
    const abs = store.resolveEvidence(path.posix.join('evidence', path.posix.basename(rel)));
    if (!abs) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(abs).toString());
  });
  if (devFixturesEnabled()) await startFixtures();
  registerIpc();
  createWindow();
});

app.on('window-all-closed', async () => {
  runner?.cancel();
  await fixtures?.close().catch(() => undefined);
  app.quit();
});
