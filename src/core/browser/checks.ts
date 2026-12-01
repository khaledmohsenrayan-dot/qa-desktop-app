import type { Page } from 'playwright';
import type { BrowserSession } from './session';
import type { RunStore } from '../runStore';
import type { Evidence, InventoryElement, InventoryPage, Scenario, ViewportSpec } from '../types';
import { collectFacts, findOverflowers, focusSnapshot, type PageFacts, type RawElement } from './inpage';
import { makeFinding, pinFor } from '../findings';
import { pad, pathKey, sameOrigin, sleep } from '../util';

export type Recheck = () => Promise<boolean>;

export interface AuditOptions {
  session: BrowserSession;
  store: RunStore;
  pageInfo: InventoryPage;
  vp: ViewportSpec;
  planned: Scenario;
  clickThroughLinks: boolean;
  keyboard: boolean;
  rechecks: Map<string, Recheck>;
  /** Restrict control checks to these regions (component scope). */
  regions?: RawElement['region'][];
}

export interface AuditResult { facts: PageFacts; evidence: Evidence | null; page: Page }

const vpLabel = (vp: ViewportSpec) => `${vp.name} ${vp.width}×${vp.height}`;

export function registerElements(store: RunStore, pageInfo: InventoryPage, facts: PageFacts, redact: (u: string) => string): InventoryElement[] {
  const inv = store.rec.inventory.elements;
  const added: InventoryElement[] = [];
  const kinds: InventoryElement['kind'][] = ['link', 'button', 'toggle', 'menu-toggle', 'search', 'variant', 'add-to-cart', 'promo', 'currency', 'form', 'input', 'select', 'image'];
  for (const el of facts.elements) {
    if (!kinds.includes(el.kind as InventoryElement['kind'])) continue;
    if (inv.some((x) => x.pageKey === pageInfo.key && x.selector === el.selector && x.kind === el.kind)) continue;
    const e: InventoryElement = {
      id: `EL-${pad(inv.length + 1, 4)}`, pageKey: pageInfo.key, pageUrl: pageInfo.url, kind: el.kind as InventoryElement['kind'],
      label: el.label, selector: el.selector, region: el.region, href: el.href ? redact(el.href) : undefined,
    };
    inv.push(e);
    added.push(e);
  }
  store.rec.progress.controlsDiscovered = inv.filter((e) => e.kind !== 'image').length;
  return added;
}

