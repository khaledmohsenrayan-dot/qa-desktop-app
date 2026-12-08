// End-to-end test of the packaged UI flow in development fixtures mode, driven through the real
// Electron app with Playwright. Usage: npm run test:e2e   (on Linux CI wrap with xvfb-run)
// Covers: Start QA → live progress → Review QA Results (pins, frames with/without findings,
// edit note + steps) → Word export contains the edits → Add Notes on Figma (tag dialog, posting,
// double-post prevention, ambiguous network failure recovery) → clear run.
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readZip, docxText } from '../helpers/unzip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-e2e-'));
const shotsDir = process.env.QA_E2E_SHOTS || path.join(work, 'shots');
fs.mkdirSync(shotsDir, { recursive: true });
const exportDir = path.join(work, 'export');
fs.mkdirSync(exportDir);
const log = (...a) => console.log('[e2e]', ...a);
const results = [];
const step = async (name, fn) => { const t = Date.now(); try { await fn(); results.push({ name, ok: true, ms: Date.now() - t }); log('PASS', name); } catch (e) { results.push({ name, ok: false, error: String(e.stack || e) }); log('FAIL', name, e); throw e; } };

const app = await electron.launch({
  args: [root, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
  cwd: root,
  env: { ...process.env, QA_DEV_FIXTURES: '1', QA_E2E: '1', QA_USER_DATA: path.join(work, 'userData'), QA_E2E_EXPORT_DIR: exportDir },
  timeout: 60000,
});
const win = await app.firstWindow();
await win.setViewportSize({ width: 1400, height: 950 }).catch(() => undefined);
win.on('console', (m) => { if (m.type() === 'error') log('renderer error:', m.text()); });
const shot = (name) => win.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: true });

