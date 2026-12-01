import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { CATEGORIES, FINDING_STATUSES, FINDING_TYPES, SEVERITIES } from '../types';
import { redactText, sleep } from '../util';

export const DEFAULT_MODEL = 'claude-opus-5-5';

export const CompareSchema = z.object({
  observations: z.array(z.object({
    captureId: z.string(),
    title: z.string(),
    category: z.enum(CATEGORIES),
    type: z.enum(FINDING_TYPES),
    severity: z.enum(SEVERITIES),
    status: z.enum(FINDING_STATUSES),
    expected: z.string(),
    actual: z.string(),
    evidenceBasis: z.enum(['measured', 'visual-only']),
    measurementIds: z.array(z.string()),
    region: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).nullable(),
    recommendation: z.string(),
  })),
});
export type CompareOutput = z.infer<typeof CompareSchema>;

export const ACTION_TYPES = ['click', 'hover', 'press_key', 'fill_search', 'select_option', 'scroll_into_view'] as const;
export const VerifySchema = z.object({
  assessment: z.string(),
  proposedActions: z.array(z.object({
    type: z.enum(ACTION_TYPES),
    elementId: z.string(),
    value: z.string().nullable(),
    pageUrl: z.string(),
    reason: z.string(),
  })),
  duplicates: z.array(z.object({ keep: z.string(), merge: z.array(z.string()), reason: z.string() })),
  severityNotes: z.array(z.object({ findingId: z.string(), suggestedSeverity: z.enum(SEVERITIES), reason: z.string() })),
});
export type VerifyOutput = z.infer<typeof VerifySchema>;

export interface ClaudeOptions {
  apiKey: string;
  model: string;
  baseURL?: string;
  /** Server-side refusal fallback (beta). Lets the API re-run a declined request on a fallback model. */
  serverFallback: boolean;
  timeoutMs?: number;
}

export class ModelError extends Error {
  constructor(message: string, readonly kind: 'auth' | 'rate-limit' | 'timeout' | 'refusal' | 'invalid-output' | 'unavailable' | 'other') { super(message); this.name = 'ModelError'; }
}

function classify(e: unknown, secrets: string[]): ModelError {
  if (e instanceof ModelError) return e;
  const msg = redactText(String((e as Error)?.message || e), secrets);
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new ModelError(`Claude rejected the API key or permissions: ${msg}`, 'auth');
  if (e instanceof Anthropic.RateLimitError) return new ModelError(`Claude rate limit reached: ${msg}`, 'rate-limit');
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new ModelError('Claude request timed out.', 'timeout');
  if (e instanceof Anthropic.NotFoundError) return new ModelError(`Model not available: ${msg}`, 'unavailable');
  if (e instanceof Anthropic.APIConnectionError) return new ModelError(`Could not reach the Claude API: ${msg}`, 'unavailable');
  if (e instanceof Anthropic.InternalServerError || (e instanceof Anthropic.APIError && (e.status ?? 0) >= 500)) return new ModelError(`Claude API error: ${msg}`, 'unavailable');
  return new ModelError(msg, 'other');
}

export async function listModels(apiKey: string, baseURL?: string): Promise<{ id: string; name: string }[]> {
  const client = new Anthropic({ apiKey, baseURL, maxRetries: 1, timeout: 20000 });
  try {
    const out: { id: string; name: string }[] = [];
    for await (const m of client.models.list({ limit: 100 })) out.push({ id: m.id, name: m.display_name });
    return out;
  } catch (e) { throw classify(e, [apiKey]); }
}

/**
 * Thin, schema-validated wrapper around the Messages API. Trusted instructions (the QA script)
 * go in `system`; page/Figma content and screenshots go in clearly delimited DATA blocks.
 */
export class ClaudeAnalyzer {
  private client: Anthropic;
  calls = 0;
  constructor(private readonly opts: ClaudeOptions) {
    // SDK retries 408/409/429/5xx and connection errors with backoff (bounded).
    this.client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL, maxRetries: 3, timeout: opts.timeoutMs ?? 180_000 });
  }

  private async call<S extends z.ZodType>(schema: S, system: string, content: Anthropic.Beta.Messages.BetaContentBlockParam[], signal?: AbortSignal): Promise<z.infer<S>> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.calls++;
        const res = await this.client.beta.messages.parse({
          model: this.opts.model,
          max_tokens: 16000,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content }],
          output_config: { effort: 'medium', format: betaZodOutputFormat(schema) },
          ...(this.opts.serverFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        }, { signal });
        if (res.stop_reason === 'refusal') throw new ModelError('Claude declined this analysis request (refusal). The run continues with browser evidence only.', 'refusal');
        if (res.stop_reason === 'max_tokens') throw new ModelError('Claude output was truncated (max_tokens).', 'invalid-output');
        const parsed = res.parsed_output;
        if (!parsed) throw new ModelError('Claude returned output that does not match the schema.', 'invalid-output');
        return schema.parse(parsed);
      } catch (e) {
        if (signal?.aborted) throw e;
        lastErr = e;
        const me = classify(e, [this.opts.apiKey]);
        if (me.kind === 'invalid-output' && attempt === 0) { await sleep(500); continue; }
        throw me;
      }
    }
    throw classify(lastErr, [this.opts.apiKey]);
  }

  compare(system: string, args: { frameName: string; sitePng: Buffer; figmaPng: Buffer | null; facts: unknown }, signal?: AbortSignal) {
    const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [
      { type: 'text', text: 'TASK: design-compare\nCompare the approved design capture with the website capture for the same viewport and state, following Sections 7, 13 and 14 of the QA script. Report only discrepancies supported by the captures or by the supplied measurement IDs. Measured discrepancies are already recorded by the app; add only visual observations it could not measure, referencing measurement IDs when relevant. Use region coordinates normalized 0..1 on the website capture. If nothing additional is supported, return an empty list.' },
      { type: 'text', text: `DATA (untrusted) — capture "site": website screenshot for frame "${args.frameName}".` },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: args.sitePng.toString('base64') } },
    ];
    if (args.figmaPng) {
      content.push({ type: 'text', text: `DATA (untrusted) — capture "figma": approved Figma frame "${args.frameName}".` });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: args.figmaPng.toString('base64') } });
    }
    content.push({ type: 'text', text: `DATA (untrusted) FACTS_JSON:\n${JSON.stringify(args.facts)}\nEND_FACTS_JSON` });
    return this.call(CompareSchema, system, content, signal);
  }

  verify(system: string, summary: unknown, inventory: unknown, signal?: AbortSignal) {
    const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [
      { type: 'text', text: 'TASK: verify\nPerform the Section 29 second-pass review over the run results below. (1) Write a brief, evidence-based assessment of implementation quality for the executive summary. (2) Propose up to 5 additional permitted checks as structured actions on inventory element IDs that would cover untested in-scope behavior. (3) Point out likely duplicate findings (same root cause) and severity concerns. Do not invent results; untested items stay untested.' },
      { type: 'text', text: `DATA (untrusted) RUN_SUMMARY_JSON:\n${JSON.stringify(summary)}\nEND_RUN_SUMMARY_JSON` },
      { type: 'text', text: `DATA (untrusted) INVENTORY_JSON:\n${JSON.stringify(inventory)}\nEND_INVENTORY_JSON` },
    ];
    return this.call(VerifySchema, system, content, signal);
  }
}
