import { all, one, run, type DB, type Param } from '../db/db.ts';
import { NOT_BLOCKED_SQL } from './blocks.ts';
import { escapeHtml, plainText } from './content.ts';
import { withoutButtons } from './parts.ts';

export type SearchKind = 'thread' | 'comment' | 'message';

export const VISIBLE_CHANNELS_SQL = `SELECT c.id FROM channels c
  JOIN workspace_users wu ON wu.workspace_id = c.workspace_id AND wu.user_id = ? AND wu.removed = 0
  WHERE c.workspace_id = ? AND ((c.public = 1 AND wu.role != 'GUEST')
    OR EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = wu.user_id))`;

export const VISIBLE_CONVERSATIONS_SQL = `SELECT cu.conversation_id FROM conversation_users cu
  JOIN conversations cv ON cv.id = cu.conversation_id
  JOIN workspace_users wu ON wu.workspace_id = cv.workspace_id AND wu.user_id = cu.user_id AND wu.removed = 0
  WHERE cu.user_id = ? AND cv.workspace_id = ?`;

const OPEN = '\x02';
const CLOSE = '\x03';

const searchable = (text: string) => plainText(text).replace(/[\x02\x03]/g, ' ');

// Each row carries its workspace as one token in the `workspace` column, so a lookup can ask the
// index for one workspace's rows. A private-use character starts the token: queries keep only
// letters, digits and underscores, so nothing typed can match it.
export const WORKSPACE_MARK = '\u{E000}';
export const workspaceToken = (workspaceId: number) => `${WORKSPACE_MARK}${workspaceId}`;

// Each workspace's own words, for proposing spellings and splits, with the number of indexed posts
// that hold each one. A word leaves the list when the last post holding it leaves the index.
const TERM_LENGTH = { min: 2, max: 32 };
const termsOf = (text: string) =>
  [...new Set(wordsOf(text))].filter((w) => w.length >= TERM_LENGTH.min && w.length <= TERM_LENGTH.max && /^\p{L}+$/u.test(w));

type TermCounts = Map<string, number>;
const tally = (counts: TermCounts, title: string | null, body: string | null) => {
  for (const w of termsOf(`${title ?? ''} ${body ?? ''}`)) counts.set(w, (counts.get(w) ?? 0) + 1);
};

// Adds (or with sign -1, takes away) posts from each word's count.
function countTerms(db: DB, workspaceId: number, counts: TermCounts, sign: 1 | -1): void {
  const list = [...counts];
  for (let i = 0; i < list.length; i += 5000) {
    if (sign > 0) {
      run(db, `INSERT INTO search_terms (workspace_id, term, docs)
        SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?) WHERE true
        ON CONFLICT (workspace_id, term) DO UPDATE SET docs = docs + excluded.docs`, workspaceId, JSON.stringify(list.slice(i, i + 5000)));
    } else {
      // Grouped by how many posts to take away, so each update finds its rows by primary key.
      const byCount = new Map<number, string[]>();
      for (const [term, n] of list.slice(i, i + 5000)) {
        const terms = byCount.get(n);
        if (terms) terms.push(term);
        else byCount.set(n, [term]);
      }
      for (const [n, terms] of byCount) {
        const json = JSON.stringify(terms);
        run(db, 'UPDATE search_terms SET docs = docs - ? WHERE workspace_id = ? AND term IN (SELECT value FROM json_each(?))', n, workspaceId, json);
        run(db, 'DELETE FROM search_terms WHERE workspace_id = ? AND docs <= 0 AND term IN (SELECT value FROM json_each(?))', workspaceId, json);
      }
    }
  }
}

// Fills every workspace's word list from what the index already holds.
export function rememberIndexedTerms(db: DB): void {
  const byWorkspace = new Map<number, TermCounts>();
  const rows = db.prepare('SELECT c2 AS workspace_id, c4 AS title, c5 AS body FROM search_content WHERE c2 IS NOT NULL');
  for (const r of rows.iterate() as Iterable<{ workspace_id: number; title: string | null; body: string | null }>) {
    let counts = byWorkspace.get(r.workspace_id);
    if (!counts) byWorkspace.set(r.workspace_id, (counts = new Map()));
    tally(counts, r.title, r.body);
  }
  for (const [workspaceId, counts] of byWorkspace) countTerms(db, workspaceId, counts, 1);
}

const INSERT_ROW = 'INSERT INTO search (kind, ref_id, workspace_id, scope_id, title, body, workspace) VALUES (?, ?, ?, ?, ?, ?, ?)';
// Which index row holds each post. kind and ref_id are unindexed FTS5 columns, so filtering on them
// reads the whole index; through search_refs a post leaves the index by rowid.
const INSERT_REF = 'INSERT OR IGNORE INTO search_refs (kind, ref_id, rid) VALUES (?, ?, ?)';

