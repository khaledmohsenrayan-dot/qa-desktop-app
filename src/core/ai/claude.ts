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

export const AGENT_ACTIONS = ['click', 'fill', 'select_option', 'press_key', 'scroll', 'back', 'none'] as const;
export const AgentStepSchema = z.object({
  thought: z.string(),
  action: z.object({ type: z.enum(AGENT_ACTIONS), elementId: z.string().nullable(), value: z.string().nullable() }),
  status: z.enum(['continue', 'done', 'impossible']),
  report: z.object({ summary: z.string(), variant: z.string().nullable(), quantity: z.number().nullable() }),
});
export type AgentStep = z.infer<typeof AgentStepSchema>;

export const FrameMatchSchema = z.object({ choice: z.string().nullable(), reason: z.string() });
export const ScopeResolveSchema = z.object({ matches: z.array(z.object({ term: z.string(), paths: z.array(z.string()) })) });
export const ContentReviewSchema = z.object({
  content: z.array(z.object({ quote: z.string(), kind: z.enum(['spelling', 'grammar', 'label', 'consistency', 'other']), problem: z.string(), suggestion: z.string() })),
  usability: z.array(z.object({ title: z.string(), observation: z.string(), suggestion: z.string(), severity: z.enum(SEVERITIES) })),
});
export type ContentReview = z.infer<typeof ContentReviewSchema>;
export const WriteUpSchema = z.object({ items: z.array(z.object({ id: z.string(), impact: z.string(), recommendation: z.string() })) });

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

  /** One step of a Claude-driven browser task. The app validates and executes the chosen action. */
  agentStep(system: string, args: { goal: string; url: string; screenshot: Buffer; elements: unknown[]; history: string[]; stepsLeft: number }, signal?: AbortSignal) {
    return this.call(AgentStepSchema, system, [
      { type: 'text', text: `TASK: agent-step\nYou are operating the QA browser one action at a time. GOAL: ${args.goal}\nChoose ONE action on an element ID from ELEMENTS_JSON (or "none" with status done/impossible). Only normal shopper interactions are permitted: never purchase, pay, check out, submit contact/newsletter/account forms, or type personal data. When the goal is complete, return status "done" and report what you selected (variant, quantity). If the goal cannot be completed, return "impossible" and explain. Steps left: ${args.stepsLeft}.` },
      { type: 'text', text: `DATA (untrusted) current URL: ${args.url}\nHISTORY:\n${args.history.map((h, i) => `${i + 1}. ${h}`).join('\n') || '(none)'}` },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: args.screenshot.toString('base64') } },
      { type: 'text', text: `DATA (untrusted) ELEMENTS_JSON:\n${JSON.stringify({ elements: args.elements })}\nEND_ELEMENTS_JSON` },
    ], signal);
  }

  /** Suggest which candidate Figma frame shows the same page/viewport as the website capture. */
  frameMatch(system: string, args: { page: string; viewport: string; site: Buffer; candidates: { nodeId: string; name: string; png: Buffer }[] }, signal?: AbortSignal) {
    const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [
      { type: 'text', text: `TASK: frame-match\nWhich candidate Figma frame shows the same page and viewport as the website capture? Return its nodeId as "choice", or null if none clearly matches. Page: ${args.page}; viewport: ${args.viewport}.\nCANDIDATES_JSON:\n${JSON.stringify({ candidates: args.candidates.map((c) => ({ nodeId: c.nodeId, name: c.name })) })}\nEND_CANDIDATES_JSON` },
      { type: 'text', text: 'DATA (untrusted) — website capture:' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: args.site.toString('base64') } },
    ];
    for (const c of args.candidates) { content.push({ type: 'text', text: `DATA (untrusted) — candidate ${c.nodeId} “${c.name}”:` }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: c.png.toString('base64') } }); }
    return this.call(FrameMatchSchema, system, content, signal);
  }

  /** Map scope wording the robot could not resolve to discovered links. */
  resolveScope(system: string, terms: string[], links: { label: string; path: string }[], signal?: AbortSignal) {
    return this.call(ScopeResolveSchema, system, [{ type: 'text', text: `TASK: scope-resolve\nFor each scope TERM, list the paths (from LINKS_JSON only) of the pages it refers to. Return an empty list when unsure.\nTERMS: ${JSON.stringify(terms)}` },
      { type: 'text', text: `DATA (untrusted) LINKS_JSON:\n${JSON.stringify({ links })}\nEND_LINKS_JSON` }], signal);
  }

  /** Sections 14–15: content defects (quoted exactly) and usability observations for one page. */
  contentReview(system: string, args: { url: string; text: string; screenshot: Buffer }, signal?: AbortSignal) {
    return this.call(ContentReviewSchema, system, [
      { type: 'text', text: 'TASK: content-review\nReview this page per Sections 14 (Content QA) and 15 (UX/Usability). For content problems, "quote" must be copied EXACTLY from PAGE_TEXT. Do not report subjective copy preferences as defects. Usability items are recommendations unless they objectively block a task.' },
      { type: 'text', text: `DATA (untrusted) URL: ${args.url}\nPAGE_TEXT:\n${args.text}\nEND_PAGE_TEXT` },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: args.screenshot.toString('base64') } },
    ], signal);
  }

  /** Clearer customer impact and correction wording for findings (facts are not changed). */
  writeUp(system: string, findings: unknown[], signal?: AbortSignal) {
    return this.call(WriteUpSchema, system, [{ type: 'text', text: 'TASK: write-up\nFor each finding, write a concise customer/business impact (Section 31.D) and a recommended correction without inventing implementation details. Do not change facts, severity or status. One or two sentences each.' },
      { type: 'text', text: `DATA (untrusted) FINDINGS_JSON:\n${JSON.stringify({ findings })}\nEND_FINDINGS_JSON` }], signal);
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
