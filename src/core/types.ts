// Shared data model for the single "current run" record.

export type ScopeMode = 'all' | 'specific';

/** Result vocabulary from the QA script, Section 31.B. */
export const SCENARIO_RESULTS = [
  'PASS', 'FAIL', 'PARTIALLY VERIFIED', 'BLOCKED', 'NOT TESTED', 'NOT APPLICABLE', 'NEEDS CONFIRMATION',
] as const;
export type ScenarioResult = (typeof SCENARIO_RESULTS)[number];

/** Finding status vocabulary from Section 23. */
export const FINDING_STATUSES = ['CONFIRMED ISSUE', 'NEEDS CONFIRMATION', 'RECOMMENDATION', 'OUT-OF-SCOPE OBSERVATION'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

/** Finding TYPE vocabulary from Section 23. */
export const FINDING_TYPES = [
  'Functional', 'Design/Figma Mismatch', 'Responsive', 'Visual/UI', 'Content', 'UX/Usability',
  'Accessibility', 'Technical', 'Cross-Browser', 'Performance', 'Other',
] as const;
export type FindingType = (typeof FINDING_TYPES)[number];

/** Review-screen filter categories (spec: Screen 2). */
export const CATEGORIES = ['design', 'responsive', 'functional', 'journey', 'links', 'content', 'usability', 'accessibility', 'technical'] as const;
export type Category = (typeof CATEGORIES)[number];

export const SEVERITIES = ['Critical', 'High', 'Medium', 'Low'] as const;
export type Severity = (typeof SEVERITIES)[number];

export type Verdict =
  | 'PASS — Ready for next review/production stage'
  | 'PASS WITH MINOR ISSUES — No major blocker; minor fixes remain'
  | 'NEEDS FIXES — Another QA round required'
  | 'FAIL — Major issues prevent progression'
  | 'BLOCKED — QA could not be completed';

export type Stage =
  | 'idle' | 'validating' | 'awaiting-login' | 'discover' | 'test' | 'compare' | 'verify' | 'report'
  | 'complete' | 'canceled' | 'failed';

export interface ViewportSpec { name: 'desktop' | 'tablet' | 'mobile' | 'narrow'; width: number; height: number }

export const DEFAULT_VIEWPORTS: ViewportSpec[] = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'mobile', width: 375, height: 812 },
];
export const NARROW_VIEWPORT: ViewportSpec = { name: 'narrow', width: 320, height: 640 };

export interface Rect { x: number; y: number; width: number; height: number }

export interface Evidence {
  id: string;
  kind: 'screenshot' | 'figma';
  /** Path relative to the run folder. */
  file: string;
  /** User-facing URL (sensitive query values redacted). */
  url: string;
  viewport: string;
  state: string;
  browser: string;
  capturedAt: string;
  fullPage: boolean;
  /** CSS pixel size of the captured image area. */
  size: { width: number; height: number };
  description: string;
}

export interface Pin {
  evidenceId: string;
  /** Normalized 0..1 coordinates relative to the screenshot. */
  x: number;
  y: number;
  viewport: string;
  state: string;
  /** Element bounds in screenshot CSS pixels. */
  bounds: Rect;
}

export interface FigmaRef {
  fileKey: string;
  nodeId: string;
  frameName: string;
}

export interface Measurement {
  id: string;
  property: string;
  expected: number | string;
  rendered: number | string;
  difference: string;
  unit: string;
  viewport: string;
  measured: boolean;
}

export interface FigmaPostState {
  state: 'posting' | 'posted' | 'failed' | 'unknown' | 'needs-verification';
  commentId?: string;
  link?: string;
  error?: string;
  attemptedAt: string;
  marker: string;
}

export interface Finding {
  id: string; // QA-001
  title: string;
  status: FindingStatus;
  type: FindingType;
  category: Category;
  severity: Severity;
  area: string;
  url: string; // redacted
  pageKey: string;
  browser: string;
  viewports: string[];
  preconditions: string;
  expected: string;
  actual: string;
  impact: string;
  recommendation: string;
  reproducibility: 'Always' | 'Intermittent' | 'Observed Once';
  /** Automated (original) note + steps. Never mutated after creation. */
  original: { note: string; steps: string };
  /** Saved reviewer edits; authoritative for export and posting. */
  edited: { note: string; steps: string; savedAt: string } | null;
  evidenceIds: string[];
  pin: Pin | null;
  measurements: Measurement[];
  basis: 'measured' | 'observed' | 'visual-only';
  source: 'automated' | 'model';
  scenarioIds: string[];
  frameKey: string | null;
  /** Frame-relative offset for the Figma comment, confirmed against the design node. */
  figmaPin: { nodeId: string; offset: { x: number; y: number }; confirmed: boolean } | null;
  figmaPost: FigmaPostState | null;
  dedupeKey: string;
  /** Clearer impact/correction wording drafted by Claude (facts unchanged). Preferred in the report when present. */
  aiWording?: { impact: string; recommendation: string } | null;
}