function put(db: DB, kind: SearchKind, refId: number, workspaceId: number, scopeId: number, title: string, body: string) {
  unindex(db, kind, refId);
  const t = searchable(title);
  const b = searchable(body);
  const row = run(db, INSERT_ROW, kind, refId, workspaceId, scopeId, t, b, workspaceToken(workspaceId));
  run(db, INSERT_REF, kind, refId, row.lastInsertRowid);
  const counts: TermCounts = new Map();
  tally(counts, t, b);
  countTerms(db, workspaceId, counts, 1);
}

// Removes the posts `where` matches (SQL over search_refs' kind and ref_id) from the index, and
// their words from each workspace's word list. Every post that leaves the index goes through here.
export function unindexWhere(db: DB, where: string, ...params: Param[]): void {
  const byWorkspace = new Map<number, TermCounts>();
  for (const { rid } of all<{ rid: number }>(db, `SELECT rid FROM search_refs WHERE ${where}`, ...params)) {
    const r = one<{ workspace_id: number | null; title: string | null; body: string | null }>(db,
      'SELECT c2 AS workspace_id, c4 AS title, c5 AS body FROM search_content WHERE id = ?', rid);
    if (!r) continue;
    run(db, 'DELETE FROM search WHERE rowid = ?', rid);
    if (r.workspace_id == null) continue;
    let counts = byWorkspace.get(r.workspace_id);
    if (!counts) byWorkspace.set(r.workspace_id, (counts = new Map()));
    tally(counts, r.title, r.body);
  }
  run(db, `DELETE FROM search_refs WHERE ${where}`, ...params);
  for (const [workspaceId, counts] of byWorkspace) countTerms(db, workspaceId, counts, -1);
}

// Takes a whole workspace out of the index, with its post lookups and word list.
export function unindexWorkspace(db: DB, workspaceId: number): void {
  run(db, 'DELETE FROM search_refs WHERE rid IN (SELECT id FROM search_content WHERE c2 = ?)', workspaceId);
  run(db, 'DELETE FROM search WHERE workspace_id = ?', workspaceId);
  run(db, 'DELETE FROM search_terms WHERE workspace_id = ?', workspaceId);
}

export function unindex(db: DB, kind: SearchKind, refId: number): void {
  unindexWhere(db, 'kind = ? AND ref_id = ?', kind, refId);
}

export function indexThread(db: DB, t: { id: number; workspace_id: number; channel_id: number; title: string; content: string }): void {
  put(db, 'thread', t.id, t.workspace_id, t.channel_id, t.title, t.content);
}

export function indexComment(db: DB, c: { id: number; workspace_id: number; channel_id: number; content: string }): void {
  put(db, 'comment', c.id, c.workspace_id, c.channel_id, '', c.content);
}

export function indexMessage(db: DB, m: { id: number; workspace_id: number; conversation_id: number; content: string }): void {
  put(db, 'message', m.id, m.workspace_id, m.conversation_id, '', m.content);
}

export function unindexThread(db: DB, threadId: number): void {
  unindex(db, 'thread', threadId);
  for (const c of all<{ id: number }>(db, 'SELECT id FROM comments WHERE thread_id = ?', threadId)) unindex(db, 'comment', c.id);
}

type ThreadIndexRow = { id: number; workspace_id: number; channel_id: number; title: string; content: string; deleted: number };
type CommentIndexRow = { id: number; workspace_id: number; channel_id: number; content: string; deleted: number };

export function reindexThread(db: DB, threadId: number): void {
  const t = one<ThreadIndexRow>(db, 'SELECT id, workspace_id, channel_id, title, content, deleted FROM threads WHERE id = ?', threadId);
  if (!t) return;
  if (t.deleted) return unindexThread(db, threadId);
  indexThread(db, t);
  for (const c of all<CommentIndexRow>(db, 'SELECT id, workspace_id, channel_id, content, deleted FROM comments WHERE thread_id = ?', threadId)) {
    if (c.deleted) unindex(db, 'comment', c.id);
    else indexComment(db, c);
  }
}