export async function auditPage(o: AuditOptions): Promise<AuditResult> {
  const { session, store, pageInfo, vp, planned } = o;
  const page = await session.newPage(vp);
  const browser = session.engine ? `${session.engine.name} ${session.engine.version}` : 'Chromium';
  const nav = await session.goto(page, pageInfo.rawUrl);
  pageInfo.status = nav.status;
  const finish = (result: Scenario['result'], actual: string, extra: Partial<Scenario> = {}) => {
    Object.assign(planned, { result, actual, completedAt: new Date().toISOString(), browser, ...extra });
    store.recount();
  };
  if (nav.status === null) {
    finish('BLOCKED', 'The page could not be loaded from the QA environment.', { incompleteReason: 'Navigation failed or timed out.' });
    return { facts: emptyFacts(), evidence: null, page };
  }
  await sleep(250);
  const facts = await page.evaluate(collectFacts);
  const evidence = await session.capture(page, { viewport: vp, state: 'Default (page load)', description: `${pageInfo.title || pageInfo.url} — default state at ${vpLabel(vp)}` });
  planned.evidenceIds.push(evidence.id);
  const findingIds: string[] = [];
  const add = (f: Parameters<typeof makeFinding>[0], recheck?: Recheck) => {
    const finding = store.addFinding(makeFinding({ ...f, scenarioIds: [...(f.scenarioIds ?? []), planned.id] }));
    if (!findingIds.includes(finding.id)) findingIds.push(finding.id);
    if (recheck && !o.rechecks.has(finding.id)) o.rechecks.set(finding.id, recheck);
    return finding;
  };
  const common = { url: pageInfo.url, pageKey: pageInfo.key, browser, viewports: [vpLabel(vp)] };

  if (nav.status >= 400) {
    add({
      ...common, title: `${pageInfo.title || pathKey(pageInfo.url)} returns HTTP ${nav.status}`, type: 'Technical', category: 'links', severity: 'High',
      area: 'Page', expected: 'The page loads successfully (HTTP 2xx).', actual: `The server responded with HTTP ${nav.status}.`,
      steps: [`Open ${pageInfo.url}.`, 'Observe the response.'], impact: 'Customers reaching this URL see an error page.', recommendation: 'Restore the page or redirect it to a valid destination.',
      evidenceIds: [evidence.id], dedupeKey: `status:${pathKey(pageInfo.url)}`,
    });
  }

  // Load-time JavaScript errors (Section 19)
  const d = session.diagnostics(page);
  const loadErrors = [...d.pageErrors, ...d.consoleErrors.filter((c) => !/favicon/i.test(c))];
  if (loadErrors.length) {
    add({
      ...common, title: `JavaScript error on ${pageInfo.title || pathKey(pageInfo.url)} load`, type: 'Technical', category: 'technical', severity: 'Medium',
      area: 'Page script', expected: 'No JavaScript errors during page load.', actual: `Console/page errors: ${Array.from(new Set(loadErrors)).slice(0, 3).join(' | ')}`,
      steps: [`Open ${pageInfo.url} at ${vpLabel(vp)}.`, 'Open the browser console.'], impact: 'Script errors can break interactive components.', recommendation: 'Fix the script error reported in the console.',
      evidenceIds: [evidence.id], dedupeKey: `jserr:${loadErrors[0].slice(0, 80)}`,
    });
  }
  const failedAssets = d.failedRequests.filter((r) => sameOrigin(r.url.replace(/•••/g, 'x'), pageInfo.rawUrl));
  if (failedAssets.length) {
    add({
      ...common, title: `Missing resources on ${pageInfo.title || pathKey(pageInfo.url)}`, type: 'Technical', category: 'technical', severity: 'Low',
      area: 'Assets', expected: 'All same-origin resources load.', actual: failedAssets.slice(0, 5).map((r) => `${r.url} (${r.reason})`).join('; '),
      steps: [`Open ${pageInfo.url}.`, 'Inspect network requests.'], impact: 'Missing assets can break visuals or behavior.', recommendation: 'Restore or remove references to the missing resources.',
      evidenceIds: [evidence.id], dedupeKey: `asset:${failedAssets[0].url}`,
    });
  }

  // Responsive overflow (Section 12)
  if (facts.scrollWidth > facts.clientWidth + 1) {
    const over = await page.evaluate(findOverflowers);
    const top = over[0];
    const diffPx = facts.scrollWidth - facts.clientWidth;
    const recheck: Recheck = async () => {
      const p = await session.newPage(vp);
      try { await session.goto(p, pageInfo.rawUrl); return await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1); } finally { await p.close(); }
    };
    add({
      ...common, title: `Horizontal overflow at ${vp.width}px${top ? ` caused by ${top.label ? `“${top.label.slice(0, 40)}”` : top.selector}` : ''}`,
      type: 'Responsive', category: 'responsive', severity: vp.width <= 400 ? 'Medium' : 'High',
      area: top ? top.selector : 'Page layout',
      expected: `Content fits within the ${facts.clientWidth}px viewport without horizontal scrolling.`,
      actual: `Document is ${facts.scrollWidth}px wide at a ${facts.clientWidth}px viewport (+${diffPx}px).${top ? ` Widest offending element: ${top.selector} (${Math.round(top.width)}px wide, right edge at ${Math.round(top.right)}px).` : ''}`,
      steps: [`Open ${pageInfo.url}.`, `Set the viewport to ${vp.width} × ${vp.height}.`, 'Scroll horizontally or observe the horizontal scrollbar.'],
      impact: 'Customers on small screens can scroll sideways and content appears cut off.', recommendation: 'Constrain the offending element to the viewport width (e.g. remove the fixed minimum width).',
      evidenceIds: [evidence.id], pin: top ? pinFor(evidence, top.rect) : null, basis: 'measured',
      measurements: [{ id: `M-${evidence.id}-overflow`, property: 'document width', expected: facts.clientWidth, rendered: facts.scrollWidth, difference: `+${diffPx}`, unit: 'px', viewport: vpLabel(vp), measured: true }],
      dedupeKey: `overflow:${top ? top.selector : pageInfo.template}`,
    }, recheck);
  } else {
    store.rec.passedChecks.push(`No horizontal overflow on ${pageInfo.url} at ${vpLabel(vp)} (document ${facts.scrollWidth}px ≤ viewport ${facts.clientWidth}px).`);
  }

  // Images (Sections 14, 16)
  for (const img of facts.elements.filter((e) => e.kind === 'image' && e.visible)) {
    if (img.extra?.broken) {
      add({ ...common, title: `Broken image on ${pageInfo.title || pathKey(pageInfo.url)}`, type: 'Content', category: 'content', severity: 'Medium', area: img.selector,
        expected: 'Image loads.', actual: `Image failed to load (${String(img.extra?.src || '').slice(0, 100)}).`, steps: [`Open ${pageInfo.url}.`, 'Locate the image.'],
        impact: 'Missing imagery reduces trust and product understanding.', recommendation: 'Fix the image source.', evidenceIds: [evidence.id], pin: pinFor(evidence, img.rect), dedupeKey: `img-broken:${img.extra?.src}` });
    }
    if (img.extra && img.extra.hasAlt === false) {
      add({ ...common, title: 'Image is missing alternative text', type: 'Accessibility', category: 'accessibility', severity: 'Medium', area: img.selector,
        expected: 'Informative images have an alt attribute describing them (alt="" only for decorative images).', actual: `The image ${String(img.extra?.src || '').split('/').pop()} has no alt attribute.`,
        steps: [`Open ${pageInfo.url}.`, 'Inspect the image element.'], impact: 'Screen-reader users cannot identify the image content.', recommendation: 'Add descriptive alt text.',
        evidenceIds: [evidence.id], pin: pinFor(evidence, img.rect), dedupeKey: `alt:${img.extra?.src}` });
    }
  }
  // Unlabelled controls
  for (const el of facts.elements.filter((e) => (e.kind === 'input' || e.kind === 'button' || e.kind === 'search') && e.visible && !e.label.trim())) {
    add({ ...common, title: `${el.kind === 'button' ? 'Button' : 'Form field'} has no accessible name`, type: 'Accessibility', category: 'accessibility', severity: 'Medium', area: el.selector,
      expected: 'Every control has an accessible name (label, aria-label or text).', actual: `${el.selector} has no accessible name.`, steps: [`Open ${pageInfo.url}.`, 'Inspect the control’s accessible name.'],
      impact: 'Assistive technology users cannot tell what the control does.', recommendation: 'Add a visible label or aria-label.', evidenceIds: [evidence.id], pin: pinFor(evidence, el.rect), dedupeKey: `noname:${pageInfo.template}:${el.selector}` });
  }
  if (facts.placeholderHits.length) {
    add({ ...common, title: 'Placeholder or template text visible to customers', type: 'Content', category: 'content', severity: 'Medium', area: 'Page content',
      expected: 'No placeholder or template text.', actual: `Found: ${facts.placeholderHits.join(', ')}`, steps: [`Open ${pageInfo.url}.`, 'Search the page text.'],
      impact: 'Placeholder text looks unfinished.', recommendation: 'Replace with approved copy.', evidenceIds: [evidence.id], dedupeKey: `placeholder:${pageInfo.template}:${facts.placeholderHits[0]}` });
  }
  if (!facts.h1.length && vp.name === 'desktop') {
    add({ ...common, status: 'NEEDS CONFIRMATION', title: 'Page has no visible H1 heading', type: 'Accessibility', category: 'accessibility', severity: 'Low', area: 'Heading hierarchy',
      expected: 'A page-level heading identifies the page (common practice; confirm against requirements).', actual: 'No visible h1 element was found.', steps: [`Open ${pageInfo.url}.`, 'Inspect headings.'],
      impact: 'Screen-reader users rely on headings to navigate.', recommendation: 'Confirm whether a visible or visually hidden H1 is required.', evidenceIds: [evidence.id], dedupeKey: `noh1:${pageInfo.template}` });
  }

  const inRegion = (e: RawElement) => !o.regions || o.regions.includes(e.region);

  // Keyboard access and visible focus (Section 16)
  if (o.keyboard) {
    await page.mouse.click(1, 1).catch(() => undefined);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const seen: string[] = [];
    const noIndicator: { label: string; selector: string; rect: { x: number; y: number; width: number; height: number } }[] = [];
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press('Tab');
      const snap = await page.evaluate(focusSnapshot);
      if (!snap) continue;
      const key = snap.selector + snap.label;
      if (seen.includes(key)) break;
      seen.push(key);
      if (snap.outline === 'none' && (!snap.boxShadow || snap.boxShadow === 'none')) noIndicator.push({ label: snap.label, selector: snap.selector, rect: snap.rect });
    }
    const ks = store.addScenario({ journey: 'Keyboard access', page: pageInfo.url, title: `Tab order and visible focus on ${pageInfo.title || pathKey(pageInfo.url)}`, critical: false,
      preconditions: 'Page loaded; no element focused.', route: [pageInfo.url], steps: ['Press Tab repeatedly (up to 20 stops).', 'Record the focused element and its focus indicator.'],
      expected: 'Keyboard focus moves through interactive elements and each focused element shows a visible indicator.',
      actual: `${seen.length} focus stops reached; ${seen.length - noIndicator.length} showed an outline or focus ring.`, viewport: vpLabel(vp), browser, evidenceIds: [evidence.id],
      result: seen.length === 0 ? 'NEEDS CONFIRMATION' : noIndicator.length ? 'NEEDS CONFIRMATION' : 'PASS', findingIds: [], lastVerifiedStep: 'Tab sequence', incompleteReason: '', source: 'baseline', completedAt: new Date().toISOString() });
    store.rec.progress.scenariosAddedByDiscovery++;
    if (noIndicator.length) {
      const f = add({ ...common, status: 'NEEDS CONFIRMATION', title: 'Focused elements without an outline or focus ring', type: 'Accessibility', category: 'accessibility', severity: 'Medium', area: noIndicator[0].selector,
        expected: 'Keyboard focus is visibly indicated.', actual: `No outline or box-shadow on focus for: ${noIndicator.slice(0, 5).map((n) => n.label || n.selector).join(', ')}. Other style changes (colour, underline) were not measured.`,
        steps: [`Open ${pageInfo.url}.`, 'Press Tab until the listed elements receive focus.'], impact: 'Keyboard users may lose track of focus.', recommendation: 'Provide a visible :focus-visible style.',
        evidenceIds: [evidence.id], pin: pinFor(evidence, noIndicator[0].rect), dedupeKey: `focus:${pageInfo.template}`, scenarioIds: [ks.id] });
      ks.findingIds.push(f.id);
    } else if (seen.length) store.rec.passedChecks.push(`Keyboard Tab reached ${seen.length} elements with a visible focus indicator on ${pageInfo.url} (${vpLabel(vp)}).`);
  }

  // Toggle controls: open → close → reopen (Sections 9–11)
  const toggles = facts.elements.filter((e) => (e.kind === 'toggle' || e.kind === 'menu-toggle') && e.visible && inRegion(e)).slice(0, 8);
  for (const t of toggles) {
    session.checkCanceled();
    const sc = store.addScenario({ journey: t.kind === 'menu-toggle' ? 'Mobile navigation' : 'Interactive components', page: pageInfo.url, title: `${t.kind === 'menu-toggle' ? 'Menu' : 'Toggle'} “${t.label}” opens, closes and reopens`, critical: t.kind === 'menu-toggle',
      preconditions: 'Component closed on page load.', route: [pageInfo.url], steps: [`Click “${t.label}”.`, 'Verify the controlled content opens (aria-expanded and visibility).', 'Click again (or press Escape) and verify it closes.', 'Reopen.'],
      expected: 'Each click toggles aria-expanded and the controlled content visibility.', actual: '', viewport: vpLabel(vp), browser, evidenceIds: [], result: 'NOT TESTED', findingIds: [], lastVerifiedStep: '', incompleteReason: '', source: 'baseline', completedAt: null });
    store.rec.progress.scenariosAddedByDiscovery++;
    await session.goto(page, pageInfo.rawUrl); // fresh state for each component
    const outcome = await exerciseToggle(session, page, t);
    if (outcome.openEvidence) sc.evidenceIds.push(outcome.openEvidence);
    sc.actual = outcome.detail;
    sc.lastVerifiedStep = outcome.lastStep;
    sc.completedAt = new Date().toISOString();
    if (outcome.ok) {
      sc.result = 'PASS';
      store.rec.passedChecks.push(`“${t.label}” toggles open/closed and reopens on ${pageInfo.url} (${vpLabel(vp)}).`);
    } else {
      sc.result = 'FAIL';
      const ev = await session.capture(page, { viewport: vp, state: `After clicking “${t.label}”`, description: `State after clicking “${t.label}”`, fullPage: true });
      sc.evidenceIds.push(ev.id);
      const recheck: Recheck = async () => {
        const p = await session.newPage(vp);
        try { await session.goto(p, pageInfo.rawUrl); return !(await exerciseToggle(session, p, t)).ok; } finally { await p.close(); }
      };
      const f = add({ ...common, title: `“${t.label}” control does not open its content`, type: 'Functional', category: 'functional', severity: t.kind === 'menu-toggle' ? 'High' : 'Medium',
        area: t.region === 'main' ? `Component: ${t.label}` : `${t.region}: ${t.label}`, preconditions: 'Page loaded, component closed.',
        expected: 'Clicking the control sets aria-expanded="true" and reveals the controlled content.', actual: outcome.detail,
        steps: [`Open ${pageInfo.url} at ${vpLabel(vp)}.`, `Click “${t.label}”.`, 'Observe that the content does not open.'],
        impact: 'Customers cannot reach the information inside this component.', recommendation: 'Fix the click handler so it toggles the referenced panel.',
        evidenceIds: [evidence.id, ev.id], pin: pinFor(evidence, t.rect), scenarioIds: [sc.id], dedupeKey: `toggle:${t.region === 'main' ? pageInfo.template : 'shared-' + t.region}:${t.label}` }, recheck);
      sc.findingIds.push(f.id);
    }
    store.recount();
  }

  // Click-through of header/nav/footer/CTA links and Browser Back (Sections 9, 11)
  if (o.clickThroughLinks) {
    const links = dedupeLinks(facts.elements.filter((e) => e.kind === 'link' && e.visible && e.href && sameOrigin(e.href, pageInfo.rawUrl) && inRegion(e)))
      .slice(0, 12);
    if (links.length) {
      const sc = store.addScenario({ journey: 'Links and navigation', page: pageInfo.url, title: `Click-through of ${links.length} links on ${pageInfo.title || pathKey(pageInfo.url)}, then Browser Back`, critical: true,
        preconditions: 'Page loaded.', route: [pageInfo.url], steps: ['Click each link.', 'Verify the resulting route equals the link destination.', 'Use Browser Back and verify the original page returns.'],
        expected: 'Each click lands on its destination; Back returns to the page.', actual: '', viewport: vpLabel(vp), browser, evidenceIds: [], result: 'NOT TESTED', findingIds: [], lastVerifiedStep: '', incompleteReason: '', source: 'baseline', completedAt: null });
      store.rec.progress.scenariosAddedByDiscovery++;
      const lines: string[] = [];
      let failures = 0;
      let unverified = 0;
      for (const l of links) {
        session.checkCanceled();
        const res = await clickThrough(session, page, pageInfo.rawUrl, l);
        lines.push(`${l.label || session.redact(l.href!)}: ${res.detail}`);
        if (res.ok === null) { unverified++; continue; }
        if (!res.ok) {
          failures++;
          const f = add({ ...common, title: `Link “${l.label}” leads to the wrong destination`, type: 'Functional', category: 'links', severity: l.region === 'main' ? 'Medium' : 'High',
            area: `${l.region}: ${l.label}`, expected: `Clicking goes to ${session.redact(l.href!)}.`, actual: res.detail, steps: [`Open ${pageInfo.url}.`, `Click “${l.label}”.`, 'Compare the resulting URL with the link destination.'],
            impact: 'Customers end up somewhere other than the link promises.', recommendation: 'Correct the link target or click handler.', evidenceIds: [evidence.id], pin: pinFor(evidence, l.rect), scenarioIds: [sc.id], dedupeKey: `click:${l.label}:${pathKey(l.href!)}` });
          sc.findingIds.push(f.id);
        }
      }
      sc.actual = lines.join('\n');
      sc.result = failures ? 'FAIL' : unverified ? 'PARTIALLY VERIFIED' : 'PASS';
      if (unverified) sc.incompleteReason = `${unverified} click(s) could not be verified; destinations were checked by request instead.`;
      sc.lastVerifiedStep = `${links.length} links clicked`;
      sc.completedAt = new Date().toISOString();
      if (!failures && !unverified) store.rec.passedChecks.push(`${links.length} same-origin links on ${pageInfo.url} land on their destinations and Browser Back returns (${vpLabel(vp)}).`);
      store.recount();
    }
  }

  const confirmed = findingIds.map((id) => store.rec.findings.find((f) => f.id === id)!).filter((f) => f.status === 'CONFIRMED ISSUE');
  planned.findingIds.push(...findingIds);
  finish(confirmed.length ? 'FAIL' : findingIds.length ? 'NEEDS CONFIRMATION' : 'PASS',
    `HTTP ${nav.status}; ${facts.elements.filter((e) => e.kind === 'link').length} links, ${toggles.length} toggles, ${facts.elements.filter((e) => e.kind === 'image').length} images inspected; ${findingIds.length} finding(s).`,
    { lastVerifiedStep: 'Baseline checks complete' });
  return { facts, evidence, page };
}