export interface Scenario {
  id: string; // SC-001
  journey: string;
  page: string;
  title: string;
  critical: boolean;
  preconditions: string;
  route: string[];
  steps: string[];
  expected: string;
  actual: string;
  viewport: string;
  browser: string;
  evidenceIds: string[];
  result: ScenarioResult;
  findingIds: string[];
  lastVerifiedStep: string;
  incompleteReason: string;
  source: 'baseline' | 'journey' | 'model-proposed';
  /** Set when the scenario finished (any result). Planned scenarios have null. */
  completedAt: string | null;
}

export interface RouteCheck {
  from: string;
  linkText: string;
  url: string; // redacted
  status: number | null;
  finalUrl: string | null;
  external: boolean;
  result: ScenarioResult;
  note: string;
}

export interface InventoryPage {
  key: string;
  url: string; // redacted, user facing
  rawUrl: string; // kept in run record only, never shown or sent to the model
  type: 'home' | 'collection' | 'product' | 'cart' | 'search' | 'content' | 'checkout' | 'other';
  title: string;
  template: string;
  source: 'entry' | 'link' | 'sitemap' | 'redirect' | 'scope' | 'extra';
  status: number | null;
  audited: boolean;
  sampledAs?: string;
}

export interface InventoryElement {
  id: string;
  pageKey: string;
  pageUrl: string;
  kind: 'link' | 'button' | 'toggle' | 'input' | 'select' | 'form' | 'image' | 'variant' | 'add-to-cart' | 'search' | 'promo' | 'currency' | 'menu-toggle';
  label: string;
  selector: string;
  region: 'header' | 'nav' | 'main' | 'footer' | 'other';
  href?: string;
}

export interface FrameMatch {
  key: string;
  name: string;
  pageKey: string;
  pageUrl: string;
  viewport: string;
  state: string;
  websiteEvidenceId: string | null;
  figma: (FigmaRef & { evidenceId: string | null; width: number; height: number; status: 'verified' | 'pending' | 'manual' | 'unavailable' | 'suggested'; reason: string }) | null;
  findingIds: string[];
}

export interface RunInputs {
  siteUrl: string;
  figmaUrl: string | null;
  noDesign: boolean;
  scopeMode: ScopeMode;
  scopeText: string;
  extraUrls: string[];
  market: string;
  fixturesNote: string;
  promoCode: string;
  loginRequired: boolean;
  maxPages: number;
  includeWebkit: boolean;
}

export interface RunEventLog { at: string; level: 'info' | 'warn' | 'error'; message: string }

export interface RunRecord {
  schemaVersion: 1;
  id: string;
  createdAt: string;
  devFixtures: boolean;
  inputs: RunInputs;
  script: { file: string; sha256: string; chars: number; sections: number };
  stage: Stage;
  status: 'running' | 'complete' | 'partial' | 'canceled' | 'failed';
  progress: {
    startedAt: string;
    finishedAt: string | null;
    elapsedMs: number;
    pagesDiscovered: number;
    controlsDiscovered: number;
    queueRemaining: number;
    scenariosTotal: number;
    scenariosDone: number;
    scenariosAddedByDiscovery: number;
    currentActivity: string;
  };
  environment: { browsers: string[]; viewports: ViewportSpec[]; emulation: string; os: string; locale: string };
  inventory: {
    pages: InventoryPage[];
    elements: InventoryElement[];
    journeys: string[];
    omitted: string[];
    queue: string[];
    sampling: string[];
  };
  scenarios: Scenario[];
  routeChecks: RouteCheck[];
  findings: Finding[];
  evidence: Evidence[];
  frames: FrameMatch[];
  figmaFrames: { nodeId: string; name: string; width: number; height: number }[];
  passedChecks: string[];
  limitations: string[];
  model: { name: string | null; calls: number; errors: string[]; assessment: string | null; rejectedActions: string[] };
  clarification: string | null;
  /** Claude-suggested consolidations awaiting reviewer approval (Section 26). */
  mergeSuggestions?: { keep: string; merge: string[]; reason: string }[];
  /** Applied consolidations (merged finding IDs no longer exist as separate findings). */
  merges?: { from: string; into: string; reason: string; at: string }[];
  verdict: Verdict | null;
  log: RunEventLog[];
}

/** Lightweight progress event pushed to the renderer. */
export interface RunProgressEvent {
  stage: Stage;
  status: RunRecord['status'];
  elapsedMs: number;
  pagesDiscovered: number;
  controlsDiscovered: number;
  queueRemaining: number;
  scenariosTotal: number;
  scenariosDone: number;
  scenariosAddedByDiscovery: number;
  currentActivity: string;
  lastLog?: RunEventLog;
}