export function reindexWorkspace(db: DB, workspaceId: number): { threads: number; comments: number; messages: number } {
  unindexWorkspace(db, workspaceId);
  const insert = db.prepare(INSERT_ROW);
  const ref = db.prepare(INSERT_REF);
  const token = workspaceToken(workspaceId);
  const terms: TermCounts = new Map();
  const add = (kind: SearchKind, refId: number, scopeId: number, title: string, body: string) => {
    ref.run(kind, refId, insert.run(kind, refId, workspaceId, scopeId, title, body, token).lastInsertRowid);
    tally(terms, title, body);
  };
  const counts = { threads: 0, comments: 0, messages: 0 };
  const threads = db.prepare('SELECT id, channel_id, title, content FROM threads WHERE workspace_id = ? AND deleted = 0');
  for (const t of threads.iterate(workspaceId) as Iterable<{ id: number; channel_id: number; title: string; content: string }>) {
    add('thread', t.id, t.channel_id, searchable(t.title), searchable(t.content));
    counts.threads++;
  }
  const comments = db.prepare(`SELECT c.id, c.channel_id, c.content FROM comments c
    JOIN threads t ON t.id = c.thread_id AND t.deleted = 0 WHERE c.workspace_id = ? AND c.deleted = 0`);
  for (const c of comments.iterate(workspaceId) as Iterable<{ id: number; channel_id: number; content: string }>) {
    add('comment', c.id, c.channel_id, '', searchable(c.content));
    counts.comments++;
  }
  const messages = db.prepare('SELECT id, conversation_id, content FROM conversation_messages WHERE workspace_id = ? AND deleted = 0');
  for (const m of messages.iterate(workspaceId) as Iterable<{ id: number; conversation_id: number; content: string }>) {
    add('message', m.id, m.conversation_id, '', searchable(m.content));
    counts.messages++;
  }
  countTerms(db, workspaceId, terms, 1);
  return counts;
}

export function ftsQuery(q: string): string | null {
  const terms = q.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu);
  if (!terms?.length) return null;
  return terms.slice(0, 20).map((term, i, arr) => `"${term}"${i === arr.length - 1 ? '*' : ''}`).join(' ');
}

export type SearchSort = 'relevance' | 'newest';

export type SearchFilters = {
  userId: number;
  workspaceId: number;
  q: string;
  channelId?: number;
  conversationId?: number;
  authorId?: number;
  channelIds?: number[];
  authorIds?: number[];
  // Keywords from the thread's title; every one must appear. Messages never match.
  title?: string;
  // Threads and comments the person took part in, and messages in conversations they are in.
  toId?: number;
  offset?: number;
  before?: number;
  after?: number;
  limit: number;
  // Only these kinds; an empty list matches nothing.
  kinds?: readonly SearchKind[];
  // Best match first (the default), or newest first with every word required.
  sort?: SearchSort;
  // Keyset paging for the newest-first order: hits strictly after this one.
  startAfter?: { postedAt: number; id: number; kind: SearchKind };
};

export type SearchResult = {
  kind: SearchKind;
  id: number;
  threadId?: number;
  conversationId?: number;
  channelId?: number;
  title: string;
  snippet: string;
  postedAt: number;
  creator: number | null;
};

type SearchRow = {
  kind: SearchKind;
  id: number;
  thread_id: number | null;
  conversation_id: number | null;
  channel_id: number | null;
  title: string | null;
  posted_at: number;
  creator: number | null;
};

const highlight = (raw: string) => escapeHtml(raw).replaceAll(OPEN, '<mark>').replaceAll(CLOSE, '</mark>');

