import { createHash, randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { copyFile, link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { all, jsonParse, now, one, run, tx, type DB } from '../../db/db.ts';
import type { FileRow } from '../../db/rows.ts';
import { AVATAR_MAX, cleanAvatar } from '../../services/avatar-clean.ts';
import { trimTrailing } from '../../services/content.ts';
import { checkQuota, claimFile, fileRelPath, getFile, safeFileName, storedMime } from '../../services/files.ts';
import { imageInfo } from '../../services/images.ts';
import { keepPollOnEdit } from '../../services/polls.ts';
import { hashParts, localHash } from '../../sync/twist/hash.ts';
import { isLocalOrigin } from '../../sync/twist/store.ts';
import { DownloadBlockedError, downloadToFile, fileHeaders, TWIST_FILES_HOST, type DownloadOptions } from './download.ts';
import { fileAttachment, guessName } from './load.ts';
import { maskPictureId } from './mask-pictures.ts';

// A one-off copy of the files Hidoki still serves from Twist into Hidoki's own storage, pointing
// the posts at the copies. files.twist.com serves a file to a request that comes from twist.com (a
// twist.com Referer) or carries a logged-in Twist web session, so the run can use one person's cookie,
// and these rules keep the run from opening files for anyone else:
// - Only posts whose text was last written in Twist before a cutoff (--inline-before), or that an
//   admin reviewed and allowed (--allow-posts): those links were written before anyone knew a link
//   could be used this way. In a newer post, an attachment or inline link could be one anybody put
//   there to get a file through the cookie, so it's listed for review and left alone.
// - In those posts, attachments only when the importer recorded them as Twist uploads (remote,
//   from Twist's upload fields), and any inline files.twist.com link. A post an admin allowed also
//   gets its attachments that Twist recorded as links to files.twist.com, as some pasted images were.
// - Only posts as Twist sent them, allowed or not: a post written in Hidoki, or a part of a post
//   edited here, is left alone, since it could carry a link any member pasted.
// - Each audience gets its own copy (a thread with its comments, or a conversation), a hard link to
//   the same bytes, so a file ref in one audience never opens another audience's file.
// Safe to re-run: a copy's id comes from its audience and URL, so stored copies are reused and
// failures are tried again.

export { TWIST_FILES_HOST };
const TWIST_REFERER = 'https://twist.com/';

type Kind = 'thread' | 'comment' | 'message';
type Any = Record<string, any>;
const TABLES: Record<Kind, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };

export const INLINE = /https:\/\/files\.twist\.com\/[^\s()<>"'\[\]]+/g;
export const trimUrl = (u: string) => trimTrailing(u, '.,;:!?');

export function isTwistFileUrl(u: unknown): u is string {
  if (typeof u !== 'string') return false;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && url.hostname.toLowerCase() === TWIST_FILES_HOST;
  } catch {
    return false;
  }
}

// Twist writes inline images as ...image.png?width=800&height=600: display hints, not part of the
// file. The copy is of the original, so the hints are dropped and the link matches its attachment.
export function canonicalTwistUrl(u: string): string {
  try {
    const url = new URL(u);
    if (!url.search) return u;
    url.searchParams.delete('width');
    url.searchParams.delete('height');
    return url.href;
  } catch {
    return u;
  }
}

// Lowercase hex: ids become file names, and a case-insensitive filesystem would merge 'Ab' and 'aB'.
export const twistFileId = (workspaceId: number, audience: string, url: string) =>
  'tf' + createHash('sha256').update(workspaceId + ' ' + audience + ' ' + url).digest('hex').slice(0, 34);

// Who can read a post: a thread and its comments share one audience, a conversation another.
export function audienceOf(kind: Kind, row: Any): string {
  if (kind === 'thread') return 'thread:' + row.id;
  if (kind === 'comment') return 'thread:' + row.thread_id;
  return 'conversation:' + row.conversation_id;
}

// Which parts of a post are still exactly what Twist sent. The sync baseline (local_hash) is the
// post as last read from Twist or sent to it; a part that differs from it was changed here, and a
// queued or sent create or update means the post or an edit came from Hidoki.
// writtenAt is when the text was last written in Twist: the latest of the post time, the edit time
// on the row, the edit time Twist last reported and when the sync last applied an edit from Twist
// (remote_changed_at, so an edit Twist reports with an old time still counts as new). Null when the
// post time is unknown.
// hash is the sync baseline itself, which an allow entry is bound to.
export type TwistParts = { text: boolean; files: boolean; writtenAt: number | null; hash: string | null };

export function twistParts(db: DB, workspaceId: number, kind: Kind, row: Any): TwistParts {
  const none = { text: false, files: false, writtenAt: null, hash: null };
  const m = one<{ origin: string | null; local_hash: string | null; remote_edited_at: number | null; remote_changed_at: number | null }>(db,
    "SELECT origin, local_hash, remote_edited_at, remote_changed_at FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ?", workspaceId, kind, row.id);
  if (!m?.local_hash || isLocalOrigin(m.origin)) return none;
  if (one(db, "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op IN ('create', 'update') LIMIT 1", workspaceId, kind, row.id)) return none;
  const was = hashParts(m.local_hash);
  const cur = hashParts(localHash(row));
  const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const writtenAt = typeof row.posted_at === 'number'
    ? Math.max(row.posted_at, time(row.last_edited_at), time(m.remote_edited_at), time(m.remote_changed_at))
    : null;
  return { text: was.text === cur.text, files: was.files === cur.files, writtenAt, hash: m.local_hash };
}

// before: Unix seconds. allow: entries an admin reviewed, kind:id@<sync baseline> as the review
// list prints them, so an allow covers only the post as it was reviewed. allowLinks: an allow covers
// link attachments to files.twist.com too. The sync's copier leaves it out, since nobody reviews its posts.
export type Clearance = { before: number; allow: Set<string>; allowLinks?: boolean };

export const allowKey = (kind: Kind, id: number, hash: string) => kind + ':' + id + '@' + hash;

const isAllowed = (kind: Kind, id: number, from: TwistParts, c: Clearance) => from.hash !== null && c.allow.has(allowKey(kind, id, from.hash));

// Whether a post's links may be fetched at all; each part still has to be as Twist sent it. Any
// change to the post since the review (an edit in Twist or here, or this run's own rewrite) moves
// its baseline, so the allow no longer matches.
const writtenCleared = (kind: Kind, id: number, from: TwistParts, c: Clearance) =>
  isAllowed(kind, id, from, c) || (from.writtenAt !== null && from.writtenAt < c.before);

// An attachment the importer stored as a Twist upload it couldn't download. `remote` is set only
// when Twist's own upload fields said so (load.ts isUpload), never from the URL alone.
export const isUploadAttachment = (a: Any) => !!a && !a.fileId && a.remote === true && isTwistFileUrl(a.url);

// Whether an attachment may be copied, in a post that's cleared and whose files are as Twist sent them.
const mayCopy = (a: Any, linksToo: boolean) => isUploadAttachment(a) || (linksToo && !!a && !a.fileId && isTwistFileUrl(a.url));

export const keyOf = (audience: string, url: string) => audience + ' ' + url;

// picture: a poster's picture (mask-pictures.ts), held to the avatar rules: an image within the avatar
// limit, stored without its metadata.
export type Wanted = { key: string; url: string; audience: string; size: number | null; fileName: string; mime: string; picture?: boolean };
type Item = { kind: Kind; id: number; audience: string; urls: Set<string> };
type Row = Any & { kind: Kind; audience: string; from: TwistParts; cleared: boolean; linksToo: boolean };

// posts: every post with a link left alone. allow: the ones that can be allowed after review (from
// Twist, with a sync baseline), as the lines --allow-posts takes.
export type Review = { links: number; posts: string[]; allow: string[] };

// Posts Twist created before this (posted_at, Twist's own post time) can have any of their inline
// files.twist.com links copied; it predates the review that found the risk.
export const DEFAULT_INLINE_BEFORE = '2026-11-27T00:00:00Z';

export function scanTwistFiles(db: DB, workspaceId: number, clear: Clearance): { items: Item[]; wanted: Map<string, Wanted>; review: Review } {
  const rows: Row[] = [];
  for (const kind of ['thread', 'comment', 'message'] as const) {
    for (const r of all<Any>(db,
      `SELECT * FROM ${TABLES[kind]} WHERE workspace_id = ? AND deleted = 0
       AND (instr(attachments, '${TWIST_FILES_HOST}') > 0 OR instr(content, '${TWIST_FILES_HOST}') > 0) ORDER BY id`, workspaceId)) {
      const from = twistParts(db, workspaceId, kind, r);
      rows.push({ ...r, kind, audience: audienceOf(kind, r), from, cleared: writtenCleared(kind, r.id, from, clear),
        linksToo: !!clear.allowLinks && isAllowed(kind, r.id, from, clear) });
    }
  }
  const attachmentOk = (r: Row, a: Any) => r.cleared && r.from.files && mayCopy(a, r.linksToo);
  const inlineOk = (r: Row) => r.cleared && r.from.text;
  const wanted = new Map<string, Wanted>();
  for (const r of rows) {
    for (const a of jsonParse<Any[]>(r.attachments, [])) {
      if (!attachmentOk(r, a)) continue;
      const url = canonicalTwistUrl(a.url);
      const key = keyOf(r.audience, url);
      const size = typeof a.size === 'number' && a.size > 0 ? a.size : null;
      const had = wanted.get(key);
      if (!had) {
        const name = typeof a.fileName === 'string' && a.fileName && a.fileName !== a.url ? a.fileName : guessName(url);
        // A link's recorded type is the importer's text/html, not the file's: the served one counts.
        const mime = isUploadAttachment(a) && typeof a.mime === 'string' ? a.mime : 'application/octet-stream';
        wanted.set(key, { key, url, audience: r.audience, size, fileName: name, mime });
      } else if (had.size === null && size !== null) had.size = size;
    }
  }
  for (const r of rows) {
    for (const m of r.content.match(INLINE) ?? []) {
      const url = canonicalTwistUrl(trimUrl(m));
      const key = keyOf(r.audience, url);
      if (!wanted.has(key) && inlineOk(r)) wanted.set(key, { key, url, audience: r.audience, size: null, fileName: guessName(url), mime: 'application/octet-stream' });
    }
  }
  const items: Item[] = [];
  const review: Review = { links: 0, posts: [], allow: [] };
  for (const r of rows) {
    const urls = new Set<string>();
    let unverified = 0;
    for (const a of jsonParse<Any[]>(r.attachments, [])) {
      if (!a || a.fileId || !isTwistFileUrl(a.url)) continue;
      const url = canonicalTwistUrl(a.url);
      if (attachmentOk(r, a)) urls.add(url);
      else unverified++;
    }
    for (const m of r.content.match(INLINE) ?? []) {
      const url = canonicalTwistUrl(trimUrl(m));
      if (inlineOk(r)) urls.add(url);
      else unverified++;
    }
    if (urls.size) items.push({ kind: r.kind, id: r.id, audience: r.audience, urls });
    if (unverified) {
      review.links += unverified;
      review.posts.push(r.kind + ':' + r.id);
      if (r.from.hash !== null) review.allow.push(allowKey(r.kind, r.id, r.from.hash));
    }
  }
  return { items, wanted, review };
}

// Copies of Twist uploads remember the files.twist.com URL they were made from (twist_file_copies).
function recordCopy(db: DB, workspaceId: number, fileId: string, url: string) {
  run(db, 'INSERT OR IGNORE INTO twist_file_copies (file_id, workspace_id, url) VALUES (?, ?, ?)', fileId, workspaceId, url);
}

// A stored copy of this Twist upload in any audience of the workspace: the source to hard-link a new
// audience's copy from, instead of downloading the file again.
export function storedCopyOf(db: DB, workspaceId: number, url: string): FileRow | undefined {
  return one<FileRow>(db,
    'SELECT f.* FROM twist_file_copies c JOIN files f ON f.id = c.file_id WHERE c.workspace_id = ? AND c.url = ? ORDER BY f.created_at, f.id LIMIT 1',
    workspaceId, url);
}

// The Twist URL a file was copied from, only when the file is that URL's copy for this audience. A
// copy linked from a post in another audience (another thread, a private conversation) gets nothing,
// so an edit sent to Twist never hands that audience's Twist link to this one.
export function twistOriginOf(db: DB, workspaceId: number, audience: string, fileId: string): string | undefined {
  const c = one<{ url: string }>(db, 'SELECT url FROM twist_file_copies WHERE file_id = ? AND workspace_id = ?', fileId, workspaceId);
  return c && twistFileId(workspaceId, audience, c.url) === fileId ? c.url : undefined;
}

// Records the origin of copies this audience already has of the Twist links in a post as Twist holds
// it now. Covers copies stored before twist_file_copies existed, whose id is all that's left here.
export function learnTwistOrigins(db: DB, workspaceId: number, audience: string, o: { content?: unknown; attachments?: unknown }) {
  const urls = new Set<string>();
  for (const m of (typeof o.content === 'string' ? o.content : '').match(INLINE) ?? []) urls.add(canonicalTwistUrl(trimUrl(m)));
  for (const a of Array.isArray(o.attachments) ? o.attachments : []) if (isTwistFileUrl(a?.url)) urls.add(canonicalTwistUrl(a.url));
  for (const url of urls) {
    const id = twistFileId(workspaceId, audience, url);
    if (getFile(db, id)) recordCopy(db, workspaceId, id, url);
  }
}

export function fileLink(f: FileRow): string {
  return '/api/v1/files/' + f.id + '/' + encodeURIComponent(f.file_name);
}

export function rewriteTwistFileContent(content: string, find: (url: string) => FileRow | undefined, publicUrl: string, used: string[] = []): string {
  return content.replace(INLINE, (m: string, offset: number, whole: string) => {
    const url = trimUrl(m);
    const f = find(canonicalTwistUrl(url));
    if (!f) return m;
    used.push(f.id);
    const target = whole.slice(Math.max(0, offset - 2), offset) === '](' ? fileLink(f) : publicUrl + fileLink(f);
    return target + m.slice(url.length);
  });
}

// One post: upload attachments, and text links to those uploads, that have a stored copy for its
// audience now point at it. The checks run again here, since the post can change while files
// download. The sync's baseline moves with the row, so the sync doesn't take this for an edit made here.
export function rewriteItem(db: DB, workspaceId: number, kind: Kind, id: number, urls: Set<string>, stored: Map<string, FileRow>, publicUrl: string,
  clear: Clearance): boolean {
  return tx(db, () => {
    const row = one<Any>(db, `SELECT * FROM ${TABLES[kind]} WHERE id = ? AND workspace_id = ?`, id, workspaceId);
    if (!row || row.deleted) return false;
    const from = twistParts(db, workspaceId, kind, row);
    // Cleared again: an edit pulled from Twist while files downloaded moves the baseline with it, but
    // also its edit time.
    if ((!from.text && !from.files) || !writtenCleared(kind, id, from, clear)) return false;
    const audience = audienceOf(kind, row);
    const linksToo = !!clear.allowLinks && isAllowed(kind, id, from, clear);
    // Only the links the scan cleared for this post: a newer post linking the same file keeps its link.
    const find = (url: string) => (urls.has(url) ? stored.get(keyOf(audience, url)) : undefined);
    const linked: string[] = [];
    const list = jsonParse<Any[]>(row.attachments, []).map((a) => {
      const f = from.files && mayCopy(a, linksToo) ? find(canonicalTwistUrl(a.url)) : undefined;
      if (!f) return a;
      linked.push(f.id);
      const title = typeof a.title === 'string' && a.title && a.title !== f.file_name && a.title !== a.url ? { title: a.title } : {};
      return { ...fileAttachment(f), ...title };
    });
    const inline: string[] = [];
    const content = from.text ? rewriteTwistFileContent(row.content ?? '', find, publicUrl, inline) : row.content;
    if (!linked.length && !inline.length) return false;
    linked.push(...inline);
    const attachments = JSON.stringify(list);
    // A post with a poll holds its words in the poll's part too.
    const parts = keepPollOnEdit(row.parts, { content: content ?? '' })?.parts ?? row.parts;
    run(db, `UPDATE ${TABLES[kind]} SET attachments = ?, content = ?, parts = ? WHERE id = ?`, attachments, content, parts, id);
    for (const f of new Set(linked)) {
      run(db, 'INSERT OR IGNORE INTO file_refs (file_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)', f, kind, id, now());
    }
    const m = one<{ local_hash: string | null }>(db,
      "SELECT local_hash FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ?", workspaceId, kind, id);
    if (m?.local_hash) {
      const was = hashParts(m.local_hash);
      const before = hashParts(localHash(row));
      const after = hashParts(localHash({ ...row, attachments, content }));
      const next = (was.text === before.text ? after.text : was.text) + ':' + (was.files === before.files ? after.files : was.files);
      run(db, "UPDATE import_id_map SET local_hash = ? WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ?", next, workspaceId, kind, id);
    }
    return true;
  });
}

export class BackfillError extends Error {
  readonly reason: string;
  constructor(reason: string, detail = '') {
    super(reason + (detail ? ': ' + detail : ''));
    this.reason = reason;
  }
}

export class CookieRejectedError extends Error {
  constructor() {
    super('files.twist.com answered with its login page. Sign in to twist.com in a browser and pipe a fresh cookie in with --cookie-stdin.');
  }
}

const HTML_START = /^\s*<(!doctype html|html|head|body)\b/i;
// files.twist.com sends a download it allows on to Twist's file CDN. A page the CDN served is an uploaded
// .html file, even when Twist didn't record its size; a page from anywhere else counts as the login page.
const TWIST_FILE_CDN = 'd327di8piakhpb.cloudfront.net';
const servedByTwistCdn = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase() === TWIST_FILE_CDN;
  } catch {
    return false;
  }
};

