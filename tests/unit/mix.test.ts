import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planSlices, MAX_SLICES } from '../../src/core/runner';
import { rejectAgentAction, type AgentElement } from '../../src/core/ai/agent';
import { compareFrame, frameTextKeys } from '../../src/core/figma/design';
import { RunStore } from '../../src/core/runStore';
import { makeFinding } from '../../src/core/findings';
import type { AgentStep } from '../../src/core/ai/claude';

const file = JSON.parse(fs.readFileSync('fixtures/figma/file.json', 'utf8'));
const home = file.document.children[0].children[0];

describe('long-page slices for Claude review', () => {
  test('slices cover the page, align with anchors and respect the cap', () => {
    const vp = { name: 'desktop' as const, width: 1440, height: 900 };
    const r = planSlices(3000, 3200, vp, [{ siteY: 100, figY: 100 }, { siteY: 1500, figY: 1620 }, { siteY: 2800, figY: 2950 }]);
    expect(r.total).toBe(3);
    expect(r.take.map((x) => [x.siteY, x.figY])).toEqual([[0, 0], [1350, 1470], [2700, 2850]]);
    expect(planSlices(20000, null, vp, []).take).toHaveLength(MAX_SLICES);
    expect(planSlices(20000, 1000, vp, []).take[2].figY).toBeNull(); // design has no content that far down
  });
});

describe('agent action safety (Section 18)', () => {
  const el = (o: Partial<AgentElement>): AgentElement => ({ id: 'E1', tag: 'button', role: null, type: null, name: null, autocomplete: null, label: '', state: null, disabled: false, href: null, selector: 'x', region: 'main', ...o });
  const step = (type: AgentStep['action']['type'], elementId: string | null, value: string | null = null): AgentStep => ({ thought: '', action: { type, elementId, value }, status: 'continue', report: { summary: '', variant: null, quantity: null } });
  const origin = 'https://shop.test';
  test('allows normal shopper actions', () => {
    const els = [el({ id: 'E1', label: 'Put it in my basket' }), el({ id: 'E2', tag: 'input', label: 'How many', type: 'text' }), el({ id: 'E3', tag: 'select', label: 'Sort by' }), el({ id: 'E4', tag: 'a', label: 'Cart', href: 'https://shop.test/cart' })];
    expect(rejectAgentAction(step('click', 'E1'), els, origin)).toBeNull();
    expect(rejectAgentAction(step('fill', 'E2', '2'), els, origin)).toBeNull();
    expect(rejectAgentAction(step('select_option', 'E3', 'price-desc'), els, origin)).toBeNull();
    expect(rejectAgentAction(step('click', 'E4'), els, origin)).toBeNull();
  });
  test('blocks purchases, personal data, off-site links and unknown elements', () => {
    const els = [el({ id: 'E1', label: 'Place order' }), el({ id: 'E2', tag: 'input', type: 'email', label: 'Email' }), el({ id: 'E3', tag: 'a', label: 'Instagram', href: 'https://insta.test/' }),
      el({ id: 'E4', tag: 'a', label: 'Continue', href: 'https://shop.test/checkout' }), el({ id: 'E5', tag: 'input', label: 'Full name', name: 'name' }), el({ id: 'E6', label: 'Subscribe' })];
    expect(rejectAgentAction(step('click', 'E1'), els, origin)).toMatch(/consequential/);
    expect(rejectAgentAction(step('fill', 'E2', 'a@b.c'), els, origin)).toMatch(/personal-data/);
    expect(rejectAgentAction(step('click', 'E3'), els, origin)).toMatch(/leaves the authorized origin/);
    expect(rejectAgentAction(step('click', 'E4'), els, origin)).toMatch(/checkout/);
    expect(rejectAgentAction(step('fill', 'E5', 'Jo'), els, origin)).toMatch(/personal-data/);
    expect(rejectAgentAction(step('click', 'E6'), els, origin)).toMatch(/consequential/);
    expect(rejectAgentAction(step('click', 'E99'), els, origin)).toMatch(/not on the page/);
    expect(rejectAgentAction(step('press_key', 'E1', 'Delete'), els, origin)).toMatch(/key not allowed/);
  });
});

