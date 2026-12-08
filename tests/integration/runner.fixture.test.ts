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
import { browserAvailability } from '../../src/core/browser/session';

const webkitAvailable = (await browserAvailability()).webkit;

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
    expect(titles).toMatch(/Button “Shop the collection” background colour differs from Figma/);
    expect(titles).toMatch(/Image corner radius differs from Figma \(12px → 8px\)/);
    const colour = rec.findings.find((f) => /background colour/.test(f.title))!;
    expect(colour.measurements[0]).toMatchObject({ expected: '#2449BA', rendered: '#3358C9', measured: true });
    // no false design findings: every design mismatch is one of the planted defects
    for (const f of rec.findings.filter((x) => x.type === 'Design/Figma Mismatch')) expect(f.title).toMatch(/Considered basics|Shop the collection|corner radius/);
    // the cookie wall was dismissed (least-consenting option), and its off-screen buttons on phones were reported
    expect(rec.limitations.join('\n')).toMatch(/Closed pop-up “Cookie preferences” using “Reject non-essential”/);
    expect(titles).toMatch(/Pop-up “Cookie preferences” cannot be tapped at 375px/);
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
    expect(rec.inventory.journeys).toContain('Features without a robot recipe');
    expect(rec.scenarios.find((s) => /no matching products/.test(s.title))?.result).toBe('PASS');
    expect(rec.limitations.join('\n')).toMatch(/Claude API not configured/);
    expect(rec.scenarios.find((s) => /^Sort control/.test(s.title))?.result).toBe('NOT TESTED');
    expect(rec.limitations.join('\n')).toMatch(/blocked the page and the robot could not identify its close control \(Claude not configured\)/);
    expect(rec.scenarios.find((s) => /Checkout handoff/.test(s.title))?.critical).toBe(false);
  }, 400000);

  test('Mix: an unusual product page blocks the robot; Claude completes it and the app verifies the cart', async () => {
    const { runner } = setup();
    const rec = await runner.run(inputs({ scopeText: '/products/odd-socks → Cart on desktop', promoCode: 'SAVE10' }));
    const add = rec.scenarios.find((s) => /non-default in-stock variant/.test(s.title))!;
    expect(add.result).toBe('PASS');
    expect(add.actual).toMatch(/^\[Claude-assisted\] Robot: The browser step failed/);
    expect(add.actual).toMatch(/App check on the cart page: “Odd Socks”, variant M, quantity 2 present/);
    // downstream robot journeys continue on the verified cart
    for (const t of [/Changing quantity/, /Invalid discount/, /Removing the last item/]) expect(rec.scenarios.find((s) => t.test(s.title))?.result).toBe('PASS');
  }, 300000);

  test('Mix without Claude: the same page is reported BLOCKED with the reason', async () => {
    const { runner } = setup({ claude: null });
    const rec = await runner.run(inputs({ scopeText: '/products/odd-socks → Cart on desktop' }));
    const add = rec.scenarios.find((s) => /non-default in-stock variant/.test(s.title))!;
    expect(add.result).toBe('BLOCKED');
    expect(add.incompleteReason).toMatch(/needs a Claude key/);
    expect(rec.scenarios.find((s) => /Changing quantity/.test(s.title))?.result).toBe('BLOCKED');
  }, 300000);

  test('All Scope with Claude: odd pop-up, unknown features, honest frame matching, review and write-ups', async () => {
    const { runner } = setup();
    const rec = await runner.run(inputs({ scopeMode: 'all', scopeText: '', maxPages: 12, promoCode: 'SAVE10' }));
    expect(rec.limitations.join('\n')).toMatch(/Claude closed pop-up “Join the lookbook club/);
    const sort = rec.scenarios.find((s) => /^Sort control/.test(s.title))!;
    expect(sort.result).toBe('PASS');
    expect(sort.actual).toMatch(/App check: order .* → /);
    // frames: shared header/footer text no longer "verifies" a wrong frame; no frame for tablet width
    const fr = (k: string) => rec.frames.find((f) => f.key === k)!.figma!;
    expect(fr('/collections/all@desktop').status).toBe('pending');
    expect(fr('/@tablet').status).toBe('pending');
    expect(fr('/@tablet').reason).toMatch(/No approved frame for this viewport width/);
    expect(fr('/@desktop').status).toBe('verified');
    for (const f of rec.findings.filter((x) => x.type === 'Design/Figma Mismatch')) expect(f.title).toMatch(/Considered basics|Shop the collection|Continue shopping|Add to cart|corner radius/);
    // 404 page is a broken link, not an audited page
    expect(rec.inventory.pages.some((p) => p.key === '/pages/shipping-policy')).toBe(false);
    expect(rec.findings.filter((f) => /404/.test(f.title))).toHaveLength(1);
    // content review: invented quotes rejected; real typo reported once
    expect(rec.model.rejectedActions.join('\n')).toMatch(/quote “Text that is not on this page at all” is not on/);
    expect(rec.findings.filter((f) => /comfrot/.test(`${f.title} ${f.actual}`))).toHaveLength(1);
    expect(rec.findings.some((f) => f.status === 'RECOMMENDATION' && f.type === 'UX/Usability')).toBe(true);
    // duplicate suggestions await approval; write-ups present on confirmed findings
    expect(rec.mergeSuggestions?.length).toBeGreaterThan(0);
    expect(rec.findings.filter((f) => f.status === 'CONFIRMED ISSUE').every((f) => f.aiWording)).toBe(true);
    // slices: long mobile page reviewed in more than one slice
    expect(rec.frames.find((f) => f.key === '/@mobile')!.figma!.reason).toMatch(/covered 2 of 2 slice/);
  }, 600000);

  test('Mix: scope wording the robot cannot resolve is mapped by Claude to a real page', async () => {
    const { runner } = setup();
    const rec = await runner.run(inputs({ scopeText: 'Our story on desktop' }));
    expect(rec.inventory.pages.find((p) => p.key === '/pages/about')?.audited).toBe(true);
    expect(rec.limitations.join('\n')).toMatch(/“Our story” was interpreted by Claude as \/pages\/about/);
    expect(rec.clarification).toBeNull();
  }, 200000);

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

  test.skipIf(!webkitAvailable)('Safari engine (WebKit) pass: homepage audit and journeys incl. iPhone-size menu', async () => {
    const { runner } = setup({ claude: null });
    const rec = await runner.run(inputs({ scopeText: 'Homepage → Product → Cart, Navigation on desktop and mobile', includeWebkit: true }));
    const wk = rec.scenarios.filter((s) => s.title.startsWith('[WebKit]'));
    console.log('WEBKIT RESULTS\n' + wk.map((s) => `${s.id} ${s.result} | ${s.viewport} | ${s.title} | ${s.actual.slice(0, 160)}`).join('\n'));
    console.log('RUN LOG (warnings)\n' + rec.log.filter((l) => l.level !== 'info' || /pop-up|WebKit/i.test(l.message)).map((l) => `${l.level} ${l.message}`).slice(0, 40).join('\n'));
    if (wk.find((s) => /non-default in-stock variant/.test(s.title))?.result !== 'PASS') {
      // Diagnostics: replay the add-to-cart steps in WebKit and print what the page did.
      const { webkit } = await import('playwright');
      const b = await webkit.launch();
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const pg = await ctx.newPage();
      const out: string[] = [];
      pg.on('console', (m) => out.push(`console.${m.type()}: ${m.text()}`));
      pg.on('pageerror', (e) => out.push(`pageerror: ${e.message}`));
      pg.on('request', (r) => { if (r.method() !== 'GET') out.push(`request ${r.method()} ${r.url()} (${r.resourceType()})`); });
      await pg.goto(shop.url + '/products/classic-tee');
      out.push(`banner display: ${await pg.evaluate(() => getComputedStyle(document.getElementById('cookie-banner')!).display)}`);
      await pg.locator('[data-cookie=reject]').click({ timeout: 5000 }).catch((e) => out.push(`reject click failed: ${String(e).split('\n')[0]}`));
      out.push(`banner after: ${await pg.evaluate(() => getComputedStyle(document.getElementById('cookie-banner')!).display)}`);
      await pg.locator('input[name=id][value="102"]').check().catch((e) => out.push(`check failed: ${String(e).split('\n')[0]}`));
      out.push(`checked: ${await pg.evaluate(() => (document.querySelector('input[name=id]:checked') as HTMLInputElement | null)?.value)}`);
      await pg.locator('input[name=quantity]').fill('2');
      out.push(`add disabled: ${await pg.evaluate(() => (document.querySelector('[name=add]') as HTMLButtonElement).disabled)}`);
      await pg.evaluate(() => {
        const w = window as unknown as { __ev: string[] }; w.__ev = [];
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'submit', 'change', 'invalid']) document.addEventListener(t, (e) => w.__ev.push(`${t}:${(e.target as Element)?.tagName}${(e.target as Element)?.getAttribute?.('name') ? '[' + (e.target as Element).getAttribute('name') + ']' : ''}`), true);
      });
      out.push(`button in form: ${await pg.evaluate(() => (document.querySelector('[name=add]') as HTMLButtonElement).form?.id)} validity: ${await pg.evaluate(() => (document.getElementById('product-form') as HTMLFormElement).checkValidity())}`);
      const box = await pg.locator('button[name=add]').boundingBox();
      out.push(`button box: ${JSON.stringify(box)} elementFromPoint: ${box ? await pg.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e ? e.tagName + '.' + e.className + (e.getAttribute('name') ? '[' + e.getAttribute('name') + ']' : '') : 'none'; }, [box.x + box.width / 2, box.y + box.height / 2]) : ''}`);
      await pg.locator('button[name=add]').click().catch((e) => out.push(`add click failed: ${String(e).split('\n')[0]}`));
      await pg.waitForTimeout(500);
      out.push(`events after click: ${await pg.evaluate(() => (window as unknown as { __ev: string[] }).__ev.join(', '))}`);
      out.push(`cart after click: ${await pg.evaluate(() => localStorage.getItem('fx-cart'))}`);
      await pg.locator('button[name=add]').focus();
      await pg.keyboard.press('Enter');
      await pg.waitForTimeout(500);
      out.push(`events after Enter: ${await pg.evaluate(() => (window as unknown as { __ev: string[] }).__ev.join(', '))}`);
      out.push(`cart after Enter: ${await pg.evaluate(() => localStorage.getItem('fx-cart'))}`);
      await pg.waitForTimeout(800);
      out.push(`status: “${await pg.evaluate(() => document.getElementById('status')?.textContent)}” url: ${pg.url()} cart: ${await pg.evaluate(() => localStorage.getItem('fx-cart'))}`);
      console.log('WEBKIT DIAGNOSTICS\n' + out.join('\n'));
      await b.close();
    }
    expect(rec.environment.browsers.some((b) => /WebKit/.test(b))).toBe(true);
    expect(wk.some((s) => /Baseline audit/.test(s.title) && s.viewport.startsWith('mobile'))).toBe(true);
    for (const t of [/Sold-out variant/, /Mobile menu/, /Changing quantity/, /Open a product directly/]) expect(wk.find((s) => t.test(s.title))?.result, String(t)).toBe('PASS');
    // Real Safari-engine behaviour of the fixture shop (found by this test): the first click after editing the
    // quantity is swallowed because the shop re-renders the button label mid-click. Chromium is unaffected.
    expect(wk.find((s) => /non-default in-stock variant/.test(s.title))?.result).toBe('FAIL');
    expect(rec.findings.find((f) => /Add to cart ignores the first click \(Safari engine/.test(f.title))?.type).toBe('Cross-Browser');
    expect(rec.scenarios.find((s) => !s.title.startsWith('[WebKit]') && /non-default in-stock variant/.test(s.title))?.result).toBe('PASS');
    // the same planted defects are seen in the Safari engine (merged into the existing findings with WebKit listed)
    expect(rec.findings.find((f) => /returns policy/.test(f.title))?.browser).toMatch(/WebKit/);
  }, 600000);

  test('Invalid inputs are rejected before a run starts', () => {
    expect(QaRunner.validateInputs(inputs({ siteUrl: 'notaurl' })).join()).toMatch(/valid website/);
    expect(QaRunner.validateInputs(inputs({ figmaUrl: 'https://example.com/x' })).join()).toMatch(/not a Figma file/);
    expect(QaRunner.validateInputs(inputs({ scopeText: ' ' })).join()).toMatch(/Specific Scope/);
  });
});
