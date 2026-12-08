// Stub of the Anthropic Messages + Models API for development mode and tests.
// The real @anthropic-ai/sdk client talks to it through baseURL, so request building,
// structured-output parsing, schema validation, retries and error handling are exercised.
// Outputs are deterministic and labelled "[Fixture model]" so they can never be mistaken for real analysis.
import http from 'node:http';

export const FIXTURE_ANTHROPIC_KEY = 'sk-ant-fixture-not-a-secret';

function textOf(body) {
  const out = [];
  for (const m of body.messages || []) {
    if (typeof m.content === 'string') out.push(m.content);
    else for (const b of m.content || []) if (b.type === 'text') out.push(b.text);
  }
  return out.join('\n');
}
function jsonBlock(text, label) {
  const i = text.indexOf(label + ':');
  if (i < 0) return null;
  const start = text.indexOf('{', i);
  const endMarker = text.indexOf('\nEND_' + label, start);
  try { return JSON.parse(text.slice(start, endMarker > 0 ? endMarker : undefined)); } catch { return null; }
}

// Scripted browser agent for the fixture shop (deterministic; real Claude decides from the screenshot).
function agentStep(text) {
  const goal = (text.match(/GOAL: (.*)/) || [])[1] || '';
  const history = ((text.split('HISTORY:\n')[1] || '').split('\n').filter((l) => /^\d+\. /.test(l) && !/Rejected/.test(l)));
  const els = (jsonBlock(text, 'ELEMENTS_JSON') || {}).elements || [];
  const act = (type, el, value, status = 'continue', report = {}) => ({ thought: '[Fixture model] scripted step', action: { type, elementId: el ? el.id : null, value: value ?? null }, status, report: { summary: report.summary || '', variant: report.variant ?? null, quantity: report.quantity ?? null } });
  const find = (re, pred = () => true) => els.find((e) => re.test(e.label) && pred(e));
  if (/pop-up/i.test(goal)) { const b = find(/maybe later|close|not now|no thanks|dismiss/i); return b ? act('click', b, null, 'done', { summary: 'Closed the pop-up.' }) : act('none', null, null, 'impossible', { summary: 'No close control visible.' }); }
  if (/quantity to 2/i.test(goal)) {
    const n = history.length;
    if (n === 0) { const v = els.find((e) => (e.role === 'radio' || e.type === 'radio') && e.label === 'M') || els.find((e) => e.role === 'radio' || e.type === 'radio'); return v ? act('click', v) : act('none', null, null, 'impossible', { summary: 'No variant control found.' }); }
    if (n === 1) { const q = find(/how many|qty|quantity/i, (e) => e.tag === 'input'); return q ? act('fill', q, '2') : act('none', null, null, 'impossible', { summary: 'No quantity field.' }); }
    if (n === 2) { const b = find(/(cart|basket|bag)/i, (e) => e.tag === 'button'); return b ? act('click', b) : act('none', null, null, 'impossible', { summary: 'No add button.' }); }
    if (n === 3) { const c = els.find((e) => e.tag === 'a' && /cart|basket|bag/i.test(e.label) && /\/cart/.test(e.href || '')); return c ? act('click', c) : act('none', null, null, 'impossible', { summary: 'No cart link.' }); }
    return act('none', null, null, 'done', { summary: 'Added M × 2 and opened the cart.', variant: 'M', quantity: 2 });
  }
  if (/sort control/i.test(goal)) { const s = els.find((e) => e.tag === 'select' && /sort/i.test(e.label)); return s ? act('select_option', s, 'price-desc', 'done', { summary: 'Sorted by price, high to low.' }) : act('none', null, null, 'impossible', { summary: 'No sort control.' }); }
  if (/Remove every item/i.test(goal)) { const r = find(/remove/i); return r ? act('click', r) : act('none', null, null, 'done', { summary: 'Cart is empty.' }); }
  return act('none', null, null, 'impossible', { summary: '[Fixture model] No scripted behaviour for this goal.' });
}