const isLoginPath = (u: string) => {
  try {
    return /(^|\/)(login|signin|sign_in)(\/|$)/i.test(new URL(u).pathname);
  } catch {
    return false;
  }
};

const RETRYABLE = (err: any) =>
  !(err instanceof DownloadBlockedError) ? true : /^http(429|5\d\d)$/.test(err.reason) || err.reason === 'deadline';

export type FailureEntry = { reason: string; detail?: string; attempts: number; at: number };

export type BackfillLog = {
  version: 1;
  workspaceId: number;
  updatedAt: string;
  failures: Record<string, FailureEntry>;
  runs: BackfillSummary[];
};

export type BackfillSummary = {
  mode: 'run' | 'dry-run';
  startedAt: string;
  inlineBefore: string;
  allowedPosts: number;
  finishedAt?: string;
  items: number;
  // Distinct Twist uploads, and the copies they need: one per audience that has the upload.
  urls: number;
  copies: number;
  alreadyStored: number;
  pending: number;
  pendingKnownBytes: number;
  pendingUnknownSize: number;
  downloads: number;
  attempted: number;
  stored: number;
  // Bytes downloaded (or copied across filesystems); hard-linked copies add none.
  storedBytes: number;
  linked: number;
  failed: number;
  failureReasons: Record<string, number>;
  rewritten: number;
  // files.twist.com links left alone: not a Twist upload, or not as Twist sent them.
  review: Review;
  stoppedEarly?: string;
};

