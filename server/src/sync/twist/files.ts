import { all, jsonParse, now, one, run, tx, type DB } from '../../db/db.ts';
import type { FileRow } from '../../db/rows.ts';
import type { Deps } from '../../http.ts';
import { DownloadBlockedError, type DownloadOptions } from '../../importers/twist/download.ts';
import {
  allowKey, audienceOf, canonicalTwistUrl, INLINE, isTwistFileUrl, isUploadAttachment, keyOf, pool, rewriteItem, stillOnTwist, storedCopyOf, storeTwistFile, trimUrl,
  TWIST_FILES_HOST, twistFileId, twistParts, type StoreOptions, type Wanted,
} from '../../importers/twist/files-backfill.ts';
import { guessName } from '../../importers/twist/load.ts';
import { maskPictureId, pictureSettled, showStoredPicture } from '../../importers/twist/mask-pictures.ts';
import { publishComment, type CommentRow } from '../../routes/comments.ts';
import { publishThread } from '../../routes/threads.ts';
import { replaceLinks, targetLike } from '../../services/content.ts';
import { loadMessageJson, type MessageRow } from '../../services/conversations.ts';
import { getFile } from '../../services/files.ts';
import { indexComment, indexMessage, reindexThread } from '../../services/search-index.ts';
import { syncLog } from './store.ts';

// Twist uploads on posts the sync brings over are copied into this server in the background, with the
// backfill's own download, checks, storage and rewrite (importers/twist/files-backfill.ts), so readers
// get a file here instead of a files.twist.com link that only opens from a twist.com page. The pull
// queues a post in the transaction that writes it, so a restart picks up where it stopped, and a file
// that fails stays queued and is tried again later.
//
// What may be fetched:
// - Never with a credential: the request carries the twist.com Referer files.twist.com asks of every
//   request, never a cookie or token, so a link opens nothing its author couldn't open with the link.
// - Only posts that are still exactly as Twist sent them (twistParts): a post written here, or a part
//   of one edited here, is left alone.
// - Attachments only when Twist's own upload fields marked them as uploads, never a link attachment.
// - In the text, only images embedded with ![...](https://files.twist.com/...), which is how Twist
//   writes a pasted image, and links to one of the post's own uploads. Any other files.twist.com link
//   (pasted from somewhere else, bare or as a text link) stays as it is.
// - Each audience gets its own copy under the backfill's deterministic id, so a rerun, a restart or
//   the backfill itself reuses a stored copy instead of downloading it again. An upload another
//   audience already has a copy of is hard-linked from that copy (twist_file_copies), not downloaded,
//   once Twist confirms it still serves the URL; the new audience still gets its own file id, so
//   neither copy opens from the other's posts.
//
// The picture an integration's post shows for its poster comes the same way, once per picture instead of
// once per post, and for posts already here too: see importers/twist/mask-pictures.ts.
//
// What it may cost: a download is refused at its Content-Length when it would go past the workspace
// quota or the workspace's daily copy budget (HIDOKI_TWIST_FILE_COPY_DAILY_MB). A file that can't be
// stored (over the quota or the upload limit, or gone from Twist) is dropped at once, and a post is
// tried at most MAX_ATTEMPTS times.

type Kind = 'thread' | 'comment' | 'message';
type Any = Record<string, any>;
const TABLES: Record<Kind, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };

// A post Twist wrote longer ago than this (a connected person's DM history, an old thread read again)
// is left to backfill-twist-files and its review. An edit pulled from Twist always counts as new.
export const RECENT_SECONDS = 30 * 86400;

