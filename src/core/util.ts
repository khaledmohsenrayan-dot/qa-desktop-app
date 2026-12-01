import crypto from 'node:crypto';

export const SENSITIVE_PARAM_PATTERN = /(token|key|secret|password|passwd|pwd|auth|sig|signature|session|code|preview|share|access|hash|_ab|_fd|_sc)/i;

/**
 * Redact sensitive query values from a URL for user-facing diagnostics and evidence.
 * Every parameter that appeared on the private preview URL is treated as sensitive,
 * plus anything matching common secret names. The real URL is only kept in the run record.
 */
export function redactUrl(raw: string, extraSensitive: Iterable<string> = []): string {
  let u: URL;
  try { u = new URL(raw); } catch { return raw.replace(/([?&][^=&#]+=)[^&#]*/g, '$1•••'); }
  const extra = new Set(Array.from(extraSensitive, (k) => k.toLowerCase()));
  if (u.username || u.password) { u.username = u.username ? '•••' : ''; u.password = u.password ? '•••' : ''; }
  const keys = Array.from(new Set(u.searchParams.keys()));
  for (const k of keys) {
    if (extra.has(k.toLowerCase()) || SENSITIVE_PARAM_PATTERN.test(k)) {
      u.searchParams.set(k, 'REDACTED');
    }
  }
  return u.toString().replace(/REDACTED/g, '•••');
}

/** Redact secret-looking substrings from free text (logs, error messages). */
export function redactText(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join('•••');
  out = out.replace(/sk-ant-[A-Za-z0-9_-]{6,}/g, 'sk-ant-•••');
  out = out.replace(/figd_[A-Za-z0-9_-]{6,}/g, 'figd_•••');
  out = out.replace(/(x-api-key|x-figma-token|authorization)(["':\s]+)[^\s"',}]+/gi, '$1$2•••');
  return out;
}

/** Carry the private preview query parameters across same-origin navigations within the run. */
export function withPreviewParams(target: string, preview: string): string {
  try {
    const t = new URL(target);
    const p = new URL(preview);
    if (t.origin !== p.origin) return target;
    for (const [k, v] of p.searchParams) if (!t.searchParams.has(k)) t.searchParams.set(k, v);
    return t.toString();
  } catch { return target; }
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function newId(prefix = ''): string {
  return prefix + crypto.randomBytes(6).toString('hex');
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function normalizeText(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/[’‘]/g, "'").replace(/[“”]/g, '"').trim().toLowerCase();
}

/** Levenshtein distance, bounded for short strings. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 20) return Math.abs(m - n);
  const dp = new Array(n + 1).fill(0).map((_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[n];
}

export function pathKey(url: string): string {
  try { const u = new URL(url); return u.pathname.replace(/\/+$/, '') || '/'; } catch { return url; }
}

export function sameOrigin(a: string, b: string): boolean {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

export function isHttpUrl(s: string): boolean {
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}

export function pad(n: number, width = 3): string { return String(n).padStart(width, '0'); }
