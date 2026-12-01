import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import { parseScope } from '../../src/core/scope';
import { redactText, redactUrl, withPreviewParams, editDistance } from '../../src/core/util';
import { buildSystemPrompt, loadScript, parseScript } from '../../src/core/script';
import { validateActions } from '../../src/core/ai/actions';
import { computeVerdict } from '../../src/core/verdict';
import { makeFinding, splitNote, pinFor } from '../../src/core/findings';
import { crop, decodePng, encodePng, focusCrop } from '../../src/core/report/png';
import type { InventoryElement, RunRecord } from '../../src/core/types';

describe('scope parsing', () => {
  const site = 'https://preview.example.com/?preview_theme_id=1';
  test('“Homepage” is a single-page scope', () => {
    const p = parseScope('specific', 'Homepage', site);
    expect(p.singlePage).toBe(true);
    expect(p.pages[0].kind).toBe('home');
    expect(p.journeys).toHaveLength(0);
    expect(p.viewports.map((v) => v.name)).toEqual(['desktop', 'tablet', 'mobile']);
  });
  test('connected journey with arrows', () => {
    for (const t of ['Homepage → Product → Cart', 'Homepage -> Product -> Cart', 'Homepage > Product > Cart']) {
      const p = parseScope('specific', t, site);
      expect(p.journeys[0].map((s) => s.kind)).toEqual(['home', 'product', 'cart']);
    }
  });
  test('components with viewport qualifiers', () => {
    const p = parseScope('specific', 'Header and Navigation on desktop and mobile', site);
    expect(p.components).toEqual(expect.arrayContaining(['header', 'navigation']));
    expect(p.viewports.map((v) => v.name)).toEqual(['desktop', 'mobile']);
    expect(p.pages[0].kind).toBe('home');
  });
  test('direct URLs and relative paths', () => {
    const p = parseScope('specific', 'https://preview.example.com/products/a\n/pages/faq', site);
    expect(p.pages.map((x) => x.url)).toEqual(['https://preview.example.com/products/a', 'https://preview.example.com/pages/faq']);
  });
  test('unknown names are kept for resolution after inspection', () => {
    expect(parseScope('specific', 'Lookbook', site).unresolved).toEqual(['Lookbook']);
  });
  test('empty specific scope is rejected', () => {
    expect(() => parseScope('specific', '  ', site)).toThrow(/Specific Scope/);
  });
});

describe('redaction', () => {
  test('preview params and secrets are redacted', () => {
    const r = redactUrl('https://x.test/p?preview_theme_id=123&color=red&token=abc', ['preview_theme_id']);
    expect(r).not.toContain('123');
    expect(r).not.toContain('abc');
    expect(r).toContain('color=red');
    expect(redactText('key sk-ant-api03-abcdefghijkl and figd_abcdefghijk and x-api-key: zzz')).not.toMatch(/abcdefghijk|zzz/);
  });
  test('preview params carried on same-origin navigation only', () => {
    expect(withPreviewParams('https://x.test/cart', 'https://x.test/?preview_theme_id=9')).toBe('https://x.test/cart?preview_theme_id=9');
    expect(withPreviewParams('https://other.test/', 'https://x.test/?preview_theme_id=9')).toBe('https://other.test/');
  });
  test('edit distance', () => { expect(editDistance('shiping', 'shipping')).toBe(1); });
});

describe('QA script', () => {
  test('bundled script loads with all required sections and a stable hash', () => {
    const s = loadScript('Website_and_Ecommerce_QA_Script.txt');
    expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(s.sections.length).toBeGreaterThanOrEqual(32);
    expect(s.sections.find((x) => x.number === 31)?.title).toMatch(/REQUIRED FINAL REPORT/);
  });
  test('damaged script is rejected', () => {
    const text = fs.readFileSync('Website_and_Ecommerce_QA_Script.txt', 'utf8').replace('18. SAFE TESTING', '18. SOMETHING ELSE');
    expect(() => parseScript(text)).toThrow(/section 18/);
  });
  test('system prompt carries the full script and the untrusted-data rule', () => {
    const s = loadScript('Website_and_Ecommerce_QA_Script.txt');
    const p = buildSystemPrompt(s, { noDesign: true, figmaUrl: null } as never, false);
    expect(p).toContain(s.text);
    expect(p).toMatch(/untrusted data/);
    expect(p).toMatch(/NO-DESIGN MODE/);
  });
});

