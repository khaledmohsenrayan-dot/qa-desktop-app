import type { Page } from 'playwright';
import type { BrowserSession } from './session';
import type { RunStore } from '../runStore';
import type { InventoryPage, Scenario, ScenarioResult, ViewportSpec } from '../types';
import { makeFinding, type FindingInput } from '../findings';
import { collectFacts, looksLikeProduct, type PageFacts } from './inpage';
import type { BrowserAgent } from '../ai/agent';
import { pathKey, sameOrigin, sleep } from '../util';

export interface JourneyState {
  session: BrowserSession;
  store: RunStore;
  vp: ViewportSpec;
  mobileVp: ViewportSpec | null;
  browser: string;
  homeUrl: string;
  pages: InventoryPage[];
  facts: Map<string, PageFacts>;
  promoCode: string;
  page: Page | null;
  product?: { url: string; title: string };
  cartLine?: { title: string; variant: string; qty: number; unitPrice: number | null };
  collectionUrl?: string;
  /** Claude-driven fallback; null when Claude is not configured. */
  agent?: BrowserAgent | null;
}

export interface Outcome {
  result: ScenarioResult;
  actual: string;
  lastStep: string;
  incompleteReason?: string;
  evidence?: string[];
  findings?: Omit<FindingInput, 'url' | 'pageKey' | 'browser' | 'viewports' | 'scenarioIds'>[];
  findingUrl?: string;
  /** The state later steps depend on exists (e.g. the item reached the cart) even though this scenario failed. */
  preconditionMet?: boolean;
}

export interface JourneyDef {
  key: string;
  journey: string;
  title: string;
  critical: boolean;
  preconditions: string;
  expected: string;
  steps: string[];
  requires?: string[];
  mobile?: boolean;
  run: (s: JourneyState) => Promise<Outcome>;
  /** Mix mode: plain-language goal for Claude when the robot recipe gets stuck (BLOCKED). */
  agent?: {
    start: (s: JourneyState) => string;
    goal: (s: JourneyState) => string;
    /** Independent check by the app after Claude reports done. null = cannot verify. */
    verify: (s: JourneyState, page: Page, report: { variant: string | null; quantity: number | null } | null) => Promise<{ ok: boolean | null; detail: string }>;
  };
}

async function isProductPage(p: Page): Promise<boolean> { return looksLikeProduct(await p.evaluate(collectFacts)); }
const verifyProduct = async (_s: JourneyState, p: Page) => {
  const f = await p.evaluate(collectFacts);
  return looksLikeProduct(f) ? { ok: true, detail: `App check: landed on product page “${f.h1[0] || f.title}” with a cart control.` } : { ok: null, detail: `App check: page “${f.h1[0] || f.title}” does not show a recognisable cart control.` };
};

export function parseMoney(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = text.replace(/ /g, ' ').match(/(\d{1,3}(?:[,\s]\d{3})*(?:\.\d{1,2})|\d+(?:\.\d{1,2})?)/);
  if (!m) return null;
  return Math.round(parseFloat(m[1].replace(/[,\s]/g, '')) * 100) / 100;
}
function currencyMarker(text: string): string { const m = text.match(/([A-Z]{2,3}\s?\$|[A-Z]{3}|[$€£¥])/); return m ? m[1] : ''; }

async function page(s: JourneyState, vp?: ViewportSpec): Promise<Page> {
  if (vp) return s.session.newPage(vp);
  if (!s.page || s.page.isClosed()) s.page = await s.session.newPage(s.vp);
  return s.page;
}
async function shot(s: JourneyState, p: Page, state: string, vp?: ViewportSpec): Promise<string> {
  const ev = await s.session.capture(p, { viewport: vp ?? s.vp, state, description: state, fullPage: false });
  return ev.id;
}
const pagesOfType = (s: JourneyState, t: InventoryPage['type']) => s.pages.filter((p) => p.type === t);

function findLink(facts: PageFacts | undefined, test: (href: string, label: string, region: string) => boolean) {
  return facts?.elements.find((e) => e.kind === 'link' && e.visible && e.href && test(e.href, e.label, e.region));
}

async function readProduct(p: Page) {
  return p.evaluate(() => {
    const variants = Array.from(document.querySelectorAll<HTMLInputElement>('input[name=id][type=radio]')).map((i) => {
      const label = (i.closest('label')?.textContent || i.getAttribute('data-option') || i.value).replace(/\s+/g, ' ').trim();
      const av = i.getAttribute('data-available');
      return { value: i.value, label: i.getAttribute('data-option') || label, available: av === null ? !(i.disabled || /sold out|unavailable/i.test(label)) : av === 'true', checked: i.checked, kind: 'radio' as const };
    });
    const sel = document.querySelector<HTMLSelectElement>('select[name=id]');
    if (sel) for (const o of Array.from(sel.options)) variants.push({ value: o.value, label: o.text.replace(/\s*-\s*sold out/i, '').trim(), available: !o.disabled && !/sold out|unavailable/i.test(o.text), checked: o.selected, kind: 'radio' as const });
    const add = Array.from(document.querySelectorAll<HTMLButtonElement>('button[name=add],button[type=submit],input[type=submit]')).find((b) => b.getAttribute('name') === 'add' || /add to (cart|bag|basket)|sold out|unavailable/i.test(b.textContent || (b as unknown as HTMLInputElement).value || ''));
    const priceEl = document.querySelector('[data-product-price],[itemprop=price],.product__price,.price');
    const h1 = document.querySelector('h1')?.textContent?.trim() || '';
    return { variants, hasSelect: !!sel, addDisabled: add ? add.disabled || add.getAttribute('aria-disabled') === 'true' : null, addText: add ? (add.textContent || '').trim() : null, price: priceEl?.textContent?.trim() || '', title: h1 };
  });
}
async function chooseVariant(p: Page, v: { value: string }) {
  const radio = p.locator(`input[name=id][value="${v.value}"]`);
  if (await radio.count()) { await radio.first().check({ force: false }).catch(async () => { await radio.first().locator('xpath=ancestor::label[1]').click(); }); return; }
  await p.locator('select[name=id]').selectOption(v.value);
}
async function readCart(p: Page) {
  return p.evaluate(() => {
    const rowSel = '[data-line],.cart-item,.cart__item,tr.cart__row,[data-cart-item],[class*="cart-item"],[class*="CartItem"]';
    const rows = Array.from(document.querySelectorAll(rowSel)).map((r) => {
      const q = r.querySelector<HTMLInputElement>('input[type=number],input[name*=quantity i],input[name^=updates]');
      const tot = r.querySelector('[data-line-total],[class*=total],[class*=price]');
      return { text: (r as HTMLElement).innerText.replace(/\s+/g, ' ').trim(), qty: q ? Number(q.value) : null, total: tot?.textContent?.trim() || '' };
    });
    const txt = document.body.innerText;
    const pick = (sels: string) => document.querySelector(sels)?.textContent?.trim() || '';
    return {
      rows,
      empty: /cart is empty|bag is empty|basket is empty|no items in/i.test(txt) || !!document.querySelector('[data-empty]'),
      subtotal: pick('[data-subtotal],.totals__subtotal-value,[class*=subtotal] [class*=price],[class*=subtotal]'),
      total: pick('[data-total],.totals__total-value,[class*=cart-total]'),
      thresholdMessage: (Array.from(document.querySelectorAll('[data-threshold-message],p,div')).map((e) => (e as HTMLElement).innerText || '').find((t) => /free shipping|free delivery/i.test(t) && /away|more|unlocked|qualif|spend/i.test(t) && t.length < 160) || '').trim(),
      checkout: (() => { const c = document.querySelector<HTMLAnchorElement | HTMLButtonElement>('[data-checkout],a[href*="checkout"],button[name=checkout],[name=checkout]'); if (!c) return null; const r = c.getBoundingClientRect(); return { href: (c as HTMLAnchorElement).href || (c.closest('form') as HTMLFormElement | null)?.action || '', visible: r.width > 0 && r.height > 0, disabled: (c as HTMLButtonElement).disabled || false, label: (c.textContent || '').trim() }; })(),
      hasPromo: !!document.querySelector('input[name*=discount i],input[name*=promo i],input[name*=coupon i],input[id*=promo i]'),
    };
  });
}
async function gotoCart(s: JourneyState, p: Page) {
  const cart = pagesOfType(s, 'cart')[0];
  const url = cart ? cart.rawUrl : new URL('/cart', s.homeUrl).toString();
  await s.session.goto(p, url);
  await sleep(300);
}

