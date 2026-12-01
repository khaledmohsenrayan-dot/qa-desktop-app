// Runs the real runner (Playwright + Claude SDK + Figma client) against the controlled fixtures.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../../src/core/runStore';
import { loadScript } from '../../src/core/script';
import { QaRunner, type RunnerDeps } from '../../src/core/runner';
import { buildReport } from '../../src/core/report/docx';
import { docxText } from '../helpers/unzip.mjs';
import { startShop, startFigma, startClaude, FIXTURE_FIGMA_TOKEN, FIXTURE_ANTHROPIC_KEY, type Started } from '../helpers/fixtures';
import type { RunInputs, RunProgressEvent } from '../../src/core/types';

let shop: Started, fig: Started & { fileUrl?: string }, ai: Started;
const script = loadScript('Website_and_Ecommerce_QA_Script.txt');
const SECRET = 'previewsecret987';
beforeAll(async () => { shop = await startShop(); fig = await startFigma(); ai = await startClaude(); });
afterAll(async () => { await shop.close(); await fig.close(); await ai.close(); });

function setup(over: Partial<RunnerDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-int-'));
  const store = new RunStore(dir);
  const events: RunProgressEvent[] = [];
  const runner = new QaRunner({ store, script, claude: { apiKey: FIXTURE_ANTHROPIC_KEY, model: 'claude-opus-5-5', baseURL: ai.url, serverFallback: false }, figma: { token: FIXTURE_FIGMA_TOKEN, apiBase: fig.url }, tolerancePx: 1, devFixtures: true, onProgress: (e) => events.push(e), waitForLogin: async () => {}, ...over });
  return { store, runner, events, dir };
}
const inputs = (o: Partial<RunInputs>): RunInputs => ({ siteUrl: `${shop.url}/?preview_theme_id=${SECRET}`, figmaUrl: fig.fileUrl!, noDesign: false, scopeMode: 'specific', scopeText: 'Homepage', extraUrls: [], market: '', fixturesNote: '', promoCode: '', loginRequired: false, maxPages: 20, includeWebkit: false, ...o });
const userFacing = (rec: any) => JSON.stringify({ ...rec, inputs: undefined, inventory: { ...rec.inventory, pages: rec.inventory.pages.map(({ rawUrl, ...p }: any) => p) } });

