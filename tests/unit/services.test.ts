import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import { FigmaClient, listFrames, parseFigmaUrl } from '../../src/core/figma/client';
import { bestFrame, compareFrame } from '../../src/core/figma/design';
import { FigmaPublisher, prepareCandidates } from '../../src/core/figma/publish';
import { ClaudeAnalyzer, ModelError, listModels } from '../../src/core/ai/claude';
import { buildReport } from '../../src/core/report/docx';
import { makeFinding } from '../../src/core/findings';
import { docxText, readZip } from '../helpers/unzip.mjs';
import { control, startClaude, startFigma, FIXTURE_ANTHROPIC_KEY, FIXTURE_FIGMA_TOKEN, FIXTURE_FILE_KEY, type Started } from '../helpers/fixtures';
import type { Finding, RunRecord } from '../../src/core/types';

let fig: Started; let ai: Started;
beforeAll(async () => { fig = await startFigma(); ai = await startClaude(); });
afterAll(async () => { await fig.close(); await ai.close(); });

const file = JSON.parse(fs.readFileSync('fixtures/figma/file.json', 'utf8'));
const homeFrame = file.document.children[0].children[0];

function record(): RunRecord {
  const finding = (id: string, extra: Partial<Finding> = {}): Finding => ({
    ...makeFinding({ title: `Issue ${id} “Shop the collection”`, type: 'Functional', category: 'functional', severity: 'Medium', area: 'Hero', url: 'https://x.test/', pageKey: '/', browser: 'Chromium', viewports: ['desktop 1440×900'], expected: 'Works', actual: 'Broken', steps: ['Open', 'Click'], impact: 'i', recommendation: 'r', dedupeKey: id }),
    id, frameKey: '/@desktop', ...extra,
  });
  return {
    id: 'run-test', inputs: { figmaUrl: `https://www.figma.com/design/${FIXTURE_FILE_KEY}/x`, noDesign: false, scopeMode: 'specific', scopeText: 'Homepage' },
    frames: [{ key: '/@desktop', name: 'Home · Desktop', pageKey: '/', pageUrl: 'https://x.test/', viewport: 'desktop 1440×900', state: 'Default', websiteEvidenceId: null, findingIds: [], figma: { fileKey: FIXTURE_FILE_KEY, nodeId: '10:1', frameName: 'Home — Desktop', evidenceId: null, width: 1440, height: 1466, status: 'verified', reason: '' } }],
    findings: [finding('QA-001', { figmaPin: { nodeId: '10:1', offset: { x: 120, y: 340 }, confirmed: true } }), finding('QA-002'), finding('QA-003'), finding('QA-004', { frameKey: null })],
  } as unknown as RunRecord;
}

describe('Figma client and design comparison', () => {
  test('URL parsing', () => {
    expect(parseFigmaUrl('https://www.figma.com/design/AbC123/Name?node-id=12-34')).toEqual({ fileKey: 'AbC123', nodeId: '12:34' });
    expect(parseFigmaUrl('https://www.figma.com/file/Key9/x')).toEqual({ fileKey: 'Key9', nodeId: null });
    expect(parseFigmaUrl('https://evil.com/design/x')).toBeNull();
  });
  test('frames and matching', async () => {
    const c = new FigmaClient(FIXTURE_FIGMA_TOKEN, fig.url);
    const f = await c.getFile(FIXTURE_FILE_KEY, 2);
    const frames = listFrames(f.document);
    expect(frames.map((x) => x.name)).toContain('Home — Mobile');
    const page = { type: 'home', title: 'Everyday Essentials' } as never;
    expect(bestFrame(frames, page, { name: 'mobile', width: 375, height: 812 })?.frame.name).toBe('Home — Mobile');
    expect(bestFrame(frames, page, { name: 'tablet', width: 768, height: 1024 })?.verified).toBe(false);
    await expect(new FigmaClient('bad', fig.url).me()).rejects.toThrow(/403.*scopes/);
  });
  test('measured comparison reports font-size, copy and spacing differences with units', () => {
    const texts: { text: string; rect: any; fontSize: number; fontWeight: number; lineHeight: number | null }[] = [];
    const walk = (n: any) => { if (n.type === 'TEXT') texts.push({ text: n.characters, rect: { x: n.absoluteBoundingBox.x, y: n.absoluteBoundingBox.y, width: n.absoluteBoundingBox.width, height: n.absoluteBoundingBox.height }, fontSize: n.style.fontSize, fontWeight: n.style.fontWeight, lineHeight: n.style.lineHeightPx }); (n.children || []).forEach(walk); };
    walk(homeFrame);
    const dom = texts.map((t) => t.text.startsWith('Considered') ? { ...t, fontSize: 16, rect: { ...t.rect, y: t.rect.y + 12 } } : t.text.startsWith('Free shipping on orders over $50') && !t.text.includes('.') ? { ...t, text: 'Free shiping on orders over $50' } : t);
    const ev = { id: 'EV-1', size: { width: 1440, height: 1466 }, viewport: 'desktop', state: 'Default' } as never;
    const r = compareFrame({ frameNode: homeFrame, dom, evidence: ev, vp: { name: 'desktop', width: 1440, height: 900 }, pageUrl: 'u', pageKey: '/', browser: 'b', tolerancePx: 1, frameName: 'Home — Desktop' });
    const titles = r.findings.map((f) => f.title).join('\n');
    expect(titles).toMatch(/Font size of “Considered basics/);
    expect(titles).toMatch(/Copy differs.*shiping→shipping/);
    expect(titles).toMatch(/Spacing above “Considered basics/);
    expect(r.findings.find((f) => /Spacing/.test(f.title))!.measurements![0]).toMatchObject({ expected: 16, rendered: 28, difference: '+12', unit: 'px' });
    const fs1 = r.findings.find((f) => /Font size/.test(f.title))!;
    expect(fs1.measurements![0]).toMatchObject({ expected: 18, rendered: 16, difference: '-2', unit: 'px', measured: true });
    expect(fs1.figmaPin.nodeId).toBe('10:1');
    expect(r.matched).toBeGreaterThan(20);
  });
});

