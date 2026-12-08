import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import { RunStore } from './runStore';
import { buildSystemPrompt, type LoadedScript } from './script';
import { parseScope, type ScopePlan } from './scope';
import { BrowserSession, CanceledError, browserAvailability } from './browser/session';
import { auditPage, registerElements, type Recheck } from './browser/checks';
import { collectFacts, collectImageFacts, collectTextFacts, looksLikeProduct, type PageFacts } from './browser/inpage';
import { planJourneys, runJourneys, scheduleJourneys, type JourneyState } from './browser/journeys';
import { FigmaClient, listFrames, parseFigmaUrl, type FigmaNode } from './figma/client';
import { bestFrame, compareFrame, frameTextKeys, type DomImage, type DomText, type FrameInfo } from './figma/design';
import { ClaudeAnalyzer, ModelError } from './ai/claude';
import { validateActions } from './ai/actions';
import { BrowserAgent } from './ai/agent';
import { findBlockingOverlay } from './browser/inpage';
import { makeFinding, pinFor } from './findings';
import { completionGate, computeVerdict } from './verdict';
import { DEFAULT_VIEWPORTS, NARROW_VIEWPORT, type Evidence, type FrameMatch, type InventoryPage, type RunInputs, type RunProgressEvent, type RunRecord, type Scenario, type ViewportSpec } from './types';
import { isHttpUrl, normalizeText, pathKey, redactUrl, sameOrigin, sleep, withPreviewParams } from './util';

export interface RunnerDeps {
  store: RunStore;
  script: LoadedScript;
  claude: { apiKey: string; model: string; baseURL?: string; serverFallback: boolean } | null;
  figma: { token: string; apiBase?: string } | null;
  tolerancePx: number;
  devFixtures: boolean;
  onProgress: (ev: RunProgressEvent) => void;
  /** Resolved by the operator after signing in in the visible browser window. */
  waitForLogin: () => Promise<void>;
  onAwaitingLogin?: () => void;
}

const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|zip|mp4|mov|webm|ico|xml|json|txt|css|js)(\?|$)/i;

function classifyPage(url: string, facts: PageFacts): InventoryPage['type'] {
  const p = pathKey(url).toLowerCase();
  if (/\/checkout/.test(p)) return 'checkout';
  if (/^\/(cart|bag|basket)(\/|$)/.test(p)) return 'cart';
  if (/\/search/.test(p)) return 'search';
  if (p === '/' || p === '') return 'home';
  if (looksLikeProduct(facts)) return 'product';
  if (/\/(collections?|categor(y|ies)|shop)(\/|$)/.test(p) || facts.productLinks >= 3) return 'collection';
  return 'content';
}
function templateOf(url: string, type: InventoryPage['type']): string {
  const segs = pathKey(url).split('/').filter(Boolean);
  if (type === 'product' || type === 'collection') return `${type}:/${segs.slice(0, -1).join('/')}/*`;
  return `${type}:${pathKey(url)}`;
}
const vpl = (vp: ViewportSpec) => `${vp.name} ${vp.width}×${vp.height}`;

/** Max slices per page sent to Claude for visual review (cost bound). */
export const MAX_SLICES = 6;

/**
 * Cut a long page into ~1.5-screen slices. Each website slice is paired with the Figma region that
 * shows the same content, using matched text anchors (median offset within the slice) so content
 * shifts between design and build do not misalign the comparison.
 */
export function planSlices(siteH: number, figH: number | null, vp: ViewportSpec, anchors: { siteY: number; figY: number }[]) {
  const h = Math.round(Math.max(vp.height * 1.5, vp.width * 0.9));
  const all: { index: number; siteY: number; height: number; figY: number | null }[] = [];
  for (let y = 0, i = 1; y < siteH; y += h, i++) {
    let figY: number | null = null;
    if (figH !== null) {
      const inside = anchors.filter((a) => a.siteY >= y && a.siteY < y + h).map((a) => a.figY - a.siteY).sort((a, b) => a - b);
      const near = inside.length ? inside[Math.floor(inside.length / 2)] : anchors.length ? (anchors.reduce((best, a) => (Math.abs(a.siteY - y) < Math.abs(best.siteY - y) ? a : best)).figY - anchors.reduce((best, a) => (Math.abs(a.siteY - y) < Math.abs(best.siteY - y) ? a : best)).siteY) : 0;
      figY = Math.max(0, Math.round(y + near));
      if (figY >= figH) figY = null; // the design has no content at this height
    }
    all.push({ index: i, siteY: y, height: h, figY });
  }
  return { total: all.length, take: all.slice(0, MAX_SLICES) };
}

export class QaRunner {
  private abort = new AbortController();
  private session: BrowserSession | null = null;
  private progressTimer: NodeJS.Timeout | null = null;
  private rechecks = new Map<string, Recheck>();
  private facts = new Map<string, PageFacts>();
  private textFacts = new Map<string, DomText[]>();
  private imageFacts = new Map<string, DomImage[]>();
  private shots = new Map<string, Evidence>();
  private sensitive: string[] = [];
  private plan!: ScopePlan;
  private agent: BrowserAgent | null = null;

  private claudeAnalyzer(): ClaudeAnalyzer | null {
    const c = this.deps.claude;
    return c ? new ClaudeAnalyzer({ apiKey: c.apiKey, model: c.model, baseURL: c.baseURL, serverFallback: c.serverFallback }) : null;
  }

  /** Mix mode: Claude-driven fallback for stuck tasks and unknown pop-ups (only when Claude is configured). */
  private attachAgent(session: BrowserSession) {
    if (!this.agent) {
      const claude = this.claudeAnalyzer();
      if (!claude) return;
      this.rec.model.name = this.deps.claude!.model;
      this.agent = new BrowserAgent(claude, buildSystemPrompt(this.deps.script, this.rec.inputs, this.deps.devFixtures), new URL(this.rec.inputs.siteUrl).origin, this.abort.signal, () => { this.rec.model.calls++; });
    }
    const agent = this.agent;
    session.overlayAgent = async (page, label) => {
      const size = page.viewportSize() || { width: 1440, height: 900 };
      const r = await agent.run(session, page, { name: size.width < 600 ? 'mobile' : size.width < 1000 ? 'tablet' : 'desktop', width: size.width, height: size.height },
        `A pop-up (“${label.slice(0, 60)}”) is blocking the page. Close or dismiss it without accepting marketing, signing up or entering any data.`, 4);
      return r.status === 'done' && !(await page.evaluate(findBlockingOverlay).catch(() => null));
    };
  }

  constructor(private readonly deps: RunnerDeps) {}

  get store() { return this.deps.store; }
  get rec(): RunRecord { return this.deps.store.rec; }
  cancel() { this.abort.abort(); this.session?.close().catch(() => undefined); }

  private emit() {
    const r = this.rec;
    r.progress.elapsedMs = Date.now() - Date.parse(r.progress.startedAt);
    const p = r.progress;
    this.deps.onProgress({ stage: r.stage, status: r.status, elapsedMs: p.elapsedMs, pagesDiscovered: p.pagesDiscovered, controlsDiscovered: p.controlsDiscovered, queueRemaining: p.queueRemaining, scenariosTotal: p.scenariosTotal, scenariosDone: p.scenariosDone, scenariosAddedByDiscovery: p.scenariosAddedByDiscovery, currentActivity: p.currentActivity, lastLog: r.log[r.log.length - 1] });
  }
  private activity(msg: string) { this.rec.progress.currentActivity = msg; this.store.log('info', msg); this.emit(); }
  private check() { if (this.abort.signal.aborted) throw new CanceledError(); }

  static validateInputs(inputs: RunInputs): string[] {
    const errs: string[] = [];
    if (!isHttpUrl(inputs.siteUrl)) errs.push('Enter a valid website or preview URL starting with http:// or https://.');
    if (!inputs.noDesign && inputs.figmaUrl && !parseFigmaUrl(inputs.figmaUrl)) errs.push('The design URL is not a Figma file link (figma.com/design/… or figma.com/file/…). Fix it or choose “No approved design available”.');
    if (!inputs.noDesign && !inputs.figmaUrl) errs.push('Enter the approved Figma/design URL, or choose “No approved design available” to run in no-design mode.');
    if (inputs.scopeMode === 'specific' && !inputs.scopeText.trim()) errs.push('Specific Scope needs a description (for example “Homepage” or “Homepage → Product → Cart”).');
    for (const u of inputs.extraUrls) if (u && !isHttpUrl(u) && !u.startsWith('/')) errs.push(`Extra entry URL is not valid: ${u}`);
    return errs;
  }

