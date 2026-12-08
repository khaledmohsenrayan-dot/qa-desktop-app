// Renderer for QA Workspace. Runs sandboxed with context isolation and no Node integration.
// All data is rendered with textContent / DOM APIs (never innerHTML with run data).
import type { Finding, FrameMatch, RunProgressEvent, RunRecord, Scenario } from '../core/types';

type R<T> = { ok: true; value: T } | { ok: false; error: string };
interface QaApi {
  appInfo(): Promise<R<any>>; getSettings(): Promise<R<any>>; saveSettings(p: unknown): Promise<R<any>>;
  setSecret(n: string, v: string, s: boolean): Promise<R<any>>; clearSecret(n: string): Promise<R<any>>;
  testClaude(): Promise<R<any>>; testFigma(u: string): Promise<R<any>>; installBrowser(): Promise<R<any>>;
  getRun(): Promise<R<RunRecord | null>>; validateRun(i: unknown): Promise<R<string[]>>; startRun(i: unknown): Promise<R<{ started: boolean }>>;
  cancelRun(): Promise<R<any>>; continueLogin(): Promise<R<any>>; clearRun(): Promise<R<boolean>>;
  saveFinding(a: unknown): Promise<R<Finding>>; mergeFindings(keep: string, merge: string[], reason: string): Promise<R<RunRecord>>; dismissMerge(keep: string): Promise<R<RunRecord>>; setFrameMatch(a: unknown): Promise<R<RunRecord>>; exportReport(p: number): Promise<R<{ saved: boolean; path?: string }>>;
  prepareFigma(): Promise<R<any>>; publishFigma(ids: string[], p: number): Promise<R<any>>; resolveFigma(id: string, posted: boolean): Promise<R<RunRecord>>; openExternal(u: string): Promise<R<any>>;
  onProgress(cb: (e: any) => void): () => void; onFinished(cb: (e: any) => void): () => void; onError(cb: (e: any) => void): () => void; onAwaitingLogin(cb: (e: any) => void): () => void; onInstallProgress(cb: (e: any) => void): () => void;
}
const qa = (window as unknown as { qa: QaApi }).qa;

// ---------- tiny DOM helper ----------
type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') { for (const decl of String(v).split(';')) { const [prop, val] = decl.split(':'); if (prop && val) el.style.setProperty(prop.trim(), val.trim()); } } // CSSOM: allowed under the strict CSP
    else if (k === 'text') el.textContent = String(v);
    else if (k in el && typeof v !== 'string') (el as any)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const $ = (id: string) => document.getElementById(id)!;
function toast(msg: string, ms = 4000) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout((t as any)._t); (t as any)._t = setTimeout(() => (t.hidden = true), ms); }
async function call<T>(p: Promise<R<T>>, quiet = false): Promise<T | undefined> { const r = await p; if (!r.ok) { if (!quiet) toast(r.error, 7000); return undefined; } return r.value; }
const fmtMs = (ms: number) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`; };
const evidenceUrl = (file: string) => `qa-evidence://run/${encodeURIComponent(file.split('/').pop() || '')}`;
const resultBadge = (r: string) => h('span', { class: `badge ${r === 'PASS' ? 'good' : r === 'FAIL' ? 'bad' : r === 'NOT APPLICABLE' ? 'grey' : 'warn'}`, text: r });

// ---------- state ----------
const state = {
  info: null as any,
  settings: null as any,
  run: null as RunRecord | null,
  progress: null as RunProgressEvent | null,
  running: false,
  awaitingLogin: false,
  screen: 'start',
  dirty: new Map<string, { note: string; steps: string; status: string; severity: string }>(),
  filters: { category: '', severity: '', page: '', viewport: '' },
  reviewTab: 'frames' as 'frames' | 'journeys' | 'cards',
  showNotes: new Set<string>(),
  showSteps: new Set<string>(),
  highlight: '' as string,
  figma: null as any,
  selected: new Set<string>(),
  postResults: [] as any[],
  posting: false,
  form: null as any,
};

function setScreen(name: string) {
  state.screen = name;
  for (const s of ['start', 'review', 'post', 'settings']) $(`screen-${s}`).hidden = s !== name;
  for (const b of document.querySelectorAll<HTMLButtonElement>('aside button[data-screen]')) b.setAttribute('aria-current', String(b.dataset.screen === name));
  render();
}
const reportable = () => !!state.run && !state.running && state.run.status !== 'running' && state.run.scenarios.length > 0;

function updateNav() {
  ($('navReview') as HTMLButtonElement).disabled = !reportable();
  ($('navPost') as HTMLButtonElement).disabled = !reportable();
}

function render() {
  updateNav();
  if (state.screen === 'start') renderStart();
  if (state.screen === 'review') renderReview();
  if (state.screen === 'post') renderPost();
  if (state.screen === 'settings') renderSettings();
}

// ---------- Screen 1: Start QA ----------
function defaultForm() {
  const fx = state.info?.devFixtures && state.info?.fixtures;
  return {
    siteUrl: fx ? fx.shopUrl + '/?preview_theme_id=fixture' : '',
    figmaUrl: fx ? fx.figmaFileUrl : '',
    noDesign: false, scopeMode: 'specific', scopeText: fx ? 'Homepage → Product → Cart' : '',
    extraUrls: '', market: '', fixturesNote: '', promoCode: fx ? 'SAVE10' : '', loginRequired: false,
  };
}