describe('fixture acceptance runs', () => {
  test('Specific Scope → Homepage: controls, link destinations, coverage, known defects; no journeys', async () => {
    const { runner, events } = setup();
    const rec = await runner.run(inputs({ scopeText: 'Homepage' }));
    expect(rec.status).toBe('complete');
    expect(rec.scenarios.some((s) => s.source === 'journey')).toBe(false);
    expect(rec.inventory.pages.filter((p) => p.audited).map((p) => p.key)).toEqual(['/']);
    const titles = rec.findings.map((f) => `${f.status} ${f.title}`).join('\n');
    expect(titles).toMatch(/CONFIRMED ISSUE “What is your returns policy\?” control does not open/);
    expect(titles).toMatch(/CONFIRMED ISSUE Broken link: “Shipping policy” returns 404/);
    expect(titles).toMatch(/Horizontal overflow at 375px/);
    expect(titles).toMatch(/Image is missing alternative text/);
    expect(titles).toMatch(/Copy differs from the approved design \(“shiping→shipping”\)/);
    expect(titles).toMatch(/Font size of “Considered basics/);
    // the working accordion and mobile menu pass
    expect(rec.scenarios.find((s) => /delivery take/.test(s.title) && s.viewport.startsWith('desktop'))?.result).toBe('PASS');
    expect(rec.scenarios.find((s) => /Menu “Menu”/.test(s.title) && s.viewport.startsWith('mobile'))?.result).toBe('PASS');
    // route-level record including external destination verification
    expect(rec.routeChecks.find((r) => r.url.includes('shipping-policy'))?.status).toBe(404);
    expect(rec.routeChecks.find((r) => r.external)).toBeTruthy();
    // findings shared across viewports are consolidated (Section 26)
    const alt = rec.findings.filter((f) => /alternative text/.test(f.title));
    expect(alt).toHaveLength(1);
    expect(alt[0].viewports.length).toBeGreaterThanOrEqual(3);
    // second pass re-tested and kept reproducible defects
    expect(rec.findings.find((f) => /returns policy/.test(f.title))?.reproducibility).toBe('Always');
    // progress derived from actual events
    expect(events.some((e) => e.stage === 'discover')).toBe(true);
    const done = events.map((e) => e.scenariosDone);
    expect(Math.max(...done)).toBeGreaterThan(Math.min(...done));
    // model: full script sent; unsafe model action rejected
    const st = await (await fetch(ai.url + '/__state')).json();
    expect(Math.max(...st.systems)).toBeGreaterThan(script.text.length);
    expect(rec.model.rejectedActions.join('\n')).toMatch(/not in the inventory/);
    // model visual-only observations never become confirmed defects
    expect(rec.findings.filter((f) => f.source === 'model' && f.basis === 'visual-only').every((f) => f.status !== 'CONFIRMED ISSUE')).toBe(true);
    // frames: verified + pending; frames without findings listed
    expect(rec.frames.some((f) => f.figma?.status === 'verified')).toBe(true);
    expect(rec.frames.some((f) => f.figma?.status === 'pending')).toBe(true);
    expect(rec.frames.some((f) => f.findingIds.length === 0)).toBe(true);
    // redaction: private preview value never appears in user-facing data
    expect(userFacing(rec)).not.toContain(SECRET);
    expect(rec.verdict).toMatch(/^FAIL|^NEEDS FIXES/);
  }, 240000);

  test('Specific Scope → Homepage → Product → Cart: journey checklist with variant + quantity evidence', async () => {
    const { runner, store } = setup();
    const rec = await runner.run(inputs({ scopeText: 'Homepage → Product → Cart', promoCode: 'SAVE10' }));
    const j = Object.fromEntries(rec.scenarios.filter((s) => s.source === 'journey').map((s) => [s.title, s]));
    const cart = Object.values(j).find((s) => /non-default in-stock variant/.test(s.title))!;
    expect(cart.result).toBe('PASS');
    expect(cart.actual).toMatch(/Selected “M”, qty 2/);
    expect(cart.actual).toMatch(/Size: M/);
    expect(cart.actual).toMatch(/total \$40\.00/);
    expect(cart.evidenceIds.length).toBeGreaterThanOrEqual(2);
    for (const e of cart.evidenceIds) expect(fs.existsSync(path.join(store.dir, rec.evidence.find((x) => x.id === e)!.file))).toBe(true);
    const by = (re: RegExp) => Object.values(j).find((s) => re.test(s.title))!;
    expect(by(/Sold-out variant/).result).toBe('PASS');
    expect(by(/Changing quantity/).result).toBe('PASS');
    expect(by(/Invalid discount/).result).toBe('PASS');
    expect(by(/Valid discount/).result).toBe('PASS');
    expect(by(/threshold/).result).toBe('PASS');
    expect(by(/Checkout handoff/).result).toBe('PARTIALLY VERIFIED');
    expect(by(/Checkout handoff/).incompleteReason).toMatch(/Requires Authorization/);
    expect(by(/Removing the last item/).result).toBe('PASS');
    expect(by(/Open a product directly from the homepage/).result).toBe('PASS');
    const text = docxText(await buildReport(rec, { runDir: store.dir, appVersion: 'test' }));
    expect(text).toContain('Journey Checklist');
    expect(text).toContain('Variant selection → cart');
  }, 240000);

  test('All Scope discovers pages (incl. sitemap-only) and several journeys without a manual checklist', async () => {
    const { runner } = setup({ claude: null });
    const rec = await runner.run(inputs({ scopeMode: 'all', scopeText: '', maxPages: 12 }));
    const keys = rec.inventory.pages.map((p) => p.key);
    expect(keys).toEqual(expect.arrayContaining(['/', '/collections/all', '/cart', '/pages/lookbook']));
    expect(rec.inventory.pages.find((p) => p.key === '/pages/lookbook')?.source).toBe('sitemap');
    expect(rec.inventory.journeys.length).toBeGreaterThan(3);
    expect(rec.inventory.journeys).toEqual(expect.arrayContaining(['Navigation → collection → product', 'Search → results → product', 'Variant selection → cart', 'Market / currency switching', 'Mobile navigation']));
    for (const t of ['Navigate from the homepage menu', 'Search for a known product', 'Switching currency', 'Mobile menu']) expect(rec.scenarios.find((s) => s.title.startsWith(t))?.result, t).toBe('PASS');
    expect(rec.scenarios.find((s) => /no matching products/.test(s.title))?.result).toBe('PASS');
    expect(rec.limitations.join('\n')).toMatch(/Claude API not configured/);
    expect(rec.scenarios.find((s) => /Checkout handoff/.test(s.title))?.critical).toBe(false);
  }, 400000);

  test('Cancel preserves partial coverage and still yields a reportable record', async () => {
    const { runner, store } = setup({ claude: null });
    const p = runner.run(inputs({ scopeText: 'Homepage → Product → Cart' }));
    await new Promise((r) => setTimeout(r, 12000));
    runner.cancel();
    const rec = await p;
    expect(rec.status).toBe('canceled');
    expect(rec.verdict).toMatch(/^BLOCKED/);
    expect(rec.scenarios.some((s) => s.completedAt)).toBe(true);
    expect(rec.scenarios.some((s) => s.result === 'NOT TESTED' && /canceled/i.test(s.incompleteReason))).toBe(true);
    const reloaded = new RunStore(path.dirname(store.dir)).load();
    expect(reloaded?.status).toBe('canceled');
    const text = docxText(await buildReport(rec, { runDir: store.dir, appVersion: 'test' }));
    expect(text).toMatch(/canceled by operator/i);
  }, 200000);

  test('No-design mode is explicit and makes no Figma mismatches', async () => {
    const { runner } = setup({ figma: null, claude: null });
    const rec = await runner.run(inputs({ figmaUrl: null, noDesign: true, scopeText: 'Homepage on desktop' }));
    expect(rec.limitations.join('\n')).toMatch(/NO-DESIGN MODE/);
    expect(rec.findings.some((f) => f.type === 'Design/Figma Mismatch')).toBe(false);
    expect(rec.frames.every((f) => f.figma === null)).toBe(true);
    expect(rec.environment.viewports.map((v) => v.name)).toEqual(['desktop']);
  }, 200000);

  test('Invalid inputs are rejected before a run starts', () => {
    expect(QaRunner.validateInputs(inputs({ siteUrl: 'notaurl' })).join()).toMatch(/valid website/);
    expect(QaRunner.validateInputs(inputs({ figmaUrl: 'https://example.com/x' })).join()).toMatch(/not a Figma file/);
    expect(QaRunner.validateInputs(inputs({ scopeText: ' ' })).join()).toMatch(/Specific Scope/);
  });
});