export const DEFAULT_MAX_BYTES = 7 * 1024 ** 3;

export type BackfillOptions = {
  workspaceId: number;
  dataDir: string;
  publicUrl: string;
  quotaBytes: number | null;
  cookie?: string;
  dryRun?: boolean;
  // At most this many copies (files stored) in one run.
  limit?: number;
  // Unix seconds; DEFAULT_INLINE_BEFORE when unset. Never later than now.
  inlineBefore?: number;
  // Post keys (thread:12, comment:34, message:56) cleared by review despite the cutoff.
  allowPosts?: Set<string>;
  concurrency?: number;
  logPath: string;
  // Bytes this run may download in all; the largest single file is capped too.
  maxBytes?: number;
  maxFileBytes?: number;
  retries?: number;
  baseDelayMs?: number;
  downloadOptions?: Pick<DownloadOptions, 'transport' | 'resolve' | 'timeoutMs' | 'deadlineMs'>;
  onProgress?: (p: { done: number; total: number; bytes: number }) => void;
};

export function backfillLogPath(dataDir: string, workspaceId: number): string {
  return path.join(dataDir, 'imports', `twist-file-backfill-${workspaceId}.json`);
}

async function readLog(file: string, workspaceId: number): Promise<BackfillLog> {
  try {
    const log = JSON.parse(await readFile(file, 'utf8')) as BackfillLog;
    if (log.workspaceId === workspaceId) return { ...log, failures: log.failures ?? {}, runs: log.runs ?? [] };
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new Error(`can't read the backfill log ${file}: ${err.message}`);
  }
  return { version: 1, workspaceId, updatedAt: new Date().toISOString(), failures: {}, runs: [] };
}