  async run(inputs: RunInputs): Promise<RunRecord> {
    const errs = QaRunner.validateInputs(inputs);
    if (errs.length) throw new Error(errs.join('\n'));
    this.plan = parseScope(inputs.scopeMode, inputs.scopeText, inputs.siteUrl, inputs.extraUrls);
    const viewports = this.plan.viewports;
    this.store.create(inputs, this.deps.script, this.deps.devFixtures, viewports);
    try { this.sensitive = Array.from(new URL(inputs.siteUrl).searchParams.keys()); } catch { this.sensitive = []; }
    this.progressTimer = setInterval(() => { try { this.emit(); } catch { /* run cleared */ } }, 1000);
    const rec = this.rec;
    this.store.log('info', `Run started. QA script ${path.basename(this.deps.script.file)} sha256 ${this.deps.script.sha256.slice(0, 12)}…  ${this.plan.summary}`);
    if (this.deps.devFixtures) rec.limitations.push('DEVELOPMENT FIXTURE MODE: this run used the controlled fixture storefront and stubbed Claude/Figma services. It is not evidence about a real site.');
    try {
      await this.stageValidate();
      await this.stageDiscover();
      await this.stageTest();
      await this.stageCompare();
      await this.stageVerify();
      await this.stageReport('complete');
    } catch (e) {
      if (e instanceof CanceledError || this.abort.signal.aborted) {
        this.store.log('warn', 'Run canceled by operator. Partial coverage preserved.');
        await this.stageReport('canceled');
      } else {
        const msg = redactUrl((e as Error).message || String(e), this.sensitive);
        this.store.log('error', `Run stopped: ${msg}`);
        rec.limitations.push(`The run stopped early because of an error: ${msg}`);
        await this.stageReport(rec.scenarios.length ? 'partial' : 'failed');
      }
    } finally {
      if (this.progressTimer) clearInterval(this.progressTimer);
      await this.session?.close();
      this.session = null;
      this.store.saveNow();
      this.emit();
    }
    return this.rec;
  }

  // ---------- Stage: validate ----------
  private async stageValidate() {
    const rec = this.rec;
    this.store.setStage('validating', 'Checking settings, browser runtime and access');
    const avail = await browserAvailability();
    if (!avail.chromium) throw new Error(avail.detail);
    if (!this.deps.claude) rec.limitations.push('Claude API not configured: model-assisted visual review, second-pass analysis and extra checks were not performed. All results come from browser evidence.');
    if (rec.inputs.noDesign || !rec.inputs.figmaUrl) rec.limitations.push('No approved design reference supplied — NO-DESIGN MODE (Section 8). Design/Figma comparison: Not Applicable.');
    else if (!this.deps.figma) rec.limitations.push('Figma token not configured: design comparison could not be performed. The run continues in no-design mode; Figma matches are pending.');
    if (this.plan.unresolved.length) this.store.log('info', `Scope terms to resolve after inspection: ${this.plan.unresolved.join(', ')}`);
    this.session = new BrowserSession(this.store, rec.inputs.siteUrl, this.sensitive, this.abort.signal, 'chromium');
    await this.session.launch();
    this.attachAgent(this.session);
    rec.environment.browsers = [`${this.session.engine!.name} ${this.session.engine!.version}`];
    if (avail.webkit && rec.inputs.includeWebkit) rec.environment.browsers.push('WebKit (pending)');
    // Access probe + optional login handoff
    const probe = await this.session.newPage(DEFAULT_VIEWPORTS[0]);
    let nav = await this.session.goto(probe, rec.inputs.siteUrl);
    let facts = nav.status !== null ? await probe.evaluate(collectFacts) : null;
    const needsLogin = (n: typeof nav, f: PageFacts | null) => rec.inputs.loginRequired || n.status === 401 || n.status === 403 || /\/(password|login|signin|account\/login)/i.test(pathKey(n.finalUrl)) || !!f?.hasPassword;
    if (needsLogin(nav, facts)) {
      await probe.close();
      this.store.setStage('awaiting-login', 'Waiting for you to sign in to the preview in the visible browser window');
      this.emit();
      this.deps.onAwaitingLogin?.();
      await this.session.interactiveLogin(async () => { await Promise.race([this.deps.waitForLogin(), new Promise<void>((_, rej) => this.abort.signal.addEventListener('abort', () => rej(new CanceledError())))]); });
      await this.session.close();
      const state = this.session.storageState;
      this.session = new BrowserSession(this.store, rec.inputs.siteUrl, this.sensitive, this.abort.signal, 'chromium');
      this.session.storageState = state;
      await this.session.launch();
      this.attachAgent(this.session);
      const p2 = await this.session.newPage(DEFAULT_VIEWPORTS[0]);
      nav = await this.session.goto(p2, rec.inputs.siteUrl);
      facts = nav.status !== null ? await p2.evaluate(collectFacts) : null;
      await p2.close();
      if (nav.status === null || nav.status >= 400 || /\/(password|login)/i.test(pathKey(nav.finalUrl))) {
        throw new Error(`Access to the preview is still blocked after sign-in (HTTP ${nav.status ?? 'no response'}). Check the account and try again.`);
      }
      rec.limitations.push('The preview required sign-in. The operator signed in through an isolated visible browser; session cookies were used only for this run.');
    } else {
      await probe.close();
    }
    if (nav.status === null) throw new Error('The preview URL could not be reached from this computer. Check the URL, VPN and network access.');
    if (nav.status >= 500) throw new Error(`The preview responded with HTTP ${nav.status}.`);
  }

  // ---------- Stage: discover ----------
  private async addPage(rawUrl: string, source: InventoryPage['source'], page: Page): Promise<InventoryPage | null> {
    const s = this.session!;
    const rec = this.rec;
    const nav = await s.goto(page, rawUrl);
    if (nav.status === null) { rec.inventory.omitted.push(`${s.redact(rawUrl)} — could not be loaded`); return null; }
    const final = nav.finalUrl;
    if (!sameOrigin(final, rec.inputs.siteUrl)) { rec.inventory.omitted.push(`${s.redact(rawUrl)} — redirects outside the authorized origin (${s.redact(final)})`); return null; }
    if (nav.status >= 400 && source !== 'entry') { rec.inventory.omitted.push(`${s.redact(rawUrl)} — responded with HTTP ${nav.status} (reported as a broken link, not audited as a page)`); return null; }
    const key = pathKey(final);
    const existing = rec.inventory.pages.find((p) => p.key === key);
    if (existing) return existing;
    const facts = await page.evaluate(collectFacts);
    const type = classifyPage(final, facts);
    const ip: InventoryPage = { key, url: s.redact(final), rawUrl: final, type, title: facts.h1[0] || facts.title, template: templateOf(final, type), source: final !== rawUrl && pathKey(rawUrl) !== key ? 'redirect' : source, status: nav.status, audited: false };
    rec.inventory.pages.push(ip);
    this.facts.set(key, facts);
    registerElements(this.store, ip, facts, s.redact);
    rec.progress.pagesDiscovered = rec.inventory.pages.length;
    this.emit();
    return ip;
  }