function renderStart() {
  const root = $('screen-start');
  root.textContent = '';
  if (!state.form) state.form = state.run ? { ...defaultForm(), ...state.run.inputs, extraUrls: state.run.inputs.extraUrls.join('\n') } : defaultForm();
  const f = state.form;
  root.append(h('h1', { text: 'Start QA' }), h('div', { class: 'muted', text: 'Set the website, approved design, and coverage for this run.' }));
  if (state.info?.devFixtures) root.append(h('div', { class: 'banner', text: 'Development fixtures mode: the controlled fixture storefront and stubbed Claude/Figma services are used. Results are not evidence about a real site.' }));
  const errs = h('div', { class: 'errors', id: 'formErrors', role: 'alert' });
  const bind = (key: string, el: HTMLInputElement | HTMLTextAreaElement) => { el.value = f[key] ?? ''; el.addEventListener('input', () => { f[key] = el.value; }); return el; };
  const site = bind('siteUrl', h('input', { id: 'site', type: 'url', required: true, placeholder: 'https://preview.example.com/?preview_theme_id=…', autocomplete: 'off' }));
  const figma = bind('figmaUrl', h('input', { id: 'figma', type: 'url', placeholder: 'https://www.figma.com/design/…', autocomplete: 'off' }));
  figma.disabled = f.noDesign;
  const noDesign = h('input', { type: 'checkbox', id: 'noDesign', checked: f.noDesign, onchange: (e: Event) => { f.noDesign = (e.target as HTMLInputElement).checked; figma.disabled = f.noDesign; } });
  const scopeTa = bind('scopeText', h('textarea', { id: 'scope', 'aria-label': 'Specific scope', placeholder: 'Examples: “Homepage” · “Homepage → Product → Cart” · “Header and Navigation on desktop and mobile” · https://preview…/products/x' }));
  scopeTa.hidden = f.scopeMode !== 'specific';
  const radio = (val: string, label: string) => h('label', { class: 'inline' }, h('input', { type: 'radio', name: 'scope', id: `scope-${val}`, value: val, checked: f.scopeMode === val, onchange: () => { f.scopeMode = val; scopeTa.hidden = val !== 'specific'; scopeTa.required = val === 'specific'; } }), label);
  const extra = bind('extraUrls', h('textarea', { id: 'extraUrls', placeholder: 'One URL or path per line, e.g. /pages/lookbook' }));
  const market = bind('market', h('input', { id: 'market', placeholder: 'e.g. US / en-US / USD' }));
  const fixturesNote = bind('fixturesNote', h('textarea', { id: 'fixturesNote', placeholder: 'Known in-stock and sold-out products, test accounts (never passwords), etc.' }));
  const promo = bind('promoCode', h('input', { id: 'promoCode', placeholder: 'Valid test promotion code (optional)' }));
  const login = h('input', { type: 'checkbox', id: 'loginRequired', checked: f.loginRequired, onchange: (e: Event) => { f.loginRequired = (e.target as HTMLInputElement).checked; } });
  const start = h('button', { class: 'primary', id: 'start', type: 'submit', disabled: state.running }, 'Start QA');
  const form = h('form', { class: 'card', id: 'form', novalidate: true, onsubmit: async (e: Event) => {
    e.preventDefault();
    const inputs = { siteUrl: f.siteUrl.trim(), figmaUrl: f.noDesign ? null : (f.figmaUrl.trim() || null), noDesign: f.noDesign, scopeMode: f.scopeMode, scopeText: f.scopeMode === 'specific' ? f.scopeText.trim() : '', extraUrls: String(f.extraUrls || '').split('\n').map((s: string) => s.trim()).filter(Boolean), market: f.market, fixturesNote: f.fixturesNote, promoCode: f.promoCode.trim(), loginRequired: f.loginRequired, maxPages: 40, includeWebkit: true };
    const v = await call(qa.validateRun(inputs));
    errs.textContent = (v || []).join('\n');
    site.setAttribute('aria-invalid', String(!!v?.some((x) => /website/i.test(x))));
    scopeTa.setAttribute('aria-invalid', String(!!v?.some((x) => /Specific Scope/i.test(x))));
    if (!v || v.length) return;
    if (state.dirty.size && !window.confirm('You have unsaved edits that will be lost. Continue?')) return;
    const r = await call(qa.startRun(inputs));
    if (r?.started) { state.running = true; state.dirty.clear(); state.progress = null; state.run = null; state.figma = null; state.postResults = []; renderStart(); }
  } },
  h('label', { for: 'site', text: 'Website or preview URL' }), site,
  h('label', { for: 'figma', text: 'Approved Figma / Design Reference' }), figma,
  h('label', { class: 'inline' }, noDesign, 'No approved design available — run in no-design mode'),
  h('label', { text: 'Scope' }), h('div', {}, radio('all', 'All scope'), radio('specific', 'Specific scope')), scopeTa,
  h('details', {}, h('summary', { text: 'Optional setup: extra entry URLs, fixtures, market and sign-in' }),
    h('label', { for: 'extraUrls', text: 'Extra entry URLs (pages discovery cannot reach)' }), extra,
    h('div', { class: 'grid2' }, h('div', {}, h('label', { for: 'market', text: 'Market / locale' }), market), h('div', {}, h('label', { for: 'promoCode', text: 'Promotion fixture' }), promo)),
    h('label', { for: 'fixturesNote', text: 'Fixtures and notes for this run' }), fixturesNote,
    h('label', { class: 'inline' }, login, 'The preview requires sign-in — open a visible browser so I can sign in myself')),
  errs,
  h('div', { class: 'actions' }, start));
  root.append(form, renderStatus());
}

