// Functions evaluated INSIDE the target page by Playwright. They must be self-contained
// (no imports, no closures over module scope). Page content is treated as data only.

export interface RawElement {
  kind: string;
  label: string;
  selector: string;
  region: 'header' | 'nav' | 'main' | 'footer' | 'other';
  href?: string;
  visible: boolean;
  rect: { x: number; y: number; width: number; height: number };
  extra?: Record<string, string | number | boolean | null>;
}

export interface PageFacts {
  title: string;
  url: string;
  h1: string[];
  headings: { level: number; text: string }[];
  elements: RawElement[];
  productLinks: number;
  hasAddToCart: boolean;
  hasPassword: boolean;
  bodyTextSample: string;
  placeholderHits: string[];
  scrollWidth: number;
  clientWidth: number;
  innerWidth: number;
  docHeight: number;
}

export function collectFacts(): PageFacts {
  const cssPath = (el: Element): string => {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) return '#' + el.id;
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id) && document.querySelectorAll('#' + cur.id).length === 1) { parts.unshift('#' + cur.id); break; }
      const parent: Element | null = cur.parentElement;
      if (!parent) { parts.unshift(tag); break; }
      const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(cur) + 1})` : tag);
      cur = parent;
    }
    return parts.join(' > ');
  };
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.01;
  };
  const region = (el: Element): RawElement['region'] => {
    if (el.closest('nav,[role=navigation]')) return 'nav';
    if (el.closest('header,[role=banner]')) return 'header';
    if (el.closest('footer,[role=contentinfo]')) return 'footer';
    if (el.closest('main,[role=main]')) return 'main';
    return 'other';
  };
  const name = (el: Element): string => {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim();
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim(); if (t) return t; }
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      if (el.id) { const l = document.querySelector(`label[for="${el.id}"]`); if (l?.textContent?.trim()) return l.textContent.trim(); }
      const wrap = el.closest('label'); if (wrap?.textContent?.trim()) return wrap.textContent.trim();
      if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'button')) return el.value;
      return el.getAttribute('title') || '';
    }
    if (el instanceof HTMLImageElement) return el.alt || '';
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt) return txt;
    const img = el.querySelector('img[alt]'); if (img) return (img as HTMLImageElement).alt;
    return el.getAttribute('title') || '';
  };
  const rect = (el: Element) => { const r = el.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }; };
  const out: RawElement[] = [];
  const push = (el: Element, kind: string, extra?: RawElement['extra'], href?: string) => {
    out.push({ kind, label: name(el).slice(0, 120), selector: cssPath(el), region: region(el), visible: visible(el), rect: rect(el), href, extra });
  };
  const addRe = /\badd to (cart|bag|basket)\b/i;
  let hasAddToCart = false;
  document.querySelectorAll('a[href]').forEach((a) => {
    const href = (a as HTMLAnchorElement).href;
    if (!/^https?:/i.test(href)) return;
    push(a, 'link', { target: a.getAttribute('target') }, href);
  });
  document.querySelectorAll('button,[role=button],input[type=submit],input[type=button]').forEach((b) => {
    const label = name(b);
    const form = b.closest('form');
    const isAdd = b.getAttribute('name') === 'add' || addRe.test(label) || !!(form && /\/cart\/add/.test(form.getAttribute('action') || '') && (b as HTMLButtonElement).type === 'submit');
    if (isAdd) { hasAddToCart = true; push(b, 'add-to-cart', { disabled: (b as HTMLButtonElement).disabled ?? false }); return; }
    const expanded = b.getAttribute('aria-expanded');
    if (expanded !== null || b.getAttribute('aria-controls')) {
      const controls = b.getAttribute('aria-controls');
      const target = controls ? document.getElementById(controls) : null;
      const isMenu = /menu/i.test(label) || !!(target && (target.tagName === 'NAV' || target.querySelector('nav') || target.getAttribute('role') === 'navigation'));
      push(b, isMenu ? 'menu-toggle' : 'toggle', { expanded: expanded, controls: controls });
      return;
    }
    push(b, 'button', { type: (b as HTMLButtonElement).type || null, inForm: !!form });
  });
  document.querySelectorAll('input[type=search],input[name=q],input[name=query]').forEach((i) => push(i, 'search'));
  document.querySelectorAll('input[name=id][type=radio],select[name=id],input[name^="options"],select[name^="options"],[data-option] input[type=radio]').forEach((v) => {
    const input = v as HTMLInputElement;
    const available = input.getAttribute('data-available');
    const lbl = name(v).replace(/\s+/g, ' ');
    push(v, 'variant', { value: input.value, disabled: input.disabled, available: available === null ? (/sold out|unavailable/i.test(lbl) ? false : null) : available === 'true', option: input.getAttribute('data-option') || lbl, checked: input.checked ?? false });
  });
  document.querySelectorAll('input[name*=discount i],input[name*=promo i],input[name*=coupon i],input[id*=discount i],input[id*=promo i]').forEach((i) => push(i, 'promo'));
  document.querySelectorAll('select[name*=currency i],select[name*=country i],select[name*=locale i],select[id*=currency i]').forEach((s) => {
    const sel = s as HTMLSelectElement;
    push(s, 'currency', { options: Array.from(sel.options).map((o) => o.value).join('|'), value: sel.value });
  });
  document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]),select,textarea').forEach((i) => push(i, 'input', { type: (i as HTMLInputElement).type || i.tagName.toLowerCase(), name: i.getAttribute('name') }));
  document.querySelectorAll('form').forEach((f) => push(f, 'form', { action: f.getAttribute('action'), method: (f.getAttribute('method') || 'get').toLowerCase() }));
  document.querySelectorAll('img').forEach((img) => {
    const im = img as HTMLImageElement;
    push(img, 'image', { hasAlt: im.hasAttribute('alt'), alt: im.getAttribute('alt'), broken: im.complete && im.naturalWidth === 0, src: im.currentSrc || im.src });
  });
  const productLinks = new Set(Array.from(document.querySelectorAll('a[href*="/products/"],a[href*="/product/"],[class*=product-card] a,[class*=card] a[href]')).map((a) => (a as HTMLAnchorElement).pathname)).size;
  const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
  const placeholderHits: string[] = [];
  for (const re of [/lorem ipsum/i, /\bTODO\b/, /\{\{[^}]*\}\}/, /\bundefined\b/, /\bNaN\b/, /\[object Object\]/, /translation missing/i]) {
    const m = bodyText.match(re); if (m) placeholderHits.push(m[0]);
  }
  return {
    title: document.title,
    url: location.href,
    h1: Array.from(document.querySelectorAll('h1')).filter(visible).map((h) => (h.textContent || '').trim()),
    headings: Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).filter(visible).map((h) => ({ level: Number(h.tagName[1]), text: (h.textContent || '').trim().slice(0, 80) })),
    elements: out,
    productLinks,
    hasAddToCart,
    hasPassword: !!document.querySelector('input[type=password]'),
    bodyTextSample: bodyText.slice(0, 4000),
    placeholderHits,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
    docHeight: document.documentElement.scrollHeight,
  };
}

/** Elements that extend beyond the viewport width (causes of horizontal overflow). */
export function findOverflowers(): { selector: string; label: string; right: number; width: number; rect: { x: number; y: number; width: number; height: number } }[] {
  const vw = document.documentElement.clientWidth;
  const res: { el: Element; right: number; width: number }[] = [];
  document.querySelectorAll('body *').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    if (r.right > vw + 1) {
      // only keep outermost overflowing elements
      let p = el.parentElement; let parentOver = false;
      while (p && p !== document.body) { if (p.getBoundingClientRect().right > vw + 1) { parentOver = true; break; } p = p.parentElement; }
      if (!parentOver) res.push({ el, right: r.right, width: r.width });
    }
  });
  const path = (el: Element) => {
    const parts: string[] = []; let c: Element | null = el;
    while (c && c !== document.body) { const t = c.tagName.toLowerCase(); const cls = (c.getAttribute('class') || '').trim().split(/\s+/)[0]; parts.unshift(cls ? `${t}.${cls}` : t); c = c.parentElement; }
    return parts.join(' > ');
  };
  return res.slice(0, 5).map(({ el, right, width }) => {
    const r = el.getBoundingClientRect();
    return { selector: path(el), label: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60), right, width, rect: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height } };
  });
}

/** Text elements with computed typography, for measured design comparison. */
export interface TextFact { text: string; rect: { x: number; y: number; width: number; height: number }; fontSize: number; fontWeight: number; lineHeight: number | null; selector: string; color: string; background: string | null; radius: number | null }
export interface ImageFact { rect: { x: number; y: number; width: number; height: number }; naturalWidth: number; naturalHeight: number; objectFit: string; radius: number; src: string; alt: string | null }

export function collectTextFacts(): TextFact[] {
  const out: TextFact[] = [];
  const els = document.querySelectorAll('h1,h2,h3,h4,p,a,button,label,legend,span,td,th,li,div');
  els.forEach((el, idx) => {
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').replace(/\s+/g, ' ').trim();
    if (!own) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return;
    const bg = cs.backgroundColor;
    const hasBg = !!bg && bg !== 'transparent' && !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(bg);
    out.push({
      text: own, rect: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }, fontSize: parseFloat(cs.fontSize), fontWeight: parseInt(cs.fontWeight, 10) || 400,
      lineHeight: cs.lineHeight === 'normal' ? null : parseFloat(cs.lineHeight), selector: `${el.tagName.toLowerCase()}#${idx}`,
      color: cs.color, background: hasBg ? bg : null, radius: hasBg ? parseFloat(cs.borderTopLeftRadius) || 0 : null,
    });
  });
  return out;
}