  private async stageDiscover() {
    const rec = this.rec;
    const s = this.session!;
    this.store.setStage('discover', 'Discovering pages, controls and journeys');
    this.emit();
    const page = await s.newPage(DEFAULT_VIEWPORTS[0]);
    const home = await this.addPage(rec.inputs.siteUrl, 'entry', page);
    if (!home) throw new Error('The entry page could not be loaded.');
    const abs = (u: string) => withPreviewParams(new URL(u, rec.inputs.siteUrl).toString(), rec.inputs.siteUrl);

    if (this.plan.mode === 'all') {
      const queue: { url: string; source: InventoryPage['source'] }[] = [];
      const seen = new Set<string>([home.key]);
      const enqueue = (u: string, source: InventoryPage['source']) => {
        try {
          const url = new URL(u, rec.inputs.siteUrl); url.hash = '';
          if (!sameOrigin(url.toString(), rec.inputs.siteUrl) || SKIP_EXT.test(url.pathname)) return;
          const k = pathKey(url.toString());
          if (seen.has(k)) return;
          seen.add(k); queue.push({ url: withPreviewParams(url.toString(), rec.inputs.siteUrl), source });
        } catch { /* ignore */ }
      };
      for (const e of this.facts.get(home.key)!.elements) if (e.kind === 'link' && e.href) enqueue(e.href, 'link');
      for (const x of rec.inputs.extraUrls) if (x) enqueue(abs(x), 'extra');
      // sitemap
      try {
        const sm = await page.context().request.get(withPreviewParams(new URL('/sitemap.xml', rec.inputs.siteUrl).toString(), rec.inputs.siteUrl), { timeout: 10000 });
        if (sm.ok()) {
          const xml = await sm.text();
          const locs = Array.from(xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)).map((m) => m[1]).slice(0, 500);
          const nested = locs.filter((l) => /\.xml(\?|$)/.test(l)).slice(0, 5);
          for (const n of nested) { const r = await page.context().request.get(n, { timeout: 10000 }).catch(() => null); if (r?.ok()) for (const m of (await r.text()).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) if (!/\.xml/.test(m[1])) enqueue(m[1], 'sitemap'); }
          for (const l of locs) if (!/\.xml(\?|$)/.test(l)) enqueue(l, 'sitemap');
          this.store.log('info', `Sitemap found with ${locs.length} entries.`);
        } else rec.inventory.sampling.push('No sitemap.xml was found; discovery used navigation and internal links only.');
      } catch { rec.inventory.sampling.push('sitemap.xml could not be read.'); }
      const perTemplate = new Map<string, number>();
      const TEMPLATE_CAP = 3;
      while (queue.length && rec.inventory.pages.length < rec.inputs.maxPages) {
        this.check();
        const next = queue.shift()!;
        rec.progress.queueRemaining = queue.length;
        this.activity(`Discovering ${s.redact(next.url)}`);
        const ip = await this.addPage(next.url, next.source, page);
        if (!ip) continue;
        const n = (perTemplate.get(ip.template) || 0) + 1;
        perTemplate.set(ip.template, n);
        if (n > TEMPLATE_CAP && (ip.type === 'product' || ip.type === 'collection')) { ip.sampledAs = ip.template; }
        for (const e of this.facts.get(ip.key)!.elements) if (e.kind === 'link' && e.href) enqueue(e.href, 'link');
      }
      rec.inventory.queue = queue.map((q) => s.redact(q.url));
      rec.progress.queueRemaining = queue.length;
      if (queue.length) rec.limitations.push(`Discovery budget reached (${rec.inputs.maxPages} pages). ${queue.length} discovered URL(s) were not audited; they are listed in the coverage section. Add them as extra entry URLs or raise the page budget to include them.`);
      for (const [t, n] of perTemplate) if (n > TEMPLATE_CAP && (t.startsWith('product') || t.startsWith('collection'))) rec.inventory.sampling.push(`${t}: ${n} pages discovered; ${TEMPLATE_CAP} audited in full as representatives of the same template; the rest received destination checks only.`);
    } else {
      // Specific scope: resolve targets after inspecting the entry page
      const hf = this.facts.get(home.key)!;
      const findLink = (facts: PageFacts, re: RegExp, labelRe?: RegExp) => facts.elements.find((e) => e.kind === 'link' && e.href && sameOrigin(e.href, rec.inputs.siteUrl) && (re.test(new URL(e.href).pathname) || (labelRe ? labelRe.test(e.label) : false)));
      const want = new Set<string>();
      for (const j of this.plan.journeys) for (const t of j) want.add(t.kind);
      for (const p of this.plan.pages) want.add(p.kind);
      for (const p of [...this.plan.pages, ...this.plan.journeys.flat()]) {
        this.check();
        if (p.kind === 'url' && p.url) await this.addPage(abs(p.url), 'scope', page);
      }
      if (want.has('collection') || (want.has('product') && !hf.elements.some((e) => e.kind === 'link' && e.href && /\/products?\//.test(e.href)))) {
        const l = findLink(hf, /\/(collections?|categor|shop)/i, /shop|collection|category/i);
        if (l) await this.addPage(l.href!, 'scope', page); else this.store.log('warn', 'No collection link found on the entry page.');
      }
      if (want.has('product') || want.has('cart')) {
        const src = rec.inventory.pages.find((p) => p.type === 'collection');
        const l = findLink(hf, /\/products?\//) || (src ? findLink(this.facts.get(src.key)!, /\/products?\//) : undefined);
        if (l) await this.addPage(l.href!, 'scope', page);
        // also add other products for sold-out coverage (bounded)
        const more = [hf, ...(src ? [this.facts.get(src.key)!] : [])].flatMap((f) => f.elements).filter((e) => e.kind === 'link' && e.href && /\/products?\//.test(e.href)).map((e) => e.href!);
        for (const m of Array.from(new Set(more)).slice(0, 3)) await this.addPage(m, 'scope', page);
      }
      if (want.has('cart') || want.has('checkout')) {
        const l = findLink(hf, /^\/(cart|bag|basket)\/?$/i, /^cart|bag|basket/i);
        await this.addPage(l ? l.href! : abs('/cart'), 'scope', page);
      }
      const stillUnresolved: string[] = [];
      for (const name of this.plan.unresolved) {
        const re = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const l = hf.elements.find((e) => e.kind === 'link' && e.href && sameOrigin(e.href, rec.inputs.siteUrl) && re.test(e.label));
        if (l) { await this.addPage(l.href!, 'scope', page); this.store.log('info', `Resolved “${name}” to ${s.redact(l.href!)}.`); }
        else stillUnresolved.push(name);
      }
      // Mix: Claude maps wording the robot could not resolve to real links on the site (validated against them).
      const claude = stillUnresolved.length ? this.claudeAnalyzer() : null;
      if (claude) {
        const links = Array.from(new Map(hf.elements.filter((e) => e.kind === 'link' && e.href && sameOrigin(e.href, rec.inputs.siteUrl)).map((e) => [pathKey(e.href!), { label: e.label.slice(0, 60), path: pathKey(e.href!) }])).values()).slice(0, 200);
        try {
          this.activity(`Claude: resolving scope wording (${stillUnresolved.join(', ')})`);
          const out = await claude.resolveScope(buildSystemPrompt(this.deps.script, rec.inputs, this.deps.devFixtures), stillUnresolved, links, this.abort.signal);
          rec.model.calls++;
          for (const m of out.matches) {
            const valid = m.paths.filter((p) => links.some((l) => l.path === p)).slice(0, 3);
            if (!valid.length || !stillUnresolved.includes(m.term)) continue;
            for (const p of valid) await this.addPage(abs(p), 'scope', page);
            stillUnresolved.splice(stillUnresolved.indexOf(m.term), 1);
            this.store.log('info', `Claude resolved “${m.term}” to ${valid.join(', ')}.`);
            rec.limitations.push(`Scope term “${m.term}” was interpreted by Claude as ${valid.join(', ')}. Check this matches what you meant.`);
          }
        } catch (e) { this.modelFailure(e, 'scope resolution'); }
      }
      if (stillUnresolved.length) rec.clarification = `Could not find ${stillUnresolved.map((n) => `“${n}”`).join(', ')} on the entry page. Please add the URL (for example /pages/${stillUnresolved[0].toLowerCase().replace(/\s+/g, '-')}) to the Specific Scope or Extra entry URLs.`;
      if (rec.clarification) this.store.log('warn', rec.clarification);
    }
    await page.close();
    // Which pages are audited in full?
    const scopedTypes = new Set<string>();
    if (this.plan.mode === 'specific') { for (const p of [...this.plan.pages, ...this.plan.journeys.flat()]) scopedTypes.add(p.kind === 'url' ? 'url' : p.kind); }
    for (const p of rec.inventory.pages) {
      if (p.sampledAs) continue;
      if (this.plan.mode === 'all') p.audited = p.type !== 'checkout';
      else if (p.source === 'entry') p.audited = scopedTypes.has('home');
      else p.audited = p.source === 'scope' && (scopedTypes.has(p.type) || scopedTypes.has('url') || scopedTypes.has('named'));
    }
    // Only one product/collection representative per specific scope (others support journeys).
    if (this.plan.mode === 'specific') {
      for (const t of ['product', 'collection'] as const) {
        const list = rec.inventory.pages.filter((p) => p.type === t && p.audited);
        list.slice(1).forEach((p) => { p.audited = false; p.sampledAs = `${t} representative ${list[0].url}`; });
      }
    }
    rec.inventory.journeys = [];
    this.store.log('info', `Discovery complete: ${rec.inventory.pages.length} page(s), ${rec.progress.controlsDiscovered} control(s).`);
  }

  // ---------- Stage: test ----------
  private async stageTest() {
    const rec = this.rec;
    const s = this.session!;
    this.store.setStage('test', 'Planning scenarios');
    const viewports = this.plan.viewports;
    const audited = rec.inventory.pages.filter((p) => p.audited);
    const regions = this.plan.mode === 'specific' && this.plan.components.length && this.plan.pages.length === 1 && !this.plan.journeys.length
      ? (Array.from(new Set(this.plan.components.flatMap((c) => c === 'header' ? ['header', 'nav'] : c === 'navigation' || c === 'menu' ? ['nav', 'header'] : c === 'footer' ? ['footer'] : ['main']))) as ('header' | 'nav' | 'main' | 'footer')[])
      : undefined;
    // Planned baseline scenarios: one per page × viewport (+320px exploratory on the entry page)
    const planned: { page: InventoryPage; vp: ViewportSpec; sc: Scenario }[] = [];
    for (const p of audited) {
      const vps = [...viewports];
      if (p.source === 'entry' && viewports.some((v) => v.name === 'mobile')) vps.push(NARROW_VIEWPORT);
      for (const vp of vps) {
        planned.push({ page: p, vp, sc: this.store.addScenario({
          journey: 'Page audit', page: p.url, title: `${vp.name === 'narrow' ? 'Exploratory 320 px check' : 'Baseline audit'}: ${p.title || p.key}`, critical: p.source === 'entry' || p.source === 'scope',
          preconditions: rec.inputs.loginRequired ? 'Signed in via operator handoff.' : 'Anonymous visitor.', route: [p.url],
          steps: ['Load the page.', 'Capture evidence.', 'Check status, scripts, overflow, images, labels and content.', 'Exercise toggles; click through links (desktop); keyboard focus (desktop).'],
          expected: 'Page loads without errors; layout fits; controls work; links land on their destinations.', actual: '', viewport: vpl(vp), browser: rec.environment.browsers[0],
          evidenceIds: [], result: 'NOT TESTED', findingIds: [], lastVerifiedStep: '', incompleteReason: '', source: 'baseline', completedAt: null,
        }) });
      }
    }
    // Journey plan
    const desktop = viewports.find((v) => v.name === 'desktop') || DEFAULT_VIEWPORTS[0];
    const mobile = viewports.find((v) => v.name === 'mobile') || null;
    const st: JourneyState = { session: s, store: this.store, vp: desktop, mobileVp: mobile, browser: rec.environment.browsers[0], homeUrl: rec.inventory.pages.find((p) => p.source === 'entry')!.rawUrl, pages: rec.inventory.pages, facts: this.facts, promoCode: rec.inputs.promoCode, page: null, agent: this.agent };
    const requested = this.journeyRequest();
    const defs = requested.length || requested === 'all' ? planJourneys(st, { requested, includeCheckoutBoundary: requested === 'all' || requested.includes('checkout') || requested.includes('cart') }) : [];
    for (const d of defs) if (d.key === 'checkout-handoff') d.critical = this.plan.mode === 'specific' && this.plan.journeys.flat().some((t) => t.kind === 'checkout');
    rec.inventory.journeys = Array.from(new Set(defs.map((d) => d.journey)));
    const jsc = scheduleJourneys(this.store, defs, st);
    this.emit();

    // Baseline audits
    for (const { page: p, vp, sc } of planned) {
      this.check();
      this.activity(`Testing ${p.url} at ${vpl(vp)}`);
      const res = await auditPage({ session: s, store: this.store, pageInfo: p, vp, planned: sc, clickThroughLinks: vp.name === 'desktop', keyboard: vp.name === 'desktop', rechecks: this.rechecks, regions });
      if (res.evidence) {
        this.shots.set(`${p.key}@${vp.name}`, res.evidence);
        this.textFacts.set(`${p.key}@${vp.name}`, await res.page.evaluate(collectTextFacts).catch(() => []));
        this.imageFacts.set(`${p.key}@${vp.name}`, await res.page.evaluate(collectImageFacts).catch(() => []));
        if (vp.name === 'desktop') this.facts.set(p.key, res.facts);
      }
      await res.page.close().catch(() => undefined);
      this.emit();
    }

    // Pop-ups whose buttons could not be tapped (e.g. pushed off-screen) are a customer-facing problem.
    for (const o of s.overlayIssues) {
      const page = rec.inventory.pages.find((p) => o.url.startsWith(p.url.split('?')[0])) || rec.inventory.pages[0];
      this.store.addFinding(makeFinding({
        title: `Pop-up “${o.label.slice(0, 40)}” cannot be tapped at ${(o.viewport.match(/(\d+)×/) || [])[1] || ''}px`, type: 'Responsive', category: 'responsive', severity: 'High', area: `Pop-up: ${o.label.slice(0, 40)}`,
        url: o.url, pageKey: page.key, browser: rec.environment.browsers[0], viewports: [o.viewport],
        expected: `The pop-up’s “${o.button}” control is visible and tappable within the screen.`, actual: `Tapping “${o.button}” failed because the control is outside the visible screen or covered. The robot closed it with the keyboard instead (Tab/Enter), which touch users cannot do.`,
        steps: [`Open ${o.url} on a ${o.viewport} screen.`, `Try to tap “${o.button}” on the pop-up.`], impact: 'Mobile customers may be unable to dismiss the pop-up and use the site.', recommendation: 'Keep pop-up controls inside the viewport at all supported widths (check for horizontal overflow).',
        basis: 'observed', evidenceIds: o.evidenceId ? [o.evidenceId] : [], dedupeKey: `overlay-untappable:${o.label}`,
      }));
    }

    // Destination checks for every discovered link on audited pages
    await this.routeChecks(audited, regions);

    // Journeys
    if (defs.length) {
      await runJourneys(this.store, defs, jsc, st, (m) => this.activity(m));
    }

    // Second engine for critical journeys
    const avail = await browserAvailability();
    if (rec.inputs.includeWebkit && avail.webkit) {
      this.activity('Repeating key checks in WebKit (Safari engine)');
      const wk = new BrowserSession(this.store, rec.inputs.siteUrl, this.sensitive, this.abort.signal, 'webkit');
      try {
        wk.storageState = s.storageState;
        await wk.launch();
        this.attachAgent(wk);
        const wkLabel = `${wk.engine!.name} ${wk.engine!.version}`;
        rec.environment.browsers = rec.environment.browsers.filter((b) => !b.includes('pending')).concat(wkLabel);
        // Safari-engine layout pass of the entry page at phone size (iPhone profile) and desktop.
        const entry = audited.find((p) => p.source === 'entry') || audited[0];
        for (const vp of entry ? viewports.filter((v) => v.name === 'mobile' || v.name === 'desktop') : []) {
          this.check();
          const sc = this.store.addScenario({ journey: 'Cross-browser (WebKit)', page: entry.url, title: `[WebKit] Baseline audit: ${entry.title || entry.key}`, critical: true,
            preconditions: 'Anonymous visitor.', route: [entry.url], steps: ['Load the page in WebKit.', 'Run the baseline checks.'], expected: 'Same behavior as in Chromium.', actual: '', viewport: vpl(vp), browser: wkLabel,
            evidenceIds: [], result: 'NOT TESTED', findingIds: [], lastVerifiedStep: '', incompleteReason: '', source: 'baseline', completedAt: null });
          rec.progress.scenariosAddedByDiscovery++;
          this.activity(`WebKit: testing ${entry.url} at ${vpl(vp)}`);
          const res = await auditPage({ session: wk, store: this.store, pageInfo: { ...entry }, vp, planned: sc, clickThroughLinks: false, keyboard: false, rechecks: new Map(), regions });
          await res.page.close().catch(() => undefined);
        }
        const wst: JourneyState = { ...st, session: wk, browser: wkLabel, page: null, product: undefined, cartLine: undefined };
        const wdefs = planJourneys(wst, { requested, includeCheckoutBoundary: false }).filter((d) => d.critical);
        for (const d of wdefs) { d.title = `[WebKit] ${d.title}`; d.journey = `${d.journey} (cross-browser)`; }
        const wsc = scheduleJourneys(this.store, wdefs, wst);
        rec.progress.scenariosAddedByDiscovery += wdefs.length;
        await runJourneys(this.store, wdefs, wsc, wst, (m) => this.activity(m));
        rec.limitations.push('Safari coverage uses the WebKit engine (Safari’s engine) on this computer, not Apple’s Safari app on a Mac or iPhone. Real-device Safari checks need a Mac/iPhone or a device cloud.');
      } finally { await wk.close(); }
    } else {
      rec.environment.browsers = rec.environment.browsers.filter((b) => !b.includes('pending'));
      rec.limitations.push(avail.webkit ? 'WebKit was available but not selected for this run: Safari/WebKit — NOT TESTED.' : 'Safari / WebKit: NOT TESTED — Tool/Environment Limitation (WebKit engine not installed). Chromium results do not prove Safari behavior.');
    }
  }

  private journeyRequest(): string[] | 'all' {
    if (this.plan.mode === 'all') return 'all';
    const kinds = new Set([...this.plan.journeys.flat(), ...this.plan.pages].map((t) => t.kind));
    const inJourney = new Set(this.plan.journeys.flat().map((t) => t.kind));
    const out: string[] = [];
    if (inJourney.has('product') && inJourney.has('collection')) out.push('nav-collection-product');
    else if (inJourney.has('product') && inJourney.has('home')) out.push('home-product');
    if (inJourney.has('cart') || (kinds.has('cart') && kinds.has('product'))) out.push('cart');
    if (inJourney.has('checkout')) out.push('cart', 'checkout');
    if (kinds.has('search')) out.push('search');
    if (kinds.has('market')) out.push('market');
    if (this.plan.components.includes('menu') || (this.plan.components.includes('navigation') && this.plan.viewports.some((v) => v.name === 'mobile'))) out.push('mobile-menu');
    if (kinds.has('promotion')) out.push('cart');
    return out;
  }

  private async routeChecks(audited: InventoryPage[], regions?: string[]) {
    const rec = this.rec;
    const s = this.session!;
    this.activity('Verifying link destinations');
    const ctx = await s.context(DEFAULT_VIEWPORTS[0]);
    const seen = new Map<string, { from: InventoryPage; label: string; rect: { x: number; y: number; width: number; height: number }; region: string }>();
    for (const p of audited) {
      const f = this.facts.get(p.key);
      for (const e of f?.elements || []) {
        if (e.kind !== 'link' || !e.href || (regions && !regions.includes(e.region))) continue;
        const u = new URL(e.href); u.hash = '';
        const k = u.toString();
        if (!seen.has(k)) seen.set(k, { from: p, label: e.label, rect: e.rect, region: e.region });
      }
    }
    for (const [url, src] of seen) {
      this.check();
      const external = !sameOrigin(url, rec.inputs.siteUrl);
      const target = external ? url : withPreviewParams(url, rec.inputs.siteUrl);
      let status: number | null = null; let finalUrl: string | null = null; let note = '';
      try {
        if (!external && /\/(checkout|payments?|orders?)\b/i.test(new URL(url).pathname)) { note = 'Not requested: checkout/payment boundary.'; }
        else {
          const r = await ctx.request.get(target, { maxRedirects: 5, timeout: external ? 8000 : 15000, failOnStatusCode: false });
          status = r.status(); finalUrl = r.url();
          if (finalUrl && pathKey(finalUrl) !== pathKey(target)) note = `Redirects to ${s.redact(finalUrl)}`;
        }
      } catch (e) { note = `Destination could not be reached from the QA environment (${(e as Error).message.split('\n')[0].slice(0, 80)}).`; }
      const result = note.startsWith('Not requested') ? 'PARTIALLY VERIFIED' : status === null ? 'BLOCKED' : status >= 400 ? 'FAIL' : 'PASS';
      rec.routeChecks.push({ from: src.from.url, linkText: src.label, url: s.redact(url), status, finalUrl: finalUrl ? s.redact(finalUrl) : null, external, result, note });
      if (result === 'FAIL') {
        const ev = this.shots.get(`${src.from.key}@desktop`) || null;
        const anyShot = (key: string) => Array.from(this.shots.entries()).find(([k]) => k.startsWith(key + '@'))?.[1];
        const recheck: Recheck = async () => { const r = await ctx.request.get(target, { maxRedirects: 5, timeout: 15000, failOnStatusCode: false }).catch(() => null); return !!r && r.status() >= 400; };
        const f = this.store.addFinding(makeFinding({
          title: `Broken link: “${src.label || s.redact(url)}” returns ${status}`, type: 'Functional', category: 'links', severity: src.region === 'nav' || src.region === 'header' ? 'High' : 'Medium',
          area: `${src.region}: ${src.label}`, url: src.from.url, pageKey: src.from.key, browser: rec.environment.browsers[0], viewports: ['all viewports (destination)'],
          expected: `The link opens a working page (HTTP 2xx) at ${s.redact(url)}.`, actual: `${s.redact(url)} responded with HTTP ${status}.`,
          steps: [`Open ${src.from.url}.`, `Click “${src.label}” in the ${src.region}.`, `Observe the ${status} response.`],
          impact: 'Customers following this link reach an error page.', recommendation: 'Point the link at the correct page or restore the destination.',
          evidenceIds: ev ? [ev.id] : anyShot(src.from.key) ? [anyShot(src.from.key)!.id] : [], pin: ev ? pinFor(ev, src.rect) : null, dedupeKey: `link:${pathKey(url)}`,
        }));
        if (!this.rechecks.has(f.id)) this.rechecks.set(f.id, recheck);
      }
    }
    const pass = rec.routeChecks.filter((r) => r.result === 'PASS').length;
    rec.passedChecks.push(`${pass} of ${rec.routeChecks.length} link destinations responded successfully (redirects followed).`);
    const sc = this.store.addScenario({ journey: 'Links and navigation', page: 'All audited pages', title: `Destination check of ${rec.routeChecks.length} discovered links`, critical: true, preconditions: '', route: [],
      steps: ['Collect every link on audited pages.', 'Request each destination (redirects followed; external links verified only).'], expected: 'Every destination responds successfully.',
      actual: `${pass} passed, ${rec.routeChecks.filter((r) => r.result === 'FAIL').length} failed, ${rec.routeChecks.filter((r) => r.result === 'BLOCKED').length} unreachable from the QA environment.`,
      viewport: 'n/a (HTTP)', browser: rec.environment.browsers[0], evidenceIds: [], result: rec.routeChecks.some((r) => r.result === 'FAIL') ? 'FAIL' : rec.routeChecks.some((r) => r.result === 'BLOCKED') ? 'PARTIALLY VERIFIED' : 'PASS',
      findingIds: rec.findings.filter((f) => f.dedupeKey.startsWith('link:')).map((f) => f.id), lastVerifiedStep: 'All destinations requested',
      incompleteReason: rec.routeChecks.some((r) => r.result === 'BLOCKED') ? 'Some external destinations could not be reached from the QA environment.' : '', source: 'baseline', completedAt: new Date().toISOString() });
    rec.progress.scenariosAddedByDiscovery++;
    void sc;
  }

  // ---------- Stage: compare ----------
  private async stageCompare() {
    const rec = this.rec;
    const s = this.session!;
    this.store.setStage('compare', 'Matching approved frames and comparing');
    this.emit();
    const audited = rec.inventory.pages.filter((p) => p.audited);
    const pairs: FrameMatch[] = [];
    for (const p of audited) for (const vp of this.plan.viewports) {
      const ev = this.shots.get(`${p.key}@${vp.name}`);
      if (!ev) continue;
      pairs.push({ key: `${p.key}@${vp.name}`, name: `${p.title || p.key} · ${vp.name[0].toUpperCase()}${vp.name.slice(1)}`, pageKey: p.key, pageUrl: p.url, viewport: vpl(vp), state: 'Default (page load)', websiteEvidenceId: ev.id, figma: null, findingIds: [] });
    }
    rec.frames = pairs;
    const ref = rec.inputs.figmaUrl && !rec.inputs.noDesign ? parseFigmaUrl(rec.inputs.figmaUrl) : null;
    if (!ref || !this.deps.figma) {
      for (const f of pairs) f.figma = null;
      this.attachFindingsToFrames();
      return;
    }
    const client = new FigmaClient(this.deps.figma.token, this.deps.figma.apiBase);
    let frames: FrameInfo[] = [];
    try {
      const file = await client.getFile(ref.fileKey, 2);
      frames = listFrames(file.document);
      rec.figmaFrames = frames.map((f) => ({ nodeId: f.nodeId, name: f.name, width: f.width, height: f.height }));
      this.store.log('info', `Figma file “${file.name}”: ${frames.length} frame(s).`);
    } catch (e) {
      rec.limitations.push(`Figma file could not be read: ${(e as Error).message}. Design comparison not performed; matches are pending.`);
      for (const f of pairs) f.figma = null;
      this.attachFindingsToFrames();
      return;
    }
    const pageOf = (k: string) => rec.inventory.pages.find((p) => p.key === k)!;
    const vpOf = (fm: FrameMatch) => this.plan.viewports.find((v) => fm.key.endsWith('@' + v.name))!;
    for (const fm of pairs) {
      const m = bestFrame(frames, pageOf(fm.pageKey), vpOf(fm));
      fm.figma = m ? { fileKey: ref.fileKey, nodeId: m.frame.nodeId, frameName: m.frame.name, evidenceId: null, width: m.frame.width, height: m.frame.height, status: m.verified ? 'verified' : 'pending', reason: m.reason }
        : { fileKey: ref.fileKey, nodeId: '', frameName: '', evidenceId: null, width: 0, height: 0, status: 'pending', reason: 'No approved frame matched this page and viewport. Select the correct frame, or leave it pending.' };
    }
    const claude = this.claudeAnalyzer();
    const system = claude ? buildSystemPrompt(this.deps.script, rec.inputs, this.deps.devFixtures) : '';
    if (claude) rec.model.name = this.deps.claude!.model;
    // Candidate frames Claude may choose from for each pending match (closest widths first, max 4).
    const candidatesFor = (fm: FrameMatch) => [...frames].sort((a, b) => Math.abs(a.width - vpOf(fm).width) - Math.abs(b.width - vpOf(fm).width)).slice(0, 4);
    const pending = claude ? pairs.filter((fm) => fm.figma && fm.figma.status === 'pending') : [];
    const imageIds = Array.from(new Set([...pairs.map((p) => p.figma?.nodeId), ...pending.flatMap((fm) => candidatesFor(fm).map((c) => c.nodeId))].filter(Boolean) as string[]));
    if (!imageIds.length) { this.attachFindingsToFrames(); return; }
    let images: Record<string, string | null> = {};
    try { images = await client.getImageUrls(ref.fileKey, imageIds, 1); } catch (e) { rec.limitations.push(`Figma frame images could not be loaded: ${(e as Error).message}`); }
    const figEvidence = new Map<string, Evidence>();
    for (const id of imageIds) {
      this.check();
      const url = images[id];
      if (!url) continue;
      try {
        const buf = await client.download(url);
        const f = this.store.newEvidenceFile('png');
        fs.writeFileSync(f.abs, buf);
        const fr = frames.find((x) => x.nodeId === id)!;
        figEvidence.set(id, this.store.addEvidence({ kind: 'figma', file: f.rel, url: `Figma ${ref.fileKey} node ${id}`, viewport: `${fr.width}px frame`, state: 'Approved design', browser: 'Figma', fullPage: true, size: { width: fr.width, height: fr.height }, description: `Approved Figma frame “${fr.name}”` }));
      } catch (e) { this.store.log('warn', `Figma image for ${id} could not be downloaded: ${(e as Error).message}`); }
    }
    // Mix: Claude suggests a frame where names did not match; the robot then verifies it by text overlap.
    for (const fm of pending) {
      this.check();
      const site = rec.evidence.find((e) => e.id === fm.websiteEvidenceId)!;
      const cands = candidatesFor(fm).filter((c) => figEvidence.has(c.nodeId));
      if (!cands.length) continue;
      try {
        this.activity(`Claude: suggesting a Figma frame for ${fm.name}`);
        const vp = vpOf(fm);
        const out = await claude!.frameMatch(system, { page: fm.pageUrl, viewport: fm.viewport, site: await this.modelImage(site, vp.width, 0, vp.height * 1.5),
          candidates: await Promise.all(cands.map(async (c) => ({ nodeId: c.nodeId, name: c.name, png: await this.modelImage(figEvidence.get(c.nodeId)!, c.width, 0, vp.height * 1.5) }))) }, this.abort.signal);
        rec.model.calls++;
        const pick = out.choice ? cands.find((c) => c.nodeId === out.choice) : null;
        if (pick) fm.figma = { fileKey: ref.fileKey, nodeId: pick.nodeId, frameName: pick.name, evidenceId: null, width: pick.width, height: pick.height, status: 'suggested', reason: `Claude suggested “${pick.name}” (${out.reason.slice(0, 160)}).` };
        else if (fm.figma) fm.figma.reason += ` Claude found no clear match (${out.reason.slice(0, 120)}).`;
      } catch (e) { this.modelFailure(e, `frame suggestion for ${fm.name}`); }
    }
    const ids = Array.from(new Set(pairs.map((p) => p.figma?.nodeId).filter(Boolean) as string[]));
    if (!ids.length) { this.attachFindingsToFrames(); return; }
    let nodes: Record<string, { document: FigmaNode } | null> = {};
    // Load all frames (bounded) so a match can be verified by text that is distinctive to that frame,
    // not by header/footer text that every frame shares.
    const allIds = Array.from(new Set([...ids, ...frames.slice(0, 60).map((f) => f.nodeId)]));
    try { nodes = await client.getNodes(ref.fileKey, allIds); } catch (e) { rec.limitations.push(`Figma frames could not be loaded: ${(e as Error).message}`); }
    // Text of each frame, so a match can be checked against other pages' frames of a similar width
    // (the desktop and mobile designs of the same page legitimately share their text).
    const frameKeys = new Map<string, Set<string>>();
    for (const id of allIds) { const n = nodes[id]?.document; if (n) frameKeys.set(id, new Set(frameTextKeys(n))); }
    const distinctiveKeys = (id: string, width: number) => {
      const own = frameKeys.get(id) || new Set<string>();
      const others = frames.filter((f) => f.nodeId !== id && frameKeys.has(f.nodeId) && Math.abs(f.width - width) <= Math.max(24, width * 0.1));
      return Array.from(own).filter((k) => !others.some((o) => frameKeys.get(o.nodeId)!.has(k)));
    };
    for (const fm of pairs) {
      this.check();
      if (!fm.figma || !fm.figma.nodeId) continue;
      const node = nodes[fm.figma.nodeId]?.document;
      fm.figma.evidenceId = figEvidence.get(fm.figma.nodeId)?.id || null;
      if (!node) { fm.figma.status = 'pending'; fm.figma.reason = 'Frame could not be loaded from Figma.'; continue; }
      const vp = vpOf(fm);
      const ev = rec.evidence.find((e) => e.id === fm.websiteEvidenceId)!;
      this.activity(`Comparing ${fm.name} with Figma “${fm.figma.frameName}”`);
      const res = compareFrame({ frameNode: node, dom: this.textFacts.get(fm.key) || [], images: this.imageFacts.get(fm.key) || [], evidence: ev, vp, pageUrl: fm.pageUrl, pageKey: fm.pageKey, browser: rec.environment.browsers[0], tolerancePx: this.deps.tolerancePx, frameName: fm.figma.frameName });
      const distinctive = distinctiveKeys(fm.figma.nodeId, fm.figma.width);
      const dMatched = distinctive.filter((k) => res.matchedKeys.includes(k)).length;
      const useDistinct = distinctive.length >= 3;
      const ratio = useDistinct ? dMatched / distinctive.length : res.total ? res.matched / res.total : 0;
      const threshold = useDistinct ? 0.5 : 0.7;
      const basis = useDistinct ? `${dMatched}/${distinctive.length} text layers unique to this frame match` : `${res.matched}/${res.total} text layers match`;
      const widthOk = Math.abs(fm.figma.width - vp.width) <= Math.max(24, vp.width * 0.1);
      if ((fm.figma.status === 'verified' || fm.figma.status === 'suggested') && !widthOk) {
        fm.figma.status = 'pending';
        fm.figma.reason = `No approved frame for this viewport width (closest: “${fm.figma.frameName}” at ${fm.figma.width}px vs ${vp.width}px). Responsive consistency is evaluated without pixel-perfect comparison (Section 12).`;
      } else if (fm.figma.status === 'verified' && ratio < threshold) {
        fm.figma.status = 'pending'; fm.figma.reason = `Only ${basis}; the frame may show a different page or state. Confirm the match.`;
      } else if (fm.figma.status === 'suggested') {
        if (ratio >= threshold) { fm.figma.status = 'verified'; fm.figma.reason += ` Confirmed by the robot: ${basis}.`; }
        else { fm.figma.status = 'pending'; fm.figma.reason += ` The robot could not confirm it (${basis}); confirm or correct the frame.`; }
      } else if (fm.figma.status === 'verified' && useDistinct) fm.figma.reason += ` Verified: ${basis}.`;
      if (fm.figma.status !== 'verified') { this.store.log('info', `${fm.name}: Figma match pending (${fm.figma.reason}).`); continue; }
      fm.figma.reason += ` ${res.matched}/${res.total} text layers matched; measured: ${res.measuredProperties.join(', ') || 'none'}.`;
      rec.passedChecks.push(`${fm.name}: ${res.measurements.filter((m) => !res.findings.some((f) => f.measurements?.some((x) => x.id === m.id))).length} measured properties within tolerance of Figma “${fm.figma.frameName}”.`);
      for (const fi of res.findings) {
        const { figmaPin, ...rest } = fi;
        const f = this.store.addFinding(makeFinding({ ...rest, evidenceIds: [...(rest.evidenceIds || []), ...(fm.figma.evidenceId ? [fm.figma.evidenceId] : [])] }));
        if (!f.figmaPin) f.figmaPin = { ...figmaPin, confirmed: true };
        if (!f.frameKey) f.frameKey = fm.key;
      }
      // Model-assisted visual review of the whole page in aligned slices (images + measured facts)
      if (claude) {
        const fe = fm.figma.evidenceId ? rec.evidence.find((e) => e.id === fm.figma!.evidenceId) : null;
        const slices = planSlices(ev.size.height, fe?.size.height ?? null, vp, res.anchors);
        const reviewed: string[] = [];
        for (const sl of slices.take) {
          this.check();
          try {
            this.activity(`Claude visual review of ${fm.name}: slice ${sl.index} of ${slices.total}`);
            const sitePng = await this.modelImage(ev, vp.width, sl.siteY, sl.height);
            const figmaPng = fe && sl.figY !== null ? await this.modelImage(fe, vp.width, sl.figY, sl.height) : null;
            const facts = { frame: fm.figma.frameName, viewport: fm.viewport, page: fm.pageUrl, slice: { index: sl.index, of: slices.total, siteRangePx: [sl.siteY, sl.siteY + sl.height], figmaRangePx: sl.figY === null ? null : [sl.figY, sl.figY + sl.height] },
              captures: [{ id: 'site', evidenceId: ev.id }, ...(figmaPng ? [{ id: 'figma', evidenceId: fe!.id }] : [])], measurements: res.measurements, alreadyRecorded: res.findings.map((f) => f.title) };
            const out = await claude.compare(system, { frameName: fm.figma.frameName, sitePng, figmaPng, facts }, this.abort.signal);
            rec.model.calls++;
            reviewed.push(`${sl.siteY}–${sl.siteY + sl.height}px`);
            const known = new Set(res.measurements.map((m) => m.id));
            for (const o of out.observations) {
              if (o.captureId !== 'site' && o.captureId !== 'figma') { rec.model.rejectedActions.push(`Observation “${o.title}” referenced unknown capture ${o.captureId}`); continue; }
              const mids = o.measurementIds.filter((id) => known.has(id));
              const basis = mids.length && o.evidenceBasis === 'measured' ? 'measured' : 'visual-only';
              const status = basis === 'visual-only' && o.status === 'CONFIRMED ISSUE' ? 'NEEDS CONFIRMATION' : o.status;
              // Region is normalized to the slice; convert back to page coordinates.
              const region = o.region && o.captureId === 'site' ? { x: o.region.x * ev.size.width, y: sl.siteY + o.region.y * sl.height, width: o.region.width * ev.size.width, height: o.region.height * sl.height } : null;
              const f = this.store.addFinding(makeFinding({
                title: o.title, status, type: o.type, category: o.category, severity: o.severity, area: `Frame “${fm.figma.frameName}” (slice ${sl.index}/${slices.total})`, url: fm.pageUrl, pageKey: fm.pageKey, browser: rec.environment.browsers[0], viewports: [fm.viewport],
                expected: o.expected, actual: `${o.actual}${basis === 'visual-only' ? ' (Visual-only model observation from the captures; not measured.)' : ''}`,
                steps: [`Open ${fm.pageUrl} at ${fm.viewport}.`, `Scroll to about ${sl.siteY}px.`, `Compare with Figma frame “${fm.figma.frameName}”.`], impact: 'See expected vs. actual.', recommendation: o.recommendation,
                evidenceIds: [ev.id, ...(fe ? [fe.id] : [])], pin: region ? pinFor(ev, region) : null, basis, source: 'model', measurements: res.measurements.filter((m) => mids.includes(m.id)),
                dedupeKey: `model:${fm.key}:${o.title.toLowerCase().slice(0, 60)}`,
              }));
              if (!f.frameKey) f.frameKey = fm.key;
            }
          } catch (e) { this.modelFailure(e, `visual review of ${fm.name} (slice ${sl.index})`); }
        }
        fm.figma.reason += ` Claude visual review covered ${reviewed.length} of ${slices.total} slice(s)${reviewed.length ? ` (${reviewed.join(', ')})` : ''}.`;
        if (slices.total > slices.take.length) rec.limitations.push(`${fm.name}: Claude visually reviewed ${slices.take.length} of ${slices.total} page slices (per-page limit). Lower slices were checked by the robot's measurements only.`);
      }
    }
    const unmatched = frames.filter((f) => !pairs.some((p) => p.figma?.nodeId === f.nodeId));
    if (unmatched.length) rec.limitations.push(`Figma frames not matched to an audited page/viewport: ${unmatched.map((f) => `“${f.name}”`).join(', ')}.`);
    this.attachFindingsToFrames();
  }

  private modelFailure(e: unknown, what: string) {
    if (this.abort.signal.aborted) throw new CanceledError();
    const msg = e instanceof ModelError ? e.message : String((e as Error).message || e);
    this.rec.model.errors.push(`${what}: ${msg}`);
    this.store.log('warn', `Claude ${what} failed: ${msg}`);
    if (!this.rec.limitations.some((l) => l.startsWith('Claude analysis'))) this.rec.limitations.push(`Claude analysis was incomplete (${msg}). Affected items rely on browser evidence only.`);
  }

  /** Crop the top of a capture (same CSS region for site and design) and scale it for the model. */
  private async modelImage(ev: Evidence, cssWidth: number, yCss = 0, hCss = cssWidth * 1.6): Promise<Buffer> {
    const abs = path.join(this.store.dir, ev.file);
    const b64 = fs.readFileSync(abs).toString('base64');
    const page = await this.session!.newPage({ name: 'desktop', width: 800, height: 600 });
    try {
      const data = await page.evaluate(async ({ b64, cssWidth, yCss, hCss }) => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + b64;
        await img.decode();
        const scale = img.naturalWidth / cssWidth;
        const top = Math.max(0, Math.min(img.naturalHeight - 1, Math.round(yCss * scale)));
        const cropH = Math.max(1, Math.min(img.naturalHeight - top, Math.round(hCss * scale)));
        const maxEdge = 1568;
        const k = Math.min(1, maxEdge / Math.max(img.naturalWidth, cropH));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(cropH * k);
        c.getContext('2d')!.drawImage(img, 0, top, img.naturalWidth, cropH, 0, 0, c.width, c.height);
        return c.toDataURL('image/png').split(',')[1];
      }, { b64, cssWidth, yCss, hCss });
      return Buffer.from(data, 'base64');
    } finally { await page.close(); }
  }

  private attachFindingsToFrames() {
    const rec = this.rec;
    for (const f of rec.findings) {
      if (f.frameKey) continue;
      if (f.pin) {
        const fm = rec.frames.find((x) => x.websiteEvidenceId === f.pin!.evidenceId);
        if (fm) { f.frameKey = fm.key; continue; }
      }
      const vpName = (f.viewports[0] || '').split(' ')[0];
      const fm = rec.frames.find((x) => x.pageKey === f.pageKey && x.key.endsWith('@' + vpName)) || rec.frames.find((x) => x.pageKey === f.pageKey && x.key.endsWith('@desktop'));
      if (fm && f.evidenceIds.includes(fm.websiteEvidenceId || '')) f.frameKey = fm.key;
    }
    for (const fm of rec.frames) fm.findingIds = rec.findings.filter((f) => f.frameKey === fm.key).map((f) => f.id);
  }

  // ---------- Stage: verify ----------
  private async stageVerify() {
    const rec = this.rec;
    this.store.setStage('verify', 'Second pass: re-testing findings');
    this.emit();
    for (const f of rec.findings) {
      this.check();
      const re = this.rechecks.get(f.id);
      if (!re || f.status !== 'CONFIRMED ISSUE') continue;
      this.activity(`Re-testing ${f.id}: ${f.title}`);
      const reproduced = await re().catch(() => null);
      if (reproduced === false) {
        f.status = 'NEEDS CONFIRMATION'; f.reproducibility = 'Intermittent';
        f.original.note += '\n(Second pass: could not reproduce on re-test — marked Needs Confirmation.)';
      } else if (reproduced === true) f.reproducibility = 'Always';
    }
    this.store.log('info', 'Second pass complete: confirmed browser findings were re-tested.');
    if (!this.deps.claude) {
      rec.limitations.push('Content (spelling/grammar) and usability review by Claude was not performed (Claude not configured). Only automated placeholder and approved-copy checks ran.');
      return;
    }
    const claude = this.claudeAnalyzer()!;
    rec.model.name = this.deps.claude.model;
    const system = buildSystemPrompt(this.deps.script, rec.inputs, this.deps.devFixtures);
    await this.contentReview(claude, system);
    const summary = {
      scope: this.plan.summary, pages: rec.inventory.pages.map((p) => ({ url: p.url, type: p.type, audited: p.audited })),
      scenarios: rec.scenarios.map((s) => ({ id: s.id, title: s.title, result: s.result, viewport: s.viewport, actual: s.actual.slice(0, 300) })),
      findings: rec.findings.map((f) => ({ id: f.id, title: f.title, status: f.status, type: f.type, severity: f.severity, viewports: f.viewports, basis: f.basis })),
      limitations: rec.limitations,
    };
    const inventory = { elements: rec.inventory.elements.filter((e) => e.kind !== 'image').slice(0, 300).map((e) => ({ id: e.id, kind: e.kind, label: e.label.slice(0, 60), pageUrl: e.pageUrl, region: e.region })) };
    try {
      this.activity('Claude second-pass review');
      const out = await claude.verify(system, summary, inventory, this.abort.signal);
      rec.model.calls++;
      rec.model.assessment = out.assessment;
      const ids = new Set(rec.findings.map((f) => f.id));
      rec.mergeSuggestions = out.duplicates
        .map((d) => ({ keep: d.keep, merge: Array.from(new Set(d.merge)).filter((m) => m !== d.keep && ids.has(m)), reason: d.reason }))
        .filter((d) => ids.has(d.keep) && d.merge.length);
      for (const d of rec.mergeSuggestions) this.store.log('info', `Claude suggests ${d.merge.join(', ')} may share a root cause with ${d.keep} (awaiting reviewer approval).`);
      for (const n of out.severityNotes) rec.model.rejectedActions.push(`Model suggests ${n.findingId} severity ${n.suggestedSeverity}: ${n.reason} (not applied — review).`);
      const { accepted, rejected } = validateActions(out.proposedActions, rec.inventory.elements, new URL(rec.inputs.siteUrl).origin);
      for (const r of rejected) { rec.model.rejectedActions.push(`Rejected model-proposed action — ${r}`); this.store.log('warn', `Rejected model-proposed action — ${r}`); }
      await this.runModelActions(accepted);
    } catch (e) { this.modelFailure(e, 'second-pass review'); }
    await this.writeUp(claude, system);
  }

  /** Sections 14–15 by Claude. Content defects must quote page text exactly (checked); usability items are recommendations. */
  private async contentReview(claude: ClaudeAnalyzer, system: string) {
    const rec = this.rec;
    const pages = rec.inventory.pages.filter((p) => p.audited).slice(0, 8);
    for (const p of pages) {
      this.check();
      const facts = this.facts.get(p.key);
      const ev = this.shots.get(`${p.key}@desktop`) || Array.from(this.shots.entries()).find(([k]) => k.startsWith(p.key + '@'))?.[1];
      if (!facts || !ev) continue;
      try {
        this.activity(`Claude content and usability review: ${p.title || p.key}`);
        const out = await claude.contentReview(system, { url: p.url, text: facts.bodyTextSample, screenshot: await this.modelImage(ev, ev.size.width, 0, Math.min(ev.size.height, ev.size.width * 1.6)) }, this.abort.signal);
        rec.model.calls++;
        const pageText = normalizeText(facts.bodyTextSample);
        const texts = this.textFacts.get(`${p.key}@desktop`) || [];
        for (const c of out.content) {
          const q = normalizeText(c.quote);
          if (!q || !pageText.includes(q)) { rec.model.rejectedActions.push(`Content observation rejected: quote “${c.quote.slice(0, 60)}” is not on ${p.url}.`); continue; }
          if (rec.findings.some((f) => f.category === 'content' && normalizeText(`${f.actual} ${f.title}`).includes(q.split(' ').find((w) => w.length > 3) || q))) continue; // already reported (e.g. approved-copy check)
          const where = texts.find((t) => normalizeText(t.text).includes(q));
          const objective = c.kind === 'spelling' || c.kind === 'grammar';
          const f = this.store.addFinding(makeFinding({
            title: `${c.kind === 'spelling' ? 'Spelling' : c.kind === 'grammar' ? 'Grammar' : 'Content'} issue: “${c.quote.slice(0, 50)}”`, status: objective ? 'CONFIRMED ISSUE' : 'NEEDS CONFIRMATION', type: 'Content', category: 'content', severity: 'Low',
            area: where ? `Text “${where.text.slice(0, 40)}”` : 'Page copy', url: p.url, pageKey: p.key, browser: rec.environment.browsers[0], viewports: ['all viewports (text)'],
            expected: c.suggestion, actual: `Page text: “${c.quote}”. ${c.problem}`, steps: [`Open ${p.url}.`, `Find the text “${c.quote.slice(0, 60)}”.`],
            impact: 'Customer-facing text errors reduce trust and polish.', recommendation: c.suggestion, evidenceIds: [ev.id], pin: where ? pinFor(ev, where.rect) : null,
            basis: 'observed', source: 'model', dedupeKey: `typo:${q.slice(0, 60)}`,
          }));
          if (!f.frameKey) { const fm = rec.frames.find((x) => x.websiteEvidenceId === ev.id); if (fm) f.frameKey = fm.key; }
        }
        for (const u of out.usability.slice(0, 5)) {
          const f = this.store.addFinding(makeFinding({
            title: u.title, status: 'RECOMMENDATION', type: 'UX/Usability', category: 'usability', severity: u.severity, area: p.title || p.key, url: p.url, pageKey: p.key, browser: rec.environment.browsers[0], viewports: [ev.viewport],
            expected: u.suggestion, actual: u.observation, steps: [`Open ${p.url}.`], impact: 'Usability recommendation (not counted as a defect).', recommendation: u.suggestion,
            evidenceIds: [ev.id], basis: 'visual-only', source: 'model', dedupeKey: `ux:${p.key}:${u.title.toLowerCase().slice(0, 50)}`,
          }));
          if (!f.frameKey) { const fm = rec.frames.find((x) => x.websiteEvidenceId === ev.id); if (fm) f.frameKey = fm.key; }
        }
      } catch (e) { this.modelFailure(e, `content review of ${p.title || p.key}`); }
    }
  }

  /** Clearer impact and correction wording for confirmed findings. Facts, severity and status are never changed. */
  private async writeUp(claude: ClaudeAnalyzer, system: string) {
    const rec = this.rec;
    const list = rec.findings.filter((f) => f.status === 'CONFIRMED ISSUE').slice(0, 40);
    if (!list.length) return;
    try {
      this.check();
      this.activity('Claude: drafting clearer impact and correction text');
      const out = await claude.writeUp(system, list.map((f) => ({ id: f.id, title: f.title, type: f.type, severity: f.severity, area: f.area, expected: f.expected, actual: f.actual, viewports: f.viewports })), this.abort.signal);
      rec.model.calls++;
      for (const it of out.items) {
        const f = list.find((x) => x.id === it.id);
        if (f && it.impact.trim() && it.recommendation.trim()) f.aiWording = { impact: it.impact.trim().slice(0, 600), recommendation: it.recommendation.trim().slice(0, 600) };
      }
    } catch (e) { this.modelFailure(e, 'finding write-up'); }
  }

  private async runModelActions(accepted: ReturnType<typeof validateActions>['accepted']) {
    const rec = this.rec;
    const s = this.session!;
    const vp = this.plan.viewports.find((v) => v.name === 'desktop') || DEFAULT_VIEWPORTS[0];
    for (const { action, element } of accepted) {
      this.check();
      const pageInfo = rec.inventory.pages.find((p) => p.key === element.pageKey);
      if (!pageInfo) continue;
      const sc = this.store.addScenario({ journey: 'Model-proposed checks', page: pageInfo.url, title: `${action.type} on “${element.label || element.id}”`, critical: false, preconditions: 'Page loaded at desktop.', route: [pageInfo.url],
        steps: [`Open ${pageInfo.url}.`, `${action.type}${action.value ? ` “${action.value}”` : ''} on ${element.label || element.selector}.`, 'Observe resulting state.'], expected: action.reason, actual: '', viewport: vpl(vp), browser: rec.environment.browsers[0],
        evidenceIds: [], result: 'NOT TESTED', findingIds: [], lastVerifiedStep: '', incompleteReason: '', source: 'model-proposed', completedAt: null });
      rec.progress.scenariosAddedByDiscovery++;
      this.activity(`Model-proposed check: ${sc.title}`);
      const page = await s.newPage(vp);
      try {
        await s.goto(page, pageInfo.rawUrl);
        const before = { url: page.url(), text: await page.evaluate(() => document.body.innerText.length) };
        s.resetDiagnostics(page);
        const loc = page.locator(element.selector).first();
        switch (action.type) {
          case 'hover': await loc.hover({ timeout: 5000 }); break;
          case 'click': await loc.click({ timeout: 5000 }); break;
          case 'press_key': await loc.focus(); await page.keyboard.press(action.value === 'Space' ? ' ' : action.value!); break;
          case 'fill_search': await loc.fill(action.value!); await loc.press('Enter'); break;
          case 'select_option': await loc.selectOption(action.value!); break;
          case 'scroll_into_view': await loc.scrollIntoViewIfNeeded(); break;
        }
        await sleep(500);
        const ev = await s.capture(page, { viewport: vp, state: `After ${action.type} on “${element.label}”`, description: sc.title, fullPage: false });
        sc.evidenceIds.push(ev.id);
        const d = s.diagnostics(page);
        const after = { url: page.url(), text: await page.evaluate(() => document.body.innerText.length).catch(() => 0) };
        const obs = `URL ${pathKey(before.url)} → ${pathKey(after.url)}; visible text length ${before.text} → ${after.text}; page errors: ${d.pageErrors.length ? d.pageErrors.join(' | ') : 'none'}.`;
        sc.actual = obs;
        sc.lastVerifiedStep = 'Action executed';
        if (d.pageErrors.length) {
          sc.result = 'FAIL';
          const f = this.store.addFinding(makeFinding({ title: `JavaScript error after ${action.type} on “${element.label}”`, type: 'Technical', category: 'technical', severity: 'Medium', area: element.label, url: pageInfo.url, pageKey: pageInfo.key, browser: rec.environment.browsers[0], viewports: [vpl(vp)],
            expected: 'No script errors during normal interaction.', actual: d.pageErrors.join(' | '), steps: [`Open ${pageInfo.url}.`, `${action.type} on “${element.label}”.`], impact: 'Script errors can break the component.', recommendation: 'Fix the script error.',
            evidenceIds: [ev.id], scenarioIds: [sc.id], source: 'model', dedupeKey: `jserr:${d.pageErrors[0].slice(0, 80)}` }));
          sc.findingIds.push(f.id);
        } else {
          sc.result = 'PARTIALLY VERIFIED';
          sc.incompleteReason = 'Model-proposed exploratory check: the action ran without errors, but no independent expected outcome was established.';
        }
      } catch (e) {
        sc.result = 'BLOCKED'; sc.actual = `Action could not be executed: ${(e as Error).message.split('\n')[0]}`; sc.incompleteReason = 'Element not interactable at desktop.';
      } finally {
        sc.completedAt = new Date().toISOString();
        this.store.recount();
        await page.close().catch(() => undefined);
      }
    }
  }

  // ---------- Stage: report ----------
  private async stageReport(status: RunRecord['status']) {
    const rec = this.rec;
    rec.stage = 'report';
    rec.progress.currentActivity = 'Preparing report data';
    for (const s of rec.scenarios) {
      if (!s.completedAt) {
        s.result = 'NOT TESTED';
        s.incompleteReason = status === 'canceled' ? 'Run canceled by operator before this scenario ran.' : 'The run ended before this scenario ran.';
        s.completedAt = null;
      }
    }
    rec.status = status;
    this.attachFindingsToFrames();
    rec.verdict = computeVerdict(rec);
    const gate = completionGate(rec);
    for (const g of gate) if (g.met === false) {
      const line = `Completion gate not met — ${g.item}${g.note ? `: ${g.note}` : ''}`;
      if (!rec.limitations.includes(line)) rec.limitations.push(line);
    }
    if (this.session?.dismissed.length) rec.limitations.push(`Pop-ups handled during testing: ${this.session.dismissed.join(' ')}`);
    rec.limitations.push('Screen-reader behavior, ARIA announcements and contrast ratios: Not Verified — Tool/Environment Limitation.');
    rec.limitations.push('Mobile and tablet results use viewport emulation in a desktop browser engine; physical-device touch, on-screen keyboard and sticky behavior remain unverified.');
    rec.limitations = Array.from(new Set(rec.limitations));
    rec.passedChecks = Array.from(new Set(rec.passedChecks));
    rec.progress.finishedAt = new Date().toISOString();
    rec.progress.elapsedMs = Date.parse(rec.progress.finishedAt) - Date.parse(rec.progress.startedAt);
    rec.stage = status === 'canceled' ? 'canceled' : status === 'failed' ? 'failed' : 'complete';
    rec.progress.currentActivity = status === 'complete' ? 'QA complete' : status === 'canceled' ? 'Canceled — partial coverage preserved' : 'Stopped — partial report available';
    this.store.recount();
    this.store.saveNow();
  }
}
