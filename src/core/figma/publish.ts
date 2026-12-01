import { FigmaClient, FigmaError, figmaFileLink, type FigmaNode } from './client';
import type { Finding, RunRecord } from '../types';
import { currentNote, currentSteps, sortFindings } from '../findings';
import { normalizeText } from '../util';

export interface PublishCandidate {
  findingId: string;
  title: string;
  severity: string;
  fileKey: string;
  nodeId: string;
  frameName: string;
  offset: { x: number; y: number };
  pinConfirmed: boolean;
  pinNote: string;
  message: string;
  postState: Finding['figmaPost'];
}

export interface PublishResult { findingId: string; outcome: 'posted' | 'failed' | 'skipped' | 'needs-verification'; detail: string; commentId?: string; link?: string }

export const marker = (f: Finding, rec: RunRecord) => `ref ${f.id}/${rec.id}`;

export function composeMessage(f: Finding, rec: RunRecord): string {
  const status = f.status === 'CONFIRMED ISSUE' ? 'Confirmed Issue' : f.status;
  return [
    `[${f.id}] ${f.title}`,
    `Severity: ${f.severity} · ${f.type} · ${status}`,
    currentNote(f),
    'Steps to reproduce:',
    currentSteps(f),
    `Website: ${f.url} · ${f.viewports.join(', ')}`,
    `(QA Workspace · ${marker(f, rec)})`,
  ].join('\n');
}

/** Reviewed findings that have a confirmed Figma frame destination. */
export function eligibleFindings(rec: RunRecord): Finding[] {
  return sortFindings(rec.findings.filter((f) => {
    if (f.status === 'RECOMMENDATION' && !f.edited) return false;
    const fm = rec.frames.find((x) => x.key === f.frameKey);
    return !!fm?.figma?.nodeId && (fm.figma.status === 'verified' || fm.figma.status === 'manual');
  }));
}

function findNode(n: FigmaNode, id: string): FigmaNode | null { if (n.id === id) return n; for (const c of n.children || []) { const r = findNode(c, id); if (r) return r; } return null; }
function texts(n: FigmaNode, out: FigmaNode[] = []): FigmaNode[] { if (n.type === 'TEXT' && n.characters) out.push(n); for (const c of n.children || []) texts(c, out); return out; }

/**
 * Validate file and node IDs with the Figma API and confirm a frame-relative offset against
 * the design itself (independent from website screenshot coordinates).
 */