export function startAnthropicStub({ port = 0, host = '127.0.0.1' } = {}) {
  const state = { requests: [], rateLimitNext: 0, failNext: 0 };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://${req.headers.host}`);
    const json = (code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/__control' && req.method === 'POST') { Object.assign(state, JSON.parse(await readBody(req) || '{}')); return json(200, { ok: true }); }
    if (u.pathname === '/__state') return json(200, { requests: state.requests.length, systems: state.requests.map((r) => r.systemChars), tasks: state.requests.map((r) => r.task) });
    const auth = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (auth !== FIXTURE_ANTHROPIC_KEY) return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    if (u.pathname === '/v1/models' && req.method === 'GET') {
      return json(200, { data: [
        { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5 (fixture)', created_at: '2026-01-01T00:00:00Z' },
        { type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5 (fixture)', created_at: '2026-01-01T00:00:00Z' },
      ], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-sonnet-5-5' });
    }
    if (u.pathname === '/v1/messages' && req.method === 'POST') {
      if (state.rateLimitNext > 0) { state.rateLimitNext--; return json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'Injected rate limit' } }, { 'retry-after': '0' }); }
      if (state.failNext > 0) { state.failNext--; return json(529, { type: 'error', error: { type: 'overloaded_error', message: 'Injected overload' } }); }
      const body = JSON.parse(await readBody(req) || '{}');
      const text = textOf(body);
      const system = Array.isArray(body.system) ? body.system.map((b) => b.text).join('\n') : String(body.system || '');
      const task = (text.match(/^TASK: ([a-z-]+)/m) || [])[1] || 'unknown';
      state.requests.push({ task, systemChars: system.length, hasImages: JSON.stringify(body.messages).includes('"type":"image"') });
      let out;
      if (task === 'design-compare') {
        const facts = jsonBlock(text, 'FACTS_JSON') || {};
        const cap = (facts.captures || [])[0];
        const firstSlice = /Home — Desktop/.test(text) && /"index":1\b/.test(text);
        out = { observations: cap && firstSlice ? [{
          captureId: cap.id,
          title: '[Fixture model] Visual check of hero imagery requires confirmation',
          category: 'design', type: 'Visual/UI', severity: 'Low', status: 'NEEDS CONFIRMATION',
          expected: 'Hero area matches the approved frame.',
          actual: 'Fixture model output: no measured difference supplied for imagery; requires human confirmation.',
          evidenceBasis: 'visual-only', measurementIds: [], region: { x: 0.3, y: 0.05, width: 0.4, height: 0.1 },
          recommendation: 'Confirm imagery against the approved frame.',
        }] : [] };
      } else if (task === 'verify') {
        const inv = jsonBlock(text, 'INVENTORY_JSON') || {};
        const el = (inv.elements || []).find((e) => e.kind === 'link') || (inv.elements || [])[0];
        out = {
          assessment: '[Fixture model] Assessment generated from fixture data only. The automated checks found functional, link, responsive, design and content defects; core cart journey works.',
          proposedActions: [
            ...(el ? [{ type: 'hover', elementId: el.id, value: null, pageUrl: el.pageUrl, reason: 'Check hover state of a navigation link.' }] : []),
            { type: 'click', elementId: 'el-not-in-inventory', value: null, pageUrl: 'https://evil.example/', reason: 'Fixture: an out-of-scope action that must be rejected.' },
          ],
          duplicates: (() => { const f = (jsonBlock(text, 'RUN_SUMMARY_JSON') || {}).findings || []; const d = f.filter((x) => x.type === 'Design/Figma Mismatch'); return d.length >= 2 ? [{ keep: d[0].id, merge: [d[1].id], reason: '[Fixture model] Suggested consolidation for testing the merge flow.' }] : []; })(),
          severityNotes: [],
        };
      } else if (task === 'agent-step') {
        out = agentStep(text);
      } else if (task === 'frame-match') {
        const c = (jsonBlock(text, 'CANDIDATES_JSON') || {}).candidates || [];
        out = { choice: c[0]?.nodeId ?? null, reason: '[Fixture model] picked the first candidate (closest width).' };
      } else if (task === 'scope-resolve') {
        const terms = JSON.parse((text.match(/TERMS: (\[.*\])/) || [])[1] || '[]');
        const links = (jsonBlock(text, 'LINKS_JSON') || {}).links || [];
        out = { matches: terms.map((t) => ({ term: t, paths: /story|about|who we are/i.test(t) ? links.filter((l) => /about/i.test(l.path)).map((l) => l.path) : [] })) };
      } else if (task === 'content-review') {
        const pageText = (text.split('PAGE_TEXT:')[1] || '').split('END_PAGE_TEXT')[0];
        const content = [];
        if (/comfrot/.test(pageText)) content.push({ quote: 'everyday comfrot', kind: 'spelling', problem: '[Fixture model] “comfrot” is misspelled.', suggestion: 'everyday comfort' });
        content.push({ quote: 'Text that is not on this page at all', kind: 'spelling', problem: '[Fixture model] invented quote that must be rejected.', suggestion: 'n/a' });
        out = { content, usability: !/URL: https?:\/\/[^/\s]+\/(\?|\s|$)/.test(text) ? [] : [{ title: '[Fixture model] Primary call to action could be more prominent on small screens', observation: 'Fixture usability observation.', suggestion: 'Consider a larger tap target.', severity: 'Low' }] };
      } else if (task === 'write-up') {
        const f = (jsonBlock(text, 'FINDINGS_JSON') || {}).findings || [];
        out = { items: f.map((x) => ({ id: x.id, impact: `[Fixture model] Customers are affected by: ${x.title}.`, recommendation: `[Fixture model] Correct “${x.area}” so it matches the expected result.` })) };
      } else {
        out = { ok: true };
      }
      return json(200, {
        id: 'msg_fixture_' + state.requests.length, type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: Math.ceil((system.length + text.length) / 4), output_tokens: 200 },
      });
    }
    return json(404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
  });
  return new Promise((resolve) => server.listen(port, host, () => {
    const { port: p } = server.address();
    resolve({ url: `http://${host}:${p}`, state, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
  }));
}
function readBody(req) { return new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); }); }
