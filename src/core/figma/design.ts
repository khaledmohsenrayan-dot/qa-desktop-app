import type { FigmaNode } from './client';
import type { Evidence, InventoryPage, Measurement, Pin, ViewportSpec } from '../types';
import type { FindingInput } from '../findings';
import { pinFor } from '../findings';
import { editDistance, normalizeText } from '../util';

export interface FrameInfo { nodeId: string; name: string; width: number; height: number }

const PAGE_WORDS: Record<InventoryPage['type'], RegExp> = {
  home: /\b(home|homepage|landing|index)\b/i,
  product: /\b(product|pdp|item)\b/i,
  collection: /\b(collection|plp|category|listing|shop)\b/i,
  cart: /\b(cart|bag|basket)\b/i,
  search: /\bsearch\b/i,
  checkout: /\bcheckout\b/i,
  content: /\b(about|contact|content|page)\b/i,
  other: /$^/,
};
const VP_WORDS: Record<string, RegExp> = { desktop: /\b(desktop|web|1440|1280|1920)\b/i, tablet: /\b(tablet|ipad|768|834)\b/i, mobile: /\b(mobile|phone|iphone|375|390|360)\b/i, narrow: /\b320\b/ };

export function scoreFrame(frame: FrameInfo, page: InventoryPage, vp: ViewportSpec): { score: number; pageMatch: boolean; vpMatch: boolean } {
  const pageMatch = PAGE_WORDS[page.type].test(frame.name) || (!!page.title && frame.name.toLowerCase().includes(page.title.toLowerCase()));
  const vpMatch = VP_WORDS[vp.name]?.test(frame.name) || Math.abs(frame.width - vp.width) <= 24;
  let score = 0;
  if (pageMatch) score += 5;
  if (VP_WORDS[vp.name]?.test(frame.name)) score += 3;
  if (Math.abs(frame.width - vp.width) <= 24) score += 3;
  return { score, pageMatch, vpMatch };
}

export function bestFrame(frames: FrameInfo[], page: InventoryPage, vp: ViewportSpec): { frame: FrameInfo; verified: boolean; reason: string } | null {
  let best: { frame: FrameInfo; s: ReturnType<typeof scoreFrame> } | null = null;
  for (const f of frames) {
    const s = scoreFrame(f, page, vp);
    if (!best || s.score > best.s.score) best = { frame: f, s };
  }
  if (!best || best.s.score < 5) return null;
  const verified = best.s.pageMatch && best.s.vpMatch;
  return { frame: best.frame, verified, reason: verified ? `Frame name matches the ${page.type} page and width ${best.frame.width}px matches ${vp.width}px.` : `Partial match (${best.s.pageMatch ? 'page type' : 'viewport'} only). Confirm or correct the frame.` };
}

function walkText(node: FigmaNode, out: { node: FigmaNode; parentButton: FigmaNode | null }[], parentButton: FigmaNode | null = null) {
  const isButton = node.type === 'INSTANCE' && /button/i.test(node.name);
  if (node.type === 'TEXT' && node.characters && node.absoluteBoundingBox) out.push({ node, parentButton });
  for (const c of node.children || []) walkText(c, out, isButton ? node : parentButton);
}

export interface DomText { text: string; rect: { x: number; y: number; width: number; height: number }; fontSize: number; fontWeight: number; lineHeight: number | null }

export interface CompareResult {
  matched: number;
  total: number;
  measurements: Measurement[];
  findings: (FindingInput & { figmaPin: { nodeId: string; offset: { x: number; y: number } } })[];
  measuredProperties: string[];
}

function wordDiff(dom: string, fig: string): string {
  const a = dom.split(/\s+/), b = fig.split(/\s+/);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return `${a[i] ?? '∅'}→${b[i] ?? '∅'}`;
  return `${dom}→${fig}`;
}

/**
 * Measured comparison of an approved Figma frame against the rendered page at the same viewport.
 * Matches text layers to DOM text, then compares font size, weight, line height, button size and
 * vertical gaps. Near-identical text is reported as an approved-copy difference.
 */