// The filters every search applies on top of visibility. Null means nothing can match.
function filterClause(f: SearchFilters): { where: string[]; params: (number | string)[] } | null {
  const where: string[] = [];
  const params: (number | string)[] = [];
  if (f.channelIds?.length) {
    where.push("x.kind != 'message' AND x.channel_id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(f.channelIds));
  }
  if (f.authorIds?.length) {
    where.push('x.creator IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(f.authorIds));
  }
  if (f.channelId) {
    where.push("x.kind != 'message' AND x.channel_id = ?");
    params.push(f.channelId);
  }
  if (f.conversationId) {
    where.push("x.kind = 'message' AND x.conversation_id = ?");
    params.push(f.conversationId);
  }
  if (f.authorId) {
    where.push('x.creator = ?');
    params.push(f.authorId);
  }
  if (f.title?.trim()) {
    // The full-text index folds case and accents, so titles go through it rather than SQL lower().
    const titleTerms = f.title.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu);
    if (!titleTerms) return null;
    where.push("x.kind != 'message' AND x.thread_id IN (SELECT CAST(ref_id AS INTEGER) FROM search WHERE kind = 'thread' AND workspace_id = ? AND search MATCH ?)");
    params.push(f.workspaceId, `title : (${titleTerms.map((term) => `"${term}"*`).join(' ')})`);
  }
  if (f.toId) {
    where.push("((x.kind != 'message' AND x.thread_id IN (SELECT thread_id FROM thread_participants WHERE user_id = ?)) OR (x.kind = 'message' AND x.conversation_id IN (SELECT conversation_id FROM conversation_users WHERE user_id = ?)))");
    params.push(f.toId, f.toId);
  }
  if (f.before) {
    where.push('x.posted_at < ?');
    params.push(f.before);
  }
  if (f.after) {
    where.push('x.posted_at > ?');
    params.push(f.after);
  }
  if (f.kinds) {
    where.push('x.kind IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(f.kinds));
  }
  where.push(NOT_BLOCKED_SQL('x.creator'));
  params.push(f.userId);
  return { where, params };
}

// Hits the user can read, joined to their thread or conversation. `hits` must yield kind and ref_id;
// `extra` names the hit columns to carry through, for thread-side and message rows.
function visibleHits(extra: { thread: string; message: string }): string {
  return `x AS (
      SELECT h.kind, h.ref_id AS id, t.id AS thread_id, NULL AS conversation_id, t.channel_id, t.title, ${extra.thread},
        t.posted_at, t.creator
      FROM hits h JOIN threads t ON t.id = h.ref_id AND t.deleted = 0
      WHERE h.kind = 'thread' AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})
      UNION ALL
      SELECT h.kind, h.ref_id, c.thread_id, NULL, t.channel_id, t.title, ${extra.thread}, c.posted_at, c.creator
      FROM hits h JOIN comments c ON c.id = h.ref_id AND c.deleted = 0 JOIN threads t ON t.id = c.thread_id AND t.deleted = 0
      WHERE h.kind = 'comment' AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})
      UNION ALL
      SELECT h.kind, h.ref_id, NULL, m.conversation_id, NULL, coalesce(cv.title, ''), ${extra.message}, m.posted_at, m.creator
      FROM hits h JOIN conversation_messages m ON m.id = h.ref_id AND m.deleted = 0
      JOIN conversations cv ON cv.id = m.conversation_id
      WHERE h.kind = 'message' AND m.conversation_id IN (${VISIBLE_CONVERSATIONS_SQL})
    )`;
}

const toResult = (r: SearchRow, snip: string | null): SearchResult => ({
  kind: r.kind,
  id: r.id,
  ...(r.thread_id != null ? { threadId: r.thread_id } : {}),
  ...(r.conversation_id != null ? { conversationId: r.conversation_id } : {}),
  ...(r.channel_id != null ? { channelId: r.channel_id } : {}),
  title: r.title ?? '',
  snippet: highlight(snip ?? ''),
  postedAt: r.posted_at,
  creator: r.creator,
});

export function searchContent(db: DB, f: SearchFilters): SearchResult[] {
  if (f.kinds?.length === 0) return [];
  return f.sort === 'newest' ? searchNewest(db, f) : searchRelevant(db, f);
}

function searchNewest(db: DB, f: SearchFilters): SearchResult[] {
  const match = ftsQuery(f.q);
  const clause = filterClause(f);
  if (!match || !clause) return [];
  const { where, params } = clause;
  if (f.startAfter) {
    where.push('(x.posted_at < ? OR (x.posted_at = ? AND (x.id < ? OR (x.id = ? AND x.kind < ?))))');
    const s = f.startAfter;
    params.push(s.postedAt, s.postedAt, s.id, s.id, s.kind);
  }
  const sql = `WITH hits AS (
      SELECT s.kind, CAST(s.ref_id AS INTEGER) AS ref_id,
        snippet(search, -1, '${OPEN}', '${CLOSE}', '…', 16) AS snip
      FROM search s WHERE search MATCH ? AND s.workspace_id = ?
    ),
    ${visibleHits({ thread: 'h.snip', message: 'h.snip' })}
    SELECT * FROM x ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY x.posted_at DESC, x.id DESC, x.kind DESC LIMIT ? OFFSET ?`;
  const rows = all<SearchRow & { snip: string | null }>(db, sql, match, f.workspaceId,
    f.userId, f.workspaceId, f.userId, f.workspaceId, f.userId, f.workspaceId, ...params, f.limit, f.offset ?? 0);
  const words = wordsOf(f.q.normalize('NFKC'));
  const matches = (word: string) => words.findIndex((w, i) => (i === words.length - 1 ? word.startsWith(w) : word === w));
  const bodies = bodiesWithoutButtons(db, rows);
  return rows.map((r) => {
    const body = bodies.get(r.kind + r.id);
    return toResult(r, body === undefined ? r.snip : snippetOf(matches, { title: '', body }));
  });
}

// ---- Relevance ----
//
// A half-remembered query rarely has every word right, so any word may match and the ranking does
// the work: each word counts by how rare it is, words found together in one post count most, a
// word in the thread title counts extra, and a thread is scored as a whole so one busy thread
// can't fill the page. Words match as prefixes ("migr" finds "migration"), through a light stem
// ("plugins" finds "plugin", "updated" finds "updating"), as a near spelling when the word itself
// is rare ("custmer" finds "customer"), split in two ("addon" finds "add-on"), and as the name of
// the person who wrote the post.

const MAX_TERMS = 8;
// Hits reranked as threads; hits past these follow in plain full-text order.
const POOL = 200;
const SUFFIXES = ['ations', 'ation', 'ings', 'ing', 'ies', 'ied', 'ers', 'er', 'ed', 'es', 's', 'ly', 'e', 'y'];

const fold = (s: string) => (/[^\x00-\x7f]/.test(s) ? s.normalize('NFKD').replace(/\p{M}/gu, '') : s).toLowerCase();
const wordsOf = (s: string) => fold(s).match(/[\p{L}\p{N}]+/gu) ?? [];

function stem(word: string): string {
  if (word.length < 5 || !/^\p{L}+$/u.test(word)) return word;
  for (const s of SUFFIXES) if (word.endsWith(s) && word.length - s.length >= 4) return word.slice(0, -s.length);
  return word;
}

// Optimal string alignment distance, giving up past `max`.
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2]! + 1);
      row.push(d);
      best = Math.min(best, d);
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}