const STAGES: [string, string][] = [['discover', 'Discover'], ['test', 'Test'], ['compare', 'Compare'], ['verify', 'Verify'], ['report', 'Report']];
function renderStatus(): HTMLElement {
  const p = state.progress;
  const run = state.run;
  const card = h('div', { class: 'card', id: 'status', 'aria-live': 'polite' });
  if (!p && !run) { card.hidden = true; return card; }
  const stage = p?.stage ?? run?.stage ?? 'idle';
  const status = p?.status ?? run?.status;
  const order = STAGES.map((s) => s[0]);
  const idx = order.indexOf(stage === 'complete' || stage === 'canceled' || stage === 'failed' ? 'report' : stage);
  const finished = !state.running && run && run.status !== 'running';
  card.append(h('h2', { id: 'stage', text: finished ? (run!.status === 'complete' ? 'QA complete' : run!.status === 'canceled' ? 'QA canceled — partial coverage preserved' : 'QA stopped — partial report available') : stage === 'awaiting-login' ? 'Waiting for sign-in' : stage === 'validating' ? 'Checking access and settings' : 'QA in progress' }));
  card.append(h('ol', { class: 'stages' }, ...STAGES.map(([k, label], i) => h('li', { class: finished ? 'done' : i < idx ? 'done' : i === idx ? 'current' : '', text: label }))));
  const total = p?.scenariosTotal ?? run?.progress.scenariosTotal ?? 0;
  const done = p?.scenariosDone ?? run?.progress.scenariosDone ?? 0;
  const elapsed = p?.elapsedMs ?? run?.progress.elapsedMs ?? 0;
  if (stage === 'discover' && !finished) {
    card.append(h('p', { id: 'discovery', text: `${p?.pagesDiscovered ?? 0} page(s) and ${p?.controlsDiscovered ?? 0} control(s) discovered · ${p?.queueRemaining ?? 0} queued · ${fmtMs(elapsed)} elapsed` }));
  } else {
    card.append(h('progress', { id: 'bar', max: Math.max(total, 1), value: done, 'aria-label': 'Scenarios complete' }));
    const added = p?.scenariosAddedByDiscovery ?? run?.progress.scenariosAddedByDiscovery ?? 0;
    card.append(h('p', { id: 'elapsed', text: `${done} of ${total} scenarios complete${added ? ` (${added} added as testing discovered more controls and links)` : ''} · ${fmtMs(elapsed)} elapsed` }));
  }
  const act = p?.currentActivity ?? run?.progress.currentActivity;
  if (act) card.append(h('p', { class: 'muted', id: 'activity', text: act }));
  if (state.awaitingLogin || stage === 'awaiting-login') {
    card.append(h('div', { class: 'banner' }, 'A separate browser window has opened. Sign in to the preview there, then continue. Your credentials stay in that isolated browser.',
      h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: async () => { await call(qa.continueLogin()); state.awaitingLogin = false; } }, 'I have signed in — continue'))));
  }
  if (state.running) card.append(h('div', { class: 'actions' }, h('button', { class: 'danger', id: 'cancel', onclick: async () => { if (window.confirm('Cancel the run? Completed checks are kept and a partial report can be exported.')) await call(qa.cancelRun()); } }, 'Cancel run')));
  if (finished && run) {
    const conf = run.findings.filter((f) => f.status === 'CONFIRMED ISSUE');
    card.append(h('div', { class: 'kv' },
      h('span', { text: 'Verdict' }), h('strong', { id: 'verdict', text: run.verdict ?? '—' }),
      h('span', { text: 'Confirmed issues' }), h('span', { text: `${conf.length} (Critical ${conf.filter((f) => f.severity === 'Critical').length}, High ${conf.filter((f) => f.severity === 'High').length}, Medium ${conf.filter((f) => f.severity === 'Medium').length}, Low ${conf.filter((f) => f.severity === 'Low').length})` }),
      h('span', { text: 'Needs confirmation' }), h('span', { text: String(run.findings.filter((f) => f.status === 'NEEDS CONFIRMATION').length) }),
      h('span', { text: 'Scenarios' }), h('span', { text: `${run.scenarios.filter((s) => s.result === 'PASS').length} pass · ${run.scenarios.filter((s) => s.result === 'FAIL').length} fail · ${run.scenarios.filter((s) => ['BLOCKED', 'NOT TESTED', 'PARTIALLY VERIFIED', 'NEEDS CONFIRMATION'].includes(s.result)).length} blocked/partial/untested` }),
      h('span', { text: 'QA script' }), h('span', { class: 'muted', text: `${run.script.file} · sha256 ${run.script.sha256.slice(0, 16)}…` })));
    if (run.clarification) card.append(h('div', { class: 'banner', text: `Scope clarification needed: ${run.clarification}` }));
    if (run.limitations.length) card.append(h('details', {}, h('summary', { text: `Limitations (${run.limitations.length})` }), h('ul', {}, ...run.limitations.map((l) => h('li', { text: l })))));
    card.append(h('div', { class: 'actions', id: 'export' },
      h('button', { class: 'primary', id: 'report', onclick: exportReport, disabled: state.dirty.size > 0, title: state.dirty.size ? 'Save or discard pending edits first' : '' }, 'Download Report'),
      h('button', { onclick: () => setScreen('review') }, 'Review QA Results'),
      h('button', { class: 'danger', id: 'clearRun', onclick: clearRun }, 'Clear current run')));
    if (state.dirty.size) card.append(h('p', { class: 'dirty', text: `${state.dirty.size} unsaved edit(s): save or discard them before exporting.` }));
  }
  return card;
}

async function exportReport() {
  if (state.dirty.size) { toast('Save or discard pending edits before exporting.'); return; }
  const r = await call(qa.exportReport(state.dirty.size));
  if (r?.saved) toast(`Report saved:\n${r.path}`, 6000);
}
async function clearRun() {
  const r = await call(qa.clearRun());
  if (r) { state.run = null; state.progress = null; state.dirty.clear(); state.figma = null; state.form = null; render(); }
}

// ---------- Screen 2: Review QA Results ----------
function findingMatches(f: Finding) {
  const fl = state.filters;
  return (!fl.category || f.category === fl.category) && (!fl.severity || f.severity === fl.severity) && (!fl.page || f.pageKey === fl.page) && (!fl.viewport || f.viewports.some((v) => v.startsWith(fl.viewport)) || f.viewports.some((v) => v.startsWith('all')));
}

