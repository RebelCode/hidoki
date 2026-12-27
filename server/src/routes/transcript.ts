import { z } from 'zod';
import { parseQuery, timeParam } from '../api/lists.ts';
import { requireFreshPosition } from '../api/positions.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import type { Credential } from '../auth/credentials.ts';
import { all, jsonParse, one, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import { canSeeChannel } from '../permissions.ts';
import { nextIn, replaceLinks, unescapeMarkdown } from '../services/content.ts';
import { fileUrl, isAiUser } from '../services/serialize.ts';
import type { CommentRow } from './comments.ts';
import { nameReactions, reactionsFor, reactionsLine, type NamedReactions, type Reactions } from './reactions.ts';
import {
  callerSeesThread,
  holds,
  idParams,
  postFlags,
  queryNames,
  requireThread,
  threadTarget,
  type ThreadRow,
} from './threads.ts';

// A compact rendering of a thread for a model's context window (API-SPEC 3.9). Every indirect
// read honours the caller's scopes: attachments are links only with files:read, and citations to
// threads the caller can't see (by role, channel list or workspace binding) are dropped.

export const DEFAULT_MAX_CHARS = 50_000;
export const MAX_MAX_CHARS = 500_000;
const MAX_PARTICIPANTS_SHOWN = 50;

export type TranscriptAuthor = { id: number | null; name: string; ai: boolean };
export type TranscriptPost = {
  objIndex: number;
  kind: 'post' | 'event' | 'reference';
  author: TranscriptAuthor;
  postedAt: number;
  text: string;
  attachments: { fileName: string; url: string | null }[];
  threadId?: number;
  reactions?: NamedReactions;
};

export type Viewer = { db: DB; userId: number; credential: Credential | null; publicUrl: string };

const THREAD_LINK = /\/w\/(\d+)\/ch\/(\d+)\/t\/(\d+)/;
const HIDDEN = '[unavailable thread]';

// Links to threads the caller can't see go, label included, since a label often quotes the title.
export function scrubThreadLinks(text: string, sees: (threadId: number) => boolean): string {
  const urlEnd = nextIn(text, /[)\s]/g);
  const out = replaceLinks(text, '[', (at) => {
    const end = urlEnd(at);
    return end > at && text[end] === ')' ? end + 1 : -1;
  }, (_label, url, whole) => {
    const m = THREAD_LINK.exec(url);
    return m && !sees(Number(m[3])) ? HIDDEN : whole;
  });
  return out.replace(/[^\s)\]]+/g, (word) => {
    const links = word.includes('/w/') ? [...word.matchAll(new RegExp(THREAD_LINK, 'g'))] : [];
    if (!links.length) return word;
    const first = links[0]!.index;
    const url = word.search(/https?:\/\//);
    return links.every((m) => sees(Number(m[3]))) ? word : word.slice(0, url === -1 ? first : Math.min(url, first)) + HIDDEN;
  });
}

const stamp = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');

function attachmentsOf(raw: string, viewer: Viewer): TranscriptPost['attachments'] {
  const filesOk = holds(viewer.credential, 'files:read');
  return jsonParse<Record<string, unknown>[]>(raw, []).map((a) => {
    const name = typeof a.fileName === 'string' ? a.fileName : 'attachment';
    if (!filesOk) return { fileName: 'attachment', url: null };
    const rel = typeof a.url === 'string' ? a.url : typeof a.fileId === 'string' ? fileUrl(a.fileId, name) : null;
    return { fileName: name, url: rel ? new URL(rel, viewer.publicUrl).toString() : null };
  });
}

type SystemMessage = { type?: string; threadId?: unknown; channelId?: unknown; channelName?: unknown; newTitle?: unknown; repo?: unknown; number?: unknown; url?: unknown };

// One line for a native system row, or null to drop it.
function systemLine(viewer: Viewer, sm: SystemMessage, sees: (id: number) => boolean): { kind: TranscriptPost['kind']; text: string; threadId?: number } | null {
  const seesChannel = (id: unknown) => typeof id === 'number' && canSeeChannel(viewer.db, viewer.userId, id)
    && (!viewer.credential?.channelIds || viewer.credential.channelIds.includes(id));
  switch (sm.type) {
    case 'REFERENCE':
    case 'THREAD_REFERENCE': {
      if (typeof sm.threadId !== 'number' || !sees(sm.threadId)) return null;
      const from = one<{ title: string; workspace_id: number; channel_id: number }>(viewer.db,
        'SELECT title, workspace_id, channel_id FROM threads WHERE id = ?', sm.threadId);
      if (!from) return null;
      const url = new URL(`/w/${from.workspace_id}/ch/${from.channel_id}/t/${sm.threadId}`, viewer.publicUrl).toString();
      return { kind: 'reference', text: `referenced this thread from [${from.title}](${url})`, threadId: sm.threadId };
    }
    case 'THREAD_CLOSED': return { kind: 'event', text: 'closed the thread' };
    case 'GITHUB_ISSUE':
      return { kind: 'event', text: typeof sm.repo === 'string' && typeof sm.number === 'number' ? `created GitHub issue ${sm.repo}#${sm.number}` : 'created a GitHub issue' };
    case 'NOTION_SAVED': return { kind: 'event', text: 'saved notes to Notion' };
    case 'THREAD_REOPENED': return { kind: 'event', text: 'reopened the thread' };
    case 'THREAD_PINNED': return { kind: 'event', text: 'pinned the thread' };
    case 'THREAD_UNPINNED': return { kind: 'event', text: 'unpinned the thread' };
    case 'THREAD_TITLE_UPDATED': return { kind: 'event', text: typeof sm.newTitle === 'string' ? `renamed the thread to "${sm.newTitle}"` : 'renamed the thread' };
    case 'THREAD_MOVED':
      return { kind: 'event', text: seesChannel(sm.channelId) && typeof sm.channelName === 'string' ? `moved the thread to #${sm.channelName}` : 'moved the thread' };
    default: return null;
  }
}