type Term = {
  word: string;
  prefixes: { text: string; weight: number }[];
  near: string[]; // near spellings, matched as prefixes
  splits: string[]; // "add on" for "addon"
  people: Set<number>;
  docs: number;
  idf: number;
  common: boolean;
  match: string; // the FTS5 query for any form of the word
};

// Every count, spelling and hit below comes from the caller's workspace only: the index is shared
// by every workspace on the server, and another one's words must not shape this one's results.
// Each lookup asks the index for the caller's workspace token alongside the words, so the index
// itself skips other workspaces' rows, and keeps at most FORM_CAP of them, newest first.
const FORM_CAP = 5000;
// Distinct lookups one query may run while building its terms. Near spellings and splits are
// tried only while there's budget left; each word's own forms always run.
const LOOK_BUDGET = 48;
// Splits are tried for words up to this long, at most MAX_SPLITS of them, middle out.
const SPLIT_WORD_MAX = 20;
const MAX_SPLITS = 4;
// The deepest best-match position served; newest first pages further.
export const MAX_RELEVANT = 1000;

// spare: whether the query's lookup budget has room for another optional lookup.
type Lookup = ((match: string) => number[]) & { spare: () => boolean };

function lookups(db: DB, workspaceId: number): Lookup {
  const stmt = db.prepare(`SELECT rowid AS rid FROM search WHERE search MATCH ? ORDER BY rowid DESC LIMIT ${FORM_CAP}`);
  const scope = `workspace : ${ftsString(workspaceToken(workspaceId))} AND `;
  const seen = new Map<string, number[]>();
  const look = (match: string) => {
    let rids = seen.get(match);
    if (!rids) seen.set(match, (rids = (stmt.all(`${scope}(${match})`) as { rid: number }[]).map((r) => r.rid)));
    return rids;
  };
  return Object.assign(look, { spare: () => seen.size < LOOK_BUDGET });
}

// The caller's workspace's own words, read only to propose spellings and splits.
function vocabulary(db: DB, workspaceId: number) {
  const END = '\u{10FFFF}';
  return {
    has: (w: string) => one(db, 'SELECT 1 FROM search_terms WHERE workspace_id = ? AND term = ?', workspaceId, w) !== undefined,
    near: (w: string, max: number) => all<{ term: string }>(db,
      'SELECT term FROM search_terms WHERE workspace_id = ? AND term >= ? AND term < ? AND length(term) BETWEEN ? AND ?',
      workspaceId, String.fromCodePoint(w.codePointAt(0)!), String.fromCodePoint(w.codePointAt(0)!) + END, w.length - max, w.length + max).map((v) => v.term),
  };
}

const ftsString = (s: string) => `"${s}"`;

// phrase: the whole query as typed, which counts extra where it appears word for word.
type Query = { terms: Term[]; fetching: Term[]; phrase: string | null; look: Lookup };

