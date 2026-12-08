import fs from 'node:fs';
import path from 'node:path';
import type { Evidence, Finding, RunInputs, RunRecord, Scenario, Stage, ViewportSpec } from './types';
import type { LoadedScript } from './script';
import { newId, pad } from './util';

/**
 * Holds the single current-run record and its private evidence folder.
 * There is deliberately no run history: clearing deletes the folder.
 */
export class RunStore {
  readonly dir: string;
  record: RunRecord | null = null;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(baseDir: string) {
    this.dir = path.join(baseDir, 'current-run');
  }

  get evidenceDir() { return path.join(this.dir, 'evidence'); }
  get file() { return path.join(this.dir, 'run.json'); }

  load(): RunRecord | null {
    try {
      const rec = JSON.parse(fs.readFileSync(this.file, 'utf8')) as RunRecord;
      if (rec.status === 'running') {
        // The app closed mid-run: keep partial coverage, mark it truthfully.
        rec.status = 'partial';
        rec.stage = 'canceled';
        rec.limitations.push('The app was closed while the run was in progress. Coverage below is partial.');
      }
      for (const f of rec.findings) {
        // A post that was in flight when the app closed has an unknown outcome: never resend blindly.
        if (f.figmaPost?.state === 'posting') f.figmaPost.state = 'unknown';
      }
      this.record = rec;
      return rec;
    } catch { this.record = null; return null; }
  }

