// Stub of the subset of the Figma REST API used by QA Workspace (development mode + tests).
// Supports failure injection so publishing can be tested for partial failure and
// ambiguous network outcomes without touching a real Figma file.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_FIGMA_TOKEN = 'figd_fixture_token_not_a_secret';
export const FIXTURE_FILE_KEY = 'FixtureFileKey123';

function findNode(node, id) {
  if (node.id === id) return node;
  for (const c of node.children || []) { const f = findNode(c, id); if (f) return f; }
  return null;
}
function prune(node, depth) {
  if (depth <= 0) { const { children, ...rest } = node; return rest; }
  return { ...node, children: node.children ? node.children.map((c) => prune(c, depth - 1)) : undefined };
}

export function startFigmaStub({ port = 0, host = '127.0.0.1' } = {}) {
  const file = JSON.parse(fs.readFileSync(path.join(here, 'file.json'), 'utf8'));
  const state = { comments: [], failNextPosts: 0, ambiguousNextPosts: 0, failNextCommentList: 0, postCount: 0 };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://${req.headers.host}`);
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/__control' && req.method === 'POST') {
      const body = await readBody(req); Object.assign(state, JSON.parse(body || '{}')); return json(200, { ok: true });
    }
    if (u.pathname === '/__state') return json(200, state);
    const img = u.pathname.match(/^\/images\/([0-9]+-[0-9]+)\.png$/);
    if (img) {
      const p = path.join(here, 'images', img[1] + '.png');
      if (!fs.existsSync(p)) return json(404, { err: 'not found' });
      res.writeHead(200, { 'content-type': 'image/png' }); fs.createReadStream(p).pipe(res); return;
    }
    if (req.headers['x-figma-token'] !== FIXTURE_FIGMA_TOKEN) return json(403, { status: 403, err: 'Invalid token' });
    if (u.pathname === '/v1/me') return json(200, { id: 'fixture-user', handle: 'Fixture QA', email: 'qa@fixture.invalid' });
    const m = u.pathname.match(/^\/v1\/files\/([^/]+)(\/nodes|\/comments)?$/);
    const im = u.pathname.match(/^\/v1\/images\/([^/]+)$/);
    if (im) {
      if (im[1] !== FIXTURE_FILE_KEY) return json(404, { status: 404, err: 'Not found' });
      const ids = (u.searchParams.get('ids') || '').split(',').filter(Boolean);
      const images = {};
      for (const id of ids) images[id] = findNode(file.document, id) ? `http://${req.headers.host}/images/${id.replace(':', '-')}.png` : null;
      return json(200, { err: null, images });
    }
    if (!m) return json(404, { status: 404, err: 'Not found' });
    if (m[1] !== FIXTURE_FILE_KEY) return json(404, { status: 404, err: 'Not found' });
    if (!m[2]) {
      const depth = Number(u.searchParams.get('depth') || 99);
      return json(200, { ...file, document: prune(file.document, depth) });
    }
    if (m[2] === '/nodes') {
      const ids = (u.searchParams.get('ids') || '').split(',').filter(Boolean);
      const nodes = {};
      for (const id of ids) { const n = findNode(file.document, id); nodes[id] = n ? { document: n } : null; }
      return json(200, { name: file.name, nodes });
    }
    if (m[2] === '/comments') {
      if (req.method === 'GET') {
        if (state.failNextCommentList > 0) { state.failNextCommentList--; req.socket.destroy(); return; }
        return json(200, { comments: state.comments });
      }
      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        state.postCount++;
        if (state.failNextPosts > 0) { state.failNextPosts--; return json(500, { status: 500, err: 'Injected failure' }); }
        if (!body.message || !body.client_meta || !body.client_meta.node_id) return json(400, { status: 400, err: 'message and client_meta.node_id required' });
        if (!findNode(file.document, body.client_meta.node_id)) return json(400, { status: 400, err: 'Unknown node' });
        const comment = { id: String(9000 + state.comments.length + 1), file_key: m[1], message: body.message, client_meta: body.client_meta, created_at: new Date().toISOString(), user: { handle: 'Fixture QA' } };
        state.comments.push(comment);
        if (state.ambiguousNextPosts > 0) { state.ambiguousNextPosts--; req.socket.destroy(); return; } // stored but response lost
        return json(200, comment);
      }
    }
    return json(405, { err: 'method not allowed' });
  });
  return new Promise((resolve) => server.listen(port, host, () => {
    const { port: p } = server.address();
    const base = `http://${host}:${p}`;
    resolve({ url: base, apiBase: base, fileUrl: `https://www.figma.com/design/${FIXTURE_FILE_KEY}/Fixture-Goods?node-id=0-1`, state, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
  }));
}

function readBody(req) { return new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); }); }