function buildTerms(db: DB, workspaceId: number, q: string): Query | null {
  const words = [...new Set(wordsOf(q.normalize('NFKC')))].slice(0, MAX_TERMS);
  if (!words.length) return null;
  const look = lookups(db, workspaceId);
  const vocab = vocabulary(db, workspaceId);
  const total = Math.max(1, one<{ n: number }>(db, `SELECT (SELECT count(*) FROM threads WHERE workspace_id = ?)
    + (SELECT count(*) FROM comments WHERE workspace_id = ?) + (SELECT count(*) FROM conversation_messages WHERE workspace_id = ?) AS n`,
    workspaceId, workspaceId, workspaceId)!.n);
  const people = all<{ id: number; name: string }>(db,
    'SELECT u.id, u.name FROM users u JOIN workspace_users wu ON wu.user_id = u.id WHERE wu.workspace_id = ?', workspaceId)
    .map((u) => ({ id: u.id, names: wordsOf(u.name) }));

  const terms = words.map((word): Term => {
    const prefixes = [{ text: word, weight: 1 }];
    const root = stem(word);
    if (root !== word) prefixes.push({ text: root, weight: 0.8 });
    // A one-letter word as a prefix matches half the index; keep it whole.
    // The stem is a prefix of the word, so once the word alone fills a lookup, so does the stem.
    const own: number[][] = [];
    for (const p of prefixes) if (!own.some((rids) => rids.length >= FORM_CAP)) own.push(look(ftsString(p.text) + (word.length > 1 ? '*' : '')));
    let docs = new Set(own.flat()).size;
    const saturated = own.some((rids) => rids.length >= FORM_CAP);
    const near: string[] = [];
    const splits: string[] = [];
    if (docs < 5 && word.length >= 4 && /^\p{L}+$/u.test(word)) {
      const max = word.length <= 7 ? 1 : 2;
      const close = [];
      const spellings = vocab.near(word, max)
        .filter((term) => !prefixes.some((p) => term.startsWith(p.text)))
        .map((term) => ({ term, d: distance(word, term, max) }))
        .filter((v) => v.d <= max)
        .sort((a, b) => a.d - b.d || (a.term < b.term ? -1 : 1))
        .slice(0, 6);
      for (const v of spellings) {
        if (!look.spare()) break;
        const rids = look(ftsString(v.term) + '*');
        if (rids.length >= 2 * (docs + 1)) close.push({ ...v, rids });
      }
      close.sort((a, b) => a.d - b.d || b.rids.length - a.rids.length);
      for (const v of close) if (near.length < 3 && !near.some((n) => v.term.startsWith(n))) near.push(v.term);
      const found = [];
      const points = word.length <= SPLIT_WORD_MAX ? Array.from({ length: word.length - 3 }, (_, k) => k + 2) : [];
      points.sort((a, b) => Math.abs(2 * a - word.length) - Math.abs(2 * b - word.length) || a - b);
      let tried = 0;
      for (const i of points) {
        if (tried >= MAX_SPLITS || !look.spare()) break;
        if (!vocab.has(word.slice(0, i)) || !vocab.has(word.slice(i))) continue;
        tried++;
        const phrase = word.slice(0, i) + ' ' + word.slice(i);
        const n = look(ftsString(phrase)).length;
        if (n >= 1) found.push({ phrase, n });
      }
      const best = found.sort((a, b) => b.n - a.n).slice(0, 2);
      splits.push(...best.map((s) => s.phrase));
      docs += close.filter((v) => near.includes(v.term)).reduce((n, v) => n + v.rids.length, 0) + best.reduce((n, s) => n + s.n, 0);
    }
    const who = word.length >= 3 ? people.filter((p) => p.names.some((n) => n.startsWith(word))).map((p) => p.id) : [];
    docs = Math.min(total, docs);
    const forms = [
      ...prefixes.map((p) => ftsString(p.text) + (word.length > 1 ? '*' : '')),
      ...near.map((n) => ftsString(n) + '*'),
      ...splits.map(ftsString),
    ];
    return {
      word, prefixes, near, splits,
      people: new Set(who),
      docs,
      idf: Math.log(1 + (total - docs + 0.5) / (docs + 0.5)),
      common: saturated || docs > Math.max(2000, total * 0.2),
      match: forms.join(' OR '),
    };
  });

  // Words in a fifth of a large workspace carry almost no signal; they rank but don't fetch, unless that's all there is.
  const found = terms.filter((t) => t.docs > 0);
  const fetching = found.some((t) => !t.common) ? found.filter((t) => !t.common) : found;
  return { terms, fetching, phrase: words.length > 1 ? words.join(' ') : null, look };
}

function sortedHas(sorted: string[], text: string, prefix: boolean): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < text) lo = mid + 1;
    else hi = mid;
  }
  const hit = sorted[lo];
  return hit !== undefined && (prefix ? hit.startsWith(text) : hit === text);
}

type Words = { sorted: string[]; seq: string };
const wordSet = (text: string): Words => {
  const words = wordsOf(text);
  return { sorted: [...new Set(words)].sort(), seq: ` ${words.join(' ')} ` };
};

const carriesWord = (t: Term, word: string) =>
  t.prefixes.some((p) => (t.word.length > 1 ? word.startsWith(p.text) : word === p.text)) || t.near.some((n) => word.startsWith(n));

