import type { Category, Finding, FindingStatus, FindingType, Measurement, Pin, Severity } from './types';

export interface FindingInput {
  title: string;
  status?: FindingStatus;
  type: FindingType;
  category: Category;
  severity: Severity;
  area: string;
  url: string;
  pageKey: string;
  browser: string;
  viewports: string[];
  preconditions?: string;
  expected: string;
  actual: string;
  steps: string[];
  impact: string;
  recommendation: string;
  reproducibility?: Finding['reproducibility'];
  evidenceIds?: string[];
  pin?: Pin | null;
  measurements?: Measurement[];
  basis?: Finding['basis'];
  source?: Finding['source'];
  scenarioIds?: string[];
  dedupeKey: string;
}

export function composeNote(expected: string, actual: string): string {
  return `Expected: ${expected}\nActual: ${actual}`;
}

export function composeSteps(steps: string[]): string {
  return steps.map((s, i) => `${i + 1}. ${s.replace(/^\d+\.\s*/, '')}`).join('\n');
}

/** Split a (possibly edited) note back into expected / actual parts for the report. */
export function splitNote(note: string): { expected: string | null; actual: string; extra: string } {
  const exp = note.match(/^\s*Expected[^:]*:\s*([\s\S]*?)(?=^\s*Actual[^:]*:|$(?![\s\S]))/im);
  const act = note.match(/^\s*Actual[^:]*:\s*([\s\S]*)$/im);
  if (exp && act) return { expected: exp[1].trim(), actual: act[1].trim(), extra: '' };
  return { expected: null, actual: note.trim(), extra: '' };
}

export function makeFinding(i: FindingInput): Omit<Finding, 'id'> {
  return {
    title: i.title,
    status: i.status ?? 'CONFIRMED ISSUE',
    type: i.type,
    category: i.category,
    severity: i.severity,
    area: i.area,
    url: i.url,
    pageKey: i.pageKey,
    browser: i.browser,
    viewports: [...i.viewports],
    preconditions: i.preconditions ?? '',
    expected: i.expected,
    actual: i.actual,
    impact: i.impact,
    recommendation: i.recommendation,
    reproducibility: i.reproducibility ?? 'Always',
    original: { note: composeNote(i.expected, i.actual), steps: composeSteps(i.steps) },
    edited: null,
    evidenceIds: i.evidenceIds ?? [],
    pin: i.pin ?? null,
    measurements: i.measurements ?? [],
    basis: i.basis ?? 'observed',
    source: i.source ?? 'automated',
    scenarioIds: i.scenarioIds ?? [],
    frameKey: null,
    figmaPin: null,
    figmaPost: null,
    dedupeKey: i.dedupeKey,
  };
}

export function currentNote(f: Finding): string { return f.edited?.note ?? f.original.note; }
export function currentSteps(f: Finding): string { return f.edited?.steps ?? f.original.steps; }

export const SEVERITY_ORDER: Record<Severity, number> = { Critical: 0, High: 1, Medium: 2, Low: 3 };

export function sortFindings(list: Finding[]): Finding[] {
  return [...list].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id.localeCompare(b.id));
}

export function pinFor(evidence: { id: string; size: { width: number; height: number }; viewport: string; state: string }, bounds: { x: number; y: number; width: number; height: number }): Pin | null {
  const { width, height } = evidence.size;
  if (!width || !height) return null;
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + Math.min(bounds.height / 2, 40);
  if (cx < 0 || cy < 0 || cy > height) return null;
  return {
    evidenceId: evidence.id,
    x: Math.min(1, Math.max(0, cx / width)),
    y: Math.min(1, Math.max(0, cy / height)),
    viewport: evidence.viewport,
    state: evidence.state,
    bounds,
  };
}
