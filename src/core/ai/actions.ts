import type { InventoryElement } from '../types';
import type { VerifyOutput } from './claude';

export type ProposedAction = VerifyOutput['proposedActions'][number];
export interface ValidatedAction { action: ProposedAction; element: InventoryElement }

const CONSEQUENTIAL = /\b(submit|send|subscribe|sign ?up|register|place order|pay|buy now|check ?out|purchase|delete|cancel order|log ?out|sign ?out|save address|confirm)\b/i;
const ALLOWED_KEYS = new Set(['Escape', 'Enter', 'Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Space']);
const KIND_RULES: Record<ProposedAction['type'], InventoryElement['kind'][]> = {
  click: ['link', 'button', 'toggle', 'menu-toggle', 'variant'],
  hover: ['link', 'button', 'toggle', 'menu-toggle', 'image', 'variant', 'add-to-cart'],
  press_key: ['link', 'button', 'toggle', 'menu-toggle', 'search', 'input', 'variant'],
  fill_search: ['search'],
  select_option: ['variant', 'currency', 'select'],
  scroll_into_view: ['link', 'button', 'toggle', 'menu-toggle', 'image', 'form', 'input', 'search', 'variant', 'add-to-cart', 'promo', 'currency', 'select'],
};

/**
 * Model-proposed actions are untrusted. Only normal, non-consequential interactions on known
 * inventory elements within the authorized origin are executed.
 */
export function validateActions(actions: ProposedAction[], inventory: InventoryElement[], siteOrigin: string, max = 5): { accepted: ValidatedAction[]; rejected: string[] } {
  const accepted: ValidatedAction[] = [];
  const rejected: string[] = [];
  for (const a of actions) {
    const el = inventory.find((e) => e.id === a.elementId);
    const why = (r: string) => rejected.push(`${a.type} on ${a.elementId}: ${r}`);
    if (!el) { why('element is not in the inventory'); continue; }
    try { if (new URL(a.pageUrl.replace(/•••/g, 'x')).origin !== siteOrigin) { why('page is outside the authorized origin'); continue; } } catch { why('invalid page URL'); continue; }
    if (a.pageUrl.split('?')[0] !== el.pageUrl.split('?')[0]) { why('page does not match the element’s page'); continue; }
    if (!KIND_RULES[a.type].includes(el.kind)) { why(`action not permitted on ${el.kind}`); continue; }
    if (a.type === 'click' && (CONSEQUENTIAL.test(el.label) || /checkout|payment|order/i.test(el.href || ''))) { why('consequential control (Section 18)'); continue; }
    if (a.type === 'click' && el.href) { try { if (new URL(el.href.replace(/•••/g, 'x')).origin !== siteOrigin) { why('link leaves the authorized origin'); continue; } } catch { why('invalid link'); continue; } }
    if (a.type === 'press_key' && !ALLOWED_KEYS.has(a.value || '')) { why('key not allowed'); continue; }
    if (a.type === 'fill_search' && (!a.value || a.value.length > 60 || /[\n\r<>]/.test(a.value))) { why('search text not allowed'); continue; }
    if (a.type === 'select_option' && (!a.value || a.value.length > 60)) { why('option value not allowed'); continue; }
    if (accepted.length >= max) { why(`run budget allows ${max} model-proposed checks`); continue; }
    accepted.push({ action: a, element: el });
  }
  return { accepted, rejected };
}