// How well one piece of text carries a query word, from 0 to 1.
function carries(t: Term, w: Words): number {
  let v = 0;
  for (const p of t.prefixes) if (v < p.weight && sortedHas(w.sorted, p.text, t.word.length > 1)) v = p.weight;
  if (v < 0.8 && t.splits.some((s) => w.seq.includes(` ${s} `))) v = 0.8;
  if (v < 0.6 && t.near.some((n) => sortedHas(w.sorted, n, true))) v = 0.6;
  return v;
}

type Candidate = SearchRow & { rid: number; score: number; thread_creator: number | null; values: number[]; together: boolean };
type Clause = { where: string[]; params: (number | string)[] };

// Matching hits the user can read and the filters allow, until `want` are found: those carrying the
// most of the query first (rare words count most, title words extra), then the newest. bm25 alone
// would bury a long post that holds the one rare word under short ones repeating a common word.
// Each form of each word is its own rowid-only lookup, which FTS5 answers fast and which says how
// well every hit carries every word. FTS5 reads its unindexed columns row by row, slowly, so those
// come from its content table (columns c0..c5 in declaration order) in chunks.
function candidates(db: DB, f: SearchFilters, query: Query, clause: Clause, want: number): Candidate[] {
  const values = new Map<number, number[]>();
  const weight = new Map<number, number>();
  const mark = (match: string, i: number, v: number) => {
    for (const rid of query.look(match)) {
      let row = values.get(rid);
      if (!row) values.set(rid, (row = query.terms.map(() => 0)));
      row[i] = Math.max(row[i]!, v);
    }
  };
  for (const t of query.fetching) {
    const i = query.terms.indexOf(t);
    for (const p of t.prefixes) mark(ftsString(p.text) + (t.word.length > 1 ? '*' : ''), i, p.weight);
    for (const s of t.splits) mark(ftsString(s), i, 0.8);
    for (const n of t.near) mark(ftsString(n) + '*', i, 0.6);
    for (const rid of query.look(`title : (${t.match})`)) weight.set(rid, (weight.get(rid) ?? 0) + 0.5 * t.idf);
  }
  const together = new Set(query.phrase ? query.look(ftsString(query.phrase)) : []);
  for (const [rid, row] of values) weight.set(rid, (weight.get(rid) ?? 0) + row.reduce((n, v, i) => n + v * query.terms[i]!.idf, 0));
  const scored = [...weight].sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  const { where, params } = clause;
  const sql = `WITH hits AS (
      SELECT sc.id AS rid, j.key AS ord, sc.c0 AS kind, CAST(sc.c1 AS INTEGER) AS ref_id
      FROM json_each(?) j JOIN search_content sc ON sc.id = j.value WHERE sc.c2 = ?
    ),
    ${visibleHits({ thread: 'h.rid, h.ord, t.creator AS thread_creator', message: 'h.rid, h.ord, NULL' })}
    SELECT * FROM x ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY x.ord`;
  const out: Candidate[] = [];
  // Most searches fill up from the first chunk; filters that hide most hits read further.
  for (let from = 0, size = want + 200; out.length < want && from < scored.length; from += size, size *= 2) {
    const chunk = scored.slice(from, from + size);
    const rows = all<SearchRow & { rid: number; ord: number; thread_creator: number | null }>(db, sql, JSON.stringify(chunk.map(([rid]) => rid)), f.workspaceId,
      f.userId, f.workspaceId, f.userId, f.workspaceId, f.userId, f.workspaceId, ...params);
    // Lower is better, like bm25.
    for (const r of rows) out.push({ ...r, score: -chunk[r.ord]![1], values: values.get(r.rid) ?? query.terms.map(() => 0), together: together.has(r.rid) });
  }
  return out.slice(0, want);
}

type Text = { title: string; body: string };

function texts(db: DB, rows: Candidate[]): Map<number, Text> {
  return new Map(all<{ rid: number; title: string; body: string }>(db,
    'SELECT id AS rid, c4 AS title, c5 AS body FROM search_content WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(rows.map((r) => r.rid)))
    .map((r) => [r.rid, { title: r.title, body: r.body }]));
}

// The words to excerpt for the posts among these that have buttons. The index keeps the buttons' text,
// so they're found by it, but an excerpt doesn't repeat it.
function bodiesWithoutButtons(db: DB, rows: readonly SearchRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [kind, table] of [['thread', 'threads'], ['comment', 'comments'], ['message', 'conversation_messages']] as const) {
    const ids = rows.filter((r) => r.kind === kind).map((r) => r.id);
    if (!ids.length) continue;
    const posts = all<{ id: number; content: string; parts: string }>(db,
      `SELECT id, content, parts FROM ${table} WHERE id IN (SELECT value FROM json_each(?)) AND instr(parts, '"link_button"') > 0`, JSON.stringify(ids));
    for (const p of posts) out.set(kind + p.id, searchable(withoutButtons(p)));
  }
  return out;
}