describe('Figma publishing', () => {
  test('candidates validate nodes and confirm frame-relative pins against the design', async () => {
    const rec = record();
    const { candidates, excluded } = await prepareCandidates(rec, new FigmaClient(FIXTURE_FIGMA_TOKEN, fig.url));
    expect(candidates.map((c) => c.findingId)).toEqual(['QA-001', 'QA-002', 'QA-003']);
    expect(excluded.map((e) => e.findingId)).toContain('QA-004');
    expect(candidates[0].offset).toEqual({ x: 120, y: 340 });
    // QA-002 has no stored pin: located from the quoted label in the design
    const cta = candidates[1];
    expect(cta.pinConfirmed).toBe(true);
    expect(cta.pinNote).toMatch(/Shop the collection/);
    expect(cta.offset.x).toBeGreaterThan(600); expect(cta.offset.y).toBeGreaterThan(150);
  });
  test('partial failure, duplicate prevention, ambiguous outcomes and human verification', async () => {
    const rec = record();
    const client = new FigmaClient(FIXTURE_FIGMA_TOKEN, fig.url);
    const { candidates } = await prepareCandidates(rec, client);
    let saves = 0;
    const pub = new FigmaPublisher(client, () => saves++);
    await control(fig.url, { failNextPosts: 1, comments: [] });
    // QA-001 fails (HTTP 500), QA-002 posts
    const p1 = pub.publish(rec, ['QA-001', 'QA-002'], candidates);
    await expect(pub.publish(rec, ['QA-003'], candidates)).rejects.toThrow(/already in progress/);
    const r1 = await p1;
    expect(r1.map((r) => r.outcome)).toEqual(['failed', 'posted']);
    expect(rec.findings[1].figmaPost?.commentId).toBeTruthy();
    expect(saves).toBeGreaterThan(0);
    // repeat: QA-002 skipped, QA-001 retried after checking comments
    const r2 = await pub.publish(rec, ['QA-001', 'QA-002', 'QA-002'], candidates);
    expect(r2.map((r) => r.outcome)).toEqual(['posted', 'skipped']);
    let st = await (await fetch(fig.url + '/__state')).json();
    expect(st.comments).toHaveLength(2);
    // ambiguous: response lost AND comments cannot be listed → needs human verification, no resend
    await control(fig.url, { ambiguousNextPosts: 1, failNextCommentList: 100 }); // GET retries are bounded (3)
    const r3 = await pub.publish(rec, ['QA-003'], candidates);
    expect(r3[0].outcome).toBe('needs-verification');
    const r4 = await pub.publish(rec, ['QA-003'], candidates);
    expect(r4[0].outcome).toBe('needs-verification');
    st = await (await fetch(fig.url + '/__state')).json();
    expect(st.comments).toHaveLength(3); // stored once by the stub, never resent
    await control(fig.url, { failNextCommentList: 0 });
    FigmaPublisher.resolveVerification(rec, 'QA-003', false);
    // operator said "not posted" but it actually exists: the marker check still prevents a duplicate
    const r5 = await pub.publish(rec, ['QA-003'], candidates);
    expect(r5[0].outcome).toBe('skipped');
    expect(r5[0].detail).toMatch(/Found the earlier post/);
    st = await (await fetch(fig.url + '/__state')).json();
    expect(st.comments).toHaveLength(3);
    expect(st.comments[0].message).toMatch(/\[QA-002\]/);
    expect(st.comments[0].client_meta.node_offset).toBeDefined();
  });
  test('posting uses the latest saved edit', async () => {
    const rec = record();
    rec.findings[0].edited = { note: 'Expected: E2\nActual: EDITED-FOR-FIGMA', steps: '1. new step', savedAt: 'now' };
    const client = new FigmaClient(FIXTURE_FIGMA_TOKEN, fig.url);
    const { candidates } = await prepareCandidates(rec, client);
    await control(fig.url, { comments: [] });
    await new FigmaPublisher(client, () => undefined).publish(rec, ['QA-001'], candidates);
    const st = await (await fetch(fig.url + '/__state')).json();
    expect(st.comments[0].message).toContain('EDITED-FOR-FIGMA');
    expect(st.comments[0].message).toContain('1. new step');
  });
});