function findingEditor(f: Finding, n: number | null): HTMLElement {
  const d = state.dirty.get(f.id);
  const note = d?.note ?? f.edited?.note ?? f.original.note;
  const steps = d?.steps ?? f.edited?.steps ?? f.original.steps;
  const statusSel = h('select', { 'aria-label': `Status for ${f.id}` }, ...['CONFIRMED ISSUE', 'NEEDS CONFIRMATION', 'RECOMMENDATION', 'OUT-OF-SCOPE OBSERVATION'].map((s) => h('option', { value: s, text: s, selected: (d?.status ?? f.status) === s })));
  const sevSel = h('select', { 'aria-label': `Severity for ${f.id}` }, ...['Critical', 'High', 'Medium', 'Low'].map((s) => h('option', { value: s, text: s, selected: (d?.severity ?? f.severity) === s })));
  const noteTa = h('textarea', { id: `note-${f.id}`, 'aria-label': `Note for ${f.id}` }); noteTa.value = note;
  const stepsTa = h('textarea', { id: `steps-${f.id}`, 'aria-label': `Reproduction steps for ${f.id}` }); stepsTa.value = steps;
  const status = h('span', { class: 'dirty', role: 'status', text: d ? 'Unsaved changes' : f.edited ? `Saved ${new Date(f.edited.savedAt).toLocaleString()}` : '' });
  const markDirty = () => {
    state.dirty.set(f.id, { note: noteTa.value, steps: stepsTa.value, status: statusSel.value, severity: sevSel.value });
    status.textContent = 'Unsaved changes';
    updateDirtyIndicators();
  };
  for (const el of [noteTa, stepsTa]) el.addEventListener('input', markDirty);
  for (const el of [statusSel, sevSel]) el.addEventListener('change', markDirty);
  const frameKey = f.frameKey || f.id;
  const box = h('article', { class: `finding${state.highlight === f.id ? ' highlight' : ''}`, id: `finding-${f.id}` },
    h('header', {}, n !== null ? h('span', { class: 'badge bad', text: String(n) }) : null, h('span', { class: 'fid', text: f.id }), h('strong', { text: f.title })),
    h('div', { class: 'muted', text: `${f.type} · ${f.category} · ${f.viewports.join(', ')} · ${f.basis}${f.source === 'model' ? ' · model observation' : ''}` }),
    h('div', { class: 'grid2' }, h('div', {}, h('label', { text: 'Status' }), statusSel), h('div', {}, h('label', { text: 'Severity' }), sevSel)));
  const notesWrap = h('div', { hidden: !state.showNotes.has(frameKey) }, h('label', { for: noteTa.id, text: 'Note (expected / actual)' }), noteTa);
  const stepsWrap = h('div', { hidden: !state.showSteps.has(frameKey) }, h('label', { for: stepsTa.id, text: 'Reproduction steps' }), stepsTa);
  notesWrap.dataset.notesFor = frameKey; stepsWrap.dataset.stepsFor = frameKey;
  box.append(notesWrap, stepsWrap);
  if (f.aiWording) box.append(h('p', { class: 'muted', text: `Impact (drafted by Claude): ${f.aiWording.impact}` }));
  if (f.measurements.length) box.append(h('p', { class: 'muted', text: 'Measured: ' + f.measurements.map((m) => `${m.property} expected ${m.expected}${m.unit}, rendered ${m.rendered}${m.unit} (${m.difference}${m.unit})`).join('; ') }));
  box.append(h('div', { class: 'actions' },
    h('button', { class: 'primary save', onclick: async () => {
      const r = await call(qa.saveFinding({ id: f.id, note: noteTa.value, steps: stepsTa.value, status: statusSel.value, severity: sevSel.value }));
      if (r) { const i = state.run!.findings.findIndex((x) => x.id === f.id); state.run!.findings[i] = r; state.dirty.delete(f.id); status.textContent = `Saved ${new Date(r.edited!.savedAt).toLocaleString()}`; updateDirtyIndicators(); toast(`${f.id} saved.`); }
    } }, 'Save changes'),
    h('button', { onclick: () => { state.dirty.delete(f.id); renderReview(); } }, 'Discard'),
    status));
  return box;
}

function updateDirtyIndicators() {
  const n = state.dirty.size;
  const el = document.getElementById('dirtySummary');
  if (el) el.textContent = n ? `${n} unsaved edit(s) — export and posting are disabled until saved or discarded.` : '';
  for (const id of ['reviewReport', 'report']) { const b = document.getElementById(id) as HTMLButtonElement | null; if (b) b.disabled = n > 0; }
}

