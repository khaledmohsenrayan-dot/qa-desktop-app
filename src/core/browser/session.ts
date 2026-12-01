import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, BrowserContext, BrowserType, Page, Response } from 'playwright';
import type { RunStore } from '../runStore';
import type { Evidence, Rect, ViewportSpec } from '../types';
import { redactUrl, withPreviewParams } from '../util';

export class CanceledError extends Error { constructor() { super('Run canceled by operator'); } }

export interface PageDiagnostics { consoleErrors: string[]; pageErrors: string[]; failedRequests: { url: string; status: number | null; reason: string }[] }

export interface EngineInfo { name: string; version: string; engine: 'chromium' | 'webkit' }

/** Resolve Playwright lazily so the app can show an actionable error if the browser runtime is missing. */
export async function loadPlaywright(): Promise<typeof import('playwright')> {
  return await import('playwright');
}

export async function browserAvailability(): Promise<{ chromium: boolean; webkit: boolean; chromiumPath: string; detail: string }> {
  const pw = await loadPlaywright();
  const cp = pw.chromium.executablePath();
  const wp = (() => { try { return pw.webkit.executablePath(); } catch { return ''; } })();
  const chromium = !!cp && fs.existsSync(cp);
  const webkit = !!wp && fs.existsSync(wp);
  return { chromium, webkit, chromiumPath: cp, detail: chromium ? `Chromium found at ${cp}` : `Chromium runtime not found (expected at ${cp}). Use Settings → Browser → Install browser runtime.` };
}

/**
 * Owns the Playwright browser used for the run. Target pages run in a separate browser
 * process with its own isolated context; they are never loaded into an Electron renderer,
 * and no app credentials are present in that context.
 */
export class BrowserSession {
  browser: Browser | null = null;
  engine: EngineInfo | null = null;
  private contexts = new Map<string, BrowserContext>();
  private diag = new WeakMap<Page, PageDiagnostics>();
  storageState: string | undefined;

  constructor(
    private readonly store: RunStore,
    private readonly previewUrl: string,
    private readonly sensitiveKeys: string[],
    private readonly signal: AbortSignal,
    private readonly engineName: 'chromium' | 'webkit' = 'chromium',
  ) {}

  redact = (u: string) => redactUrl(u, this.sensitiveKeys);

  checkCanceled() { if (this.signal.aborted) throw new CanceledError(); }

  async launch() {
    const pw = await loadPlaywright();
    const type: BrowserType = this.engineName === 'webkit' ? pw.webkit : pw.chromium;
    this.browser = await type.launch({ headless: true });
    this.engine = { name: this.engineName === 'webkit' ? 'WebKit (Safari engine)' : 'Chromium', version: this.browser.version(), engine: this.engineName };
  }

