import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, BrowserContext, BrowserType, Page, Response } from 'playwright';
import type { RunStore } from '../runStore';
import type { Evidence, Rect, ViewportSpec } from '../types';
import { redactUrl, sleep, withPreviewParams } from '../util';
import { findBlockingOverlay } from './inpage';

/**
 * Device emulation profiles (Playwright device descriptors) for the script's viewports.
 * Mobile uses the iPhone X profile (375×812), tablet the iPad Mini profile (768×1024).
 * This is emulation in a desktop browser engine, never a physical device.
 */
export function deviceProfile(vp: ViewportSpec, devices: typeof import('playwright').devices): { name: string; userAgent?: string; isMobile: boolean; hasTouch: boolean; deviceScaleFactor: number } {
  const d = vp.name === 'mobile' || vp.name === 'narrow' ? devices['iPhone X'] : vp.name === 'tablet' ? devices['iPad Mini'] : null;
  if (!d) return { name: 'Desktop', isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
  return { name: vp.name === 'tablet' ? 'iPad Mini profile' : 'iPhone X profile', userAgent: d.userAgent, isMobile: d.isMobile, hasTouch: d.hasTouch, deviceScaleFactor: d.deviceScaleFactor };
}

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
  /** Pop-ups closed during the run (reported as a limitation/observation). */
  dismissed: string[] = [];
  /** Pop-ups whose controls could not be tapped (e.g. off-screen); reported as findings by the runner. */
  overlayIssues: { label: string; button: string; url: string; viewport: string; evidenceId?: string }[] = [];
  /** Optional Claude fallback when the robot cannot work out how to close a blocking overlay. */
  overlayAgent?: (page: Page, overlayLabel: string) => Promise<boolean>;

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
      const profile = deviceProfile(vp, (await loadPlaywright()).devices);
      ctx = await this.browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        userAgent: profile.userAgent,
        hasTouch: profile.hasTouch,
        // Firefox lacks isMobile; Chromium and WebKit support it.
        isMobile: profile.isMobile,
        deviceScaleFactor: profile.deviceScaleFactor,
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
      await this.dismissOverlays(page);
    } catch (e) {
      this.store.log('warn', `Navigation problem for ${this.redact(target)}: ${(e as Error).message.split('\n')[0]}`);
    }
    return { status: response ? response.status() : null, finalUrl: page.url(), response };
  }

  /**
   * Close pop-ups that block the page (cookie walls, sign-up modals). Prefers the least-consenting
   * option (reject / close / not now) over accepting. Never enters data.
   */
  async dismissOverlays(page: Page): Promise<void> {
    const prefer = [/\b(reject|decline|necessary|essential only|deny)\b/i, /\b(close|dismiss|no,? thanks|not now|skip)\b|^[×✕x]$/i, /\b(accept|agree|got it|allow|ok|continue)\b/i];
    const tried = new Set<string>();
    for (let i = 0; i < 4; i++) {
      const ov = await page.evaluate(findBlockingOverlay).catch(() => null);
      if (!ov) return;
      const btn = prefer.map((re) => ov.buttons.find((b) => re.test(b.label) && !tried.has(b.selector))).find(Boolean);
      if (btn && !tried.has(btn.selector)) {
        tried.add(btn.selector);
        const loc = page.locator(btn.selector).first();
        const clicked = await loc.click({ timeout: 3000 }).then(() => true).catch(() => false);
        if (!clicked) {
          // The control could not be tapped (e.g. pushed off-screen). Keyboard is a legitimate user path; record the problem.
          const vp = page.viewportSize();
          const issue: { label: string; button: string; url: string; viewport: string; evidenceId?: string } = { label: ov.label.slice(0, 60), button: btn.label, url: this.redact(page.url()), viewport: vp ? `${vp.width < 360 ? 'narrow' : vp.width < 600 ? 'mobile' : vp.width < 1000 ? 'tablet' : 'desktop'} ${vp.width}×${vp.height}` : '' };
          if (!this.overlayIssues.some((x) => x.label === issue.label && x.viewport === issue.viewport)) {
            if (vp) issue.evidenceId = (await this.capture(page, { viewport: { name: vp.width < 600 ? 'mobile' : vp.width < 1000 ? 'tablet' : 'desktop', width: vp.width, height: vp.height }, state: `Pop-up “${issue.label.slice(0, 30)}” open`, description: `Pop-up whose “${btn.label}” control could not be tapped`, fullPage: false }).catch(() => null))?.id;
            this.overlayIssues.push(issue);
          }
          await loc.focus().then(() => page.keyboard.press('Enter')).catch(() => undefined);
        }
        await sleep(300);
        // Verify it actually went away; a "close" that leaves the overlay in place is not a dismissal.
        if (!(await page.evaluate(findBlockingOverlay).catch(() => null))) {
          const note = `Closed pop-up “${ov.label.slice(0, 50)}” using “${btn.label}”.`;
          if (!this.dismissed.includes(note)) { this.dismissed.push(note); this.store.log('info', note); }
          return;
        }
        this.store.log('warn', `Clicking “${btn.label}” did not remove the pop-up “${ov.label.slice(0, 50)}”.`);
        continue;
      }
      if (this.overlayAgent) {
        const ok = await this.overlayAgent(page, ov.label).catch(() => false);
        const note = ok ? `Claude closed pop-up “${ov.label.slice(0, 50)}” (the robot could not identify its close control).` : `A pop-up (“${ov.label.slice(0, 50)}”) blocked the page and could not be closed.`;
        if (!this.dismissed.includes(note)) { this.dismissed.push(note); this.store.log(ok ? 'info' : 'warn', note); }
        if (ok) continue;
      } else {
        const note = `A pop-up (“${ov.label.slice(0, 50)}”) blocked the page and the robot could not identify its close control (Claude not configured).`;
        if (!this.dismissed.includes(note)) { this.dismissed.push(note); this.store.log('warn', note); }
      }
      return;
    }
  }

  async capture(page: Page, opts: { viewport: ViewportSpec; state: string; description: string; fullPage?: boolean; clip?: Rect }): Promise<Evidence> {
    this.checkCanceled();
    const f = this.store.newEvidenceFile('png');
    const fullPage = opts.fullPage ?? true;
    await page.screenshot({ path: f.abs, fullPage, clip: opts.clip, animations: 'disabled', scale: 'css', timeout: 20000 });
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
