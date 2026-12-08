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

export interface DomText { text: string; rect: { x: number; y: number; width: number; height: number }; fontSize: number; fontWeight: number; lineHeight: number | null; color?: string; background?: string | null; radius?: number | null }
export interface DomImage { rect: { x: number; y: number; width: number; height: number }; radius: number; src: string; alt: string | null }

type RGB = { r: number; g: number; b: number };
function cssToRgb(c: string | null | undefined): RGB | null {
  const m = c?.match(/rgba?\(([^)]+)\)/); if (!m) return null;
  const p = m[1].split(',').map((x) => parseFloat(x));
  if (p.length > 3 && p[3] === 0) return null;
  return { r: p[0], g: p[1], b: p[2] };
}
function figmaFill(n: FigmaNode | null | undefined): RGB | null {
  const f = (n as { fills?: { type: string; visible?: boolean; color?: { r: number; g: number; b: number; a?: number }; opacity?: number }[] } | null)?.fills?.find((x) => x.type === 'SOLID' && x.visible !== false && x.color);
  if (!f || !f.color || (f.opacity ?? 1) * (f.color.a ?? 1) < 0.05) return null;
  return { r: Math.round(f.color.r * 255), g: Math.round(f.color.g * 255), b: Math.round(f.color.b * 255) };
}
const hex = (c: RGB) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
const colorDist = (a: RGB, b: RGB) => Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2);
/** Visible colour difference threshold (RGB distance). Anti-aliasing/rounding stays well below it. */
const COLOR_TOLERANCE = 12;
function walkImages(n: FigmaNode, out: FigmaNode[] = []): FigmaNode[] {
  const fills = (n as { fills?: { type: string }[] }).fills;
  if (fills?.some((f) => f.type === 'IMAGE') && n.absoluteBoundingBox) out.push(n);
  for (const c of n.children || []) walkImages(c, out);
  return out;
}

/** Normalized text of every text layer in a frame (used to find layers distinctive to one frame). */
export function frameTextKeys(n: FigmaNode, out: string[] = []): string[] {
  if (n.type === 'TEXT' && n.characters) out.push(normalizeText(n.characters));
  for (const c of n.children || []) frameTextKeys(c, out);
  return out;
}