function frameCard(fm: FrameMatch, findings: Finding[]): HTMLElement {
  const run = state.run!;
  const ev = (id: string | null) => (id ? run.evidence.find((e) => e.id === id) : undefined);
  const site = ev(fm.websiteEvidenceId);
  const confirmedMatch = fm.figma?.status === 'verified' || fm.figma?.status === 'manual';
  const fig = confirmedMatch && fm.figma?.evidenceId ? ev(fm.figma.evidenceId) : undefined;
  const pinned = findings.filter((f) => f.pin && f.pin.evidenceId === fm.websiteEvidenceId);
  const notesVisible = state.showNotes.has(fm.key);
  const stepsVisible = state.showSteps.has(fm.key);
  const matchSel = h('select', { 'aria-label': `Figma frame for ${fm.name}`, onchange: async (e: Event) => {
    const v = (e.target as HTMLSelectElement).value;
    const r = await call(qa.setFrameMatch({ frameKey: fm.key, nodeId: v || null }));
    if (r) { state.run = r; renderReview(); }
  } }, h('option', { value: '', text: 'Pending — no confirmed match' }), ...run.figmaFrames.map((x) => h('option', { value: x.nodeId, text: `${x.name} (${x.width}px)`, selected: fm.figma?.nodeId === x.nodeId && fm.figma?.status !== 'pending' })));
  const figStatus = !run.inputs.figmaUrl || run.inputs.noDesign ? h('span', { class: 'badge grey', text: 'No design (no-design mode)' }) : fm.figma?.status === 'verified' ? h('span', { class: 'badge good', text: 'Figma match verified' }) : fm.figma?.status === 'manual' ? h('span', { class: 'badge good', text: 'Figma match confirmed by reviewer' }) : h('span', { class: 'badge warn', text: 'Figma match pending' });
  const siteBox = h('div', { class: 'shot' });
  if (site) {
    const img = h('img', { src: evidenceUrl(site.file), alt: `Website screenshot: ${fm.name}` });
    const layer = h('div', { class: 'pinlayer' });
    // Spread pins that would overlap (same element / nearby coordinates) so each stays clickable.
    const placed: { x: number; y: number }[] = [];
    pinned.forEach((f, i) => {
      let x = f.pin!.x, y = f.pin!.y;
      const sizeX = 30 / Math.max(1, site.size.width), sizeY = 30 / Math.max(1, site.size.height);
      while (placed.some((p) => Math.abs(p.x - x) < sizeX && Math.abs(p.y - y) < sizeY)) x = Math.min(0.98, x + sizeX);
      placed.push({ x, y });
      layer.append(h('button', { class: 'pin', style: `left:${(x * 100).toFixed(3)}%;top:${(y * 100).toFixed(3)}%`, 'aria-label': `Open QA note ${i + 1}: ${f.id}`, 'data-finding': f.id, onclick: () => openFinding(fm.key, f.id) }, String(i + 1)));
    });
    siteBox.append(h('div', { class: 'shot-inner' }, img, layer));
  } else siteBox.append(h('div', { class: 'placeholder', text: 'No website capture.' }));
  const figBox = h('div', { class: 'shot' }, fig ? h('img', { src: evidenceUrl(fig.file), alt: `Approved Figma frame ${fm.figma?.frameName}` }) : h('div', { class: 'placeholder', text: !run.inputs.figmaUrl || run.inputs.noDesign ? 'No approved design supplied. Website evidence is retained.' : `Figma match pending${fm.figma?.frameName ? ` (suggested: “${fm.figma.frameName}”, not verified)` : ''}. Website evidence is retained; confirm or select the correct frame above.` }));
  return h('article', { class: 'card frame', id: `frame-${fm.key}`, 'data-frame': fm.key },
    h('h2', { text: fm.name }),
    h('p', { class: 'muted', text: `${fm.pageUrl} · ${fm.viewport} · ${fm.state}${fm.figma?.frameName ? ` · Figma: ${fm.figma.frameName}` : ''}` }),
    h('div', { class: 'actions' }, figStatus, run.figmaFrames.length ? matchSel : null),
    fm.figma?.reason ? h('p', { class: 'muted', text: fm.figma.reason }) : null,
    h('div', { class: 'pair' },
      h('div', {}, h('div', { class: 'shot-label', text: `Approved Figma${fm.figma?.frameName ? ` · ${fm.figma.frameName}` : ''}` }), figBox),
      h('div', {}, h('div', { class: 'shot-label', text: `Website · ${fm.viewport} · ${fm.state}` }), siteBox)),
    h('div', { class: 'actions' },
      h('button', { 'aria-expanded': String(notesVisible), class: 'toggle-notes', onclick: () => { toggleSet(state.showNotes, fm.key); renderReview(); } }, notesVisible ? 'Hide Notes' : 'Show Notes'),
      h('button', { 'aria-expanded': String(stepsVisible), class: 'toggle-steps', onclick: () => { toggleSet(state.showSteps, fm.key); renderReview(); } }, stepsVisible ? 'Hide Reproduction Steps' : 'Show Reproduction Steps')),
    findings.length ? h('div', {}, ...findings.map((f) => findingEditor(f, pinned.indexOf(f) >= 0 ? pinned.indexOf(f) + 1 : null))) : h('p', { class: 'muted', text: 'No findings for this frame.' }));
}
function toggleSet(s: Set<string>, k: string) { if (s.has(k)) s.delete(k); else s.add(k); }
function openFinding(frameKey: string, findingId: string) {
  state.showNotes.add(frameKey);
  state.highlight = findingId;
  renderReview();
  const el = document.getElementById(`note-${findingId}`);
  el?.scrollIntoView({ block: 'center' });
  (el as HTMLTextAreaElement | null)?.focus();
}

function journeyTable(list: Scenario[]): HTMLElement {
  return h('table', { id: 'journeyTable' },
    h('thead', {}, h('tr', {}, ...['ID', 'Journey', 'Scenario', 'Critical', 'Viewport · browser', 'Expected', 'Actual', 'Result', 'Issues / reason'].map((t) => h('th', { text: t })))),
    h('tbody', {}, ...list.map((s) => h('tr', {},
      h('td', { text: s.id }), h('td', { text: s.journey }), h('td', { text: s.title }), h('td', { text: s.critical ? 'Yes' : 'No' }), h('td', { text: `${s.viewport} · ${s.browser}` }),
      h('td', { text: s.expected }), h('td', { text: s.actual }), h('td', {}, resultBadge(s.result)), h('td', { text: [s.findingIds.join(', '), s.incompleteReason].filter(Boolean).join(' · ') })))));
}