export function transcriptPosts(viewer: Viewer, thread: ThreadRow, sinceObjIndex: number | undefined): TranscriptPost[] {
  const { db } = viewer;
  const sees = (id: number) => callerSeesThread(db, viewer.userId, viewer.credential, id);
  const users = new Map<number, UserRow | undefined>();
  const author = (id: number | null, mask: string | null, row: object): TranscriptAuthor => {
    const masked = jsonParse<{ name?: string } | null>(mask, null)?.name;
    if (id != null && !users.has(id)) users.set(id, one<UserRow>(db, 'SELECT * FROM users WHERE id = ?', id));
    const u = id == null ? undefined : users.get(id);
    return { id, name: masked ?? u?.name ?? 'Unknown', ai: postFlags(row).ai || isAiUser(u) };
  };
  const posts: TranscriptPost[] = [];
  const rows = all<CommentRow>(db, 'SELECT * FROM comments WHERE thread_id = ? AND deleted = 0 AND obj_index > ? ORDER BY obj_index', thread.id, sinceObjIndex ?? 0);
  const threadReactions = reactionsFor(db, 'thread', [thread.id]).get(thread.id) ?? {};
  const commentReactions = reactionsFor(db, 'comment', rows.map((r) => r.id));
  for (const r of [threadReactions, ...commentReactions.values()]) {
    for (const id of Object.values(r).flat()) if (!users.has(id)) users.set(id, one<UserRow>(db, 'SELECT * FROM users WHERE id = ?', id));
  }
  const named = (r: Reactions | undefined) => nameReactions(r ?? {}, (id) => users.get(id)?.name ?? 'Unknown');
  if (sinceObjIndex === undefined || sinceObjIndex < 0) {
    posts.push({
      objIndex: 0, kind: 'post', author: author(thread.creator, thread.mask, thread), postedAt: thread.posted_at,
      text: scrubThreadLinks(thread.content, sees), attachments: attachmentsOf(thread.attachments, viewer),
      reactions: named(threadReactions),
    });
  }
  for (const r of rows) {
    const base = { objIndex: r.obj_index, author: author(r.creator, r.mask, r), postedAt: r.posted_at };
    const sm = jsonParse<SystemMessage | null>(r.system_message, null);
    if (sm && !r.content) {
      const line = systemLine(viewer, sm, sees);
      if (line) posts.push({ ...base, ...line, attachments: [] });
      continue;
    }
    // A summary is stored escaped so it can't render as markup; a transcript is read, not rendered, so it gets the words.
    const text = scrubThreadLinks(r.content, sees);
    posts.push({ ...base, kind: 'post', text: r.summary ? unescapeMarkdown(text) : text, attachments: attachmentsOf(r.attachments, viewer), reactions: named(commentReactions.get(r.id)) });
  }
  return posts;
}

const name = (a: TranscriptAuthor) => (a.ai ? `${a.name} (AI)` : a.name);

function renderPost(p: TranscriptPost): string {
  if (p.kind !== 'post') return `\n_${name(p.author)} ${p.text}, ${stamp(p.postedAt)}_ · #${p.objIndex}\n`;
  const files = p.attachments.map((a) => (a.url ? `[${a.fileName}](${a.url})` : '[attachment]'));
  return `\n**${name(p.author)}, ${stamp(p.postedAt)}** · #${p.objIndex}\n${p.text}${files.length ? `\n${files.join(' ')}` : ''}${p.reactions && reactionsLine(p.reactions) ? `\n${reactionsLine(p.reactions)}` : ''}\n`;
}

const omittedNote = (n: number) => `\n[${n} earlier ${n === 1 ? 'post' : 'posts'} omitted; read them with sinceObjIndex or a larger maxChars]\n`;