describe('Claude wrapper (real SDK against the stub)', () => {
  test('lists models; rejects bad key with a clear error', async () => {
    const m = await listModels(FIXTURE_ANTHROPIC_KEY, ai.url);
    expect(m.map((x) => x.id)).toContain('claude-opus-5-5');
    await expect(listModels('sk-ant-wrong-key-123456', ai.url)).rejects.toMatchObject({ kind: 'auth' });
    await expect(listModels('sk-ant-wrong-key-123456', ai.url)).rejects.not.toThrow(/wrong-key-123456/);
  });
  test('structured output is schema-validated; rate limits are retried', async () => {
    await control(ai.url, { rateLimitNext: 1 });
    const c = new ClaudeAnalyzer({ apiKey: FIXTURE_ANTHROPIC_KEY, model: 'claude-opus-5-5', baseURL: ai.url, serverFallback: true });
    const out = await c.compare('SYSTEM', { frameName: 'Home — Desktop', sitePng: fs.readFileSync('fixtures/figma/images/10-2.png'), figmaPng: null, facts: { captures: [{ id: 'site' }], slice: { index: 1, of: 1 } } });
    expect(out.observations[0].captureId).toBe('site');
    const v = await c.verify('SYSTEM', {}, { elements: [{ id: 'EL-1', kind: 'link', pageUrl: 'u' }] });
    expect(v.proposedActions.length).toBe(2);
    const st = await (await fetch(ai.url + '/__state')).json();
    expect(st.tasks).toEqual(expect.arrayContaining(['design-compare', 'verify']));
  });
  test('overload beyond retry budget surfaces as ModelError', async () => {
    await control(ai.url, { failNext: 10 });
    const c = new ClaudeAnalyzer({ apiKey: FIXTURE_ANTHROPIC_KEY, model: 'claude-opus-5-5', baseURL: ai.url, serverFallback: false, timeoutMs: 5000 });
    await expect(c.verify('S', {}, {})).rejects.toBeInstanceOf(ModelError);
    await control(ai.url, { failNext: 0 });
  }, 60000);
});

describe('Word report', () => {
  test('uses saved edits and follows the script report sections', async () => {
    const rec = { ...record(), devFixtures: true, status: 'complete', verdict: 'NEEDS FIXES — Another QA round required', script: { file: 's.txt', sha256: 'a'.repeat(64), chars: 1, sections: 32 },
      progress: { startedAt: 'x', finishedAt: 'y' }, environment: { browsers: ['Chromium 1'], viewports: [{ name: 'desktop', width: 1440, height: 900 }], emulation: 'emulated', os: 'win32', locale: 'en' },
      inventory: { pages: [{ url: 'https://x.test/', type: 'home', source: 'entry', audited: true }], elements: [], journeys: [], omitted: [], queue: ['https://x.test/more'], sampling: [] },
      scenarios: [{ id: 'SC-001', journey: 'Variant selection → cart', page: 'p', title: 'Add to cart', critical: true, preconditions: '', route: [], steps: [], expected: 'e', actual: 'a', viewport: 'desktop', browser: 'Chromium', evidenceIds: [], result: 'PASS', findingIds: [], lastVerifiedStep: '', incompleteReason: '', source: 'journey', completedAt: 'z' }],
      routeChecks: [], evidence: [], figmaFrames: [], passedChecks: ['Cart works'], limitations: ['Safari NOT TESTED'], model: { name: null, calls: 0, errors: [], assessment: null, rejectedActions: [] }, clarification: null, log: [] } as unknown as RunRecord;
    rec.findings[1].edited = { note: 'Expected: X\nActual: REPORT-EDIT-MARK', steps: '1. STEP-EDIT-MARK', savedAt: 'today' };
    rec.findings[2].status = 'NEEDS CONFIRMATION';
    const buf = await buildReport(rec, { runDir: '.', appVersion: 't' });
    const text = docxText(buf);
    for (const s of ['A. Executive Summary', 'Journey Checklist', 'B. Coverage Matrix', 'C. Defect Summary', 'D. Detailed Findings', 'E. Design / Figma Discrepancies', 'F. Content Issues', 'G. UX / Accessibility Concerns', 'H. Needs Confirmation', 'I. Recommendations / Improvements', 'J. Passed Checks', 'K. Not Tested / Blocked / Limitations', 'L. Final QA Verdict', 'REPORT-EDIT-MARK', 'STEP-EDIT-MARK', 'Not audited (queue): https://x.test/more', 'Completion Gate'])
      expect(text, s).toContain(s);
    expect(text.split('Reproducibility:').length - 1).toBe(4); // one full write-up per issue (3 confirmed + 1 needs confirmation)
    expect(text).toMatch(/Total confirmed issues: 3/);
    expect(readZip(buf).has('word/document.xml')).toBe(true);
  });
});
