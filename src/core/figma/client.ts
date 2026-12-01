import { sleep } from '../util';

export const FIGMA_API = 'https://api.figma.com';

export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  characters?: string;
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null;
  style?: { fontFamily?: string; fontWeight?: number; fontSize?: number; lineHeightPx?: number };
  children?: FigmaNode[];
}

export interface FigmaComment { id: string; message: string; client_meta?: { node_id?: string; node_offset?: { x: number; y: number } } | null; created_at?: string }

export class FigmaError extends Error {
  constructor(message: string, readonly status: number | null, readonly ambiguous: boolean) { super(message); this.name = 'FigmaError'; }
}

/** Parse figma.com/design|file|proto/:key/... URLs. node-id "1-2" → "1:2". */
export function parseFigmaUrl(url: string): { fileKey: string; nodeId: string | null } | null {
  try {
    const u = new URL(url);
    if (!/(^|\.)figma\.com$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/(?:design|file|proto|board)\/([A-Za-z0-9]+)/);
    if (!m) return null;
    const node = u.searchParams.get('node-id');
    return { fileKey: m[1], nodeId: node ? decodeURIComponent(node).replace('-', ':') : null };
  } catch { return null; }
}

export function figmaFileLink(fileKey: string, nodeId?: string, commentId?: string): string {
  const u = new URL(`https://www.figma.com/design/${fileKey}/`);
  if (nodeId) u.searchParams.set('node-id', nodeId.replace(':', '-'));
  if (commentId) u.hash = `${commentId}`;
  return u.toString();
}

export class FigmaClient {
  constructor(private readonly token: string, private readonly apiBase = FIGMA_API, private readonly timeoutMs = 20000) {}

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, retries = method === 'GET' ? 3 : 0): Promise<T> {
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await fetch(this.apiBase + path, {
          method,
          headers: { 'X-Figma-Token': this.token, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        // For POST the request may have reached Figma: the outcome is ambiguous.
        if (method === 'GET' && attempt < retries) { attempt++; await sleep(500 * 2 ** attempt); continue; }
        throw new FigmaError(`Network error contacting Figma (${(e as Error).name})`, null, method === 'POST');
      }
      if ((res.status === 429 || res.status >= 500) && method === 'GET' && attempt < retries) {
        attempt++;
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 500 * 2 ** attempt);
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let msg = text;
        try { const j = JSON.parse(text); msg = j.err || j.message || text; } catch { /* keep text */ }
        const hint = res.status === 403 ? ' Check the token and its scopes (file_content:read, file_comments:write, file_comments:read).' : res.status === 404 ? ' Check the file URL and that this account can view it.' : '';
        throw new FigmaError(`Figma API ${res.status}: ${String(msg).slice(0, 200)}.${hint}`, res.status, false);
      }
      return (await res.json()) as T;
    }
  }

  me() { return this.request<{ id: string; handle: string }>('GET', '/v1/me'); }
  getFile(fileKey: string, depth = 2) { return this.request<{ name: string; version?: string; document: FigmaNode }>('GET', `/v1/files/${encodeURIComponent(fileKey)}?depth=${depth}`); }
  async getNodes(fileKey: string, ids: string[]) {
    const r = await this.request<{ nodes: Record<string, { document: FigmaNode } | null> }>('GET', `/v1/files/${encodeURIComponent(fileKey)}/nodes?ids=${encodeURIComponent(ids.join(','))}`);
    return r.nodes;
  }
  async getImageUrls(fileKey: string, ids: string[], scale = 1) {
    const r = await this.request<{ images: Record<string, string | null>; err?: string | null }>('GET', `/v1/images/${encodeURIComponent(fileKey)}?ids=${encodeURIComponent(ids.join(','))}&format=png&scale=${scale}`);
    return r.images;
  }
  async download(url: string): Promise<Buffer> {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new FigmaError(`Image download failed (${res.status})`, res.status, false);
    return Buffer.from(await res.arrayBuffer());
  }
  async listComments(fileKey: string) {
    const r = await this.request<{ comments: FigmaComment[] }>('GET', `/v1/files/${encodeURIComponent(fileKey)}/comments`);
    return r.comments;
  }
  /** Posts once. Never retried automatically: a lost response is reported as ambiguous. */
  postComment(fileKey: string, message: string, nodeId: string, offset: { x: number; y: number }) {
    return this.request<FigmaComment>('POST', `/v1/files/${encodeURIComponent(fileKey)}/comments`, { message, client_meta: { node_id: nodeId, node_offset: offset } });
  }
}

/** Top-level frames on every page of the file (depth-2 file response; sections expanded if present). */
export function listFrames(doc: FigmaNode): { nodeId: string; name: string; width: number; height: number; page: string }[] {
  const out: { nodeId: string; name: string; width: number; height: number; page: string }[] = [];
  for (const canvas of doc.children || []) {
    for (const n of canvas.children || []) {
      const take = (node: FigmaNode) => {
        if (['FRAME', 'COMPONENT', 'COMPONENT_SET'].includes(node.type) && node.absoluteBoundingBox) {
          out.push({ nodeId: node.id, name: node.name, width: Math.round(node.absoluteBoundingBox.width), height: Math.round(node.absoluteBoundingBox.height), page: canvas.name });
        }
      };
      if (n.type === 'SECTION') (n.children || []).forEach(take); else take(n);
    }
  }
  return out;
}