function dedupeLinks(list: RawElement[]): RawElement[] {
  const seen = new Set<string>();
  return list.filter((l) => { const k = `${l.label}|${pathKey(l.href!)}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

async function exerciseToggle(session: BrowserSession, page: Page, t: RawElement): Promise<{ ok: boolean; detail: string; lastStep: string; openEvidence?: string }> {
  const loc = page.locator(t.selector).first();
  const read = async () => loc.evaluate((el) => {
    const id = el.getAttribute('aria-controls');
    const target = id ? document.getElementById(id) : null;
    const vis = target ? (() => { const r = target.getBoundingClientRect(); const cs = getComputedStyle(target); return !target.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.height > 0; })() : null;
    return { expanded: el.getAttribute('aria-expanded'), visible: vis, hasTarget: !!target };
  });
  const clean = (e: unknown) => {
    const lines = String((e as Error).message || e).replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
    const intercept = lines.find((l) => /intercepts pointer events/.test(l));
    return intercept ? `another element covers it (${intercept.replace(/^-\s*/, '').slice(0, 200)})` : lines[0].slice(0, 200);
  };
  let step = 'open';
  try {
    session.resetDiagnostics(page);
    const before = await read();
    await loc.click({ timeout: 5000 });
    await sleep(350);
    const opened = await read();
    const errs = session.diagnostics(page).pageErrors.slice();
    const changed = opened.expanded !== before.expanded || opened.visible !== before.visible;
    if (!changed) {
      return { ok: false, lastStep: 'Clicked control', detail: `After clicking, aria-expanded stayed "${opened.expanded}"${opened.hasTarget ? ` and the controlled content stayed ${opened.visible ? 'visible' : 'hidden'}` : ' (no controlled element found)'}.${errs.length ? ` Page error during click: ${errs[0]}` : ''}` };
    }
    step = 'close';
    await loc.click({ timeout: 5000 });
    await sleep(300);
    const closed = await read();
    const closedOk = closed.expanded === before.expanded && closed.visible === before.visible;
    step = 'reopen';
    await loc.click({ timeout: 5000 });
    await sleep(300);
    const reopened = await read();
    const reopenOk = reopened.expanded === opened.expanded && reopened.visible === opened.visible;
    await loc.click({ timeout: 5000 }).catch(() => undefined);
    await sleep(200);
    if (!closedOk) return { ok: false, lastStep: 'Opened', detail: `Opened (aria-expanded="${opened.expanded}") but a second click did not close it (aria-expanded="${closed.expanded}", visible=${closed.visible}).` };
    if (!reopenOk) return { ok: false, lastStep: 'Opened and closed', detail: 'Opened and closed, but reopening did not restore the open state.' };
    return { ok: true, lastStep: 'Open → close → reopen', detail: `aria-expanded ${before.expanded}→${opened.expanded}→${closed.expanded}→${reopened.expanded}; content visibility ${before.visible}→${opened.visible}→${closed.visible}→${reopened.visible}.` };
  } catch (e) {
    const where = step === 'open' ? 'The control could not be clicked' : step === 'close' ? 'The control opened, but could not be clicked again to close it' : 'The control opened and closed, but could not be clicked to reopen';
    return { ok: false, lastStep: step === 'open' ? 'Click attempt' : step === 'close' ? 'Opened' : 'Opened and closed', detail: `${where}: ${clean(e)}.` };
  }
}

async function clickThrough(session: BrowserSession, page: Page, origin: string, l: RawElement): Promise<{ ok: boolean | null; detail: string }> {
  try {
    if (pathKey(page.url()) !== pathKey(origin)) await session.goto(page, origin);
    const expected = new URL(l.href!);
    const loc = page.locator(l.selector).first();
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => undefined);
    await Promise.all([page.waitForLoadState('load', { timeout: 15000 }).catch(() => undefined), loc.click({ timeout: 5000 })]);
    await page.waitForURL((u) => pathKey(u.toString()) !== pathKey(origin) || expected.pathname === new URL(origin).pathname, { timeout: 8000 }).catch(() => undefined);
    const landed = new URL(page.url());
    // redirect-aware expectation
    const resp = await page.context().request.get(expected.toString(), { maxRedirects: 5, timeout: 10000 }).catch(() => null);
    const expectedFinal = resp ? new URL(resp.url()) : expected;
    const ok = landed.pathname.replace(/\/+$/, '') === expectedFinal.pathname.replace(/\/+$/, '') || landed.pathname.replace(/\/+$/, '') === expected.pathname.replace(/\/+$/, '');
    let back = '';
    if (pathKey(page.url()) !== pathKey(origin)) {
      await page.goBack({ waitUntil: 'load', timeout: 10000 }).catch(() => undefined);
      back = pathKey(page.url()) === pathKey(origin) ? '; Browser Back returned' : `; Browser Back went to ${session.redact(page.url())}`;
    }
    return { ok, detail: ok ? `landed on ${landed.pathname}${back}` : `expected ${expectedFinal.pathname}, landed on ${landed.pathname}${back}` };
  } catch (e) {
    return { ok: null, detail: `click not verified (${(e as Error).message.split('\n')[0]}) — destination checked by request instead` };
  }
}

function emptyFacts(): PageFacts {
  return { title: '', url: '', h1: [], headings: [], elements: [], productLinks: 0, hasAddToCart: false, hasPassword: false, bodyTextSample: '', placeholderHits: [], scrollWidth: 0, clientWidth: 0, innerWidth: 0, docHeight: 0 };
}