// Keeps the header and the newest posts that fit; never returns more than maxChars characters.
export function fitTranscript(header: string, posts: TranscriptPost[], maxChars: number) {
  const blocks = posts.map(renderPost);
  const reserve = omittedNote(posts.length).length;
  let used = header.length;
  let first = posts.length;
  for (let i = posts.length - 1; i >= 0; i--) {
    const room = maxChars - used - (i > 0 ? reserve : 0);
    if (blocks[i]!.length > room) break;
    used += blocks[i]!.length;
    first = i;
  }
  let kept = blocks.slice(first);
  let cut = false;
  if (!kept.length && blocks.length) {
    // Not even the newest post fits whole: keep as much of it as the budget allows.
    const room = maxChars - header.length - (posts.length > 1 ? reserve : 0) - 2;
    if (room > 0) {
      kept = [blocks.at(-1)!.slice(0, room) + '…\n'];
      first = posts.length - 1;
      cut = true;
    }
  }
  const omitted = first;
  const markdown = (header + (omitted > 0 ? omittedNote(omitted) : '') + kept.join('')).slice(0, maxChars);
  return { markdown, first, omitted, cut };
}

export function transcriptHeader(viewer: Viewer, thread: ThreadRow, posts: TranscriptPost[]): string {
  const channel = one<{ name: string }>(viewer.db, 'SELECT name FROM channels WHERE id = ?', thread.channel_id);
  const people = new Map<string, TranscriptAuthor>();
  for (const p of posts) if (p.kind === 'post') people.set(`${p.author.id}:${p.author.name}:${p.author.ai}`, p.author);
  const list = [...people.values()];
  const shown = list.slice(0, MAX_PARTICIPANTS_SHOWN).map(name).join(', ');
  const more = list.length > MAX_PARTICIPANTS_SHOWN ? ` and ${list.length - MAX_PARTICIPANTS_SHOWN} more` : '';
  return `# ${thread.title}\n#${channel?.name ?? 'channel'} · thread ${thread.id}${thread.closed ? ' · closed' : ''}\nParticipants: ${shown || 'none'}${more}\n`;
}

const int = () => z.number().int();
const authorSchema = () => z.object({ id: int().nullable(), name: z.string(), ai: z.boolean() });
const transcriptSchema = () => z.object({
  object: z.literal('transcript'),
  threadId: int(),
  title: z.string(),
  channelId: int(),
  format: z.enum(['markdown', 'json']),
  participants: z.array(authorSchema()),
  markdown: z.string().optional(),
  posts: z.array(z.object({
    objIndex: int(), kind: z.enum(['post', 'event', 'reference']), author: authorSchema(), postedAt: int(), text: z.string(),
    attachments: z.array(z.object({ fileName: z.string(), url: z.string().nullable() })), threadId: int().optional(),
    reactions: z.record(z.string(), z.array(z.object({ id: int(), name: z.string() }))).optional(),
  })).optional(),
  truncated: z.boolean(),
  omittedPosts: int(),
  lastObjIndex: int(),
});

let operations: RouteEntry[] | undefined;

export default function transcriptOperations(): RouteEntry[] {
  return (operations ??= [defineRoute({
    operationId: 'getThreadTranscript',
    method: 'GET',
    path: '/threads/:id/transcript',
    summary: "A thread rendered compactly for a model's context window",
    tags: ['threads', 'agents'],
    scopes: ['threads:read'],
    mcp: true,
    params: idParams(),
    query: queryNames('format', 'sinceObjIndex', 'since', 'maxChars'),
    responses: { 200: transcriptSchema() },
    handler: ({ c, deps, input, user, credential, authorize }) => {
      const { db } = deps;
      const thread = requireThread(db, user!.id, input.params.id);
      authorize(threadTarget(thread));
      const q = parseQuery(z.object({
        format: z.enum(['markdown', 'json']).default('markdown'),
        sinceObjIndex: z.coerce.number().int().min(-1).optional(),
        since: timeParam.optional(),
        maxChars: z.coerce.number().int().min(200).max(MAX_MAX_CHARS).default(DEFAULT_MAX_CHARS),
      }), c.req.query());
      requireFreshPosition({ c, credential }, db, { kind: 'comment', ws: thread.workspace_id, id: thread.id }, q.sinceObjIndex, 'sinceObjIndex');
      const viewer: Viewer = { db, userId: user!.id, credential, publicUrl: deps.config.publicUrl };
      const posts = transcriptPosts(viewer, thread, q.sinceObjIndex).filter((p) => q.since === undefined || p.postedAt >= q.since);
      const header = transcriptHeader(viewer, thread, posts);
      const fit = fitTranscript(header, posts, q.maxChars);
      const kept = posts.slice(fit.first);
      const people = new Map(posts.filter((p) => p.kind === 'post').map((p) => [`${p.author.id}:${p.author.name}:${p.author.ai}`, p.author]));
      return {
        body: {
          object: 'transcript',
          threadId: thread.id,
          title: thread.title,
          channelId: thread.channel_id,
          format: q.format,
          participants: [...people.values()],
          ...(q.format === 'markdown' ? { markdown: fit.markdown } : { posts: kept }),
          truncated: fit.omitted > 0 || fit.cut,
          omittedPosts: fit.omitted,
          lastObjIndex: thread.last_obj_index,
        },
      };
    },
  })]);
}