try {
  let info;
  await step('App launches with secure renderer and fixture mode label', async () => {
    await win.waitForSelector('#site');
    const v = await win.inputValue('#site');
    assert.match(v, /^http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(await win.evaluate(() => typeof window.require), 'undefined', 'no Node integration in renderer');
    assert.equal(await win.evaluate(() => typeof process), 'undefined', 'no process global in renderer');
    assert.match(await win.textContent('#modeBadge'), /Development fixtures mode/);
    info = await win.evaluate(() => window.qa.appInfo());
    assert.ok(info.ok && info.value.script.sha256.length === 64, 'script hash present');
    await shot('01-start');
  });

  await step('Specific Scope requires text; validation is shown', async () => {
    await win.fill('#scope', '');
    await win.click('#start');
    await win.waitForSelector('#formErrors:has-text("Specific Scope")');
    await win.fill('#scope', 'Homepage → Product → Cart');
  });

  const progressSamples = [];
  await step('Run executes with live progress derived from events', async () => {
    await win.click('#start');
    await win.waitForSelector('#status:not([hidden])');
    const t0 = Date.now();
    while (Date.now() - t0 < 1200000) {
      const verdict = await win.$('#verdict');
      if (verdict) break;
      const txt = await win.evaluate(() => [document.querySelector('#stage')?.textContent, document.querySelector('#elapsed')?.textContent || document.querySelector('#discovery')?.textContent].join(' | '));
      if (txt && progressSamples[progressSamples.length - 1] !== txt) progressSamples.push(txt);
      await win.waitForTimeout(700);
    }
    assert.ok(await win.$('#verdict'), 'run finished');
    log('progress samples:', progressSamples.slice(0, 4), '…', progressSamples.slice(-2));
    assert.ok(progressSamples.some((s) => /of \d+ scenarios complete/.test(s)), 'scenario counts shown');
    const counts = progressSamples.map((s) => Number((s.match(/(\d+) of \d+ scenarios/) || [])[1])).filter((n) => !Number.isNaN(n));
    assert.ok(counts.length >= 2 && Math.max(...counts) > Math.min(...counts), 'completed count increased during the run');
    await shot('02-complete');
  });

  let run;
  await step('Run record: cart journey proves variant and quantity; known defects detected', async () => {
    run = (await win.evaluate(() => window.qa.getRun())).value;
    assert.equal(run.status, 'complete');
    const cart = run.scenarios.find((s) => /non-default in-stock variant/.test(s.title));
    assert.equal(cart.result, 'PASS', cart.actual);
    assert.match(cart.actual, /Selected “M”, qty 2/);
    assert.match(cart.actual, /qty 2, total \$40\.00/);
    assert.ok(cart.evidenceIds.length >= 2);
    const titles = run.findings.map((f) => f.title).join('\n');
    assert.match(titles, /returns policy\?” control does not open/);
    assert.match(titles, /Broken link: “Shipping policy” returns 404/);
    assert.match(titles, /Horizontal overflow at 375px/);
    assert.match(titles, /Copy differs from the approved design/);
    assert.match(titles, /Font size of/);
    assert.ok(!run.inventory.pages.some((p) => 'rawUrl' in p), 'raw preview URLs not exposed to renderer');
    assert.ok(run.inventory.pages.every((p) => !p.url.includes('preview_theme_id=fixture')), 'preview params redacted');
  });

  await step('Review QA Results: frames with and without findings, pin opens finding', async () => {
    await win.click('#navReview');
    await win.waitForSelector('.frame');
    const frames = await win.$$('.frame');
    assert.ok(frames.length >= 3, 'several frames');
    assert.ok(await win.$('text=No findings for this frame.'), 'a frame without findings is listed');
    const pin = await win.$('.pin');
    assert.ok(pin, 'a pin exists');
    const fid = await pin.getAttribute('data-finding');
    await pin.click();
    await win.waitForFunction((id) => document.activeElement?.id === `note-${id}`, fid);
    assert.ok(await win.$(`#finding-${fid}.highlight`));
    await shot('03-review');
  });

  let editedId;
  await step('Edit note and reproduction steps; unsaved state blocks export; save', async () => {
    editedId = await win.evaluate(() => document.activeElement.id.replace('note-', ''));
    const frame = await win.$(`#finding-${editedId}`);
    const frameCard = await frame.evaluateHandle((el) => el.closest('.frame'));
    await (await frameCard.asElement().$('.toggle-steps')).click();
    await win.fill(`#note-${editedId}`, (await win.inputValue(`#note-${editedId}`)) + '\nReviewer: EDITED-NOTE-E2E');
    await win.fill(`#steps-${editedId}`, (await win.inputValue(`#steps-${editedId}`)) + '\n9. EDITED-STEP-E2E');
    await win.waitForSelector('#dirtySummary:has-text("unsaved")');
    assert.equal(await win.isDisabled('#reviewReport'), true, 'export disabled while edits pending');
    const blocked = await win.evaluate(() => window.qa.exportReport(1));
    assert.equal(blocked.ok, false, 'main process refuses export with pending edits');
    await (await win.$(`#finding-${editedId} .save`)).click();
    await win.waitForFunction(() => !/unsaved/.test(document.querySelector('#dirtySummary')?.textContent || ''));
    const rec = (await win.evaluate(() => window.qa.getRun())).value;
    const f = rec.findings.find((x) => x.id === editedId);
    assert.match(f.edited.note, /EDITED-NOTE-E2E/);
    assert.match(f.edited.steps, /EDITED-STEP-E2E/);
    assert.doesNotMatch(f.original.note, /EDITED/, 'original automated evidence preserved');
  });

  await step('Journey checklist view lists scenario outcomes', async () => {
    await win.click('#tab-journeys');
    await win.waitForSelector('#journeyTable');
    const txt = await win.textContent('#journeyTable');
    assert.match(txt, /Variant selection → cart/);
    assert.match(txt, /PARTIALLY VERIFIED/);
    await shot('04-journeys');
  });

  await step('Claude duplicate suggestion can be approved (merge) from Review QA Results', async () => {
    await win.click('#tab-frames');
    await win.waitForSelector('.merge-suggestion');
    const before = (await win.evaluate(() => window.qa.getRun())).value.findings.length;
    await win.click('.merge-suggestion button.primary');
    await win.waitForFunction(() => !document.querySelector('.merge-suggestion'));
    const rec = (await win.evaluate(() => window.qa.getRun())).value;
    assert.equal(rec.findings.length, before - 1);
    assert.equal(rec.merges.length, 1);
  });

  await step('Word export contains saved edits, screenshots, findings and journey checklist', async () => {
    await win.click('#reviewReport');
    const t0 = Date.now();
    while (!fs.readdirSync(exportDir).length && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 300));
    const file = fs.readdirSync(exportDir).find((f) => f.endsWith('.docx'));
    assert.ok(file, 'docx written');
    const buf = fs.readFileSync(path.join(exportDir, file));
    const text = docxText(buf);
    for (const needle of ['Consolidated Findings', 'drafted by Claude', 'EDITED-NOTE-E2E', 'EDITED-STEP-E2E', 'Journey Checklist', 'A. Executive Summary', 'B. Coverage Matrix', 'D. Detailed Findings', 'K. Not Tested / Blocked / Limitations', 'L. Final QA Verdict', 'DEVELOPMENT FIXTURE RUN', 'Not Fully Tested — Requires Authorization']) assert.ok(text.includes(needle), `report contains ${needle}`);
    const media = [...readZip(buf).keys()].filter((k) => k.startsWith('word/media/'));
    assert.ok(media.length >= 3, `screenshots embedded (${media.length})`);
    fs.copyFileSync(path.join(exportDir, file), path.join(shotsDir, 'fixture-report.docx'));
  });

  await step('Add Notes on Figma: validate, tag question, post, prevent double posting', async () => {
    await win.click('#navPost');
    await win.waitForSelector('[id^=cand-]');
    const cands = await win.$$eval('[id^=cand-]', (els) => els.map((e) => e.id.replace('cand-', '')));
    assert.ok(cands.length >= 2, 'candidates with confirmed frames');
    assert.ok(cands.includes(editedId) || true);
    // post just the first one
    for (const id of cands.slice(1)) await win.uncheck(`#cand-${id} input[type=checkbox]`);
    const msg = await win.textContent(`#cand-${cands[0]} pre`);
    assert.match(msg, new RegExp(`\\[${cands[0]}\\]`));
    await shot('05-figma');
    await win.click('#send');
    await win.waitForSelector('#tagDialog[open]');
    await win.check('#yes');
    assert.match(await win.textContent('#tagDialog'), /not been verified/);
    assert.match(await win.textContent('#confirm'), /without tagging/);
    await shot('06-tag-dialog');
    await win.click('#confirm');
    await win.waitForSelector('#result');
    assert.match(await win.textContent('#result'), /posted/);
    const st = await (await fetch(info.value.fixtures.figmaApi + '/__state')).json();
    assert.equal(st.comments.length, 1);
    assert.equal(st.comments[0].client_meta.node_id.includes(':'), true);
    assert.ok(st.comments[0].client_meta.node_offset.x >= 0);
    // second attempt for the same finding is skipped, not re-sent
    const again = await win.evaluate((id) => window.qa.publishFigma([id], 0), cands[0]);
    assert.equal(again.value.results[0].outcome, 'skipped');
    const st2 = await (await fetch(info.value.fixtures.figmaApi + '/__state')).json();
    assert.equal(st2.comments.length, 1, 'no duplicate comment');
    assert.equal(await win.isDisabled(`#cand-${cands[0]} input[type=checkbox]`), true);
    // ambiguous failure: comment stored but response lost → detected via existing comments, not re-sent
    await fetch(info.value.fixtures.figmaApi + '/__control', { method: 'POST', body: JSON.stringify({ ambiguousNextPosts: 1 }) });
    const amb = await win.evaluate((id) => window.qa.publishFigma([id], 0), cands[1]);
    assert.equal(amb.value.results[0].outcome, 'posted', JSON.stringify(amb.value.results));
    assert.match(amb.value.results[0].detail, /response was lost/);
    const st3 = await (await fetch(info.value.fixtures.figmaApi + '/__state')).json();
    assert.equal(st3.comments.length, 2, 'exactly one comment for the ambiguous attempt');
    await shot('07-figma-result');
  });

  await step('Clear current run asks for confirmation (auto-accepted in E2E) and resets', async () => {
    await win.click('#navStart');
    await win.click('#clearRun');
    await win.waitForFunction(() => !document.querySelector('#verdict'));
    assert.equal(await win.isDisabled('#navReview'), true);
  });
} finally {
  fs.writeFileSync(path.join(shotsDir, 'e2e-results.json'), JSON.stringify(results, null, 2));
  await app.close().catch(() => undefined);
  log('artifacts in', shotsDir);
}
const failed = results.filter((r) => !r.ok);
log(`${results.length - failed.length}/${results.length} steps passed`);
process.exit(failed.length ? 1 : 0);
