import { DEFAULT_VIEWPORTS, type ScopeMode, type ViewportSpec } from './types';
import { isHttpUrl } from './util';

export type TargetKind = 'home' | 'collection' | 'product' | 'cart' | 'search' | 'checkout' | 'promotion' | 'market' | 'url' | 'named';
export type ComponentKind = 'header' | 'navigation' | 'footer' | 'search' | 'hero' | 'faq' | 'menu';

export interface ScopeTarget { kind: TargetKind; label: string; url?: string }

export interface ScopePlan {
  mode: ScopeMode;
  /** Each journey is an ordered list of connected steps ("Homepage → Product → Cart"). */
  journeys: ScopeTarget[][];
  /** Standalone pages/URLs in scope. */
  pages: ScopeTarget[];
  components: ComponentKind[];
  viewports: ViewportSpec[];
  /** True when only one page (and its controls/link outcomes) is in scope. */
  singlePage: boolean;
  /** Tokens that could not be mapped yet; resolved after inspection or turned into a clarification. */
  unresolved: string[];
  summary: string;
}

const KIND_WORDS: [TargetKind, RegExp][] = [
  ['checkout', /\bcheck\s?out\b/i],
  ['cart', /\b(cart|bag|basket|mini[- ]?cart)\b/i],
  ['product', /\b(product|pdp|item page|product detail)s?\b/i],
  ['collection', /\b(collection|category|categories|plp|listing|shop all|catalog)s?\b/i],
  ['search', /\bsearch\b/i],
  ['promotion', /\b(promo|promotion|discount|coupon)s?\b/i],
  ['market', /\b(market|currency|locale|country|region)s?\b/i],
  ['home', /\b(home\s?page|home|landing)\b/i],
];
const COMPONENT_WORDS: [ComponentKind, RegExp][] = [
  ['header', /\bheader\b/i],
  ['navigation', /\b(navigation|nav|mega ?menu)\b/i],
  ['footer', /\bfooter\b/i],
  ['hero', /\bhero\b/i],
  ['faq', /\b(faq|accordion)s?\b/i],
  ['menu', /\bmobile menu\b/i],
];

function classify(step: string, siteUrl: string): ScopeTarget {
  const s = step.trim();
  if (isHttpUrl(s)) return { kind: 'url', label: s, url: s };
  if (s.startsWith('/')) {
    try { return { kind: 'url', label: s, url: new URL(s, siteUrl).toString() }; } catch { /* fallthrough */ }
  }
  for (const [kind, re] of KIND_WORDS) if (re.test(s)) return { kind, label: s };
  return { kind: 'named', label: s };
}

export function parseScope(mode: ScopeMode, text: string, siteUrl: string, extraUrls: string[] = []): ScopePlan {
  const extras: ScopeTarget[] = extraUrls.filter(Boolean).map((u) => classify(u, siteUrl));
  if (mode === 'all') {
    return {
      mode, journeys: [], pages: [{ kind: 'home', label: 'Entry URL', url: siteUrl }, ...extras],
      components: [], viewports: DEFAULT_VIEWPORTS, singlePage: false, unresolved: [],
      summary: 'All Scope: reachable pages, controls, links and customer journeys across the authorized preview.',
    };
  }
  const raw = text.trim();
  if (!raw) throw new Error('Specific Scope needs a description, for example “Homepage” or “Homepage → Product → Cart”.');

  const viewports = DEFAULT_VIEWPORTS.filter((v) => new RegExp(`\\b${v.name}\\b`, 'i').test(raw));
  const components: ComponentKind[] = [];
  for (const [c, re] of COMPONENT_WORDS) if (re.test(raw)) components.push(c);

  const journeys: ScopeTarget[][] = [];
  const pages: ScopeTarget[] = [];
  const unresolved: string[] = [];
  const items = raw.split(/\n|;|,(?![^()]*\))/).map((x) => x.trim()).filter(Boolean);
  for (const item of items) {
    // strip viewport qualifiers ("on desktop and mobile")
    const cleaned = item.replace(/\b(on|at|for)\s+(desktop|tablet|mobile)(\s*(and|&|,)\s*(desktop|tablet|mobile))*\b/gi, '').trim();
    const steps = cleaned.split(/\s*(?:→|->|=>|›|»|\s>\s)\s*/).map((x) => x.trim()).filter(Boolean);
    if (!steps.length) continue;
    const targets = steps.map((st) => classify(st, siteUrl));
    for (const t of targets) {
      if (t.kind === 'named') {
        // A component-only item ("Header and Navigation") is a component on the homepage.
        const compOnly = COMPONENT_WORDS.some(([, re]) => re.test(t.label));
        if (compOnly) { t.kind = 'home'; t.label = `${t.label} (homepage components)`; } else unresolved.push(t.label);
      }
    }
    if (targets.length > 1) journeys.push(targets);
    else pages.push(targets[0]);
  }
  pages.push(...extras);
  const singlePage = journeys.length === 0 && pages.length === 1;
  const summary = [
    journeys.length ? `Journeys: ${journeys.map((j) => j.map((t) => t.label).join(' → ')).join('; ')}` : '',
    pages.length ? `Pages: ${pages.map((p) => p.label).join(', ')}` : '',
    components.length ? `Components: ${components.join(', ')}` : '',
  ].filter(Boolean).join('. ');
  return { mode, journeys, pages, components, viewports: viewports.length ? viewports : DEFAULT_VIEWPORTS, singlePage, unresolved, summary: `Specific Scope — ${summary}` };
}