  /**
   * Visible, isolated sign-in window. The operator signs in themselves; the app only
   * keeps the resulting cookies/storage for this run (in memory and a temp file deleted on close).
   */
  async interactiveLogin(waitForOperator: () => Promise<void>): Promise<void> {
    const pw = await loadPlaywright();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-login-'));
    const ctx = await pw.chromium.launchPersistentContext(profile, { headless: false, viewport: null });
    try {
      const page = ctx.pages()[0] || (await ctx.newPage());
      await page.goto(this.previewUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await waitForOperator();
      const stateFile = path.join(profile, 'state.json');
      await ctx.storageState({ path: stateFile });
      this.storageState = fs.readFileSync(stateFile, 'utf8');
    } finally {
      await ctx.close().catch(() => undefined);
      fs.rmSync(profile, { recursive: true, force: true });
    }
  }

  async context(vp: ViewportSpec): Promise<BrowserContext> {
    if (!this.browser) throw new Error('Browser not launched');
    const key = `${vp.width}x${vp.height}`;
    let ctx = this.contexts.get(key);
    if (!ctx) {
      const touch = vp.name !== 'desktop' && this.engineName === 'chromium';
      ctx = await this.browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: touch,
        isMobile: vp.name === 'mobile' || vp.name === 'narrow' ? this.engineName === 'chromium' : false,
        deviceScaleFactor: 1,
        locale: 'en-US',
        storageState: this.storageState ? JSON.parse(this.storageState) : undefined,
        serviceWorkers: 'block',
        acceptDownloads: false,
      });
      // Safety net: never let the run submit consequential POST requests (orders, payments, real forms).
      await ctx.route('**/*', async (route) => {
        const req = route.request();
        const method = req.method();
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && req.resourceType() === 'document') {
          this.store.log('warn', `Blocked a ${method} navigation to ${this.redact(req.url())} (consequential actions are not authorized).`);
          return route.abort('blockedbyclient');
        }
        if (/\/(checkout|payments?|orders?)\b/i.test(new URL(req.url()).pathname) && req.resourceType() === 'document') {
          this.store.log('info', `Stopped at the checkout boundary: ${this.redact(req.url())}`);
          return route.abort('blockedbyclient');
        }
        return route.continue();
      });
      this.contexts.set(key, ctx);
    }
    return ctx;
  }

  async newPage(vp: ViewportSpec): Promise<Page> {
    const ctx = await this.context(vp);
    const page = await ctx.newPage();
    const d: PageDiagnostics = { consoleErrors: [], pageErrors: [], failedRequests: [] };
    page.on('console', (m) => { if (m.type() === 'error') d.consoleErrors.push(m.text().slice(0, 300)); });
    page.on('pageerror', (e) => d.pageErrors.push(String(e.message || e).slice(0, 300)));
    page.on('requestfailed', (r) => { const f = r.failure()?.errorText || 'failed'; if (!/blockedbyclient|ERR_ABORTED/i.test(f)) d.failedRequests.push({ url: this.redact(r.url()), status: null, reason: f }); });
    page.on('response', (r) => { if (r.status() >= 400 && r.request().resourceType() !== 'document') d.failedRequests.push({ url: this.redact(r.url()), status: r.status(), reason: `HTTP ${r.status()}` }); });
    page.setDefaultTimeout(15000);
    this.diag.set(page, d);
    return page;
  }

  diagnostics(page: Page): PageDiagnostics { return this.diag.get(page) || { consoleErrors: [], pageErrors: [], failedRequests: [] }; }
  resetDiagnostics(page: Page) { const d = this.diagnostics(page); d.consoleErrors.length = 0; d.pageErrors.length = 0; d.failedRequests.length = 0; }

  async goto(page: Page, url: string): Promise<{ status: number | null; finalUrl: string; response: Response | null }> {
    this.checkCanceled();
    const target = withPreviewParams(url, this.previewUrl);
    let response: Response | null = null;
    try {
      response = await page.goto(target, { waitUntil: 'load', timeout: 30000 });
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => undefined);
    } catch (e) {
      this.store.log('warn', `Navigation problem for ${this.redact(target)}: ${(e as Error).message.split('\n')[0]}`);
    }
    return { status: response ? response.status() : null, finalUrl: page.url(), response };
  }

  async capture(page: Page, opts: { viewport: ViewportSpec; state: string; description: string; fullPage?: boolean; clip?: Rect }): Promise<Evidence> {
    this.checkCanceled();
    const f = this.store.newEvidenceFile('png');
    const fullPage = opts.fullPage ?? true;
    await page.screenshot({ path: f.abs, fullPage, clip: opts.clip, animations: 'disabled', timeout: 20000 });
    const size = opts.clip
      ? { width: opts.clip.width, height: opts.clip.height }
      : fullPage
        ? await page.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }))
        : { width: opts.viewport.width, height: opts.viewport.height };
    return this.store.addEvidence({
      kind: 'screenshot', file: f.rel, url: this.redact(page.url()), viewport: `${opts.viewport.name} ${opts.viewport.width}×${opts.viewport.height}`,
      state: opts.state, browser: this.engine ? `${this.engine.name} ${this.engine.version}` : 'unknown', fullPage, size, description: opts.description,
    });
  }

  async close() {
    for (const c of this.contexts.values()) await c.close().catch(() => undefined);
    this.contexts.clear();
    await this.browser?.close().catch(() => undefined);
    this.browser = null;
  }
}