async function saveLog(file: string, log: BackfillLog) {
  log.updatedAt = new Date().toISOString();
  log.runs = log.runs.slice(-50);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(tmp, JSON.stringify(log, null, 2));
  await rename(tmp, file);
}

async function readHead(file: string, bytes: number): Promise<Buffer> {
  const h = await open(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await h.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await h.close();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function pool<T>(items: T[], n: number, stop: () => boolean, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length && !stop()) await fn(items[next++]!);
  }));
}

type Budget = { remaining: number };

const SNIFF_BYTES = 1024 * 1024;

// What storing one file needs: the backfill passes its whole options, the sync's copier just these.
export type StoreOptions = Pick<BackfillOptions, 'workspaceId' | 'dataDir' | 'quotaBytes' | 'cookie' | 'maxFileBytes' | 'retries' | 'baseDelayMs' | 'downloadOptions'>;

// Asks files.twist.com for an upload without reading it. The sync checks this before it links a
// stored copy for another post, so a file deleted or revoked in Twist since that copy was made isn't
// handed out again: Twist has to answer with the file, not an error or its login page.
export async function stillOnTwist(opts: StoreOptions, url: string, copy: FileRow): Promise<void> {
  const res = await fileHeaders(url, {
    ...opts.downloadOptions,
    cookie: opts.cookie,
    referer: TWIST_REFERER,
    credentialHosts: [TWIST_FILES_HOST],
    maxBytes: opts.maxFileBytes ?? 512 * 1024 * 1024,
  });
  const html = /^text\/html\b/i.test(res.mime) && !/^text\/html\b/i.test(copy.mime);
  if (isLoginPath(res.finalUrl) || (html && !servedByTwistCdn(res.finalUrl))) throw new BackfillError('login-page');
}