export interface CompareResult {
  /** Normalized text of matched layers (for distinctive-layer verification). */
  matchedKeys: string[];
  matched: number;
  total: number;
  measurements: Measurement[];
  findings: (FindingInput & { figmaPin: { nodeId: string; offset: { x: number; y: number } } })[];
  measuredProperties: string[];
  /** Matched text positions (site page y, Figma frame y) used to align slices of long pages. */
  anchors: { siteY: number; figY: number }[];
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
  frameNode: FigmaNode; dom: DomText[]; images?: DomImage[]; evidence: Evidence; vp: ViewportSpec; pageUrl: string; pageKey: string; browser: string; tolerancePx: number; frameName: string;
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
  // Colours, button styling and horizontal position of matched layers
  for (const p of pairs) {
    const label = `“${p.fig.characters!.slice(0, 40)}”`;
    const key = normalizeText(p.fig.characters!).slice(0, 60);
    const fc = figmaFill(p.fig), dc = cssToRgb(p.dom.color);
    if (fc && dc) {
      props.push('text colour');
      const d = colorDist(fc, dc);
      const m: Measurement = { id: mid('tc'), property: `text colour of ${label}`, expected: hex(fc), rendered: hex(dc), difference: `ΔRGB ${d.toFixed(1)}`, unit: '', viewport: vpl, measured: true };
      measurements.push(m);
      if (d > COLOR_TOLERANCE) findings.push({ ...common, title: `Text colour of ${label} differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low', area: `Text ${label}`,
        expected: `Figma “${args.frameName}”: text colour ${hex(fc)}.`, actual: `Rendered text colour ${hex(dc)} (RGB distance ${d.toFixed(1)}).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Inspect the colour of ${label}.`],
        impact: 'Colour deviates from the approved design.', recommendation: `Use ${hex(fc)}.`, pin: pinFor(evidence, p.dom.rect), measurements: [m], dedupeKey: `tcolor:${key}:${hex(fc)}>${hex(dc)}`, figmaPin: figPin(p.fig) });
    }
    if (p.btn) {
      const fb = figmaFill(p.btn), db = cssToRgb(p.dom.background);
      if (fb && db) {
        props.push('button background colour');
        const d = colorDist(fb, db);
        const m: Measurement = { id: mid('bg'), property: `background colour of button ${label}`, expected: hex(fb), rendered: hex(db), difference: `ΔRGB ${d.toFixed(1)}`, unit: '', viewport: vpl, measured: true };
        measurements.push(m);
        if (d > COLOR_TOLERANCE) findings.push({ ...common, title: `Button ${label} background colour differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: d > 60 ? 'Medium' : 'Low', area: `Button ${label}`,
          expected: `Figma “${args.frameName}”: background ${hex(fb)}.`, actual: `Rendered background ${hex(db)} (RGB distance ${d.toFixed(1)}).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Inspect the background colour of button ${label}.`],
          impact: 'A primary control does not match the approved brand colour.', recommendation: `Use ${hex(fb)} for the button background.`, pin: pinFor(evidence, p.dom.rect), measurements: [m], dedupeKey: `btnbg:${key}:${hex(fb)}>${hex(db)}`, figmaPin: figPin(p.fig) });
      }
      const fr = (p.btn as { cornerRadius?: number }).cornerRadius;
      if (typeof fr === 'number' && typeof p.dom.radius === 'number') {
        props.push('corner radius');
        const diff = Math.round((p.dom.radius - fr) * 10) / 10;
        const m: Measurement = { id: mid('br'), property: `corner radius of button ${label}`, expected: fr, rendered: p.dom.radius, difference: `${diff > 0 ? '+' : ''}${diff}`, unit: 'px', viewport: vpl, measured: true };
        measurements.push(m);
        if (Math.abs(diff) > 1) findings.push({ ...common, title: `Button ${label} corner radius differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low', area: `Button ${label}`,
          expected: `Corner radius ${fr}px.`, actual: `Rendered corner radius ${p.dom.radius}px (${m.difference}px).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Inspect button ${label}.`], impact: 'Component styling differs from design.', recommendation: `Use a ${fr}px radius.`,
          pin: pinFor(evidence, p.dom.rect), measurements: [m], dedupeKey: `btnr:${key}`, figmaPin: figPin(p.fig) });
      }
    }
    // Horizontal position (padding/alignment). Report only when both the left edge and the centre moved,
    // so a width change caused by a font difference is not double-counted.
    const fb2 = p.fig.absoluteBoundingBox!;
    const fl = fb2.x - origin.x, fcx = fl + fb2.width / 2, dl = p.dom.rect.x, dcx = dl + p.dom.rect.width / 2;
    props.push('horizontal position');
    const dLeft = Math.round(dl - fl), dCenter = Math.round(dcx - fcx);
    const tol = Math.max(4, tolerancePx);
    // Very short labels ("M", "S") are ambiguous anchors: skip position checks for them.
    if (p.fig.characters!.trim().length >= 4 && Math.abs(dLeft) > tol && Math.abs(dCenter) > tol && !findings.some((f) => f.dedupeKey === `font:${key}`)) {
      const m: Measurement = { id: mid('x'), property: `left edge of ${label}`, expected: Math.round(fl), rendered: Math.round(dl), difference: `${dLeft > 0 ? '+' : ''}${dLeft}`, unit: 'px', viewport: vpl, measured: true };
      measurements.push(m);
      findings.push({ ...common, title: `Horizontal position of ${label} differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low', area: `Layout around ${label}`,
        expected: `Left edge at ${Math.round(fl)}px from the frame edge.`, actual: `Rendered at ${Math.round(dl)}px (${m.difference}px); centre moved ${dCenter}px.`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Measure the position of ${label}.`],
        impact: 'Alignment or padding differs from the approved layout.', recommendation: 'Match the approved padding/alignment.', pin: pinFor(evidence, p.dom.rect), measurements: [m], dedupeKey: `xpos:${key}`, figmaPin: figPin(p.fig) });
    }
  }
  // Images: match Figma image layers to rendered images by nearest centre, then compare size, shape and corners.
  const figImages = walkImages(frameNode);
  const usedImg = new Set<number>();
  for (const fi of figImages) {
    const b = fi.absoluteBoundingBox!;
    const fx = b.x - origin.x + b.width / 2, fy = b.y - origin.y + b.height / 2;
    let best = -1, bestD = Infinity;
    (args.images || []).forEach((im, i) => { if (usedImg.has(i)) return; const d = Math.hypot(im.rect.x + im.rect.width / 2 - fx, im.rect.y + im.rect.height / 2 - fy); if (d < bestD) { bestD = d; best = i; } });
    if (best < 0 || bestD > Math.max(80, vp.width * 0.15)) continue;
    usedImg.add(best);
    const im = args.images![best];
    props.push('image size and shape');
    const name = `image “${(im.alt || fi.name).slice(0, 30)}”`;
    const ear = b.width / b.height, rar = im.rect.width / im.rect.height;
    const dw = Math.round(im.rect.width - b.width), dh = Math.round(im.rect.height - b.height);
    const mSize: Measurement = { id: mid('img'), property: `size of ${name}`, expected: `${Math.round(b.width)}×${Math.round(b.height)}`, rendered: `${Math.round(im.rect.width)}×${Math.round(im.rect.height)}`, difference: `${dw >= 0 ? '+' : ''}${dw} × ${dh >= 0 ? '+' : ''}${dh}`, unit: 'px', viewport: vpl, measured: true };
    measurements.push(mSize);
    if (Math.abs(ear - rar) > 0.03) {
      findings.push({ ...common, title: `Proportions of ${name} differ from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Medium', area: name,
        expected: `Aspect ratio ${ear.toFixed(2)} (${mSize.expected}px).`, actual: `Rendered aspect ratio ${rar.toFixed(2)} (${mSize.rendered}px).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Measure ${name}.`], impact: 'Imagery is cropped or stretched compared with the design.', recommendation: 'Match the approved image proportions.',
        pin: pinFor(evidence, im.rect), measurements: [mSize], dedupeKey: `imgratio:${ear.toFixed(2)}>${rar.toFixed(2)}`, figmaPin: { nodeId: frameNode.id, offset: { x: Math.round(fx), y: Math.round(fy) } } });
    } else if (Math.abs(dw) > Math.max(8, b.width * 0.05) || Math.abs(dh) > Math.max(8, b.height * 0.05)) {
      findings.push({ ...common, title: `Size of ${name} differs from Figma`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low', area: name,
        expected: `${mSize.expected}px.`, actual: `${mSize.rendered}px (${mSize.difference}px).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Measure ${name}.`], impact: 'Image sizing differs from the approved layout.', recommendation: 'Match the approved size.',
        pin: pinFor(evidence, im.rect), measurements: [mSize], dedupeKey: `imgsize:${mSize.expected}>${mSize.rendered}`, figmaPin: { nodeId: frameNode.id, offset: { x: Math.round(fx), y: Math.round(fy) } } });
    }
    const fr = (fi as { cornerRadius?: number }).cornerRadius;
    if (typeof fr === 'number') {
      props.push('image corner radius');
      const diff = Math.round((im.radius - fr) * 10) / 10;
      const m: Measurement = { id: mid('ir'), property: `corner radius of ${name}`, expected: fr, rendered: im.radius, difference: `${diff > 0 ? '+' : ''}${diff}`, unit: 'px', viewport: vpl, measured: true };
      measurements.push(m);
      if (Math.abs(diff) > 1) findings.push({ ...common, title: `Image corner radius differs from Figma (${fr}px → ${im.radius}px)`, type: 'Design/Figma Mismatch', category: 'design', severity: 'Low', area: name,
        expected: `Corner radius ${fr}px.`, actual: `Rendered corner radius ${im.radius}px (${m.difference}px).`, steps: [`Open ${args.pageUrl} at ${vpl}.`, `Inspect ${name}.`], impact: 'Image styling differs from the approved design.', recommendation: `Use a ${fr}px radius.`,
        pin: pinFor(evidence, im.rect), measurements: [m], dedupeKey: `imgradius:${fr}>${im.radius}`, figmaPin: { nodeId: frameNode.id, offset: { x: Math.round(fx), y: Math.round(fy) } } });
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
  return { matchedKeys: pairs.map((p) => normalizeText(p.fig.characters!)), matched: pairs.length, total: texts.length, measurements, findings, measuredProperties: Array.from(new Set(props)), anchors: pairs.map((p) => ({ siteY: p.dom.rect.y, figY: p.fig.absoluteBoundingBox!.y - origin.y })).sort((a, b) => a.siteY - b.siteY) };
}

export type { Pin };