describe('robot design measurements: colour, corners, images', () => {
  test('detects button colour, image radius and image proportions; ignores matching values', () => {
    const dom: any[] = []; const imgs: any[] = [];
    const walk = (n: any) => {
      if (n.type === 'TEXT') {
        const c = n.fills[0].color;
        dom.push({ text: n.characters, rect: { ...n.absoluteBoundingBox }, fontSize: n.style.fontSize, fontWeight: n.style.fontWeight, lineHeight: n.style.lineHeightPx, color: `rgb(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)})`, background: null, radius: null });
      }
      if (n.type === 'RECTANGLE') imgs.push({ rect: { ...n.absoluteBoundingBox }, radius: n.cornerRadius, src: 'x', alt: n.name });
      (n.children || []).forEach(walk);
    };
    walk(home);
    // the CTA button: identical text, different background
    const btn = home.children.find((c: any) => c.type === 'INSTANCE' && /Shop the collection/.test(c.name));
    const d = dom.find((t) => t.text === 'Shop the collection');
    d.background = 'rgb(51, 88, 201)'; d.radius = btn.cornerRadius;
    imgs[0].radius = 8; imgs[1].rect = { ...imgs[1].rect, height: imgs[1].rect.height * 0.6 };
    const ev = { id: 'EV-1', size: { width: 1440, height: 1300 }, viewport: 'desktop', state: 'Default' } as never;
    const r = compareFrame({ frameNode: home, dom, images: imgs, evidence: ev, vp: { name: 'desktop', width: 1440, height: 900 }, pageUrl: 'u', pageKey: '/', browser: 'b', tolerancePx: 1, frameName: 'Home — Desktop' });
    const titles = r.findings.map((f) => f.title);
    expect(titles).toContain('Button “Shop the collection” background colour differs from Figma');
    expect(titles).toContain('Image corner radius differs from Figma (12px → 8px)');
    expect(titles.some((t) => /Proportions of image/.test(t))).toBe(true);
    expect(titles.filter((t) => /Text colour|Horizontal position|Font size/.test(t))).toEqual([]);
    expect(r.measuredProperties).toEqual(expect.arrayContaining(['text colour', 'button background colour', 'corner radius', 'image size and shape', 'horizontal position']));
    expect(frameTextKeys(home)).toContain('everyday essentials');
  });
});

describe('reviewer-approved merge', () => {
  test('merges evidence, viewports and references; removes the duplicate', () => {
    const store = new RunStore(fs.mkdtempSync(path.join(os.tmpdir(), 'qa-merge-')));
    store.create({ siteUrl: 'https://x.test', figmaUrl: null, noDesign: true, scopeMode: 'specific', scopeText: 'Homepage', extraUrls: [], market: '', fixturesNote: '', promoCode: '', loginRequired: false, maxPages: 5, includeWebkit: false },
      { file: 's.txt', text: 't', sha256: 'h', sections: [] }, false, []);
    const base = { type: 'Functional' as const, category: 'functional' as const, severity: 'Medium' as const, area: 'a', url: 'u', pageKey: '/', browser: 'b', expected: 'e', actual: 'a', steps: ['s'], impact: 'i', recommendation: 'r' };
    const a = store.addFinding(makeFinding({ ...base, title: 'A', viewports: ['desktop'], evidenceIds: ['EV-1'], dedupeKey: 'a' }));
    const b = store.addFinding(makeFinding({ ...base, title: 'B', viewports: ['mobile'], evidenceIds: ['EV-2'], dedupeKey: 'b', scenarioIds: ['SC-002'] }));
    store.rec.scenarios.push({ id: 'SC-002', findingIds: [b.id] } as never);
    store.rec.mergeSuggestions = [{ keep: a.id, merge: [b.id], reason: 'same' }];
    store.mergeFindings(a.id, [b.id], 'same cause');
    expect(store.rec.findings.map((f) => f.id)).toEqual([a.id]);
    expect(store.rec.findings[0].viewports).toEqual(['desktop', 'mobile']);
    expect(store.rec.findings[0].evidenceIds).toEqual(['EV-1', 'EV-2']);
    expect(store.rec.scenarios[0].findingIds).toEqual([a.id]);
    expect(store.rec.merges![0]).toMatchObject({ from: b.id, into: a.id });
    expect(store.rec.mergeSuggestions).toEqual([]);
    store.clear();
  });
});