function rank(query: Query, rows: Candidate[]): Candidate[] {
  const { terms } = query;
  const totalIdf = terms.reduce((n, t) => n + t.idf, 0);
  const weigh = (values: number[]) => values.reduce((n, v, i) => n + v * terms[i]!.idf, 0);

  type Group = { title: number[]; units: { row: Candidate; values: number[]; score: number }[]; score: number; best: number; postedAt: number };
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = row.kind === 'message' ? 'm' + row.id : 't' + row.thread_id;
    let g = groups.get(key);
    if (!g) {
      const title = row.kind === 'message' ? null : wordSet(row.title ?? '');
      g = { title: terms.map((t) => (title ? carries(t, title) : 0)), units: [], score: 0, best: Infinity, postedAt: 0 };
      groups.set(key, g);
    }
    const values = terms.map((t, i) => Math.max(
      g.title[i]!,
      row.values[i]!,
      t.people.has(row.creator ?? 0) || t.people.has(row.thread_creator ?? 0) ? 0.7 : 0,
    ));
    g.units.push({ row, values, score: weigh(values) + (row.together ? 0.25 * totalIdf : 0) });
    g.best = Math.min(g.best, row.score);
    g.postedAt = Math.max(g.postedAt, row.posted_at);
  }

  for (const g of groups.values()) {
    const best = Math.max(...g.units.map((u) => u.score));
    const spread = weigh(terms.map((_, i) => Math.max(...g.units.map((u) => u.values[i]!))));
    const busy = 0.1 * totalIdf * Math.min(1, Math.log2(1 + g.units.length) / 5);
    g.score = best + 0.3 * Math.max(0, spread - best) + 0.5 * weigh(g.title) + busy;
    g.units.sort((a, b) => b.score - a.score || a.row.score - b.row.score);
  }

  // Each thread's best hit first, in thread order; then the rest of every thread's hits.
  const ordered = [...groups.values()].sort((a, b) => b.score - a.score || a.best - b.best || b.postedAt - a.postedAt);
  return [...ordered.map((g) => g.units[0]!.row), ...ordered.flatMap((g) => g.units.slice(1).map((u) => u.row))];
}

const SNIPPET_WORDS = 16;

// A window of the text around the most query words, each marked, like FTS5's snippet(). termOf gives
// the query word a word of the text matches, or -1.
function snippetOf(termOf: (word: string) => number, t: Text): string {
  const pick = (raw: string) => {
    const words = [...raw.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => {
      return { start: m.index, end: m.index + m[0].length, term: termOf(fold(m[0])) };
    });
    let best = { from: 0, found: -1, hits: -1 };
    for (let from = 0; from < Math.max(1, words.length - SNIPPET_WORDS + 1); from++) {
      const window = words.slice(from, from + SNIPPET_WORDS).filter((w) => w.term >= 0);
      const found = new Set(window.map((w) => w.term)).size;
      if (found > best.found || (found === best.found && window.length > best.hits)) best = { from, found, hits: window.length };
    }
    return { words, ...best };
  };
  const body = pick(t.body);
  const title = pick(t.title);
  const use = title.found > body.found ? { ...title, raw: t.title } : { ...body, raw: t.body };
  const shown = use.words.slice(use.from, use.from + SNIPPET_WORDS);
  if (!shown.length) return '';
  let out = use.from > 0 ? '…' : '';
  let at = shown[0]!.start;
  for (const w of shown) {
    out += use.raw.slice(at, w.start) + (w.term >= 0 ? OPEN + use.raw.slice(w.start, w.end) + CLOSE : use.raw.slice(w.start, w.end));
    at = w.end;
  }
  const last = use.from + SNIPPET_WORDS >= use.words.length;
  return out + (last ? use.raw.slice(at) : '…');
}

function searchRelevant(db: DB, f: SearchFilters): SearchResult[] {
  const query = buildTerms(db, f.workspaceId, f.q);
  const clause = filterClause(f);
  if (!query || !clause) return [];
  const offset = f.offset ?? 0;
  if (offset < 0 || offset >= MAX_RELEVANT) return [];
  const found = candidates(db, f, query, clause, Math.min(MAX_RELEVANT, Math.max(POOL, offset + f.limit)));
  const rows = [...rank(query, found.slice(0, POOL)), ...found.slice(POOL)].slice(offset, offset + f.limit);
  const text = texts(db, rows);
  const bodies = bodiesWithoutButtons(db, rows);
  const matches = (word: string) => query.terms.findIndex((t) => carriesWord(t, word));
  return rows.map((r) => {
    const body = bodies.get(r.kind + r.id);
    return toResult(r, snippetOf(matches, body === undefined ? text.get(r.rid) ?? { title: '', body: '' } : { title: '', body }));
  });
}