function renderReview() {
  const root = $('screen-review');
  root.textContent = '';
  const run = state.run;
  if (!run) { root.append(h('p', { text: 'No run yet.' })); return; }
  const sel = (key: keyof typeof state.filters, label: string, opts: [string, string][]) => h('div', {}, h('label', { text: label }), h('select', { 'aria-label': label, onchange: (e: Event) => { state.filters[key] = (e.target as HTMLSelectElement).value; renderReview(); } }, h('option', { value: '', text: 'All' }), ...opts.map(([v, t]) => h('option', { value: v, text: t, selected: state.filters[key] === v }))));
  const pages = Array.from(new Set(run.findings.map((f) => f.pageKey)));
  root.append(h('h1', { text: 'Review QA Results' }), h('p', { class: 'muted', text: 'Review every audited frame and save edits before exporting or posting. Clicking a numbered pin opens its finding.' }));
  root.append(h('div', { class: 'actions' },
    h('button', { class: 'primary', id: 'reviewReport', onclick: exportReport, disabled: state.dirty.size > 0 }, 'Download Report'),
    h('span', { class: 'dirty', id: 'dirtySummary', text: state.dirty.size ? `${state.dirty.size} unsaved edit(s) — export and posting are disabled until saved or discarded.` : '' })));
  for (const m of run.mergeSuggestions ?? []) {
    const title = (id: string) => run.findings.find((f) => f.id === id)?.title ?? id;
    root.append(h('div', { class: 'banner merge-suggestion' },
      h('strong', { text: 'Possible duplicate (suggested by Claude): ' }), `${m.merge.map((id) => `${id} “${title(id)}”`).join(', ')} may share a root cause with ${m.keep} “${title(m.keep)}”. ${m.reason}`,
      h('div', { class: 'actions' },
        h('button', { class: 'primary', onclick: async () => { if (state.dirty.size) { toast('Save or discard edits first.'); return; } const r = await call(qa.mergeFindings(m.keep, m.merge, m.reason)); if (r) { state.run = r; state.figma = null; toast(`Merged into ${m.keep}.`); renderReview(); } } }, `Merge into ${m.keep}`),
        h('button', { onclick: async () => { const r = await call(qa.dismissMerge(m.keep)); if (r) { state.run = r; renderReview(); } } }, 'Keep separate'))));
  }
  root.append(h('div', { class: 'card filters' },
    sel('category', 'Category', ['design', 'responsive', 'functional', 'journey', 'links', 'content', 'usability', 'accessibility', 'technical'].map((c) => [c, c])),
    sel('severity', 'Severity', ['Critical', 'High', 'Medium', 'Low'].map((c) => [c, c])),
    sel('page', 'Page', pages.map((p) => [p, p])),
    sel('viewport', 'Viewport', ['desktop', 'tablet', 'mobile', 'narrow'].map((c) => [c, c]))));
  const tab = (k: typeof state.reviewTab, label: string) => h('button', { role: 'tab', 'aria-selected': String(state.reviewTab === k), id: `tab-${k}`, onclick: () => { state.reviewTab = k; renderReview(); } }, label);
  root.append(h('div', { class: 'tabs', role: 'tablist' }, tab('frames', `Frames (${run.frames.length})`), tab('cards', 'Multi-step findings'), tab('journeys', 'Journey checklist')));
  const visible = run.findings.filter(findingMatches);
  if (state.reviewTab === 'frames') {
    if (!run.frames.length) root.append(h('p', { class: 'muted', text: 'No frames were captured in this run.' }));
    for (const fm of run.frames) {
      if (state.filters.page && fm.pageKey !== state.filters.page) continue;
      if (state.filters.viewport && !fm.key.endsWith('@' + state.filters.viewport)) continue;
      root.append(frameCard(fm, visible.filter((f) => f.frameKey === fm.key)));
    }
  } else if (state.reviewTab === 'cards') {
    const loose = visible.filter((f) => !f.frameKey);
    if (!loose.length) root.append(h('p', { class: 'muted', text: 'No multi-step or unpinned findings match the filters.' }));
    for (const f of loose) {
      const evs = f.evidenceIds.map((id) => run.evidence.find((e) => e.id === id)).filter(Boolean);
      const key = f.id;
      const card = h('article', { class: 'card' },
        h('h2', { text: `${f.id} — ${f.title}` }),
        h('p', { class: 'muted', text: `${f.url} · scenarios ${f.scenarioIds.join(', ') || '—'}` }),
        h('div', { class: 'evidence-row' }, ...evs.map((e, i) => h('figure', {}, h('img', { src: evidenceUrl(e!.file), alt: e!.description }), h('figcaption', { text: `${i + 1}. ${e!.id} · ${e!.state} · ${e!.viewport}` })))),
        h('div', { class: 'actions' },
          h('button', { onclick: () => { toggleSet(state.showNotes, key); renderReview(); } }, state.showNotes.has(key) ? 'Hide Notes' : 'Show Notes'),
          h('button', { onclick: () => { toggleSet(state.showSteps, key); renderReview(); } }, state.showSteps.has(key) ? 'Hide Reproduction Steps' : 'Show Reproduction Steps')),
        findingEditor(f, null));
      root.append(card);
    }
  } else {
    const journeys = run.scenarios.filter((s) => s.source === 'journey');
    root.append(h('div', { class: 'card' }, h('h2', { text: 'Journey checklist' }), journeys.length ? journeyTable(journeys) : h('p', { class: 'muted', text: 'No customer journeys were in scope.' })));
    root.append(h('div', { class: 'card' }, h('h2', { text: 'All scenarios (coverage)' }), journeyTable(run.scenarios)));
  }
}

