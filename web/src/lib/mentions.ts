import type { Id } from '../api/types.ts';

export type MentionKind = 'user' | 'group';

export interface MentionRef {
  kind: MentionKind;
  id: Id;
  name: string;
}

const MENTION_RE = /\[([^\]]+)\]\(mention:\/\/(user|group)\/(\d+)\)/g;

export function formatMention(ref: MentionRef): string {
  const safe = ref.name.replace(/[[\]]/g, '');
  return `[${safe}](mention://${ref.kind}/${ref.id})`;
}

export function parseMentions(content: string): MentionRef[] {
  const out: MentionRef[] = [];
  const seen = new Set<string>();
  for (const m of content.matchAll(MENTION_RE)) {
    const key = m[2] + m[3];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: m[2] as MentionKind, id: Number(m[3]), name: m[1] });
  }
  return out;
}

export function mentionedUserIds(content: string, groups: { id: Id; userIds: Id[] }[] = []): Id[] {
  const ids = new Set<Id>();
  for (const ref of parseMentions(content)) {
    if (ref.kind === 'user') ids.add(ref.id);
    else groups.find((g) => g.id === ref.id)?.userIds.forEach((u) => ids.add(u));
  }
  return [...ids];
}

export function toPlainText(content: string): string {
  return content
    .replace(MENTION_RE, '@$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|$|[.,!?])/g, '$1$2')
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\[[ x]\]\s/g, '')
    .replace(/\|?\s*:?-{3,}:?\s*(?=\||$)/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface MentionQuery {
  query: string;
  start: number;
  end: number;
}

export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s(])@([\p{L}\p{N}._-]{0,30})$/u.exec(before);
  if (!m) return null;
  const start = caret - m[2].length - 1;
  return { query: m[2], start, end: caret };
}

export type TriggerKind = 'channel' | 'slash';

export interface TriggerQuery extends MentionQuery {
  kind: TriggerKind;
}

export function findTrigger(text: string, caret: number): TriggerQuery | null {
  const before = text.slice(0, caret);
  const h = /(^|[\s(])#([\p{L}\p{N}._ -]{0,40})$/u.exec(before);
  if (h && !/^\s/.test(h[2])) return { kind: 'channel', query: h[2], start: caret - h[2].length - 1, end: caret };
  const s = /(^|\s)\/([\p{L}]{0,20})$/u.exec(before);
  if (s) return { kind: 'slash', query: s[2], start: caret - s[2].length - 1, end: caret };
  return null;
}

export function replaceTrigger(text: string, q: MentionQuery, insert: string): { text: string; caret: number } {
  return { text: text.slice(0, q.start) + insert + text.slice(q.end), caret: q.start + insert.length };
}

export const channelRefLink = (c: { id: Id; workspaceId: Id; name: string }) => `[#${c.name.replace(/[[\]]/g, '')}](/w/${c.workspaceId}/ch/${c.id})`;
export const threadRefLink = (t: { id: Id; workspaceId: Id; channelId: Id; title: string }) => `[${t.title.replace(/[[\]]/g, '')}](/w/${t.workspaceId}/ch/${t.channelId}/t/${t.id})`;

export function insertMention(text: string, q: MentionQuery, ref: MentionRef): { text: string; caret: number } {
  const token = formatMention(ref) + ' ';
  return { text: text.slice(0, q.start) + token + text.slice(q.end), caret: q.start + token.length };
}

export interface Candidate {
  kind: MentionKind;
  id: Id;
  name: string;
  hint?: string;
}

export function rankCandidates(cands: Candidate[], query: string, limit = 8): Candidate[] {
  const q = query.toLowerCase();
  const scored: [number, Candidate][] = [];
  for (const c of cands) {
    const name = c.name.toLowerCase();
    let score = -1;
    if (!q) score = 1;
    else if (name.startsWith(q)) score = 3;
    else if (name.split(/\s+/).some((w) => w.startsWith(q))) score = 2;
    else if (name.includes(q)) score = 1;
    if (score >= 0) scored.push([score, c]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].name.localeCompare(b[1].name));
  return scored.slice(0, limit).map((s) => s[1]);
}