export async function prepareCandidates(rec: RunRecord, client: FigmaClient): Promise<{ candidates: PublishCandidate[]; excluded: { findingId: string; reason: string }[] }> {
  const list = eligibleFindings(rec);
  const excluded = rec.findings.filter((f) => !list.includes(f)).map((f) => ({ findingId: f.id, reason: f.status === 'RECOMMENDATION' ? 'Recommendation (kept in the report)' : 'No confirmed Figma frame destination (kept in the report)' }));
  const byFile = new Map<string, Set<string>>();
  for (const f of list) { const fm = rec.frames.find((x) => x.key === f.frameKey)!; const s = byFile.get(fm.figma!.fileKey) || new Set(); s.add(fm.figma!.nodeId); byFile.set(fm.figma!.fileKey, s); }
  const nodes = new Map<string, FigmaNode | null>();
  for (const [fileKey, ids] of byFile) {
    const res = await client.getNodes(fileKey, Array.from(ids));
    for (const id of ids) nodes.set(`${fileKey}:${id}`, res[id]?.document ?? null);
  }
  const candidates: PublishCandidate[] = [];
  for (const f of list) {
    const fm = rec.frames.find((x) => x.key === f.frameKey)!;
    const frame = nodes.get(`${fm.figma!.fileKey}:${fm.figma!.nodeId}`);
    if (!frame || !frame.absoluteBoundingBox) { excluded.push({ findingId: f.id, reason: `Figma node ${fm.figma!.nodeId} could not be validated` }); continue; }
    const fb = frame.absoluteBoundingBox;
    let offset = { x: 16, y: 16 }; let confirmed = false; let note = 'Frame-level note: no matching design layer was found, so the pin is placed at the frame’s top-left corner.';
    if (f.figmaPin && f.figmaPin.nodeId === frame.id && f.figmaPin.offset.x >= 0 && f.figmaPin.offset.y >= 0 && f.figmaPin.offset.x <= fb.width && f.figmaPin.offset.y <= fb.height) {
      offset = f.figmaPin.offset; confirmed = true; note = 'Pin at the matched Figma layer (measured comparison).';
    } else {
      const quoted = Array.from(`${f.title} ${f.area}`.matchAll(/[“"]([^”"]{3,80})[”"]/g)).map((m) => normalizeText(m[1]));
      const layer = texts(frame).find((t) => quoted.some((q) => normalizeText(t.characters!).startsWith(q.slice(0, 30)) || q.startsWith(normalizeText(t.characters!).slice(0, 30))));
      if (layer?.absoluteBoundingBox) {
        const b = layer.absoluteBoundingBox;
        offset = { x: Math.round(b.x - fb.x + Math.min(b.width / 2, 40)), y: Math.round(b.y - fb.y + b.height / 2) };
        confirmed = true; note = `Pin at Figma layer “${layer.characters!.slice(0, 40)}”.`;
      }
    }
    if (f.figmaPin && !findNode(frame, f.figmaPin.nodeId) && f.figmaPin.nodeId !== frame.id) note += ' (Stored pin node not found in the frame.)';
    candidates.push({ findingId: f.id, title: f.title, severity: f.severity, fileKey: fm.figma!.fileKey, nodeId: frame.id, frameName: fm.figma!.frameName, offset, pinConfirmed: confirmed, pinNote: note, message: composeMessage(f, rec), postState: f.figmaPost });
  }
  return { candidates, excluded };
}

/**
 * Posts approved candidates one at a time. Never resends after an ambiguous failure without
 * first checking existing comments; unresolved outcomes require human verification.
 */
export class FigmaPublisher {
  private inFlight = false;
  constructor(private readonly client: FigmaClient, private readonly save: () => void) {}

  get busy() { return this.inFlight; }

  private async findExisting(fileKey: string, mark: string): Promise<{ id: string } | null | 'unknown'> {
    try {
      const comments = await this.client.listComments(fileKey);
      const hit = comments.find((c) => c.message.includes(mark));
      return hit ? { id: hit.id } : null;
    } catch { return 'unknown'; }
  }

  async publish(rec: RunRecord, findingIds: string[], candidates: PublishCandidate[]): Promise<PublishResult[]> {
    if (this.inFlight) throw new Error('Posting is already in progress. Wait for it to finish.');
    this.inFlight = true;
    const results: PublishResult[] = [];
    try {
      for (const id of Array.from(new Set(findingIds))) {
        const f = rec.findings.find((x) => x.id === id);
        const c = candidates.find((x) => x.findingId === id);
        if (!f || !c) { results.push({ findingId: id, outcome: 'skipped', detail: 'Not an eligible candidate.' }); continue; }
        const mark = marker(f, rec);
        const prev = f.figmaPost;
        if (prev?.state === 'posted') { results.push({ findingId: id, outcome: 'skipped', detail: `Already posted (comment ${prev.commentId}).`, commentId: prev.commentId, link: prev.link }); continue; }
        if (prev?.state === 'needs-verification') { results.push({ findingId: id, outcome: 'needs-verification', detail: 'Outcome of an earlier attempt is unresolved. Check Figma and mark it as posted or not posted.' }); continue; }
        if (prev && (prev.state === 'unknown' || prev.state === 'posting' || prev.state === 'failed')) {
          const existing = await this.findExisting(c.fileKey, mark);
          if (existing === 'unknown') { f.figmaPost = { ...prev, state: 'needs-verification', attemptedAt: new Date().toISOString() }; this.save(); results.push({ findingId: id, outcome: 'needs-verification', detail: 'Could not check existing comments; not resending.' }); continue; }
          if (existing) { f.figmaPost = { state: 'posted', commentId: existing.id, link: figmaFileLink(c.fileKey, c.nodeId, existing.id), attemptedAt: new Date().toISOString(), marker: mark }; this.save(); results.push({ findingId: id, outcome: 'skipped', detail: `Found the earlier post (comment ${existing.id}); not resending.`, commentId: existing.id }); continue; }
        }
        f.figmaPost = { state: 'posting', attemptedAt: new Date().toISOString(), marker: mark };
        this.save();
        const message = composeMessage(f, rec); // always the latest saved text
        try {
          const res = await this.client.postComment(c.fileKey, message, c.nodeId, c.offset);
          const link = figmaFileLink(c.fileKey, c.nodeId, res.id);
          f.figmaPost = { state: 'posted', commentId: res.id, link, attemptedAt: new Date().toISOString(), marker: mark };
          results.push({ findingId: id, outcome: 'posted', detail: `Posted to “${c.frameName}”.`, commentId: res.id, link });
        } catch (e) {
          const err = e as FigmaError;
          if (err instanceof FigmaError && err.ambiguous) {
            const existing = await this.findExisting(c.fileKey, mark);
            if (existing && existing !== 'unknown') {
              f.figmaPost = { state: 'posted', commentId: existing.id, link: figmaFileLink(c.fileKey, c.nodeId, existing.id), attemptedAt: new Date().toISOString(), marker: mark };
              results.push({ findingId: id, outcome: 'posted', detail: `The response was lost, but the comment exists (comment ${existing.id}).`, commentId: existing.id });
            } else if (existing === null) {
              f.figmaPost = { state: 'failed', error: 'Network error; verified the comment does not exist. Safe to retry.', attemptedAt: new Date().toISOString(), marker: mark };
              results.push({ findingId: id, outcome: 'failed', detail: 'Network error. Existing comments were checked and the note was not posted; you can retry.' });
            } else {
              f.figmaPost = { state: 'needs-verification', error: err.message, attemptedAt: new Date().toISOString(), marker: mark };
              results.push({ findingId: id, outcome: 'needs-verification', detail: 'Network error and existing comments could not be checked. Verify in Figma before retrying.' });
            }
          } else {
            f.figmaPost = { state: 'failed', error: err.message, attemptedAt: new Date().toISOString(), marker: mark };
            results.push({ findingId: id, outcome: 'failed', detail: err.message });
          }
        }
        this.save();
      }
    } finally { this.inFlight = false; }
    return results;
  }

  static resolveVerification(rec: RunRecord, findingId: string, posted: boolean, commentLink?: string) {
    const f = rec.findings.find((x) => x.id === findingId);
    if (!f || !f.figmaPost || (f.figmaPost.state !== 'needs-verification' && f.figmaPost.state !== 'unknown')) throw new Error('Nothing to resolve for this finding.');
    f.figmaPost = posted
      ? { ...f.figmaPost, state: 'posted', link: commentLink || f.figmaPost.link, error: undefined, attemptedAt: new Date().toISOString() }
      : { ...f.figmaPost, state: 'failed', error: 'Operator verified the comment is not in Figma. Safe to retry.', attemptedAt: new Date().toISOString() };
  }
}