// ---------- Screen 3: Add Notes on Figma ----------
async function loadFigma() {
  const r = await call(qa.prepareFigma());
  if (r) { state.figma = r; state.selected = new Set(r.candidates.filter((c: any) => c.postState?.state !== 'posted').map((c: any) => c.findingId)); }
  renderPost();
}
function renderPost() {
  const root = $('screen-post');
  root.textContent = '';
  root.append(h('h1', { text: 'Add Notes on Figma' }), h('p', { class: 'muted', text: 'Only reviewed findings with a confirmed Figma frame are listed. Everything else stays in the report.' }));
  if (state.dirty.size) root.append(h('div', { class: 'banner', text: `${state.dirty.size} unsaved edit(s) in Review QA Results. Save or discard them before posting.` }));
  if (!state.figma) { root.append(h('div', { class: 'actions' }, h('button', { class: 'primary', id: 'loadFigma', onclick: loadFigma }, 'Validate frames with Figma'))); return; }
  const card = h('div', { class: 'card' }, h('h2', { text: 'Review comments' }));
  const run = state.run!;
  if (!state.figma.candidates.length) card.append(h('p', { class: 'muted', text: 'No findings have a confirmed Figma destination. Confirm frame matches in Review QA Results.' }));
  for (const c of state.figma.candidates) {
    const f = run.findings.find((x) => x.id === c.findingId);
    const post = f?.figmaPost;
    const cb = h('input', { type: 'checkbox', checked: state.selected.has(c.findingId), disabled: post?.state === 'posted' || state.posting, 'aria-label': `Select ${c.findingId}`, onchange: (e: Event) => { if ((e.target as HTMLInputElement).checked) state.selected.add(c.findingId); else state.selected.delete(c.findingId); renderPost(); } });
    const item = h('article', { class: 'finding', id: `cand-${c.findingId}` },
      h('header', {}, cb, h('span', { class: 'fid', text: c.findingId }), h('strong', { text: c.title }), post ? h('span', { class: `badge ${post.state === 'posted' ? 'good' : post.state === 'failed' ? 'bad' : 'warn'}`, text: post.state }) : null),
      h('div', { class: 'kv' }, h('span', { text: 'File' }), h('span', { text: c.fileKey }), h('span', { text: 'Frame' }), h('span', { text: `${c.frameName} (${c.nodeId})` }), h('span', { text: 'Pin location' }), h('span', { text: `x ${c.offset.x}, y ${c.offset.y} px in the frame · ${c.pinNote}` })),
      h('label', { text: 'Exact message' }), h('pre', { text: c.message }));
    if (post?.state === 'posted' && post.link) item.append(h('button', { class: 'link', onclick: () => qa.openExternal(post.link!) }, 'Open comment in Figma (add a mention there if needed)'));
    if (post?.state === 'needs-verification' || post?.state === 'unknown') item.append(h('div', { class: 'banner' }, 'The result of an earlier attempt is unknown. Check Figma, then record what you found. The app will not resend until you do.',
      h('div', { class: 'actions' }, h('button', { onclick: async () => { const r = await call(qa.resolveFigma(c.findingId, true)); if (r) { state.run = r; renderPost(); } } }, 'It is in Figma'), h('button', { onclick: async () => { const r = await call(qa.resolveFigma(c.findingId, false)); if (r) { state.run = r; renderPost(); } } }, 'It is not in Figma'))));
    if (post?.error && post.state === 'failed') item.append(h('p', { class: 'errors', text: post.error }));
    card.append(item);
  }
  if (state.figma.excluded?.length) card.append(h('details', {}, h('summary', { text: `Not posted — kept in the report (${state.figma.excluded.length})` }), h('ul', {}, ...state.figma.excluded.map((x: any) => h('li', { text: `${x.findingId}: ${x.reason}` })))));
  const send = h('button', { class: 'primary', id: 'send', disabled: state.posting || !state.selected.size || state.dirty.size > 0, onclick: () => openTagDialog() }, state.posting ? 'Posting…' : `Add Notes on Figma (${state.selected.size})`);
  card.append(h('div', { class: 'actions' }, send));
  if (state.postResults.length) card.append(h('div', { id: 'result', role: 'status' }, h('h3', { text: 'Result' }), h('table', {}, h('tbody', {}, ...state.postResults.map((r: any) => h('tr', {}, h('td', { text: r.findingId }), h('td', {}, h('span', { class: `badge ${r.outcome === 'posted' ? 'good' : r.outcome === 'failed' ? 'bad' : r.outcome === 'skipped' ? 'grey' : 'warn'}`, text: r.outcome })), h('td', { text: r.detail })))))));
  root.append(card);
}
function openTagDialog() {
  const d = $('tagDialog') as HTMLDialogElement;
  d.textContent = '';
  const fallback = h('div', { hidden: true, class: 'banner', text: 'Native @mentions and notifications have not been verified end to end for this app, so it will not tag anyone (a typed name is not a delivered notification). Post without tagging, then use “Open comment in Figma” to add the mention in Figma itself.' });
  const confirmBtn = h('button', { class: 'primary', id: 'confirm' }, `Confirm posting ${state.selected.size} note(s)`);
  const no = h('input', { type: 'radio', name: 'mention', id: 'no', checked: true, onchange: () => { fallback.hidden = true; confirmBtn.textContent = `Confirm posting ${state.selected.size} note(s)`; } });
  const yes = h('input', { type: 'radio', name: 'mention', id: 'yes', onchange: () => { fallback.hidden = false; confirmBtn.textContent = `Post ${state.selected.size} note(s) without tagging`; } });
  confirmBtn.addEventListener('click', async () => {
    if (state.posting) return;
    state.posting = true; confirmBtn.disabled = true; d.close(); renderPost();
    const r = await call(qa.publishFigma(Array.from(state.selected), state.dirty.size));
    state.posting = false;
    if (r) { state.postResults = r.results; state.run = r.record; state.selected = new Set(Array.from(state.selected).filter((id) => r.record.findings.find((f: Finding) => f.id === id)?.figmaPost?.state !== 'posted')); }
    renderPost();
  });
  d.append(h('h2', { text: 'Would you like to tag someone?' }),
    h('p', { class: 'muted', text: `${state.selected.size} selected note(s): ${Array.from(state.selected).join(', ')}` }),
    h('label', { class: 'inline' }, no, 'No, post without tagging'), h('label', { class: 'inline' }, yes, 'Yes, tag a teammate'), fallback,
    h('div', { class: 'actions' }, h('button', { id: 'cancelTag', onclick: () => d.close() }, 'Cancel'), confirmBtn));
  d.showModal();
}

