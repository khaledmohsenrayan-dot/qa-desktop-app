// Generates the Figma fixture (fixtures/figma/file.json + frame PNGs) from the
// storefront's approved-design variant (?design=1). Run: node scripts/render-design-fixtures.mjs
// The output imitates the Figma REST API "GET /v1/files/:key" document shape closely enough
// to exercise the real FigmaClient, frame matching and measured comparison code.
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStorefront } from '../fixtures/storefront/server.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'fixtures', 'figma');
const FRAMES = [
  { id: '10:1', name: 'Home — Desktop', path: '/', width: 1440, height: 900 },
  { id: '10:2', name: 'Home — Mobile', path: '/', width: 375, height: 812 },
  { id: '10:3', name: 'Product detail — Desktop', path: '/products/classic-tee', width: 1440, height: 900 },
  { id: '10:4', name: 'Cart — Desktop', path: '/cart', width: 1440, height: 900 },
];

const server = await startStorefront({ design: true });
const browser = await chromium.launch();
await fs.mkdir(path.join(outDir, 'images'), { recursive: true });
const children = [];
let canvasX = 0;
for (const f of FRAMES) {
  const ctx = await browser.newContext({ viewport: { width: f.width, height: f.height } });
  const page = await ctx.newPage();
  await page.goto(server.url + f.path, { waitUntil: 'load' });
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.screenshot({ path: path.join(outDir, 'images', f.id.replace(':', '-') + '.png'), fullPage: true });
  const nodes = await page.evaluate(() => {
    const out = [];
    const leafs = document.querySelectorAll('h1,h2,h3,p,a,button,label,legend,span,td,th,li>a,div.promo,div.panel');
    for (const el of leafs) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').replace(/\s+/g, ' ').trim();
      if (!own) continue;
      out.push({
        kind: el.matches('a.btn,button') ? 'button' : 'text',
        characters: own,
        x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height,
        fontSize: parseFloat(cs.fontSize), fontWeight: parseInt(cs.fontWeight, 10) || 400,
        lineHeightPx: cs.lineHeight === 'normal' ? null : parseFloat(cs.lineHeight),
        color: cs.color, background: cs.backgroundColor, radius: parseFloat(cs.borderTopLeftRadius) || 0,
      });
    }
    const images = Array.from(document.querySelectorAll('img')).map((img) => { const r = img.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, radius: parseFloat(getComputedStyle(img).borderTopLeftRadius) || 0, name: img.getAttribute('alt') || 'image' }; }).filter((i) => i.width && i.height);
    return { out, images };
  });
  let n = 1;
  const rgba = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); const p = m ? m[1].split(',').map((x) => parseFloat(x)) : [0, 0, 0, 1]; return { r: p[0] / 255, g: p[1] / 255, b: p[2] / 255, a: p[3] ?? 1 }; };
  const imageNodes = nodes.images.map((im, i) => ({ id: `${f.id.split(':')[0]}${f.id.split(':')[1]}:9${i + 1}`, name: `Image / ${im.name}`, type: 'RECTANGLE', cornerRadius: im.radius, fills: [{ type: 'IMAGE', scaleMode: 'FILL', imageRef: `fixture-${i}` }], absoluteBoundingBox: { x: canvasX + im.x, y: im.y, width: im.width, height: im.height } }));
  const frameChildren = nodes.out.map((nd) => {
    const id = `${f.id.split(':')[0]}${f.id.split(':')[1]}:${n++}`;
    const text = {
      id, name: nd.characters.slice(0, 40), type: 'TEXT', characters: nd.characters,
      absoluteBoundingBox: { x: canvasX + nd.x, y: nd.y, width: nd.width, height: nd.height },
      style: { fontFamily: 'Arial', fontWeight: nd.fontWeight, fontSize: nd.fontSize, lineHeightPx: nd.lineHeightPx ?? nd.fontSize * 1.2 },
      fills: [{ type: 'SOLID', color: rgba(nd.color) }],
    };
    if (nd.kind !== 'button') return text;
    return {
      id: id + 'b', name: 'Button / ' + nd.characters.slice(0, 30), type: 'INSTANCE',
      absoluteBoundingBox: text.absoluteBoundingBox, children: [{ ...text, id }],
      fills: [{ type: 'SOLID', color: rgba(nd.background) }], cornerRadius: nd.radius,
    };
  });
  children.push({
    id: f.id, name: f.name, type: 'FRAME',
    absoluteBoundingBox: { x: canvasX, y: 0, width: f.width, height },
    children: [...frameChildren, ...imageNodes],
  });
  canvasX += f.width + 200;
  await ctx.close();
}
await browser.close();
await server.close();
const file = {
  name: 'Fixture Goods — Approved design (fixture)',
  lastModified: '2026-01-01T00:00:00Z',
  version: 'fixture-1',
  document: { id: '0:0', name: 'Document', type: 'DOCUMENT', children: [{ id: '0:1', name: 'Storefront', type: 'CANVAS', children }] },
};
await fs.writeFile(path.join(outDir, 'file.json'), JSON.stringify(file, null, 1));
console.log('Wrote', path.join(outDir, 'file.json'), children.map((c) => c.name));