export function queueTwistFiles(db: DB, workspaceId: number, kind: Kind, localId: number, opts: { edited?: boolean } = {}): void {
  const row = one<Any>(db, `SELECT content, attachments, posted_at, last_edited_at FROM ${TABLES[kind]} WHERE id = ?`, localId);
  if (!row) return;
  if (!String(row.attachments ?? '').includes(TWIST_FILES_HOST) && !String(row.content ?? '').includes(TWIST_FILES_HOST)) return;
  if (!opts.edited && Math.max(row.posted_at ?? 0, row.last_edited_at ?? 0) < now() - RECENT_SECONDS) return;
  const t = now();
  run(db,
    `INSERT INTO twist_file_jobs (workspace_id, kind, local_id, seq, attempts, next_at, last_error, created_at) VALUES (?, ?, ?, 0, 0, ?, NULL, ?)
     ON CONFLICT (workspace_id, kind, local_id) DO UPDATE SET seq = seq + 1, attempts = 0, next_at = excluded.next_at, last_error = NULL, skipped = NULL`,
    workspaceId, kind, localId, t, t);
}

const EMBED_TARGET = /https:\/\/files\.twist\.com\/[^\s()<>"'\[\]]+/y;

export function embeddedFileUrls(content: string): Set<string> {
  const urls = new Set<string>();
  replaceLinks(content, '![', targetLike(content, EMBED_TARGET), (_alt, url) => {
    urls.add(canonicalTwistUrl(trimUrl(url)));
    return '';
  });
  return urls;
}

// urls: what rewriteItem may point at the copies. refused: files.twist.com links left alone.
// hash: the sync baseline the plan was made against; the rewrite only goes ahead while it holds.
export type FilePlan = { wanted: Wanted[]; urls: Set<string>; refused: number; hash: string | null };

export function planTwistFiles(db: DB, workspaceId: number, kind: Kind, row: Any): FilePlan {
  const from = twistParts(db, workspaceId, kind, row);
  const audience = audienceOf(kind, row);
  const wanted = new Map<string, Wanted>();
  const add = (url: string, size: number | null, fileName: string, mime: string) => {
    if (!wanted.has(url)) wanted.set(url, { key: keyOf(audience, url), url, audience, size, fileName, mime });
  };
  let refused = 0;
  const uploads = new Set<string>();
  for (const a of jsonParse<Any[]>(row.attachments, [])) {
    if (!a || a.fileId || !isTwistFileUrl(a.url)) continue;
    if (!from.files || !isUploadAttachment(a)) {
      refused++;
      continue;
    }
    const url = canonicalTwistUrl(a.url);
    uploads.add(url);
    const name = typeof a.fileName === 'string' && a.fileName && a.fileName !== a.url ? a.fileName : guessName(url);
    add(url, typeof a.size === 'number' && a.size > 0 ? a.size : null, name, typeof a.mime === 'string' ? a.mime : 'application/octet-stream');
  }
  const content = String(row.content ?? '');
  const embeds = embeddedFileUrls(content);
  for (const m of content.match(INLINE) ?? []) {
    const url = canonicalTwistUrl(trimUrl(m));
    if (from.text && (uploads.has(url) || embeds.has(url))) add(url, null, guessName(url), 'application/octet-stream');
    else refused++;
  }
  return { wanted: [...wanted.values()], urls: new Set(wanted.keys()), refused, hash: from.hash };
}

const skippedAfter = (job: Job, skip: string[]) => {
  const all = [...new Set([...jsonParse<string[]>(job.skipped, []), ...skip])];
  return all.length ? JSON.stringify(all) : null;
};

// One minute after the first failure, doubling up to a day.
export const retryDelay = (attempts: number) => Math.min(86400, 60 * 2 ** Math.max(0, attempts - 1));

// Failures a later try won't change: the file is over the upload limit or doesn't fit the workspace
// quota, Twist says it's gone or refuses it, or a poster's picture isn't an image. The post keeps its Twist link for that file, and the
// copier doesn't fetch it again unless Twist edits the post. backfill-twist-files can still copy it.
const FINAL = new Set(['too-large', 'quota_exceeded', 'http403', 'http404', 'http410', 'not_an_image']);

// Tries per post before the copier gives up on it: about nine hours with retryDelay.
export const MAX_ATTEMPTS = 10;

const DAY = 86400;
const today = () => Math.floor(now() / DAY);

export type CopierOptions = {
  // Files downloading at once, one per post, besides one picture. Each streams to disk, and storeTwistFile reads back only
  // its first MiB to check the type, so memory doesn't grow with the file.
  concurrency: number;
  intervalMs: number;
  retries: number;
  baseDelayMs: number;
  downloadOptions?: Pick<DownloadOptions, 'transport' | 'resolve' | 'timeoutMs' | 'deadlineMs'>;
};

type Post = { kind: Kind; local_id: number };
type PictureJob = { workspace_id: number; url: string; attempts: number };
type Job = { workspace_id: number; kind: Kind; local_id: number; seq: number; attempts: number; skipped: string | null };

export class TwistFileCopier {
  readonly deps: Deps;
  options: CopierOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  // Side by side, so a post's files never wait for a slow picture.
  private readonly files = this.lane(() => this.pass());
  private readonly posters = this.lane(() => this.pictures());
  private closed = false;

  constructor(deps: Deps, options: Partial<CopierOptions> = {}) {
    this.deps = deps;
    this.options = { concurrency: 2, intervalMs: 60_000, retries: 1, baseDelayMs: 2000, ...options };
  }

  start() {
    this.closed = false;
    if (this.timer) return;
    this.timer = setInterval(() => this.kick(), this.options.intervalMs);
    this.timer.unref?.();
    this.kick();
  }

  // Copies what's due now, in the background. Does nothing until start(), so tests drive drain().
  kick() {
    if (!this.timer || this.closed) return;
    void this.drain().catch(() => {});
  }

  async stop() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.allSettled([this.files(), this.posters()]);
  }

  async drain(): Promise<void> {
    await Promise.all([this.files(), this.posters()]);
  }

  // Runs one kind of work at a time: asked for while it runs, it goes round once more.
  private lane(work: () => Promise<void>): () => Promise<void> {
    let running: Promise<void> | null = null;
    let again = false;
    return () => {
      if (running) {
        again = true;
        return running;
      }
      const rounds = async () => {
        do {
          again = false;
          await work();
        } while (again && !this.closed);
      };
      running = rounds().finally(() => {
        running = null;
      });
      return running;
    };
  }

  private async pass() {
    let stop = false;
    for (let round = 0; round < 50 && !stop && !this.closed; round++) {
      const jobs = all<Job>(this.deps.db,
        'SELECT workspace_id, kind, local_id, seq, attempts, skipped FROM twist_file_jobs WHERE next_at <= ? ORDER BY next_at, workspace_id, kind, local_id LIMIT 20', now());
      if (!jobs.length) return;
      await pool(jobs, Math.max(1, this.options.concurrency), () => stop || this.closed, async (job) => {
        if ((await this.copy(job)) === 'stop') stop = true;
      });
    }
  }

  private async copy(job: Job): Promise<'ok' | 'retry' | 'stop'> {
    const { db, config } = this.deps;
    try {
      const row = one<Any>(db, `SELECT * FROM ${TABLES[job.kind]} WHERE id = ? AND workspace_id = ?`, job.local_id, job.workspace_id);
      const plan = row && !row.deleted ? planTwistFiles(db, job.workspace_id, job.kind, row) : null;
      if (!plan || !plan.wanted.length || plan.hash === null) {
        this.finish(job);
        return 'ok';
      }
      const ws = job.workspace_id;
      const opts = this.storeOptions(ws);
      const skipped = new Set(jsonParse<string[]>(job.skipped, []));
      const stored = new Map<string, FileRow>();
      const failed: { url: string; reason: string }[] = [];
      for (const w of plan.wanted) {
        if (this.closed) return 'stop';
        if (skipped.has(w.url)) continue;
        const got = await this.charged(ws, (budget) => this.store(opts, w, budget));
        if (got.file) stored.set(w.key, got.file);
        else failed.push({ url: w.url, reason: got.reason });
      }
      if (stored.size) {
        // Bound to the baseline the plan saw: an edit from either side while files downloaded moves it,
        // and the post is left as it is (a Twist edit queues it again).
        const clear = { before: 0, allow: new Set([allowKey(job.kind, job.local_id, plan.hash)]) };
        if (rewriteItem(db, job.workspace_id, job.kind, job.local_id, plan.urls, stored, config.publicUrl, clear)) this.publish(job);
      }
      const final = failed.filter((f) => FINAL.has(f.reason));
      const waiting = failed.filter((f) => f.reason === 'daily-budget');
      const retry = failed.filter((f) => !FINAL.has(f.reason) && f.reason !== 'daily-budget');
      if (final.length) {
        tx(db, () => syncLog(db, ws, 'error',
          `Left ${final.length} Twist file(s) on Twist (${[...new Set(final.map((f) => f.reason))].join(', ')}); not tried again unless the post changes in Twist`,
          { kind: job.kind, localId: job.local_id }));
      }
      const skip = final.map((f) => f.url);
      // Over the day's budget, the whole post waits for the next day, other failures included.
      if (waiting.length) {
        this.waitForBudget(job, skip);
        return 'retry';
      }
      // One file answered with a login page says nothing about other posts: this one is tried again
      // later and the pass goes on.
      if (retry.length) {
        this.retry(job, retry.map((f) => f.reason), skip);
        return 'retry';
      }
      this.finish(job);
      return 'ok';
    } catch (err) {
      this.retry(job, [(err as Error).message]);
      return 'retry';
    }
  }

  private storeOptions(workspaceId: number): StoreOptions {
    const { config } = this.deps;
    return {
      workspaceId, dataDir: config.dataDir, quotaBytes: config.workspaceQuotaBytes, maxFileBytes: config.maxUploadBytes,
      retries: this.options.retries, baseDelayMs: this.options.baseDelayMs, downloadOptions: this.options.downloadOptions,
    };
  }

  // Stores one file within what the workspace has left, or says why not.
  private async charged(ws: number, store: (budget: { remaining: number }) => Promise<FileRow>): Promise<{ file: FileRow } | { file?: undefined; reason: string }> {
    const { db, config } = this.deps;
    // Read for each file, so what the last one stored or downloaded counts, and charged to the day
    // it was read for.
    const day = today();
    const quotaLeft = config.workspaceQuotaBytes === null
      ? Infinity
      : config.workspaceQuotaBytes - one<{ n: number }>(db, 'SELECT coalesce(sum(size), 0) AS n FROM files WHERE workspace_id = ?', ws)!.n;
    const dailyLeft = config.twistFileCopyDailyBytes
      - (one<{ bytes: number }>(db, 'SELECT bytes FROM twist_file_bytes WHERE workspace_id = ? AND day = ?', ws, day)?.bytes ?? 0);
    // Whichever runs out first. downloadToFile refuses a file whose Content-Length is over it, and
    // stops one without a length once it passes it. Two posts and a picture copying at once can each go over
    // the daily budget by at most their current file.
    const budget = { remaining: Math.max(0, Math.min(quotaLeft, dailyLeft)) };
    const overBudget = quotaLeft <= dailyLeft ? 'quota_exceeded' : 'daily-budget';
    const before = budget.remaining;
    try {
      return { file: await store(budget) };
    } catch (err: any) {
      const reason = String(err?.reason ?? err?.code ?? 'error');
      return { reason: reason === 'over-budget' ? overBudget : reason };
    } finally {
      const spent = before - budget.remaining;
      if (spent > 0) {
        tx(db, () => run(db,
          'INSERT INTO twist_file_bytes (workspace_id, day, bytes) VALUES (?, ?, ?) ON CONFLICT (workspace_id, day) DO UPDATE SET bytes = bytes + excluded.bytes',
          ws, day, spent));
      }
    }
  }

  // Posters' pictures, one at a time: there are few, however many posts show them.
  private async pictures() {
    if (this.closed) return;
    const due = all<PictureJob>(this.deps.db,
      'SELECT workspace_id, url, attempts FROM twist_mask_pictures WHERE next_at <= ? ORDER BY next_at, workspace_id, url LIMIT 20', now());
    for (const job of due) {
      if (this.closed) return;
      try {
        await this.picture(job);
      } catch (err) {
        this.pictureFailed(job, (err as Error).message);
      }
    }
  }

  private async picture(job: PictureJob) {
    const { db } = this.deps;
    const { workspace_id: ws, url } = job;
    if (pictureSettled(db, ws, url)) return;
    const wanted: Wanted = { key: url, url, audience: '', size: null, fileName: 'avatar', mime: 'application/octet-stream', picture: true };
    const got = await this.charged(ws, async (budget) => {
      if (budget.remaining <= 0 && !getFile(db, maskPictureId(ws, url))) throw new DownloadBlockedError('over-budget');
      return (await storeTwistFile(db, this.storeOptions(ws), wanted, budget)).file;
    });
    if (!got.file) return this.pictureFailed(job, got.reason);
    while (!this.closed && !pictureSettled(db, ws, url)) {
      // Readers who have a recent post open get it again. An older one shows its picture when it's next loaded.
      for (const post of showStoredPicture(db, ws, url, got.file)) if (post.posted_at > now() - RECENT_SECONDS) this.publish(post);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  private pictureFailed(job: PictureJob, reason: string) {
    const { db } = this.deps;
    const { workspace_id: ws, url } = job;
    if (reason === 'daily-budget') {
      tx(db, () => {
        run(db, "UPDATE twist_mask_pictures SET next_at = ?, last_error = 'daily-budget' WHERE workspace_id = ? AND url = ?", (today() + 1) * DAY, ws, url);
        this.noteBudget(ws);
      });
      return;
    }
    const attempts = job.attempts + 1;
    const gaveUp = FINAL.has(reason) || attempts >= MAX_ATTEMPTS;
    const delay = retryDelay(attempts);
    tx(db, () => {
      run(db, 'UPDATE twist_mask_pictures SET attempts = ?, next_at = ?, last_error = ?, gave_up_at = ? WHERE workspace_id = ? AND url = ?',
        attempts, gaveUp ? null : now() + delay, reason.slice(0, 300), gaveUp ? now() : null, ws, url);
      if (gaveUp) syncLog(db, ws, 'error', `Gave up copying a poster's picture from Twist into this server after ${attempts} ${attempts === 1 ? 'try' : 'tries'} (${reason}); its posts show initials`);
      else if (attempts === 1) syncLog(db, ws, 'error', `Could not copy a poster's picture from Twist into this server (${reason}); trying again in ${Math.round(delay / 60)} min`);
    });
  }

  private finish(job: Job) {
    const { db } = this.deps;
    tx(db, () => run(db, 'DELETE FROM twist_file_jobs WHERE workspace_id = ? AND kind = ? AND local_id = ? AND seq = ?',
      job.workspace_id, job.kind, job.local_id, job.seq));
  }

  // A sync log line when a post first fails and one if the copier gives up on it, not one per try.
  private retry(job: Job, reasons: string[], skip: string[] = []) {
    const { db } = this.deps;
    const attempts = job.attempts + 1;
    const delay = retryDelay(attempts);
    const reason = [...new Set(reasons)].join(', ').slice(0, 300);
    const where = [job.workspace_id, job.kind, job.local_id, job.seq] as const;
    tx(db, () => {
      if (attempts >= MAX_ATTEMPTS) {
        if (run(db, 'DELETE FROM twist_file_jobs WHERE workspace_id = ? AND kind = ? AND local_id = ? AND seq = ?', ...where).changes) {
          syncLog(db, job.workspace_id, 'error',
            `Gave up copying ${reasons.length} Twist file(s) into this server after ${attempts} tries (${reason}); the post keeps its Twist links`,
            { kind: job.kind, localId: job.local_id });
        }
        return;
      }
      const changed = run(db,
        'UPDATE twist_file_jobs SET attempts = ?, next_at = ?, last_error = ?, skipped = ? WHERE workspace_id = ? AND kind = ? AND local_id = ? AND seq = ?',
        attempts, now() + delay, reason, skippedAfter(job, skip), ...where).changes;
      if (changed && attempts === 1) {
        syncLog(db, job.workspace_id, 'error', `Could not copy ${reasons.length} Twist file(s) into this server (${reason}); trying again in ${Math.round(delay / 60)} min`,
          { kind: job.kind, localId: job.local_id });
      }
    });
  }

  // The workspace used its daily copy budget: the post waits for the next UTC day, and the wait
  // doesn't count as a try. One log line per workspace per day.
  private budgetNoted = new Map<number, number>();

  private waitForBudget(job: Job, skip: string[]) {
    const { db } = this.deps;
    const day = today();
    tx(db, () => {
      const changed = run(db,
        "UPDATE twist_file_jobs SET next_at = ?, last_error = 'daily-budget', skipped = ? WHERE workspace_id = ? AND kind = ? AND local_id = ? AND seq = ?",
        (day + 1) * DAY, skippedAfter(job, skip), job.workspace_id, job.kind, job.local_id, job.seq).changes;
      if (changed) this.noteBudget(job.workspace_id, { kind: job.kind, localId: job.local_id });
    });
  }

  private noteBudget(ws: number, ref: { kind?: string; localId?: number } = {}) {
    const day = today();
    if (this.budgetNoted.get(ws) === day) return;
    this.budgetNoted.set(ws, day);
    syncLog(this.deps.db, ws, 'error',
      'Copying Twist files into this server waits until tomorrow (UTC): this workspace has used its daily download budget (HIDOKI_TWIST_FILE_COPY_DAILY_MB)', ref);
  }

  // Uploads being stored now, by workspace and URL, so two posts with the same upload in one pass
  // download it once and the second links to the first's copy.
  private storing = new Map<string, Promise<unknown>>();

  private async store(opts: StoreOptions, w: Wanted, budget: { remaining: number }): Promise<FileRow> {
    const key = opts.workspaceId + ' ' + w.url;
    for (let busy = this.storing.get(key); busy; busy = this.storing.get(key)) await busy.catch(() => {});
    const work = this.storeOne(opts, w, budget);
    this.storing.set(key, work);
    try {
      return await work;
    } finally {
      if (this.storing.get(key) === work) this.storing.delete(key);
    }
  }

  // From another audience's copy of the same upload when there is one: a hard link, no download.
  // Twist has to still serve the file first (stillOnTwist, headers only), so a file deleted or
  // revoked in Twist after the first copy isn't handed to a new post.
  private async storeOne(opts: StoreOptions, w: Wanted, budget: { remaining: number }): Promise<FileRow> {
    const { db } = this.deps;
    if (getFile(db, twistFileId(opts.workspaceId, w.audience, w.url))) return (await storeTwistFile(db, opts, w, budget)).file;
    const from = storedCopyOf(db, opts.workspaceId, w.url);
    if (!from && budget.remaining <= 0) throw new DownloadBlockedError('over-budget');
    if (from) await stillOnTwist(opts, w.url, from);
    try {
      return (await storeTwistFile(db, opts, w, budget, from)).file;
    } catch (err: any) {
      if (!from || err?.code !== 'ENOENT') throw err;
      // That copy's bytes are gone from disk: it can't be linked again, so this one is downloaded.
      run(db, 'DELETE FROM twist_file_copies WHERE file_id = ?', from.id);
      if (budget.remaining <= 0) throw new DownloadBlockedError('over-budget');
      return (await storeTwistFile(db, opts, w, budget)).file;
    }
  }

  // Readers who already have the post get it again with the new links.
  private publish(job: Post) {
    const { db } = this.deps;
    if (job.kind === 'thread') {
      tx(db, () => reindexThread(db, job.local_id));
      publishThread(this.deps, job.local_id, 'thread.updated');
    } else if (job.kind === 'comment') {
      const c = one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ?', job.local_id)!;
      tx(db, () => indexComment(db, c));
      publishComment(this.deps, 'comment.updated', c);
    } else {
      const m = one<MessageRow>(db, 'SELECT * FROM conversation_messages WHERE id = ?', job.local_id)!;
      tx(db, () => indexMessage(db, m));
      this.deps.events.toConversation(m.conversation_id, 'message.updated', loadMessageJson(db, m));
    }
  }
}

const copiers = new WeakMap<Deps, TwistFileCopier>();

export function twistFiles(deps: Deps): TwistFileCopier {
  let c = copiers.get(deps);
  if (!c) copiers.set(deps, (c = new TwistFileCopier(deps)));
  return c;
}