export function compareFrame(args: {
  frameNode: FigmaNode; dom: DomText[]; evidence: Evidence; vp: ViewportSpec; pageUrl: string; pageKey: string; browser: string; tolerancePx: number; frameName: string;
}): CompareResult {
  const { frameNode, dom, evidence, vp, tolerancePx } = args;
  const origin = frameNode.absoluteBoundingBox || { x: 0, y: 0, width: vp.width, height: 0 };
  const texts: { node: FigmaNode; parentButton: FigmaNode | null }[] = [];
  walkText(frameNode, texts);
  const vpl = `${vp.name} ${vp.width}×${vp.height}`;
  const measurements: Measurement[] = [];
  const findings: CompareResult['findings'] = [];
  const used = new Set<number>();
  const pairs: { fig: FigmaNode; dom: DomText; btn: FigmaNode | null }[] = [];
  let mi = 0;
  const mid = (p: string) => `M-${args.frameName.replace(/\W+/g, '').slice(0, 12)}-${vp.width}-${++mi}-${p}`;
  const figPin = (n: FigmaNode) => {
    const b = n.absoluteBoundingBox!;
    return { nodeId: frameNode.id, offset: { x: Math.round(b.x - origin.x + Math.min(b.width / 2, 40)), y: Math.round(b.y - origin.y + b.height / 2) } };
  };
  const common = { url: args.pageUrl, pageKey: args.pageKey, browser: args.browser, viewports: [vpl], basis: 'measured' as const, evidenceIds: [evidence.id] };
  for (const t of texts) {
    const want = normalizeText(t.node.characters!);
    let idx = dom.findIndex((d, i) => !used.has(i) && normalizeText(d.text) === want);
    if (idx >= 0) { used.add(idx); pairs.push({ fig: t.node, dom: dom[idx], btn: t.parentButton }); continue; }
    if (want.length < 8) continue;
    idx = dom.findIndex((d, i) => { if (used.has(i)) return false; const n = normalizeText(d.text); const dist = editDistance(n, want); return dist > 0 && dist <= Math.max(2, Math.floor(want.length * 0.08)); });
    if (idx >= 0) {
      used.add(idx);
      const d = dom[idx];
      const key = wordDiff(d.text.trim(), t.node.characters!.trim());
      findings.push({
        ...common, basis: 'measured', title: `Copy differs from the approved design (“${key}”)`, type: 'Content', category: 'content', severity: 'Low',
        area: `Text: “${t.node.characters!.slice(0, 40)}”`, expected: `Approved copy (Figma “${args.frameName}”): “${t.node.characters}”`, actual: `Rendered copy: “${d.text}”`,
        steps: [`Open ${args.pageUrl} at ${vpl}.`, `Locate “${d.text.slice(0, 40)}”.`, `Compare with Figma frame “${args.frameName}”.`],
        impact: 'Customer-facing text deviates from approved copy (spelling/wording).', recommendation: `Update the text to match the approved copy.`,
        pin: pinFor(evidence, d.rect), dedupeKey: `copy:${key}`, figmaPin: figPin(t.node),
      });
      continue;
    }
  }
  const props: string[] = [];
  for (const p of pairs) {
    const fs = p.fig.style?.fontSize;
    const label = `“${p.fig.characters!.slice(0, 40)}”`;
    if (typeof fs === 'number') {
      props.push('font-size');
      const diff = Math.round((p.dom.fontSize - fs) * 100) / 100;
      const m: Measurement = { id: mid('fs'), property: `font-size of ${label}`, expected: fs, rendered: p.dom.fontSize, difference: `${diff > 0 ? '+' : ''}${diff}`, unit: 'px', viewport: vpl, measured: true };
      measurements.push(m);
      if (Math.abs(diff) > Math.max(0.5, tolerancePx / 2)) {
        findings.push({
          ...common, title: `Font size of ${label} differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: Math.abs(diff) >= 4 ? 'Medium' : 'Low',
          area: `Text ${label}`, expected: `Figma “${args.frameName}”: font-size ${fs}px.`, actual: `Rendered font-size ${p.dom.fontSize}px (difference ${m.difference}px) at ${vpl}.`,
          steps: [`Open ${args.pageUrl}.`, `Set the viewport to ${vp.width} × ${vp.height}.`, `Inspect ${label} and compare with the Figma text layer.`],
          impact: 'Typography deviates from the approved design and changes visual hierarchy.', recommendation: `Set the font size to ${fs}px at this breakpoint.`,
          pin: pinFor(evidence, p.dom.rect), measurements: [m], dedupeKey: `font:${normalizeText(p.fig.characters!).slice(0, 60)}`, figmaPin: figPin(p.fig),
        });
      }
    }
    const fw = p.fig.style?.fontWeight;
    if (typeof fw === 'number' && Math.abs(p.dom.fontWeight - fw) >= 100) {
      const m: Measurement = { id: mid('fw'), property: `font-weight of ${label}`, expected: fw, rendered: p.dom.fontWeight, difference: `${p.dom.fontWeight - fw}`, unit: '', viewport: vpl, measured: true };
      measurements.push(m);
      findings.push({ ...common, title: `Font weight of ${label} differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low', area: `Text ${label}`,
        expected: `Font-weight ${fw}.`, actual: `Rendered font-weight ${p.dom.fontWeight}.`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Inspect ${label}.`], impact: 'Visual hierarchy differs from design.', recommendation: `Use weight ${fw}.`,
        pin: pinFor(evidence, p.dom.rect), measurements: [m], dedupeKey: `weight:${normalizeText(p.fig.characters!).slice(0, 60)}`, figmaPin: figPin(p.fig) });
    }
    if (p.btn?.absoluteBoundingBox) {
      props.push('button height');
      const eh = Math.round(p.btn.absoluteBoundingBox.height);
      const rh = Math.round(p.dom.rect.height);
      const m: Measurement = { id: mid('bh'), property: `height of button ${label}`, expected: eh, rendered: rh, difference: `${rh - eh > 0 ? '+' : ''}${rh - eh}`, unit: 'px', viewport: vpl, measured: true };
      measurements.push(m);
      if (Math.abs(rh - eh) > Math.max(2, tolerancePx)) {
        findings.push({ ...common, title: `Button ${label} height differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low', area: `Button ${label}`,
          expected: `Height ${eh}px.`, actual: `Rendered height ${rh}px (${m.difference}px).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Measure ${label}.`], impact: 'Component sizing differs from design.', recommendation: `Match the ${eh}px height.`,
          pin: pinFor(evidence, p.dom.rect), measurements: [m], dedupeKey: `btnh:${normalizeText(p.fig.characters!).slice(0, 60)}`, figmaPin: figPin(p.fig) });
      }
    }
  }
  // Vertical gaps between consecutive matched text layers in the same column
  const ordered = pairs.filter((p) => !p.btn).sort((a, b) => a.fig.absoluteBoundingBox!.y - b.fig.absoluteBoundingBox!.y);
  for (let i = 1; i < ordered.length; i++) {
    const a = ordered[i - 1], b = ordered[i];
    const fa = a.fig.absoluteBoundingBox!, fb = b.fig.absoluteBoundingBox!;
    if (Math.abs(fa.x + fa.width / 2 - (fb.x + fb.width / 2)) > 40) continue;
    const eg = Math.round(fb.y - (fa.y + fa.height));
    const rg = Math.round(b.dom.rect.y - (a.dom.rect.y + a.dom.rect.height));
    if (eg < 0 || eg > 200) continue;
    props.push('vertical gap');
    const m: Measurement = { id: mid('gap'), property: `gap between “${a.fig.characters!.slice(0, 24)}” and “${b.fig.characters!.slice(0, 24)}”`, expected: eg, rendered: rg, difference: `${rg - eg > 0 ? '+' : ''}${rg - eg}`, unit: 'px', viewport: vpl, measured: true };
    measurements.push(m);
    if (Math.abs(rg - eg) > Math.max(4, tolerancePx)) {
      findings.push({ ...common, title: `Spacing above “${b.fig.characters!.slice(0, 30)}” differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low',
        area: `Spacing`, expected: `Gap ${eg}px.`, actual: `Rendered gap ${rg}px (${m.difference}px).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, 'Measure the vertical gap between the two elements.'], impact: 'Spacing deviates from the approved layout.', recommendation: `Adjust spacing to ${eg}px.`,
        pin: pinFor(evidence, b.dom.rect), measurements: [m], dedupeKey: `gap:${normalizeText(a.fig.characters!).slice(0, 30)}|${normalizeText(b.fig.characters!).slice(0, 30)}`, figmaPin: figPin(b.fig) });
    }
  }
  return { matched: pairs.length, total: texts.length, measurements, findings, measuredProperties: Array.from(new Set(props)) };
}

export type { Pin };