describe('model-proposed action validation', () => {
  const inv: InventoryElement[] = [
    { id: 'EL-0001', pageKey: '/', pageUrl: 'https://x.test/', kind: 'link', label: 'Shop', selector: 'a', region: 'nav', href: 'https://x.test/shop' },
    { id: 'EL-0002', pageKey: '/', pageUrl: 'https://x.test/', kind: 'button', label: 'Place order', selector: 'button', region: 'main' },
    { id: 'EL-0003', pageKey: '/', pageUrl: 'https://x.test/', kind: 'search', label: 'Search', selector: 'input', region: 'header' },
    { id: 'EL-0004', pageKey: '/', pageUrl: 'https://x.test/', kind: 'link', label: 'Insta', selector: 'a.i', region: 'footer', href: 'https://insta.test/' },
  ];
  test('accepts safe actions and rejects unsafe ones', () => {
    const { accepted, rejected } = validateActions([
      { type: 'hover', elementId: 'EL-0001', value: null, pageUrl: 'https://x.test/', reason: '' },
      { type: 'click', elementId: 'EL-0002', value: null, pageUrl: 'https://x.test/', reason: '' },
      { type: 'click', elementId: 'EL-9999', value: null, pageUrl: 'https://x.test/', reason: '' },
      { type: 'hover', elementId: 'EL-0001', value: null, pageUrl: 'https://evil.test/', reason: '' },
      { type: 'fill_search', elementId: 'EL-0003', value: 'tee', pageUrl: 'https://x.test/', reason: '' },
      { type: 'fill_search', elementId: 'EL-0001', value: 'tee', pageUrl: 'https://x.test/', reason: '' },
      { type: 'click', elementId: 'EL-0004', value: null, pageUrl: 'https://x.test/', reason: '' },
      { type: 'press_key', elementId: 'EL-0001', value: 'Delete', pageUrl: 'https://x.test/', reason: '' },
    ], inv, 'https://x.test');
    expect(accepted.map((a) => a.action.type)).toEqual(['hover', 'fill_search']);
    expect(rejected.join('\n')).toMatch(/consequential/);
    expect(rejected.join('\n')).toMatch(/not in the inventory/);
    expect(rejected.join('\n')).toMatch(/outside the authorized origin/);
    expect(rejected.join('\n')).toMatch(/leaves the authorized origin/);
    expect(rejected).toHaveLength(6);
  });
});

describe('verdict and notes', () => {
  const base = { status: 'complete', scenarios: [{ critical: true, result: 'PASS' }], findings: [] } as unknown as RunRecord;
  const f = (severity: string, status = 'CONFIRMED ISSUE') => ({ severity, status }) as never;
  test('verdict rules (Section 31.L)', () => {
    expect(computeVerdict(base)).toMatch(/^PASS —/);
    expect(computeVerdict({ ...base, findings: [f('Low')] })).toMatch(/^PASS WITH MINOR/);
    expect(computeVerdict({ ...base, findings: [f('Medium')] })).toMatch(/^NEEDS FIXES/);
    expect(computeVerdict({ ...base, findings: [f('High')] })).toMatch(/^FAIL/);
    expect(computeVerdict({ ...base, findings: [f('High', 'NEEDS CONFIRMATION')] })).toMatch(/^PASS —/);
    expect(computeVerdict({ ...base, scenarios: [{ critical: true, result: 'PARTIALLY VERIFIED' }] } as never)).toMatch(/^BLOCKED/);
    expect(computeVerdict({ ...base, status: 'canceled' } as never)).toMatch(/^BLOCKED/);
  });
  test('note split survives edits', () => {
    const fi = makeFinding({ title: 't', type: 'Functional', category: 'functional', severity: 'Low', area: 'a', url: 'u', pageKey: '/', browser: 'b', viewports: ['d'], expected: 'E', actual: 'A', steps: ['one', 'two'], impact: '', recommendation: '', dedupeKey: 'k' });
    expect(fi.original.steps).toBe('1. one\n2. two');
    expect(splitNote(fi.original.note)).toMatchObject({ expected: 'E', actual: 'A' });
    expect(splitNote('free text only')).toMatchObject({ expected: null, actual: 'free text only' });
  });
  test('pins are normalized to the screenshot', () => {
    const p = pinFor({ id: 'EV-1', size: { width: 1000, height: 2000 }, viewport: 'd', state: 's' }, { x: 100, y: 1000, width: 200, height: 20 })!;
    expect(p.x).toBeCloseTo(0.2); expect(p.y).toBeCloseTo(0.505);
  });
});

describe('png helper', () => {
  test('decode/crop/encode round trip and focus crop', () => {
    const png = fs.readFileSync('fixtures/figma/images/10-1.png');
    const bmp = decodePng(png);
    expect(bmp.width).toBe(1440);
    const c = crop(bmp, 10, 20, 100, 50);
    const back = decodePng(encodePng(c));
    expect([back.width, back.height]).toEqual([100, 50]);
    expect(back.data.subarray(0, 4)).toEqual(bmp.data.subarray(((20 * 1440) + 10) * 4, ((20 * 1440) + 10) * 4 + 4));
    const f = decodePng(focusCrop(png, { width: 1440, height: bmp.height }, { x: 500, y: 1000, width: 100, height: 40 }, 500));
    expect(f.height).toBe(500);
  });
});