  create(inputs: RunInputs, script: LoadedScript, devFixtures: boolean, viewports: ViewportSpec[]): RunRecord {
    if (fs.existsSync(this.dir)) fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.evidenceDir, { recursive: true });
    const now = new Date().toISOString();
    this.record = {
      schemaVersion: 1,
      id: newId('run-'),
      createdAt: now,
      devFixtures,
      inputs,
      script: { file: path.basename(script.file), sha256: script.sha256, chars: script.text.length, sections: script.sections.length },
      stage: 'validating',
      status: 'running',
      progress: { startedAt: now, finishedAt: null, elapsedMs: 0, pagesDiscovered: 0, controlsDiscovered: 0, queueRemaining: 0, scenariosTotal: 0, scenariosDone: 0, scenariosAddedByDiscovery: 0, currentActivity: 'Validating inputs' },
      environment: { browsers: [], viewports, emulation: 'Device emulation in desktop browser engines: desktop 1440×900; tablet uses the iPad Mini profile (768×1024, 2× density, touch, mobile user agent); mobile uses the iPhone X profile (375×812, 3× density, touch, mobile user agent). Not physical devices.', os: process.platform, locale: 'en-US' },
      inventory: { pages: [], elements: [], journeys: [], omitted: [], queue: [], sampling: [] },
      scenarios: [], routeChecks: [], findings: [], evidence: [], frames: [], figmaFrames: [],
      passedChecks: [], limitations: [],
      model: { name: null, calls: 0, errors: [], assessment: null, rejectedActions: [] },
      clarification: null,
      verdict: null,
      log: [],
    };
    this.saveNow();
    return this.record;
  }

  get rec(): RunRecord {
    if (!this.record) throw new Error('No current run.');
    return this.record;
  }

  setStage(stage: Stage, activity?: string) {
    this.rec.stage = stage;
    if (activity) this.rec.progress.currentActivity = activity;
    this.scheduleSave();
  }

  log(level: 'info' | 'warn' | 'error', message: string) {
    this.rec.log.push({ at: new Date().toISOString(), level, message });
    if (this.rec.log.length > 2000) this.rec.log.splice(0, this.rec.log.length - 2000);
    this.scheduleSave();
  }

  addEvidence(e: Omit<Evidence, 'id' | 'capturedAt'>): Evidence {
    const ev: Evidence = { ...e, id: `EV-${pad(this.rec.evidence.length + 1, 4)}`, capturedAt: new Date().toISOString() };
    this.rec.evidence.push(ev);
    this.scheduleSave();
    return ev;
  }

  newEvidenceFile(ext: 'png' | 'jpg' = 'png'): { rel: string; abs: string } {
    const rel = path.posix.join('evidence', `${newId()}.${ext}`);
    return { rel, abs: path.join(this.dir, rel) };
  }

  addScenario(s: Omit<Scenario, 'id'>): Scenario {
    const sc: Scenario = { ...s, id: `SC-${pad(this.rec.scenarios.length + 1)}` };
    this.rec.scenarios.push(sc);
    this.recount();
    return sc;
  }

  recount() {
    const r = this.rec;
    r.progress.scenariosTotal = r.scenarios.length;
    r.progress.scenariosDone = r.scenarios.filter((s) => s.completedAt !== null).length;
    this.scheduleSave();
  }

  /** Adds a finding or merges into an existing one with the same root cause (Section 26). */
  addFinding(f: Omit<Finding, 'id'>): Finding {
    const existing = this.rec.findings.find((x) => x.dedupeKey === f.dedupeKey);
    if (existing) {
      for (const v of f.viewports) if (!existing.viewports.includes(v)) existing.viewports.push(v);
      if (f.browser && !existing.browser.includes(f.browser)) existing.browser += `, ${f.browser}`;
      for (const s of f.scenarioIds) if (!existing.scenarioIds.includes(s)) existing.scenarioIds.push(s);
      for (const e of f.evidenceIds) if (!existing.evidenceIds.includes(e)) existing.evidenceIds.push(e);
      for (const m of f.measurements) existing.measurements.push(m);
      if (!existing.original.note.includes(`Also observed at ${f.viewports.join(', ')}`) && f.viewports.some((v) => !existing.original.note.includes(v))) {
        existing.original.note += `\nAlso observed at: ${f.viewports.join(', ')}.`;
      }
      this.scheduleSave();
      return existing;
    }
    const finding: Finding = { ...f, id: `QA-${pad(this.rec.findings.length + 1)}` };
    this.rec.findings.push(finding);
    this.scheduleSave();
    return finding;
  }

  /** Merge findings that share a root cause into one (reviewer-approved). Evidence, viewports and scenarios are kept. */
  mergeFindings(keepId: string, mergeIds: string[], reason: string) {
    const rec = this.rec;
    const keep = rec.findings.find((f) => f.id === keepId);
    if (!keep) throw new Error(`Finding ${keepId} not found`);
    for (const id of mergeIds) {
      if (id === keepId) continue;
      const f = rec.findings.find((x) => x.id === id);
      if (!f) continue;
      for (const v of f.viewports) if (!keep.viewports.includes(v)) keep.viewports.push(v);
      for (const e of f.evidenceIds) if (!keep.evidenceIds.includes(e)) keep.evidenceIds.push(e);
      for (const sc of f.scenarioIds) if (!keep.scenarioIds.includes(sc)) keep.scenarioIds.push(sc);
      keep.measurements.push(...f.measurements);
      keep.original.note += `\nMerged ${f.id} (${f.title}) — same root cause.`;
      for (const s of rec.scenarios) s.findingIds = Array.from(new Set(s.findingIds.map((x) => (x === id ? keepId : x))));
      for (const fm of rec.frames) fm.findingIds = Array.from(new Set(fm.findingIds.map((x) => (x === id ? keepId : x))));
      rec.findings = rec.findings.filter((x) => x.id !== id);
      (rec.merges ??= []).push({ from: id, into: keepId, reason, at: new Date().toISOString() });
    }
    rec.mergeSuggestions = (rec.mergeSuggestions ?? []).filter((m) => m.keep !== keepId && !mergeIds.includes(m.keep));
    this.saveNow();
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveNow(); }, 250);
  }

  saveNow() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    if (!this.record) return;
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.record, null, 1));
    fs.renameSync(tmp, this.file);
  }

  clear() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    this.record = null;
    if (fs.existsSync(this.dir)) fs.rmSync(this.dir, { recursive: true, force: true });
  }

  /** Resolve an evidence file path, refusing anything outside the run folder. */
  resolveEvidence(rel: string): string | null {
    const abs = path.resolve(this.dir, rel);
    if (!abs.startsWith(path.resolve(this.evidenceDir) + path.sep)) return null;
    return fs.existsSync(abs) ? abs : null;
  }
}