/** Visible images with rendered geometry, for measured comparison with Figma image layers. */
export function collectImageFacts(): ImageFact[] {
  return Array.from(document.querySelectorAll('img')).flatMap((img) => {
    const r = img.getBoundingClientRect();
    const cs = getComputedStyle(img);
    if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none') return [];
    return [{ rect: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, objectFit: cs.objectFit, radius: parseFloat(cs.borderTopLeftRadius) || 0, src: (img.currentSrc || img.src).slice(0, 200), alt: img.getAttribute('alt') }];
  });
}

/** Focus indicator snapshot for the active element. */
export function focusSnapshot(): { selector: string; label: string; outline: string; boxShadow: string; background: string; border: string; rect: { x: number; y: number; width: number; height: number } } | null {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return null;
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return {
    selector: el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''),
    label: (el.getAttribute('aria-label') || el.textContent || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    outline: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 ? `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}` : 'none',
    boxShadow: cs.boxShadow,
    background: cs.backgroundColor,
    border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
    rect: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height },
  };
}

/** Detects an overlay that blocks the page (cookie walls, modals, interstitials) and lists its buttons. */
export function findBlockingOverlay(): { label: string; buttons: { selector: string; label: string }[] } | null {
  const vw = innerWidth, vh = innerHeight;
  const points: [number, number][] = [[vw / 2, vh / 2], [vw / 2, vh - 12], [vw / 4, vh / 3]];
  const cssPath = (el: Element): string => {
    const parts: string[] = []; let cur: Element | null = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id)) { parts.unshift('#' + cur.id); break; }
      const parent: Element | null = cur.parentElement; if (!parent) break;
      const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
      parts.unshift(same.length > 1 ? `${cur.tagName.toLowerCase()}:nth-of-type(${same.indexOf(cur) + 1})` : cur.tagName.toLowerCase());
      cur = parent;
    }
    return parts.join(' > ');
  };
  for (const [x, y] of points) {
    let el = document.elementFromPoint(x, y);
    while (el && el !== document.body) {
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed') {
        const r = el.getBoundingClientRect();
        const coverage = (Math.min(r.right, vw) - Math.max(r.left, 0)) * (Math.min(r.bottom, vh) - Math.max(r.top, 0)) / (vw * vh);
        const isNavBar = r.height < 140 && (r.top <= 0 || r.bottom >= vh) && !el.matches('[role=dialog],[aria-modal=true]') && !/cookie|consent|gdpr|privacy/i.test(el.id + ' ' + el.className + ' ' + (el.getAttribute('aria-label') || ''));
        if ((coverage > 0.35 || el.matches('[role=dialog],[aria-modal=true]') || /cookie|consent|gdpr/i.test(el.id + ' ' + el.className + ' ' + (el.getAttribute('aria-label') || ''))) && !isNavBar) {
          const buttons = Array.from(el.querySelectorAll('button,a,[role=button],[tabindex]')).filter((b) => { const br = b.getBoundingClientRect(); return br.width > 0 && br.height > 0; })
            .map((b) => ({ selector: cssPath(b), label: ((b.getAttribute('aria-label') || (b as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim()).slice(0, 60) }));
          return { label: (el.getAttribute('aria-label') || (el as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80), buttons };
        }
      }
      el = el.parentElement;
    }
  }
  return null;
}

/** Product-page heuristic used outside the page: standard add-to-cart OR a button that puts something in a cart/bag/basket. */
export function looksLikeProduct(f: PageFacts): boolean {
  return f.hasAddToCart || f.elements.some((e) => (e.kind === 'button' || e.kind === 'add-to-cart') && /\b(cart|bag|basket)\b/i.test(e.label) && !/\b(view|go to|open)\b/i.test(e.label));
}