/** Build the journey checklist from discovered features (spec: “Scope and journey discovery”). */
export function planJourneys(s: JourneyState, opts: { requested: string[] | 'all'; includeCheckoutBoundary: boolean }): JourneyDef[] {
  const want = (k: string) => opts.requested === 'all' || opts.requested.includes(k);
  const home = s.facts.get(s.pages.find((p) => p.type === 'home')?.key || '');
  const anyFacts = Array.from(s.facts.values());
  const hasSearch = anyFacts.some((f) => f.elements.some((e) => e.kind === 'search'));
  const products = pagesOfType(s, 'product');
  const collections = pagesOfType(s, 'collection');
  const hasCurrency = anyFacts.some((f) => f.elements.some((e) => e.kind === 'currency'));
  const hasMenu = !!s.mobileVp;
  const defs: JourneyDef[] = [];

  if (want('nav-collection-product') && collections.length && products.length) defs.push({
    key: 'nav-collection-product', journey: 'Navigation → collection → product', title: 'Navigate from the homepage menu to a collection, then open a product', critical: true,
    preconditions: 'Homepage loaded at desktop.', expected: 'Navigation reaches a collection listing products; selecting a product opens its detail page with a matching title and an add-to-cart control.',
    steps: ['Open the homepage.', 'Click a navigation link to a collection.', 'Verify products are listed.', 'Click the first product.', 'Verify the product page title matches the product card.'],
    agent: { start: (st) => st.homeUrl, goal: () => 'From the homepage, use the main navigation to open a product listing (collection or category), then open the detail page of one product.', verify: verifyProduct },
    run: async (st) => {
      const p = await page(st);
      await st.session.goto(p, st.homeUrl);
      const f = await p.evaluate(collectFacts);
      const collKeys = new Set(collections.map((c) => pathKey(c.rawUrl)));
      const link = findLink(f, (h, _l, r) => (r === 'nav' || r === 'header') && sameOrigin(h, st.homeUrl) && (collKeys.has(pathKey(h)) || /collection|categor|shop/i.test(h)));
      if (!link) return { result: 'BLOCKED', actual: 'No navigation link to a collection was found on the homepage.', lastStep: 'Homepage loaded', incompleteReason: 'Navigation link not found' };
      await Promise.all([p.waitForLoadState('load').catch(() => undefined), p.locator(link.selector).first().click()]);
      await sleep(300);
      if (pathKey(p.url()) !== pathKey(link.href!)) {
        return { result: 'FAIL', actual: `Clicked “${link.label}” but landed on ${st.session.redact(p.url())}.`, lastStep: 'Clicked navigation link', evidence: [await shot(st, p, 'After clicking navigation link')],
          findings: [{ title: `Navigation link “${link.label}” does not open the collection`, type: 'Functional', category: 'journey', severity: 'High', area: 'Navigation', expected: `Lands on ${st.session.redact(link.href!)}`, actual: `Landed on ${st.session.redact(p.url())}`, steps: ['Open the homepage.', `Click “${link.label}”.`], impact: 'Customers cannot browse the collection.', recommendation: 'Fix the navigation link.', dedupeKey: `journey-nav:${link.label}` }] };
      }
      st.collectionUrl = p.url();
      const cf = await p.evaluate(collectFacts);
      const prod = findLink(cf, (h, _l, r) => r !== 'nav' && r !== 'header' && r !== 'footer' && /\/products?\//.test(h));
      const ev1 = await shot(st, p, `Collection “${cf.h1[0] || ''}”`);
      if (!prod) return { result: 'FAIL', actual: 'The collection page lists no product links.', lastStep: 'Collection opened', evidence: [ev1] };
      await Promise.all([p.waitForLoadState('load').catch(() => undefined), p.locator(prod.selector).first().click()]);
      await sleep(300);
      const pf = await p.evaluate(collectFacts);
      const ev2 = await shot(st, p, 'Product page opened from collection');
      const titleOk = pf.h1.some((h) => prod.label.toLowerCase().includes(h.toLowerCase()));
      if (!pf.hasAddToCart || !titleOk) {
        return { result: 'FAIL', actual: `Product page opened at ${st.session.redact(p.url())}; h1 “${pf.h1[0] || ''}”, card label “${prod.label}”, add-to-cart ${pf.hasAddToCart ? 'present' : 'missing'}.`, lastStep: 'Product page opened', evidence: [ev1, ev2],
          findings: [{ title: 'Product card opens a page that does not match the card', type: 'Functional', category: 'journey', severity: 'High', area: 'Collection → product', expected: `Product “${prod.label}” opens with an add-to-cart control.`, actual: `h1 “${pf.h1[0] || ''}”, add-to-cart ${pf.hasAddToCart ? 'present' : 'missing'}.`, steps: ['Open the collection.', `Click “${prod.label}”.`], impact: 'Customers land on the wrong product.', recommendation: 'Fix the product card link.', dedupeKey: `journey-card:${pathKey(prod.href!)}` }] };
      }
      st.product = { url: p.url(), title: pf.h1[0] };
      return { result: 'PASS', actual: `“${link.label}” → ${pathKey(link.href!)} (${cf.productLinks} product links) → “${pf.h1[0]}” at ${pathKey(p.url())} with add-to-cart.`, lastStep: 'Product page verified', evidence: [ev1, ev2] };
    },
  });

  if (want('home-product') && products.length && home) defs.push({
    key: 'home-product', journey: 'Homepage → product', title: 'Open a product directly from the homepage', critical: true,
    preconditions: 'Homepage loaded at desktop.', expected: 'A homepage product card opens the matching product detail page.',
    steps: ['Open the homepage.', 'Click a product card.', 'Verify the product page title matches and add-to-cart is present.'],
    agent: { start: (st) => st.homeUrl, goal: () => 'From the homepage, open the detail page of any product shown on the page.', verify: verifyProduct },
    run: async (st) => {
      const p = await page(st);
      await st.session.goto(p, st.homeUrl);
      const f = await p.evaluate(collectFacts);
      const prod = findLink(f, (h, _l, r) => r !== 'nav' && r !== 'header' && r !== 'footer' && /\/products?\//.test(h));
      if (!prod) return { result: 'BLOCKED', actual: 'No product link on the homepage.', lastStep: 'Homepage loaded', incompleteReason: 'Homepage has no product links; add a product URL to the scope.' };
      await Promise.all([p.waitForLoadState('load').catch(() => undefined), p.locator(prod.selector).first().click()]);
      await sleep(300);
      const pf = await p.evaluate(collectFacts);
      const ev = await shot(st, p, 'Product page opened from homepage');
      const ok = pf.hasAddToCart && pf.h1.some((h) => prod.label.toLowerCase().includes(h.toLowerCase()));
      if (ok) st.product = { url: p.url(), title: pf.h1[0] };
      return ok
        ? { result: 'PASS', actual: `Card “${prod.label}” → ${pathKey(p.url())}, h1 “${pf.h1[0]}”, add-to-cart present.`, lastStep: 'Product page verified', evidence: [ev] }
        : { result: 'FAIL', actual: `Card “${prod.label}” → ${pathKey(p.url())}, h1 “${pf.h1[0] || ''}”, add-to-cart ${pf.hasAddToCart ? 'present' : 'missing'}.`, lastStep: 'Product page opened', evidence: [ev],
          findings: [{ title: 'Homepage product card opens a non-matching page', type: 'Functional', category: 'journey', severity: 'High', area: 'Homepage product card', expected: 'Matching product page.', actual: `h1 “${pf.h1[0] || ''}”`, steps: ['Open the homepage.', `Click “${prod.label}”.`], impact: 'Customers land on the wrong page.', recommendation: 'Fix the card link.', dedupeKey: `journey-homecard:${pathKey(prod.href!)}` }] };
    },
  });

  if (want('search') && hasSearch && products.length) {
    defs.push({
      key: 'search-results-product', journey: 'Search → results → product', title: 'Search for a known product, open it, use Browser Back', critical: true,
      preconditions: 'A product title is known from discovery.', expected: 'Results include the product; it opens; Back returns to the results.',
      steps: ['Open the homepage.', 'Search for a word from a known product title.', 'Verify the product appears in results.', 'Open it.', 'Use Browser Back and verify results are shown again.'],
      agent: {
        start: (st) => st.homeUrl,
        goal: (st) => `Use the site search to search for “${(st.product?.title || products[0].title).split(/\s+/)[0]}”, then open a matching product from the results.`,
        verify: async (st, p) => { const term = (st.product?.title || products[0].title).split(/\s+/)[0].toLowerCase(); const f = await p.evaluate(collectFacts); const ok = f.h1.some((h) => h.toLowerCase().includes(term)) && looksLikeProduct(f); return { ok: ok ? true : null, detail: ok ? `App check: product page “${f.h1[0]}” matches “${term}”.` : 'App check: could not confirm a matching product page.' }; },
      },
    run: async (st) => {
        const p = await page(st);
        const target = st.product?.title || products[0].title;
        const term = target.split(/\s+/).find((w) => w.length > 3) || target;
        await st.session.goto(p, st.homeUrl);
        const input = p.locator('input[type=search],input[name=q]').first();
        if (!(await input.isVisible().catch(() => false))) return { result: 'BLOCKED', actual: 'Search input not visible at desktop.', lastStep: 'Homepage loaded', incompleteReason: 'Search field hidden behind a control that was not identified.' };
        await input.fill(term);
        await Promise.all([p.waitForLoadState('load').catch(() => undefined), input.press('Enter')]);
        await sleep(400);
        const rf = await p.evaluate(collectFacts);
        const ev1 = await shot(st, p, `Search results for “${term}”`);
        const hit = findLink(rf, (h, l, r) => r !== 'nav' && r !== 'header' && r !== 'footer' && /\/products?\//.test(h) && l.toLowerCase().includes(term.toLowerCase()));
        if (!hit) return { result: 'FAIL', actual: `No result matching “${term}”.`, lastStep: 'Searched', evidence: [ev1],
          findings: [{ title: `Search does not return “${target}”`, type: 'Functional', category: 'journey', severity: 'High', area: 'Search', expected: `Results include “${target}”.`, actual: 'No matching result.', steps: ['Open the homepage.', `Search “${term}”.`], impact: 'Customers cannot find products via search.', recommendation: 'Check search indexing.', dedupeKey: `search:${term}` }] };
        const resultsUrl = p.url();
        await Promise.all([p.waitForLoadState('load').catch(() => undefined), p.locator(hit.selector).first().click()]);
        await sleep(300);
        const pf = await p.evaluate(collectFacts);
        await p.goBack({ waitUntil: 'load' }).catch(() => undefined);
        await sleep(300);
        const backOk = pathKey(p.url()) === pathKey(resultsUrl) && (await p.evaluate(collectFacts)).elements.some((e) => e.kind === 'link' && e.href && /\/products?\//.test(e.href));
        const ok = pf.hasAddToCart && backOk;
        return { result: ok ? 'PASS' : 'FAIL', actual: `“${term}” → ${rf.productLinks} product link(s); opened “${pf.h1[0] || ''}”; Browser Back ${backOk ? 'restored the results' : 'did not restore the results'}.`, lastStep: ok ? 'Back verified' : 'Product opened', evidence: [ev1],
          findings: backOk ? undefined : [{ title: 'Browser Back from a search result does not restore the results', type: 'Functional', category: 'journey', severity: 'Medium', area: 'Search', expected: 'Back returns to the results page with results.', actual: `Back landed on ${st.session.redact(p.url())}.`, steps: ['Search for a product.', 'Open a result.', 'Press Browser Back.'], impact: 'Customers lose their search.', recommendation: 'Preserve search state in history.', dedupeKey: 'search-back' }] };
      },
    });
    defs.push({
      key: 'search-no-results', journey: 'Search → results → product', title: 'Search with no matching products shows an empty state', critical: false,
      preconditions: 'Search available.', expected: 'No product results and a visible no-results message.', steps: ['Search for a nonsense term.', 'Verify no products and a clear message.'],
      run: async (st) => {
        const p = await page(st);
        const term = 'zqxv-qa-no-results';
        const u = new URL('/search', st.homeUrl); u.searchParams.set('q', term);
        await st.session.goto(p, st.homeUrl);
        const input = p.locator('input[type=search],input[name=q]').first();
        if (await input.isVisible().catch(() => false)) { await input.fill(term); await Promise.all([p.waitForLoadState('load').catch(() => undefined), input.press('Enter')]); }
        else await st.session.goto(p, u.toString());
        await sleep(300);
        const f = await p.evaluate(collectFacts);
        const ev = await shot(st, p, 'No-results state');
        const results = f.elements.filter((e) => e.kind === 'link' && e.region !== 'nav' && e.region !== 'header' && e.region !== 'footer' && e.href && /\/products?\//.test(e.href)).length;
        const msg = /no results|0 results|nothing (was )?found|no products|didn.t match/i.test(f.bodyTextSample);
        if (!results && msg) return { result: 'PASS', actual: 'No product results and a no-results message is shown.', lastStep: 'Empty state verified', evidence: [ev] };
        if (results) return { result: 'NEEDS CONFIRMATION', actual: `${results} product links shown for a nonsense term.`, lastStep: 'Searched', evidence: [ev] };
        return { result: 'FAIL', actual: 'No results and no explanatory message.', lastStep: 'Searched', evidence: [ev],
          findings: [{ status: 'CONFIRMED ISSUE', title: 'Search has no empty-state message', type: 'UX/Usability', category: 'usability', severity: 'Low', area: 'Search', expected: 'A message explains no products matched.', actual: 'Blank results area.', steps: ['Search “zqxv-qa-no-results”.'], impact: 'Customers cannot tell whether search worked.', recommendation: 'Add a no-results message.', dedupeKey: 'search-empty' }] };
      },
    });
  }

  if (want('cart') && products.length) {
    defs.push({
      key: 'variant-to-cart', journey: 'Variant selection → cart', title: 'Select a non-default in-stock variant, quantity 2, add to cart, verify the cart line', critical: true,
      preconditions: 'An in-stock product is available.', expected: 'The cart contains exactly the selected variant with quantity 2 and a line total of 2 × unit price, and persists after navigation and reload.',
      steps: ['Open the product page.', 'Select a non-default in-stock variant.', 'Set quantity to 2.', 'Add to cart and verify feedback.', 'Open the cart.', 'Verify product, variant, quantity and line total.', 'Navigate away, reload the cart and verify it persists.'],
      agent: {
        start: (st) => st.product?.url || products[0].rawUrl,
        goal: () => 'On this product page, choose a size/variant that is in stock (prefer one that is not preselected), set the quantity to 2, add it to the cart/basket, then open the cart page. Report the variant you chose and the quantity.',
        verify: async (st, p, report) => {
          const title = (await p.evaluate(() => document.title)).split('·')[0].trim();
          const prodTitle = st.product?.title || products[0].title;
          await gotoCart(st, p);
          const c = await readCart(p);
          const body = await p.evaluate(() => document.body.innerText);
          const hasTitle = body.toLowerCase().includes(prodTitle.toLowerCase());
          const variantOk = !!report?.variant && new RegExp(`\\b${report.variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(c.rows.find((r) => r.text.toLowerCase().includes(prodTitle.toLowerCase()))?.text || body);
          const qtyOk = report?.quantity != null && (c.rows.some((r) => r.text.toLowerCase().includes(prodTitle.toLowerCase()) && r.qty === report.quantity) || new RegExp(`(qty|quantity|×|x)\\s*:?\\s*${report.quantity}\\b`, 'i').test(body));
          void title;
          if (hasTitle && variantOk && qtyOk) { st.cartLine = { title: prodTitle, variant: report!.variant!, qty: report!.quantity!, unitPrice: null }; return { ok: true, detail: `App check on the cart page: “${prodTitle}”, variant ${report!.variant}, quantity ${report!.quantity} present.` }; }
          return { ok: hasTitle ? false : null, detail: `App check on the cart page: product ${hasTitle ? 'present' : 'not found'}, variant ${variantOk ? 'matches' : 'not confirmed'}, quantity ${qtyOk ? 'matches' : 'not confirmed'}.` };
        },
      },
    run: async (st) => {
        const p = await page(st);
        const prodUrl = st.product?.url || products[0].rawUrl;
        await st.session.goto(p, prodUrl);
        const info = await readProduct(p);
        const avail = info.variants.filter((v) => v.available);
        if (!avail.length && info.variants.length) return { result: 'BLOCKED', actual: 'All variants are unavailable on this product.', lastStep: 'Product loaded', incompleteReason: 'Provide an in-stock product fixture.' };
        const chosen = avail.find((v) => !v.checked) || avail[0];
        if (chosen) await chooseVariant(p, chosen);
        const qty = p.locator('input[name=quantity]').first();
        const hasQty = (await qty.count()) > 0;
        if (hasQty) await qty.fill('2');
        const unit = parseMoney((await readProduct(p)).price);
        const addBtn = p.locator('button[name=add], form[action*="/cart/add"] [type=submit]').first();
        const addLoc = (await addBtn.count()) ? addBtn : p.getByRole('button', { name: /add to (cart|bag|basket)/i }).first();
        // A click must produce a visible response. If nothing changes, try once more (as a shopper would)
        // and record that the first click was ignored.
        const pageState = () => p.evaluate(() => document.body.innerText.length + '|' + (document.querySelector('[data-cart-count],[class*=cart-count],[class*=CartCount]')?.textContent || '') + '|' + location.href);
        const beforeAdd = await pageState();
        await addLoc.click();
        await sleep(600);
        let clicksNeeded = 1;
        if ((await pageState()) === beforeAdd) {
          await addLoc.click().catch(() => undefined);
          await sleep(600);
          clicksNeeded = (await pageState()) === beforeAdd ? 0 : 2;
        }
        const feedback = await p.evaluate(() => (document.querySelector('[role=status],.status,[class*=notification],[class*=added]') as HTMLElement | null)?.innerText || '');
        const ev1 = await shot(st, p, `After add to cart (${chosen?.label || 'default'} × ${hasQty ? 2 : 1})`);
        await gotoCart(st, p);
        const cart = await readCart(p);
        const ev2 = await st.session.capture(p, { viewport: st.vp, state: 'Cart after add', description: 'Cart showing the added line', fullPage: true });
        const title = (info.title || st.product?.title || '').toLowerCase();
        const line = cart.rows.find((r) => r.text.toLowerCase().includes(title));
        const wantQty = hasQty ? 2 : 1;
        const problems: string[] = [];
        if (!line) problems.push(`no cart line for “${info.title}”`);
        else {
          if (chosen && !new RegExp(`\\b${chosen.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(line.text)) problems.push(`line shows “${line.text}” which does not include the selected variant “${chosen.label}”`);
          if (line.qty !== null && line.qty !== wantQty) problems.push(`quantity ${line.qty} instead of ${wantQty}`);
          const lt = parseMoney(line.total);
          if (unit !== null && lt !== null && Math.abs(lt - unit * wantQty) > 0.01) problems.push(`line total ${line.total} ≠ ${wantQty} × ${unit.toFixed(2)}`);
        }
        // persistence
        await st.session.goto(p, st.homeUrl);
        await gotoCart(st, p);
        await p.reload({ waitUntil: 'load' });
        const again = await readCart(p);
        const persists = again.rows.some((r) => r.text.toLowerCase().includes(title));
        if (!persists) problems.push('cart line not present after navigating away and reloading');
        if (problems.length) {
          return { result: 'FAIL', actual: `Feedback: “${feedback}”. Problems: ${problems.join('; ')}.`, lastStep: line ? 'Cart opened' : 'Added to cart', evidence: [ev1, ev2.id],
            findings: [{ title: 'Cart does not reflect the selected variant/quantity', type: 'Functional', category: 'journey', severity: 'Critical', area: 'Product → cart', expected: `Cart line “${info.title}” — ${chosen?.label ?? 'default'} × ${wantQty}${unit !== null ? ` = ${(unit * wantQty).toFixed(2)}` : ''}.`, actual: problems.join('; '), steps: ['Open the product page.', `Select “${chosen?.label}”.`, `Set quantity ${wantQty}.`, 'Add to cart.', 'Open the cart.'], impact: 'Customers may order the wrong item or quantity.', recommendation: 'Fix the add-to-cart payload / cart rendering.', dedupeKey: `cart-variant:${pathKey(prodUrl)}` }] };
        }
        st.cartLine = { title: info.title, variant: chosen?.label || '', qty: wantQty, unitPrice: unit };
        if (clicksNeeded === 2) {
          const engine = /WebKit/i.test(st.browser) ? 'Safari engine (WebKit)' : st.browser;
          return { result: 'FAIL', preconditionMet: true, actual: `The first click on the add-to-cart button produced no visible response in ${engine}; a second click added the item. Then: cart line “${line!.text}” (qty ${line!.qty}, total ${line!.total}).`, lastStep: 'Cart verified after a second click', evidence: [ev1, ev2.id],
            findings: [{ title: `Add to cart ignores the first click (${engine})`, type: /WebKit/i.test(st.browser) ? 'Cross-Browser' : 'Functional', category: 'journey', severity: 'High', area: 'Product → add to cart',
              preconditions: 'Variant selected and quantity edited, then the add button clicked directly.', expected: 'One click adds the item and shows confirmation.', actual: `No click event/response on the first click in ${engine}; the second click worked. (In the Safari engine this typically happens when the page changes the button during the click, e.g. re-rendering its label on the quantity field’s change event.)`,
              steps: ['Open the product page.', `Select “${chosen?.label}”.`, 'Type a quantity.', 'Click “Add to cart” once (without clicking elsewhere first).', 'Observe that nothing is added.'],
              impact: 'Safari shoppers may think adding to cart is broken or end up with the wrong quantity.', recommendation: 'Avoid replacing the button’s content during the click (e.g. update the label only when it actually changes) and retest in Safari.', dedupeKey: `firstclick:${pathKey(prodUrl)}` }] };
        }
        return { result: 'PASS', actual: `Selected “${chosen?.label}”, qty ${wantQty}, unit ${info.price}. Feedback: “${feedback}”. Cart line: “${line!.text}” (qty ${line!.qty}, total ${line!.total}). Persisted after navigation and reload.`, lastStep: 'Cart persistence verified', evidence: [ev1, ev2.id] };
      },
    });
    defs.push({
      key: 'sold-out-variant', journey: 'Variant selection → cart', title: 'Sold-out variant cannot be added to cart', critical: true,
      preconditions: 'Product with a sold-out variant.', expected: 'Selecting a sold-out variant disables add-to-cart (or labels it sold out) and the cart is unchanged.',
      steps: ['Open a product with a sold-out variant.', 'Select the sold-out variant.', 'Verify add-to-cart is disabled / sold out.', 'Verify the cart count is unchanged.'],
      agent: {
        start: (st) => st.product?.url || products[0].rawUrl,
        goal: () => 'On this product page, find a size/variant that is sold out or unavailable, select it if possible, and report whether it can still be added to the cart. Do not add anything to the cart.',
        verify: async (_st, p) => { const blocked = await p.evaluate(() => Array.from(document.querySelectorAll('button,[role=button],input[type=submit]')).some((b) => { const t = ((b as HTMLElement).innerText || (b as HTMLInputElement).value || '').toLowerCase(); return /sold out|unavailable|out of stock/.test(t) || ((b as HTMLButtonElement).disabled && /(cart|bag|basket)/.test(t)); })); return { ok: blocked ? true : null, detail: blocked ? 'App check: the purchase control shows sold out/unavailable or is disabled.' : 'App check: could not confirm that the purchase control is blocked.' }; },
      },
    run: async (st) => {
        const p = await page(st);
        for (const prod of [st.product?.url, ...products.map((x) => x.rawUrl)].filter(Boolean) as string[]) {
          await st.session.goto(p, prod);
          const info = await readProduct(p);
          const so = info.variants.find((v) => !v.available);
          if (!so) continue;
          await chooseVariant(p, so).catch(() => undefined);
          await sleep(250);
          const after = await readProduct(p);
          const ev = await shot(st, p, `Sold-out variant “${so.label}” selected`);
          if (after.addDisabled || /sold out|unavailable/i.test(after.addText || '')) {
            return { result: 'PASS', actual: `Variant “${so.label}” selected; add button ${after.addDisabled ? 'disabled' : 'enabled'} with text “${after.addText}”.`, lastStep: 'Add-to-cart state verified', evidence: [ev] };
          }
          return { result: 'FAIL', actual: `Sold-out variant “${so.label}” leaves “${after.addText}” enabled.`, lastStep: 'Variant selected', evidence: [ev],
            findings: [{ title: 'Sold-out variant can still be added to cart', type: 'Functional', category: 'journey', severity: 'High', area: 'Product variant selector', expected: 'Add-to-cart disabled or labelled sold out.', actual: `Button “${after.addText}” enabled.`, steps: ['Open the product.', `Select “${so.label}”.`], impact: 'Customers can order unavailable stock.', recommendation: 'Disable add-to-cart for unavailable variants.', dedupeKey: `soldout:${pathKey(prod)}` }] };
        }
        return { result: 'NOT APPLICABLE', actual: 'No sold-out variant was found on the discovered products.', lastStep: 'Products inspected', incompleteReason: 'Supply a sold-out fixture in Setup to test this branch.' };
      },
    });
    defs.push({
      key: 'cart-qty-edit', journey: 'Cart', title: 'Changing quantity in the cart updates line total and subtotal', critical: true, requires: ['variant-to-cart'],
      preconditions: 'Cart contains the line added in the variant scenario.', expected: 'Setting quantity to 1 updates the line total to the unit price and the subtotal accordingly.',
      steps: ['Open the cart.', 'Change quantity to 1.', 'Verify line total and subtotal update.'],
      run: async (st) => {
        const p = await page(st);
        await gotoCart(st, p);
        const q = p.locator('[data-line] input[type=number], .cart-item input[type=number], input[name*=quantity i], input[name^=updates]').first();
        if (!(await q.count())) return { result: 'NOT APPLICABLE', actual: 'The cart has no quantity input.', lastStep: 'Cart opened' };
        const before = await readCart(p);
        await q.fill('1');
        await q.dispatchEvent('change');
        await q.press('Tab').catch(() => undefined);
        await sleep(600);
        const after = await readCart(p);
        const ev = await shot(st, p, 'Cart after changing quantity to 1');
        const line = after.rows[0];
        const lt = parseMoney(line?.total);
        const unit = st.cartLine?.unitPrice ?? null;
        const ok = !!line && line.qty === 1 && (unit === null || (lt !== null && Math.abs(lt - unit) < 0.01)) && after.subtotal !== before.subtotal;
        if (ok && st.cartLine) st.cartLine.qty = 1;
        return ok
          ? { result: 'PASS', actual: `Quantity 1 → line total ${line.total}; subtotal ${before.subtotal} → ${after.subtotal}.`, lastStep: 'Totals verified', evidence: [ev] }
          : { result: 'FAIL', actual: `After setting 1: qty ${line?.qty}, line total ${line?.total}, subtotal ${before.subtotal} → ${after.subtotal}.`, lastStep: 'Quantity changed', evidence: [ev],
            findings: [{ title: 'Cart totals do not update after a quantity change', type: 'Functional', category: 'journey', severity: 'High', area: 'Cart quantity', expected: 'Line total and subtotal reflect the new quantity.', actual: `qty ${line?.qty}, total ${line?.total}, subtotal ${after.subtotal}`, steps: ['Add a product to cart.', 'Open the cart.', 'Change quantity to 1.'], impact: 'Customers see wrong totals.', recommendation: 'Recalculate totals on quantity change.', dedupeKey: 'cart-qty' }] };
      },
    });
    defs.push({
      key: 'promo-invalid', journey: 'Promotion eligibility', title: 'Invalid discount code shows an error and leaves the total unchanged', critical: false, requires: ['variant-to-cart'],
      preconditions: 'Cart has an item.', expected: 'A visible error appears and the total does not change.', steps: ['Open the cart.', 'Enter an invalid code.', 'Apply.', 'Verify error and unchanged total.'],
      run: async (st) => {
        const p = await page(st);
        await gotoCart(st, p);
        const c = await readCart(p);
        if (!c.hasPromo) return { result: 'NOT TESTED', actual: 'No discount entry in the cart. It may exist only in checkout, which is beyond the authorized boundary.', lastStep: 'Cart opened', incompleteReason: 'Discount field not in cart; checkout not authorized.' };
        const input = p.locator('input[name*=discount i],input[name*=promo i],input[name*=coupon i],input[id*=promo i]').first();
        await input.fill('QA-INVALID-0000');
        await input.press('Enter');
        await sleep(500);
        const after = await readCart(p);
        const msg = await p.evaluate(() => Array.from(document.querySelectorAll('[role=status],[role=alert],.error,[class*=error]')).map((e) => (e as HTMLElement).innerText.trim()).filter(Boolean).join(' | '));
        const ev = await shot(st, p, 'Invalid discount code applied');
        const ok = !!msg && after.total === c.total;
        return ok ? { result: 'PASS', actual: `Message “${msg}”; total unchanged (${after.total}).`, lastStep: 'Error verified', evidence: [ev] }
          : { result: msg ? 'FAIL' : 'FAIL', actual: `Message “${msg || '(none)'}”; total ${c.total} → ${after.total}.`, lastStep: 'Code applied', evidence: [ev],
            findings: [{ title: 'Invalid discount code gives no clear error', type: 'Functional', category: 'journey', severity: 'Medium', area: 'Cart discount', expected: 'Error message; total unchanged.', actual: `Message “${msg || 'none'}”, total ${after.total}.`, steps: ['Open the cart.', 'Enter “QA-INVALID-0000”.', 'Apply.'], impact: 'Customers do not understand why the code failed.', recommendation: 'Show an inline error.', dedupeKey: 'promo-invalid' }] };
      },
    });
    defs.push({
      key: 'promo-valid', journey: 'Promotion eligibility', title: 'Valid discount code (fixture) reduces the total', critical: false, requires: ['variant-to-cart'],
      preconditions: 'A valid promotion fixture is supplied in Setup.', expected: 'Discount appears and the total decreases.', steps: ['Open the cart.', 'Enter the supplied code.', 'Apply.', 'Verify discount and total.'],
      run: async (st) => {
        if (!st.promoCode) return { result: 'NOT TESTED', actual: 'No valid promotion fixture was supplied.', lastStep: '—', incompleteReason: 'Add a promotion code under Setup → Fixtures to test this branch.' };
        const p = await page(st);
        await gotoCart(st, p);
        const c = await readCart(p);
        if (!c.hasPromo) return { result: 'NOT TESTED', actual: 'No discount entry in the cart.', lastStep: 'Cart opened', incompleteReason: 'Discount field not in cart; checkout not authorized.' };
        const input = p.locator('input[name*=discount i],input[name*=promo i],input[name*=coupon i],input[id*=promo i]').first();
        await input.fill(st.promoCode);
        await input.press('Enter');
        await sleep(500);
        const after = await readCart(p);
        const ev = await shot(st, p, 'Valid discount code applied');
        const before = parseMoney(c.total), now = parseMoney(after.total);
        const ok = before !== null && now !== null && now < before;
        return ok ? { result: 'PASS', actual: `Total ${c.total} → ${after.total}.`, lastStep: 'Discount verified', evidence: [ev] }
          : { result: 'FAIL', actual: `Total ${c.total} → ${after.total}.`, lastStep: 'Code applied', evidence: [ev], findings: [{ title: 'Valid discount code does not reduce the total', type: 'Functional', category: 'journey', severity: 'High', area: 'Cart discount', expected: 'Total decreases.', actual: `Total ${after.total}.`, steps: ['Open the cart.', 'Apply the fixture code.'], impact: 'Promotions fail.', recommendation: 'Check promotion configuration.', dedupeKey: 'promo-valid' }] };
      },
    });
    defs.push({
      key: 'threshold', journey: 'Promotion eligibility', title: 'Free-shipping threshold: below, crossing and losing eligibility', critical: false, requires: ['variant-to-cart'],
      preconditions: 'Cart shows a free-shipping progress message.', expected: 'Message shows the remaining amount below the threshold, switches to unlocked at/above it, and reverts when the cart drops below.',
      steps: ['Open the cart below the threshold.', 'Increase quantity until the subtotal reaches the threshold.', 'Verify the unlocked message.', 'Reduce quantity below the threshold.', 'Verify the message reverts.'],
      run: async (st) => {
        const p = await page(st);
        await gotoCart(st, p);
        const c0 = await readCart(p);
        if (!c0.thresholdMessage) return { result: 'NOT APPLICABLE', actual: 'No free-shipping progress message in the cart.', lastStep: 'Cart opened' };
        const q = p.locator('[data-line] input[type=number], .cart-item input[type=number], input[name*=quantity i], input[name^=updates]').first();
        if (!/away|more|spend/i.test(c0.thresholdMessage)) return { result: 'NEEDS CONFIRMATION', actual: `Cart already qualifies: “${c0.thresholdMessage}”.`, lastStep: 'Cart opened' };
        const msgs = [c0.thresholdMessage];
        let crossed = false; let n = 1;
        for (n = 2; n <= 12 && !crossed; n++) {
          await q.fill(String(n)); await q.dispatchEvent('change'); await sleep(400);
          const c = await readCart(p);
          if (c.thresholdMessage && !/away|more|spend/i.test(c.thresholdMessage)) { crossed = true; msgs.push(`qty ${n}: ${c.thresholdMessage} (subtotal ${c.subtotal})`); }
        }
        const ev1 = await shot(st, p, 'Cart at/above free-shipping threshold');
        if (!crossed) return { result: 'NEEDS CONFIRMATION', actual: `Message never changed up to qty 12: “${c0.thresholdMessage}”.`, lastStep: 'Quantity increased', evidence: [ev1] };
        await q.fill('1'); await q.dispatchEvent('change'); await sleep(400);
        const c2 = await readCart(p);
        const reverted = /away|more|spend/i.test(c2.thresholdMessage);
        const ev2 = await shot(st, p, 'Cart dropped below threshold');
        if (st.cartLine) st.cartLine.qty = 1;
        return reverted
          ? { result: 'PASS', actual: `Below: “${c0.thresholdMessage}”. ${msgs[1]}. Back to qty 1: “${c2.thresholdMessage}”.`, lastStep: 'Eligibility loss verified', evidence: [ev1, ev2] }
          : { result: 'FAIL', actual: `After dropping below the threshold the message still says “${c2.thresholdMessage}”.`, lastStep: 'Quantity reduced', evidence: [ev1, ev2],
            findings: [{ title: 'Free-shipping message does not revert when the cart loses eligibility', type: 'Functional', category: 'journey', severity: 'Medium', area: 'Cart threshold message', expected: 'Message shows the remaining amount again.', actual: `“${c2.thresholdMessage}”`, steps: ['Add items above the threshold.', 'Reduce quantity below it.'], impact: 'Customers may expect free shipping they will not get.', recommendation: 'Recompute eligibility on every cart change.', dedupeKey: 'threshold-revert' }] };
      },
    });
    if (opts.includeCheckoutBoundary) defs.push({
      key: 'checkout-handoff', journey: 'Cart → checkout', title: 'Checkout handoff (stops at the authorized boundary)', critical: true, requires: ['variant-to-cart'],
      preconditions: 'Cart has an item. Checkout is a consequential flow and is not authorized.', expected: 'A visible, enabled checkout control points to the checkout route.',
      steps: ['Open the cart.', 'Verify the checkout control is visible and enabled.', 'Verify its destination is the checkout route.', 'Stop — do not enter checkout.'],
      run: async (st) => {
        const p = await page(st);
        await gotoCart(st, p);
        const c = await readCart(p);
        const ev = await shot(st, p, 'Cart with checkout control');
        if (!c.checkout) return { result: 'FAIL', actual: 'No checkout control in a non-empty cart.', lastStep: 'Cart opened', evidence: [ev],
          findings: [{ title: 'Cart has no checkout control', type: 'Functional', category: 'journey', severity: 'Critical', area: 'Cart', expected: 'Checkout button present.', actual: 'Not found.', steps: ['Add an item.', 'Open the cart.'], impact: 'Customers cannot buy.', recommendation: 'Restore the checkout button.', dedupeKey: 'no-checkout' }] };
        const okDest = /checkout/i.test(c.checkout.href);
        return { result: 'PARTIALLY VERIFIED', actual: `Checkout control “${c.checkout.label}” visible=${c.checkout.visible}, disabled=${c.checkout.disabled}, destination ${okDest ? 'is a checkout route' : st.session.redact(c.checkout.href)}. Testing stopped before checkout.`, lastStep: 'Checkout control verified', incompleteReason: 'Not Fully Tested — Requires Authorization (checkout, payment and order submission are consequential).', evidence: [ev] };
      },
    });
    defs.push({
      key: 'cart-remove', journey: 'Cart', title: 'Removing the last item shows the empty-cart state', critical: false, requires: ['variant-to-cart'],
      preconditions: 'Cart has the item added earlier.', expected: 'After removal the cart shows an empty state and the header count is 0.', steps: ['Open the cart.', 'Remove the line.', 'Verify the empty state.'],
      agent: {
        start: (st) => new URL('/cart', st.homeUrl).toString(),
        goal: () => 'Remove every item from the cart so it is empty. Do not check out.',
        verify: async (_st, p) => { const c = await readCart(p); return c.empty ? { ok: true, detail: 'App check: the cart shows its empty state.' } : { ok: null, detail: 'App check: could not confirm the empty-cart state.' }; },
      },
    run: async (st) => {
        const p = await page(st);
        await gotoCart(st, p);
        const rm = p.locator('[data-remove], button:has-text("Remove"), a:has-text("Remove"), [aria-label*=remove i]').first();
        if (!(await rm.count())) return { result: 'NOT APPLICABLE', actual: 'No remove control found.', lastStep: 'Cart opened' };
        await rm.click();
        await sleep(500);
        const c = await readCart(p);
        const ev = await shot(st, p, 'Cart after removing the line');
        return c.empty && c.rows.length === 0
          ? { result: 'PASS', actual: 'The line was removed and the empty-cart message is shown.', lastStep: 'Empty state verified', evidence: [ev] }
          : { result: 'FAIL', actual: `After removal: ${c.rows.length} line(s), empty state ${c.empty ? 'shown' : 'not shown'}.`, lastStep: 'Remove clicked', evidence: [ev],
            findings: [{ title: 'Removing a cart line does not empty the cart', type: 'Functional', category: 'journey', severity: 'High', area: 'Cart remove', expected: 'Empty state.', actual: `${c.rows.length} line(s) remain.`, steps: ['Add an item.', 'Open the cart.', 'Click Remove.'], impact: 'Customers cannot remove items.', recommendation: 'Fix line removal.', dedupeKey: 'cart-remove' }] };
      },
    });
  }

  if (want('market') && hasCurrency && products.length) defs.push({
    key: 'market-switch', journey: 'Market / currency switching', title: 'Switching currency updates product prices', critical: false,
    preconditions: 'A currency/market selector exists.', expected: 'Prices change currency after switching, and revert when switched back.', steps: ['Open a product.', 'Read the price.', 'Switch currency.', 'Verify the price currency changes.', 'Switch back.'],
    run: async (st) => {
      const p = await page(st);
      await st.session.goto(p, st.product?.url || products[0].rawUrl);
      const sel = p.locator('select[name*=currency i],select[name*=country i],select[id*=currency i]').first();
      const options = await sel.evaluate((s: HTMLSelectElement) => ({ value: s.value, all: Array.from(s.options).map((o) => o.value) }));
      const other = options.all.find((v) => v !== options.value);
      if (!other) return { result: 'NOT APPLICABLE', actual: 'Only one market option.', lastStep: 'Selector inspected' };
      const before = (await readProduct(p)).price;
      await Promise.all([p.waitForLoadState('load').catch(() => undefined), sel.selectOption(other)]);
      await sleep(700);
      const after = (await readProduct(p)).price;
      const ev = await shot(st, p, `Prices after switching to ${other}`);
      await Promise.all([p.waitForLoadState('load').catch(() => undefined), p.locator('select[name*=currency i],select[name*=country i],select[id*=currency i]').first().selectOption(options.value)]);
      await sleep(700);
      const restored = (await readProduct(p)).price;
      const changed = before !== after && (currencyMarker(before) !== currencyMarker(after) || parseMoney(before) !== parseMoney(after));
      return changed && restored === before
        ? { result: 'PASS', actual: `${options.value} “${before}” → ${other} “${after}” → back “${restored}”.`, lastStep: 'Restore verified', evidence: [ev] }
        : { result: 'FAIL', actual: `${options.value} “${before}” → ${other} “${after}” → back “${restored}”.`, lastStep: 'Switched', evidence: [ev],
          findings: [{ title: 'Currency switch does not update prices', type: 'Functional', category: 'journey', severity: 'High', area: 'Market selector', expected: 'Price currency changes.', actual: `“${before}” → “${after}”`, steps: ['Open a product.', `Switch currency to ${other}.`], impact: 'Customers see wrong prices for their market.', recommendation: 'Fix market price rendering.', dedupeKey: 'market-switch' }] };
    },
  });

  if (want('mobile-menu') && hasMenu && home) defs.push({
    key: 'mobile-menu-nav', journey: 'Mobile navigation', mobile: true, title: 'Mobile menu: open → navigate → Back → menu not stuck', critical: true,
    preconditions: 'Homepage at mobile width.', expected: 'Menu opens, a link navigates, Browser Back returns with the menu closed and the page scrollable.',
    steps: ['Open the homepage at 375 px.', 'Open the menu.', 'Tap the first link.', 'Verify the destination.', 'Browser Back.', 'Verify no stuck overlay or scroll lock.'],
    run: async (st) => {
      const vp = st.mobileVp!;
      const p = await page(st, vp);
      try {
        await st.session.goto(p, st.homeUrl);
        const toggle = p.locator('button[aria-controls][aria-expanded]').filter({ hasText: /menu/i }).first();
        const t2 = (await toggle.count()) ? toggle : p.getByRole('button', { name: /menu/i }).first();
        if (!(await t2.isVisible().catch(() => false))) return { result: 'NOT APPLICABLE', actual: 'No visible menu toggle at mobile width.', lastStep: 'Homepage loaded' };
        await t2.click();
        await sleep(350);
        const link = p.locator('nav a[href], [role=navigation] a[href]').first();
        if (!(await link.isVisible().catch(() => false))) return { result: 'FAIL', actual: 'Menu toggle clicked but no navigation link became visible.', lastStep: 'Menu toggled', evidence: [await shot(st, p, 'Mobile menu after toggle', vp)],
          findings: [{ title: 'Mobile menu does not reveal navigation links', type: 'Functional', category: 'journey', severity: 'High', area: 'Mobile navigation', expected: 'Links visible after opening the menu.', actual: 'No links visible.', steps: ['Open the site at 375 px.', 'Tap Menu.'], impact: 'Mobile customers cannot navigate.', recommendation: 'Fix the mobile menu.', dedupeKey: 'mobile-menu' }] };
        const ev1 = await shot(st, p, 'Mobile menu open', vp);
        const href = await link.getAttribute('href');
        await Promise.all([p.waitForLoadState('load').catch(() => undefined), link.click()]);
        await sleep(300);
        const landed = pathKey(p.url());
        await p.goBack({ waitUntil: 'load' }).catch(() => undefined);
        await sleep(300);
        const state = await p.evaluate(() => ({ overflow: getComputedStyle(document.body).overflow, menuOpen: document.querySelector('[aria-expanded=true]') !== null }));
        const ev2 = await shot(st, p, 'After Browser Back from menu link', vp);
        const ok = landed === pathKey(new URL(href || '/', st.homeUrl).toString()) && state.overflow !== 'hidden' && !state.menuOpen;
        return { result: ok ? 'PASS' : 'FAIL', actual: `Menu link → ${landed}; after Back: body overflow “${state.overflow}”, menu ${state.menuOpen ? 'still open' : 'closed'}.`, lastStep: 'Back verified', evidence: [ev1, ev2],
          findings: ok ? undefined : [{ title: 'Mobile menu state is stuck after navigating back', type: 'Functional', category: 'journey', severity: 'Medium', area: 'Mobile navigation', expected: 'Menu closed and page scrollable after Back.', actual: `overflow ${state.overflow}, menu ${state.menuOpen ? 'open' : 'closed'}`, steps: ['Open the menu at 375 px.', 'Tap a link.', 'Browser Back.'], impact: 'Customers may be stuck behind an overlay.', recommendation: 'Reset menu state on navigation.', dedupeKey: 'mobile-menu-stuck' }] };
      } finally { await p.close().catch(() => undefined); }
    },
  });

  if (opts.requested === 'all') defs.push(...exploreFeatures(s));
  return defs;
}

const FEATURES: { kind: string; match: (e: PageFacts['elements'][number]) => boolean; goal: string; expect: 'order' | 'list' | 'change' }[] = [
  { kind: 'Sort control', match: (e) => (e.kind === 'input' || e.kind === 'currency') && /sort/i.test(`${e.label} ${e.extra?.name ?? ''}`), goal: 'Use the sort control to sort the products differently (for example by price), then stop.', expect: 'order' },
  { kind: 'Filters', match: (e) => e.kind === 'input' && /filter/i.test(`${e.label} ${e.extra?.name ?? ''}`), goal: 'Apply one product filter, then stop. Do not leave the listing page.', expect: 'list' },
  { kind: 'Carousel', match: (e) => (e.kind === 'button' || e.kind === 'toggle') && /\b(next|previous|prev|slide)\b/i.test(e.label), goal: 'Move the carousel/slider to the next slide, then stop.', expect: 'change' },
  { kind: 'Quick add / quick view', match: (e) => (e.kind === 'button' || e.kind === 'link') && /quick (add|view|shop)/i.test(e.label), goal: 'Open the quick view / quick add for one product and confirm what appears, then close it. Do not check out.', expect: 'change' },
  { kind: 'Size guide', match: (e) => (e.kind === 'button' || e.kind === 'link' || e.kind === 'toggle') && /size (guide|chart)/i.test(e.label), goal: 'Open the size guide, confirm it shows size information, then close it.', expect: 'change' },
];

async function snapshot(p: Page) {
  return p.evaluate(() => {
    const vis = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight * 3; };
    const text = Array.from(document.querySelectorAll('main *,body > *')).filter((e) => e.children.length === 0 && vis(e)).map((e) => (e as HTMLElement).innerText || '').join('|');
    let h = 0; for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
    return { url: location.href, products: Array.from(document.querySelectorAll('a[href*="/products/"]')).filter(vis).map((a) => (a.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 40), hash: h };
  });
}

/** Features found during discovery that have no robot recipe: Claude explores, the app verifies the state change. */
function exploreFeatures(s: JourneyState): JourneyDef[] {
  const defs: JourneyDef[] = [];
  for (const f of FEATURES) {
    const page = s.pages.find((p) => s.facts.get(p.key)?.elements.some((e) => e.visible && f.match(e)));
    if (!page) continue;
    defs.push({
      key: `explore-${f.kind}`, journey: 'Features without a robot recipe', title: `${f.kind} on ${page.title || page.key} (Claude-assisted)`, critical: false,
      preconditions: 'Found during discovery.', expected: f.expect === 'order' ? 'Product order changes after sorting.' : f.expect === 'list' ? 'The product list changes after filtering.' : 'The component visibly responds.',
      steps: ['Open the page.', f.goal, 'The app compares the page state before and after.'],
      run: async (st) => {
        if (!st.agent) return { result: 'NOT TESTED', actual: `${f.kind} found on ${page.url}; it needs Claude-assisted exploration.`, lastStep: 'Discovered', incompleteReason: 'Claude is not configured, and the robot has no recipe for this feature.' };
        const p = await st.session.newPage(st.vp);
        try {
          await st.session.goto(p, page.rawUrl);
          st.session.resetDiagnostics(p);
          const before = await snapshot(p);
          const r = await st.agent.run(st.session, p, st.vp, f.goal, 6);
          const after = await snapshot(p);
          const errs = st.session.diagnostics(p).pageErrors;
          const changed = f.expect === 'order' ? before.products.join('|') !== after.products.join('|') && before.products.length === after.products.length
            : f.expect === 'list' ? before.products.join('|') !== after.products.join('|') : before.hash !== after.hash || before.url !== after.url;
          const steps = r.log.join(' → ');
          if (errs.length) return { result: 'FAIL', actual: `${steps}. Page error: ${errs[0]}`, lastStep: 'Explored', evidence: r.evidence,
            findings: [{ title: `JavaScript error while using ${f.kind.toLowerCase()}`, type: 'Technical', category: 'technical', severity: 'Medium', area: f.kind, expected: 'No script errors.', actual: errs.join(' | '), steps: [`Open ${page.url}.`, f.goal], impact: 'The feature may not work for customers.', recommendation: 'Fix the script error.', dedupeKey: `jserr:${errs[0].slice(0, 80)}` }] };
          if (r.status === 'done' && changed) return { result: 'PASS', actual: `[Claude-assisted] ${steps}. App check: ${f.expect === 'order' ? `order ${before.products.join(', ')} → ${after.products.join(', ')}` : 'page state changed'}.`, lastStep: 'Verified by the app', evidence: r.evidence };
          return { result: 'NEEDS CONFIRMATION', actual: `[Claude-assisted] ${steps}. App check: ${changed ? 'state changed' : 'no change detected'}; Claude status: ${r.status}.`, lastStep: 'Explored', incompleteReason: 'The outcome could not be verified independently by the app.', evidence: r.evidence };
        } finally { await p.close().catch(() => undefined); }
      },
    });
  }
  return defs;
}

async function agentFallback(st: JourneyState, d: JourneyDef, robot: Outcome): Promise<Outcome> {
  const vp = d.mobile && st.mobileVp ? st.mobileVp : st.vp;
  const p = await st.session.newPage(vp);
  try {
    await st.session.goto(p, d.agent!.start(st));
    const r = await st.agent!.run(st.session, p, vp, d.agent!.goal(st));
    const steps = r.log.join(' → ');
    const prefix = `Robot: ${robot.actual} Claude-assisted retry: ${steps}.`;
    if (r.status === 'done') {
      const v = await d.agent!.verify(st, p, r.report);
      if (v.ok === true) { if (d.key.includes('product')) st.product = { url: p.url(), title: (await p.evaluate(collectFacts)).h1[0] || '' }; return { result: 'PASS', actual: `[Claude-assisted] ${prefix} ${v.detail}`, lastStep: 'Verified by the app', evidence: r.evidence }; }
      return { result: 'NEEDS CONFIRMATION', actual: `[Claude-assisted] ${prefix} Claude reported done; ${v.detail}`, lastStep: 'Claude reported done', incompleteReason: 'Claude reported success but the app could not verify the outcome independently.', evidence: r.evidence };
    }
    if (r.status === 'impossible') return { result: 'NEEDS CONFIRMATION', actual: `[Claude-assisted] ${prefix} Claude could not complete it: ${r.report?.summary ?? ''}`, lastStep: 'Claude could not complete', incompleteReason: 'Neither the robot nor Claude could complete this; it may be a defect or an unsupported design. Check manually.', evidence: r.evidence };
    return { ...robot, actual: `${prefix}`, incompleteReason: `${robot.incompleteReason || ''} Claude-assisted retry also stopped (${r.status}).`.trim(), evidence: [...(robot.evidence || []), ...r.evidence] };
  } finally { await p.close().catch(() => undefined); }
}

/** Plan scenarios up front so progress shows completed vs. inventoried, then execute in order. */
export function scheduleJourneys(store: RunStore, defs: JourneyDef[], st: JourneyState): Map<string, Scenario> {
  const map = new Map<string, Scenario>();
  for (const d of defs) {
    map.set(d.key, store.addScenario({
      journey: d.journey, page: d.journey, title: d.title, critical: d.critical, preconditions: d.preconditions, route: [], steps: d.steps,
      expected: d.expected, actual: '', viewport: d.mobile && st.mobileVp ? `${st.mobileVp.name} ${st.mobileVp.width}×${st.mobileVp.height}` : `${st.vp.name} ${st.vp.width}×${st.vp.height}`,
      browser: st.browser, evidenceIds: [], result: 'NOT TESTED', findingIds: [], lastVerifiedStep: '', incompleteReason: '', source: 'journey', completedAt: null,
    }));
  }
  return map;
}

export async function runJourneys(store: RunStore, defs: JourneyDef[], scenarios: Map<string, Scenario>, st: JourneyState, onProgress: (msg: string) => void) {
  const outcomes = new Map<string, ScenarioResult>();
  const preconditionMet = new Set<string>();
  for (const d of defs) {
    st.session.checkCanceled();
    const sc = scenarios.get(d.key)!;
    onProgress(`Journey: ${d.title}`);
    const unmet = (d.requires || []).filter((r) => !['PASS', 'PARTIALLY VERIFIED'].includes(outcomes.get(r) || '') && !preconditionMet.has(r));
    let out: Outcome;
    if (unmet.length) {
      const req = unmet.map((k) => scenarios.get(k)?.id || k).join(', ');
      out = { result: 'BLOCKED', actual: `Precondition not met: ${req} did not pass.`, lastStep: '—', incompleteReason: `Blocked by ${req}.` };
    } else {
      try { out = await d.run(st); } catch (e) {
        if ((e as Error).name === 'CanceledError' || /canceled by operator/i.test((e as Error).message)) throw e;
        out = { result: 'BLOCKED', actual: `The browser step failed: ${(e as Error).message.split('\n')[0]}`, lastStep: 'Error', incompleteReason: 'Browser automation error; see the run log.' };
        store.log('warn', `Journey ${d.key} error: ${(e as Error).message.split('\n')[0]}`);
      }
    }
    if (out.result === 'BLOCKED' && !unmet.length && d.agent) {
      if (st.agent) {
        onProgress(`Claude-assisted retry: ${d.title}`);
        out = await agentFallback(st, d, out);
      } else {
        out = { ...out, incompleteReason: `${out.incompleteReason || ''} The robot recipe could not finish; Claude-assisted retry needs a Claude key.`.trim() };
      }
    }
    outcomes.set(d.key, out.result);
    if (out.preconditionMet) preconditionMet.add(d.key);
    sc.result = out.result;
    sc.actual = out.actual;
    sc.lastVerifiedStep = out.lastStep;
    sc.incompleteReason = out.incompleteReason || '';
    sc.evidenceIds.push(...(out.evidence || []));
    sc.route = st.page ? [st.session.redact(st.page.url())] : [];
    sc.completedAt = new Date().toISOString();
    for (const fi of out.findings || []) {
      const f = store.addFinding(makeFinding({ ...fi, url: sc.route[0] || st.session.redact(st.homeUrl), pageKey: sc.route[0] ? pathKey(sc.route[0]) : '/', browser: st.browser, viewports: [sc.viewport], scenarioIds: [sc.id], evidenceIds: out.evidence || [] }));
      sc.findingIds.push(f.id);
    }
    if (out.result === 'PASS') store.rec.passedChecks.push(`${d.journey}: ${d.title} — ${out.actual}`);
    store.recount();
  }
  if (st.page && !st.page.isClosed()) await st.page.close().catch(() => undefined);
  st.page = null;
}