// Downloads one file, checks the bytes, and stores it under the copy's file id. With `from`, the
// copy is a hard link to another audience's copy of the same Twist file (a byte copy only across
// filesystems). An existing row for that id (an earlier run, or another process racing this one)
// is returned as it is.
export async function storeTwistFile(db: DB, opts: StoreOptions, w: Wanted, budget: Budget, from?: FileRow): Promise<{ file: FileRow; bytes: number }> {
  const id = w.picture ? maskPictureId(opts.workspaceId, w.url) : twistFileId(opts.workspaceId, w.audience, w.url);
  // A picture is encoded again, so it's no source for a post that has the same file as an upload.
  const record = () => {
    if (!w.picture) recordCopy(db, opts.workspaceId, id, w.url);
  };
  const existing = claimFile(db, id);
  if (existing) {
    record();
    return { file: existing, bytes: 0 };
  }
  const rel = fileRelPath(opts.workspaceId, id);
  const abs = path.join(opts.dataDir, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  const staged = path.join(path.dirname(abs), `.${id}.${randomBytes(8).toString('hex')}.part`);
  const retries = opts.retries ?? 4;
  let published = false;
  let bytes = 0;
  try {
    let res: Awaited<ReturnType<typeof downloadToFile>>;
    if (from) {
      try {
        await link(path.join(opts.dataDir, from.path), staged);
      } catch (err: any) {
        if (err?.code !== 'EXDEV') throw err;
        if (budget.remaining < from.size) throw new DownloadBlockedError('over-budget', String(from.size));
        await copyFile(path.join(opts.dataDir, from.path), staged);
        budget.remaining -= from.size;
        bytes = from.size;
      }
      res = { size: from.size, sha256: from.sha256, mime: from.mime, finalUrl: w.url };
    } else {
      for (let attempt = 0; ; attempt++) {
        try {
          res = await downloadToFile(w.url, staged, {
            ...opts.downloadOptions,
            cookie: opts.cookie,
            referer: TWIST_REFERER,
            credentialHosts: [TWIST_FILES_HOST],
            maxBytes: Math.min(opts.maxFileBytes ?? 512 * 1024 * 1024, w.picture ? AVATAR_MAX : Infinity),
            budget,
          });
          break;
        } catch (err) {
          if (attempt >= retries || !RETRYABLE(err)) throw err;
          const base = opts.baseDelayMs ?? 2000;
          await sleep(base * 2 ** attempt + Math.random() * base);
        }
      }
      bytes = res.size;
    }
    // Only the head is read back: enough to sniff the type and an image's size, and the rest of the
    // file stays on disk however large it is.
    let head = await readHead(staged, SNIFF_BYTES);
    const html = HTML_START.test(head.subarray(0, 1024).toString('latin1')) || /^text\/html\b/i.test(res.mime);
    const sizeMatches = w.size !== null && res.size === w.size;
    // A page answered where a file was asked for is the login page, unless Twist's own size says it's
    // the real file: an .html upload is accepted only when its size matches.
    if (isLoginPath(res.finalUrl) || (html && !sizeMatches && !servedByTwistCdn(res.finalUrl))) throw new BackfillError('login-page');
    if (res.size === 0) throw new BackfillError('empty');
    if (w.size !== null && !sizeMatches) throw new BackfillError('size-mismatch', `Twist says ${w.size} bytes, got ${res.size}`);
    if (w.picture) {
      if (!imageInfo(head)) throw new BackfillError('not_an_image');
      head = await cleanAvatar(staged);
      await writeFile(staged, head);
      res = { ...res, size: head.length, sha256: createHash('sha256').update(head).digest('hex') };
    }
    const img = imageInfo(head);
    const declared = w.mime && w.mime !== 'application/octet-stream' ? w.mime : res.mime;
    const fresh: FileRow = {
      id,
      workspace_id: opts.workspaceId,
      uploader: null,
      file_name: safeFileName(w.fileName),
      mime: storedMime(declared, img, head),
      size: res.size,
      sha256: res.sha256,
      width: img?.width ?? null,
      height: img?.height ?? null,
      created_at: now(),
      path: rel,
    };
    try {
      return tx(db, () => {
        const committed = claimFile(db, id);
        if (committed) {
          record();
          return { file: committed, bytes: 0 };
        }
        checkQuota(db, opts.quotaBytes, opts.workspaceId, fresh.size);
        renameSync(staged, abs);
        published = true;
        run(db,
          'INSERT INTO files (id, workspace_id, uploader, file_name, mime, size, sha256, width, height, created_at, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          fresh.id, fresh.workspace_id, fresh.uploader, fresh.file_name, fresh.mime, fresh.size, fresh.sha256, fresh.width, fresh.height, fresh.created_at, fresh.path);
        record();
        // Waits to be erased until a post is linked to it: every post that has it may be gone by now.
        claimFile(db, id);
        return { file: fresh, bytes };
      });
    } catch (err) {
      if (published) await rm(abs, { force: true });
      throw err;
    }
  } finally {
    if (!published) await rm(staged, { force: true });
  }
}

export async function backfillTwistFiles(db: DB, opts: BackfillOptions): Promise<BackfillSummary> {
  const mode = opts.dryRun ? 'dry-run' : 'run';
  const startedAt = new Date().toISOString();
  const inlineBefore = opts.inlineBefore ?? Date.parse(DEFAULT_INLINE_BEFORE) / 1000;
  if (inlineBefore > now()) throw new Error('inlineBefore is in the future: a cutoff after now would let links written today through');
  const clear: Clearance = { before: inlineBefore, allow: opts.allowPosts ?? new Set(), allowLinks: true };
  const { items, wanted, review } = scanTwistFiles(db, opts.workspaceId, clear);
  // stored: by copy (audience and URL). anyCopy: one stored copy per URL, the source for the others.
  const stored = new Map<string, FileRow>();
  const anyCopy = new Map<string, FileRow>();
  const pending: Wanted[] = [];
  for (const w of wanted.values()) {
    const f = (opts.dryRun ? getFile : claimFile)(db, twistFileId(opts.workspaceId, w.audience, w.url));
    if (f) {
      stored.set(w.key, f);
      anyCopy.set(w.url, f);
    } else pending.push(w);
  }
  const summary: BackfillSummary = {
    mode, startedAt, inlineBefore: new Date(inlineBefore * 1000).toISOString(), allowedPosts: clear.allow.size, items: items.length, urls: new Set([...wanted.values()].map((w) => w.url)).size, copies: wanted.size,
    alreadyStored: stored.size, pending: pending.length,
    pendingKnownBytes: pending.reduce((n, w) => n + (anyCopy.has(w.url) ? 0 : w.size ?? 0), 0),
    pendingUnknownSize: pending.filter((w) => w.size === null).length,
    downloads: 0, attempted: 0, stored: 0, storedBytes: 0, linked: 0, failed: 0, failureReasons: {}, rewritten: 0, review,
  };
  if (opts.dryRun) return summary;

  const log = await readLog(opts.logPath, opts.workspaceId);
  // One group per Twist URL: one download, then a hard link for each other audience.
  const groups = new Map<string, Wanted[]>();
  for (const w of pending) groups.set(w.url, [...(groups.get(w.url) ?? []), w]);
  let todo = [...groups.values()];
  if (opts.limit !== undefined) {
    let left = opts.limit;
    todo = todo.flatMap((g) => {
      const take = g.slice(0, Math.max(0, left));
      left -= take.length;
      return take.length ? [take] : [];
    });
  }
  const total = todo.reduce((n, g) => n + g.length, 0);
  const budget: Budget = { remaining: opts.maxBytes ?? DEFAULT_MAX_BYTES };

  let rejectedInARow = 0;
  let stop: string | undefined;
  const save = () => saveLog(opts.logPath, log);
  const fail = (w: Wanted, reason: string, detail: string) => {
    summary.failed++;
    summary.failureReasons[reason] = (summary.failureReasons[reason] ?? 0) + 1;
    const prev = log.failures[w.key];
    log.failures[w.key] = { reason, detail: detail.slice(0, 300), attempts: (prev?.attempts ?? 0) + 1, at: now() };
  };
  const attempt = async (group: Wanted[]) => {
    let source = anyCopy.get(group[0]!.url);
    for (const [i, w] of group.entries()) {
      summary.attempted++;
      const downloading = !source;
      if (downloading) summary.downloads++;
      try {
        const { file: f, bytes } = await storeTwistFile(db, opts, w, budget, source);
        if (!downloading && bytes === 0) summary.linked++;
        source ??= f;
        anyCopy.set(w.url, f);
        stored.set(w.key, f);
        summary.stored++;
        summary.storedBytes += bytes;
        delete log.failures[w.key];
        rejectedInARow = 0;
      } catch (err: any) {
        const reason = err instanceof BackfillError || err instanceof DownloadBlockedError ? err.reason : err?.code ?? 'error';
        const detail = String(err?.message ?? err);
        fail(w, reason, detail);
        if (reason === 'over-budget') stop = 'over-budget';
        if (!source) {
          // The download itself failed, so every other copy of this URL would too.
          for (const rest of group.slice(i + 1)) {
            summary.attempted++;
            fail(rest, reason, detail);
          }
          if (reason === 'login-page') {
            rejectedInARow++;
            if (rejectedInARow >= 3 || summary.stored === 0) stop = 'login-page';
          }
          break;
        }
      }
    }
    opts.onProgress?.({ done: summary.attempted, total, bytes: summary.storedBytes });
    if (summary.attempted % 25 < group.length) await save();
  };

  try {
    // The first file alone, so a bad cookie stops the run before anything else is tried.
    if (todo.length) await attempt(todo[0]!);
    if (stop === 'login-page') {
      await save();
      throw new CookieRejectedError();
    }
    const concurrency = Math.max(1, Math.min(4, opts.concurrency ?? 3));
    await pool(todo.slice(1), concurrency, () => stop !== undefined, attempt);
    if (stop === 'login-page') summary.stoppedEarly = 'files.twist.com started answering with its login page; the cookie may have expired';
    if (stop === 'over-budget') summary.stoppedEarly = 'the byte budget for this run (--max-bytes) is used up';

    for (const item of items) {
      if (![...item.urls].some((u) => stored.has(keyOf(item.audience, u)))) continue;
      if (rewriteItem(db, opts.workspaceId, item.kind, item.id, item.urls, stored, opts.publicUrl, clear)) summary.rewritten++;
    }
  } finally {
    summary.finishedAt = new Date().toISOString();
    log.runs.push(summary);
    await save();
  }
  return summary;
}
