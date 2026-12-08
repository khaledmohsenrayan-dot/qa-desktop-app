import type { Page } from 'playwright';
import type { BrowserSession } from '../browser/session';
import type { ClaudeAnalyzer, AgentStep } from './claude';
import type { ViewportSpec } from '../types';
import { sameOrigin, sleep } from '../util';

// Claude-driven fallback ("mix" mode): used only when the robot's recipe cannot finish a task.
// Claude chooses one action at a time; the app validates every action against the safety rules,
// executes it, and independently verifies the outcome. A Claude claim alone is never a PASS.

export interface AgentElement { id: string; tag: string; role: string | null; type: string | null; name: string | null; autocomplete: string | null; label: string; state: string | null; disabled: boolean; href: string | null; selector: string; region: string }

export function collectInteractive(): AgentElement[] {
  const cssPath = (el: Element): string => {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) return '#' + el.id;
    const parts: string[] = []; let cur: Element | null = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id) && document.querySelectorAll('#' + cur.id).length === 1) { parts.unshift('#' + cur.id); break; }
      const parent: Element | null = cur.parentElement; if (!parent) { parts.unshift(cur.tagName.toLowerCase()); break; }
      const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
      parts.unshift(same.length > 1 ? `${cur.tagName.toLowerCase()}:nth-of-type(${same.indexOf(cur) + 1})` : cur.tagName.toLowerCase());
      cur = parent;
    }
    return parts.join(' > ');
  };
  const out: AgentElement[] = [];
  const seen = new Set<Element>();
  document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=radio],[role=checkbox],[role=tab],[role=option],[role=link],[tabindex]:not([tabindex="-1"])').forEach((el) => {
    if (seen.has(el)) return; seen.add(el);
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none') return;
    const h = el as HTMLInputElement;
    let label = el.getAttribute('aria-label') || '';
    if (!label && (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) {
      label = (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest('label')?.textContent || el.getAttribute('placeholder') || '';
    }
    if (!label) label = (el as HTMLElement).innerText || el.getAttribute('title') || '';
    const state = el.getAttribute('aria-checked') ?? el.getAttribute('aria-selected') ?? el.getAttribute('aria-expanded') ?? (el instanceof HTMLInputElement && (h.type === 'radio' || h.type === 'checkbox') ? String(h.checked) : el instanceof HTMLSelectElement ? `value=${el.value}` : el instanceof HTMLInputElement ? `value=${h.value.slice(0, 30)}` : null);
    out.push({
      id: `E${out.length + 1}`, tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), type: el.getAttribute('type'), name: el.getAttribute('name'), autocomplete: el.getAttribute('autocomplete'),
      label: label.replace(/\s+/g, ' ').trim().slice(0, 80), state, disabled: !!(h.disabled || el.getAttribute('aria-disabled') === 'true'),
      href: el instanceof HTMLAnchorElement ? el.href : null, selector: cssPath(el),
      region: el.closest('header,[role=banner]') ? 'header' : el.closest('nav') ? 'nav' : el.closest('footer') ? 'footer' : el.closest('[role=dialog],[aria-modal=true]') ? 'dialog' : 'main',
    });
  });
  return out.slice(0, 150);
}

const CONSEQUENTIAL = /\b(place order|pay|payment|buy now|check ?out|purchase|submit|send|subscribe|sign ?up|register|create account|log ?in|sign ?in|log ?out|sign ?out|delete|remove account|confirm order|save address)\b/i;
const PERSONAL_FIELD = /(e-?mail|pass|card|cvc|cvv|cc-|name|address|phone|tel|zip|postal|birthday|company)/i;
const SAFE_FILL = /(search|query|\bq\b|qty|quantity|how many|amount|promo|discount|coupon|gift)/i;
const ALLOWED_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Space']);

/** Safety validation of one Claude-chosen action (Section 18). Returns a rejection reason or null. */
export function rejectAgentAction(step: AgentStep, elements: AgentElement[], siteOrigin: string): string | null {
  const a = step.action;
  if (a.type === 'none' || a.type === 'scroll' || a.type === 'back') return null;
  const el = elements.find((e) => e.id === a.elementId);
  if (!el) return 'element is not on the page';
  if (el.disabled && a.type !== 'press_key') return 'element is disabled';
  if (a.type === 'click') {
    if (CONSEQUENTIAL.test(el.label)) return `“${el.label}” is a consequential control`;
    if (el.href) {
      if (!sameOrigin(el.href, siteOrigin)) return 'link leaves the authorized origin';
      if (/\/(checkout|payments?|orders?|account)\b/i.test(new URL(el.href).pathname)) return 'link enters checkout/account';
    }
    if (el.type === 'submit' && el.tag !== 'button' && !SAFE_FILL.test(el.label)) return 'form submission not permitted';
    return null;
  }
  if (a.type === 'fill') {
    if (!['input', 'textarea'].includes(el.tag)) return 'not a text field';
    if (['email', 'password', 'tel'].includes(el.type || '') || PERSONAL_FIELD.test(`${el.name || ''} ${el.autocomplete || ''} ${el.label}`)) return 'personal-data field';
    if (!SAFE_FILL.test(`${el.name || ''} ${el.label} ${el.type || ''}`)) return 'only search, quantity and promotion fields may be typed into';
    if (!a.value || a.value.length > 60 || /[\n\r<>]/.test(a.value)) return 'value not allowed';
    return null;
  }
  if (a.type === 'select_option') return el.tag === 'select' && a.value && a.value.length <= 80 ? null : 'not a select or bad value';
  if (a.type === 'press_key') return ALLOWED_KEYS.has(a.value || '') ? null : 'key not allowed';
  return 'unknown action';
}

