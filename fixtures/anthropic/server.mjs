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
        out = { observations: cap ? [{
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
          duplicates: [],
          severityNotes: [],
        };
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