// ---------- Settings ----------
async function renderSettings() {
  const root = $('screen-settings');
  root.textContent = '';
  const s = await call(qa.getSettings());
  if (!s) return;
  state.settings = s;
  root.append(h('h1', { text: 'Settings' }));
  if (!s.secureStorage) root.append(h('div', { class: 'banner', text: 'Secure OS credential storage is unavailable on this computer. Keys are kept for this session only and must be re-entered after restart.' }));
  const secretBlock = (name: string, label: string, placeholder: string) => {
    const input = h('input', { type: 'password', id: `secret-${name}`, placeholder, autocomplete: 'off' });
    const sess = h('input', { type: 'checkbox', checked: !s.secureStorage, disabled: !s.secureStorage });
    const st = s.secrets[name];
    return h('div', {}, h('label', { for: input.id, text: label }), input,
      h('label', { class: 'inline' }, sess, 'Session only (do not save on this computer)'),
      h('div', { class: 'actions' },
        h('button', { class: 'primary', onclick: async () => { const r = await call(qa.setSecret(name, input.value, sess.checked)); if (r) { input.value = ''; toast('Saved.'); renderSettings(); } } }, 'Save'),
        h('button', { onclick: async () => { await call(qa.clearSecret(name)); renderSettings(); } }, 'Remove'),
        h('span', { class: `badge ${st === 'none' ? 'warn' : 'good'}`, text: st === 'stored' ? 'Saved with OS protection' : st === 'session' ? 'Session only' : 'Not set' })));
  };
  const modelSel = h('select', { id: 'model', onchange: async (e: Event) => { await call(qa.saveSettings({ claudeModel: (e.target as HTMLSelectElement).value })); } }, h('option', { value: s.settings.claudeModel, text: s.settings.claudeModel }));
  const claudeOut = h('p', { class: 'muted', id: 'claudeResult' });
  const fallbackCb = h('input', { type: 'checkbox', checked: s.settings.serverFallback, onchange: (e: Event) => call(qa.saveSettings({ serverFallback: (e.target as HTMLInputElement).checked })) });
  root.append(h('div', { class: 'card' }, h('h2', { text: 'Claude' }),
    h('p', { class: 'muted', text: 'Use a project API key from your team’s Claude Console workspace. It is stored with OS protection and never sent anywhere except the Claude API.' }),
    secretBlock('anthropicKey', 'API key', 'sk-ant-…'),
    h('label', { for: 'model', text: 'Model (vision-capable)' }), modelSel,
    h('label', { class: 'inline' }, fallbackCb, 'Allow the API to retry a declined (refused) request on a fallback model'),
    h('div', { class: 'actions' }, h('button', { id: 'testClaude', onclick: async () => {
      claudeOut.textContent = 'Testing…';
      const r = await call(qa.testClaude());
      if (!r) { claudeOut.textContent = 'Connection failed.'; return; }
      modelSel.textContent = '';
      for (const m of r.models) modelSel.append(h('option', { value: m.id, text: `${m.name} (${m.id})`, selected: m.id === s.settings.claudeModel }));
      claudeOut.textContent = `Connected. ${r.models.length} model(s) available.${r.selectedAvailable ? '' : ' The saved model is not in the list — choose one.'}`;
    } }, 'Test connection')), claudeOut));
  const fileUrl = h('input', { id: 'figmaTestFile', value: s.settings.figmaTestFileUrl, placeholder: 'https://www.figma.com/design/… (designated test file)' });
  const figOut = h('p', { class: 'muted', id: 'figmaResult' });
  root.append(h('div', { class: 'card' }, h('h2', { text: 'Figma' }),
    h('p', { class: 'muted', text: 'Personal access token with file_content:read, file_comments:write and file_comments:read. Each teammate uses their own token.' }),
    secretBlock('figmaToken', 'Personal access token', 'figd_…'),
    h('label', { for: 'figmaTestFile', text: 'Test file URL' }), fileUrl,
    h('div', { class: 'actions' }, h('button', { id: 'testFigma', onclick: async () => {
      await call(qa.saveSettings({ figmaTestFileUrl: fileUrl.value.trim() }));
      figOut.textContent = 'Testing…';
      const r = await call(qa.testFigma(fileUrl.value.trim()));
      figOut.textContent = r ? `Connected as ${r.user}.${r.file ? ` File “${r.file.name}” has ${r.file.frames} frame(s).` : ''} ${r.commentsNote}` : 'Connection failed.';
    } }, 'Test connection')), figOut));
  const b = state.info?.browser;
  const instOut = h('pre', { id: 'installLog', hidden: true });
  root.append(h('div', { class: 'card' }, h('h2', { text: 'Browser runtime' }),
    h('p', { text: b?.chromium ? `Chromium ready. ${b.webkit ? 'WebKit available for cross-browser repeats.' : 'WebKit not installed: Safari checks will be reported as NOT TESTED.'}` : b?.detail || 'Unknown' }),
    h('div', { class: 'actions' }, h('button', { onclick: async () => {
      instOut.hidden = false; instOut.textContent = 'Installing Chromium…\n';
      const off = qa.onInstallProgress((t) => { instOut.textContent += String(t); });
      const r = await call(qa.installBrowser()); off();
      if (r) { toast('Browser runtime installed.'); state.info = await call(qa.appInfo()); renderSettings(); }
    } }, b?.chromium ? 'Reinstall Chromium' : 'Install browser runtime')), instOut));
  const num = (key: string, label: string, min: number, max: number) => h('div', {}, h('label', { text: label }), h('input', { type: 'number', min, max, value: String(s.settings[key]), onchange: (e: Event) => call(qa.saveSettings({ [key]: Number((e.target as HTMLInputElement).value) })) }));
  root.append(h('div', { class: 'card' }, h('h2', { text: 'Run options' }),
    h('div', { class: 'grid2' }, num('tolerancePx', 'Visual tolerance (px)', 0, 20), num('maxPages', 'All Scope page budget', 1, 500)),
    h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: s.settings.includeWebkit, onchange: (e: Event) => call(qa.saveSettings({ includeWebkit: (e.target as HTMLInputElement).checked })) }), 'Repeat critical journeys in WebKit when available')));
  root.append(h('div', { class: 'card' }, h('h2', { text: 'Developer' }),
    h('label', { class: 'inline' }, h('input', { type: 'checkbox', id: 'devFixtures', checked: s.settings.devFixtures || state.info?.devFixtures, onchange: async (e: Event) => { await call(qa.saveSettings({ devFixtures: (e.target as HTMLInputElement).checked })); state.info = await call(qa.appInfo()); state.form = null; applyInfo(); } }), 'Development fixtures mode (controlled storefront + stubbed Claude/Figma; clearly labelled, not for real QA)')));
}

function applyInfo() {
  const i = state.info;
  $('modeBadge').textContent = i?.devFixtures ? 'Development fixtures mode' : `v${i?.version ?? ''}`;
  $('modeBadge').className = `badge${i?.devFixtures ? ' warn' : ''}`;
  $('scriptInfo').textContent = i ? `QA script ${i.script.file}\nsha256 ${i.script.sha256.slice(0, 12)}… · ${i.script.sections} sections` : '';
}

// ---------- boot ----------
async function boot() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('aside button[data-screen]')) b.addEventListener('click', () => { if (state.screen === 'post' && b.dataset.screen === 'post') return; setScreen(b.dataset.screen!); if (b.dataset.screen === 'post' && !state.figma) loadFigma(); });
  state.info = await call(qa.appInfo());
  applyInfo();
  state.run = (await call(qa.getRun())) ?? null;
  state.running = state.run?.status === 'running';
  qa.onProgress((ev: RunProgressEvent) => { state.progress = ev; state.running = true; if (ev.stage !== 'awaiting-login') state.awaitingLogin = false; if (state.screen === 'start') { const old = document.getElementById('status'); const fresh = renderStatus(); if (old) old.replaceWith(fresh); else $('screen-start').append(fresh); } });
  qa.onAwaitingLogin(() => { state.awaitingLogin = true; render(); });
  qa.onError((msg: string) => toast(`Run error: ${msg}`, 8000));
  qa.onFinished((rec: RunRecord | null) => { state.running = false; state.awaitingLogin = false; state.run = rec; state.progress = null; render(); });
  window.addEventListener('beforeunload', (e) => { if (state.dirty.size) { e.preventDefault(); e.returnValue = ''; } });
  render();
}
boot();