export interface AgentResult {
  status: 'done' | 'impossible' | 'budget' | 'rejected' | 'error';
  report: AgentStep['report'] | null;
  log: string[];
  evidence: string[];
}

export class BrowserAgent {
  constructor(
    private readonly claude: ClaudeAnalyzer,
    private readonly system: string,
    private readonly siteOrigin: string,
    private readonly signal: AbortSignal,
    private readonly onCall: () => void,
  ) {}

  private async screenshot(page: Page): Promise<Buffer> {
    return page.screenshot({ fullPage: false, scale: 'css', animations: 'disabled', timeout: 15000 });
  }

  async run(session: BrowserSession, page: Page, vp: ViewportSpec, goal: string, maxSteps = 12): Promise<AgentResult> {
    const log: string[] = []; const evidence: string[] = [];
    let rejections = 0;
    for (let step = 0; step < maxSteps; step++) {
      session.checkCanceled();
      const elements = await page.evaluate(collectInteractive).catch(() => [] as AgentElement[]);
      const shown = elements.map(({ selector: _s, href, ...e }) => ({ ...e, href: href ? session.redact(href) : null }));
      let out: AgentStep;
      try {
        out = await this.claude.agentStep(this.system, { goal, url: session.redact(page.url()), screenshot: await this.screenshot(page), elements: shown, history: log, stepsLeft: maxSteps - step }, this.signal);
        this.onCall();
      } catch (e) {
        log.push(`Claude step failed: ${(e as Error).message.slice(0, 160)}`);
        return { status: 'error', report: null, log, evidence };
      }
      if (out.status !== 'continue' && out.action.type === 'none') {
        evidence.push((await session.capture(page, { viewport: vp, state: `Claude-assisted: ${out.status}`, description: `After Claude-assisted task: ${goal.slice(0, 80)}`, fullPage: false })).id);
        log.push(`Claude: ${out.status} — ${out.report.summary}`);
        return { status: out.status === 'done' ? 'done' : 'impossible', report: out.report, log, evidence };
      }
      const why = rejectAgentAction(out, elements, this.siteOrigin);
      const el = elements.find((e) => e.id === out.action.elementId);
      const desc = `${out.action.type}${el ? ` “${el.label || el.tag}”` : ''}${out.action.value ? ` = “${out.action.value}”` : ''}`;
      if (why) {
        rejections++;
        log.push(`Rejected ${desc}: ${why}`);
        if (rejections >= 3) return { status: 'rejected', report: out.report, log, evidence };
        continue;
      }
      try {
        const loc = el ? page.locator(el.selector).first() : null;
        switch (out.action.type) {
          case 'click': await loc!.click({ timeout: 5000 }); break;
          case 'fill': await loc!.fill(out.action.value!); await loc!.dispatchEvent('change'); break;
          case 'select_option': await loc!.selectOption(out.action.value!); break;
          case 'press_key': if (loc) await loc.focus(); await page.keyboard.press(out.action.value === 'Space' ? ' ' : out.action.value!); break;
          case 'scroll': await page.mouse.wheel(0, 600); break;
          case 'back': await page.goBack({ waitUntil: 'load', timeout: 10000 }).catch(() => undefined); break;
        }
        await page.waitForLoadState('load', { timeout: 8000 }).catch(() => undefined);
        await sleep(500);
        log.push(`${desc}${out.thought ? ` (${out.thought.slice(0, 100)})` : ''}`);
      } catch (e) {
        log.push(`${desc} failed: ${(e as Error).message.split('\n')[0].slice(0, 120)}`);
      }
      if (out.status !== 'continue') {
        evidence.push((await session.capture(page, { viewport: vp, state: `Claude-assisted: ${out.status}`, description: `After Claude-assisted task: ${goal.slice(0, 80)}`, fullPage: false })).id);
        return { status: out.status === 'done' ? 'done' : 'impossible', report: out.report, log, evidence };
      }
    }
    evidence.push((await session.capture(page, { viewport: vp, state: 'Claude-assisted: step budget reached', description: goal.slice(0, 80), fullPage: false })).id);
    log.push(`Stopped after ${maxSteps} steps (budget).`);
    return { status: 'budget', report: null, log, evidence };
  }
}
