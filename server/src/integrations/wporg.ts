import { syntheticOperation } from '../api/boundary.ts';
import { newRequestId } from '../auth/middleware.ts';
import { BRAND } from '../brand.ts';
import { all, getSetting, jsonParse, now, one, run, setSetting, type DB } from '../db/db.ts';
import type { ChannelRow, UserRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { canSeeChannel, mayInstall, workspaceRole } from '../permissions.ts';
import { Semaphore } from '../ratelimit.ts';
import { channelTarget, createThreadRecord } from '../routes/threads.ts';
import type { Transport } from '../services/image-proxy.ts';
import { nodeTransport } from '../services/link-preview.ts';
import { registerSweep } from '../services/scheduler.ts';
import { withoutMentions } from '../services/slack-format.ts';
import { checkOutboundUrl, resolvePinned, systemLookup, type Lookup } from '../services/ssrf.ts';
import { retryAfterSec } from '../services/webhook-delivery.ts';
import { parseFeed, type Feed, type FeedItem, type FeedKind } from './wporg-feed.ts';
import { htmlToMarkdown, oneLine, quote, typed } from './wporg-text.ts';

// New support topics and reviews of WordPress.org plugins, posted to channels. The server reads each
// plugin's feeds once, however many teams follow it, one request at a time. A subscription posts as
// its own integration user, and the person who set it up vouches for it: while they couldn't post it
// themselves, it's on hold. A thread and the record that its topic was dealt with commit together, so
// a crash never posts one twice.

export const MAX_PER_WORKSPACE = 20;
export const EVERY_SEC = 15 * 60;
export const FAILING_AFTER_SEC = 7 * 86_400;
const MAX_WAIT_SEC = 86_400;
const MAX_THREADS_PER_CHECK = 10;
const KEEP_SEC = 90 * 86_400;
const MAX_BYTES = 2 * 1024 * 1024;
const TITLE_MAX = 200;
const NAME_MAX = 80;
const HOLD_KEY = 'wporg_hold_until';
export const AUTHOR_NAME = 'WordPress.org';

export type PluginRow = {
  slug: string; name: string; validators: string; next_at: number; checked_at: number; failures: number; failing_since: number | null;
  error: 'gone' | 'unreachable' | null;
};
export type SubscriptionRow = {
  id: number; workspace_id: number; channel_id: number; slug: string; topics: number; reviews: number; topics_since: number | null;
  reviews_since: number | null; user_id: number; created_by: number | null; paused: number; created_at: number; updated_at: number;
};
type Validators = Partial<Record<FeedKind, { etag?: string; modified?: string }>>;

export const getSubscription = (db: DB, id: number) => one<SubscriptionRow>(db, 'SELECT * FROM wporg_subscriptions WHERE id = ?', id);
export const getPlugin = (db: DB, slug: string) => one<PluginRow>(db, 'SELECT * FROM wporg_plugins WHERE slug = ?', slug);

export const forumUrl = (slug: string, kind: FeedKind = 'topics') => `https://wordpress.org/support/plugin/${slug}/${kind === 'reviews' ? 'reviews/' : ''}`;

const SLUG = /^[a-z0-9][\w-]{0,199}$/;

// A plugin's slug from what someone typed: the slug, or the address of the plugin or its forum.
export function slugFrom(input: string): string | null {
  const text = input.trim().toLowerCase();
  if (SLUG.test(text)) return text;
  const address = /^https?:\/\//.test(text) ? text : `https://${text}`;
  if (!URL.canParse(address)) return null;
  const { hostname, pathname } = new URL(address);
  if (hostname !== 'wordpress.org' && !hostname.endsWith('.wordpress.org')) return null;
  const slug = /^\/(?:plugins|support\/plugin)\/([^/]+)/.exec(pathname)?.[1];
  return slug && SLUG.test(slug) ? slug : null;
}

// ---- Reading a feed ----

// Swapped out by tests, so no test reaches WordPress.org.
export const wporgNet: { lookup: Lookup; transport: Transport; timeoutMs: number; gapMs: number } =
  { lookup: systemLookup, transport: nodeTransport, timeoutMs: 10_000, gapMs: 1000 };

type Answer = { status: 'ok'; feed: Feed; validators: { etag?: string; modified?: string } } | { status: 'unchanged' };
type Read = Answer | { status: 'gone' } | { status: 'failed'; waitSec?: number };

let lastRequest = 0;

async function readFeed(slug: string, kind: FeedKind, known: { etag?: string; modified?: string } | undefined): Promise<Read> {
  const wait = lastRequest + wporgNet.gapMs - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  const signal = AbortSignal.timeout(wporgNet.timeoutMs);
  const expired = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
  expired.catch(() => {});
  const within = <T>(p: Promise<T>) => Promise.race([p, expired]);
  try {
    const url = checkOutboundUrl(`${forumUrl(slug, kind)}feed/`, { allowHttp: false });
    const pin = await within(resolvePinned(url, wporgNet.lookup));
    const headers: Record<string, string> = { 'user-agent': BRAND.name, accept: 'application/rss+xml', 'accept-encoding': 'identity' };
    if (known?.etag) headers['if-none-match'] = known.etag;
    if (known?.modified) headers['if-modified-since'] = known.modified;
    const res = await within(wporgNet.transport({ url, pin, headers, signal }));
    try {
      if (res.status === 304) return { status: 'unchanged' };
      if (res.status === 404 || res.status === 410) return { status: 'gone' };
      if (res.status === 429 || res.status === 503) return { status: 'failed', waitSec: retryAfterSec(res.headers['retry-after'], now()) ?? EVERY_SEC };
      if (res.status !== 200) return { status: 'failed' };
      const chunks: Buffer[] = [];
      let size = 0;
      const body = res.body[Symbol.asyncIterator]();
      for (let next = await within(body.next()); !next.done; next = await within(body.next())) {
        size += next.value.length;
        if (size > MAX_BYTES) return { status: 'failed' };
        chunks.push(Buffer.from(next.value));
      }
      const feed = parseFeed(Buffer.concat(chunks).toString('utf8'), kind);
      if (!feed) return { status: 'failed' };
      return { status: 'ok', feed, validators: { etag: res.headers.etag, modified: res.headers['last-modified'] } };
    } finally {
      res.destroy();
    }
  } catch {
    return { status: 'failed' };
  } finally {
    lastRequest = Date.now();
  }
}

const turn = new Semaphore(1, 100);

export const heldUntil = (db: DB, at = now()): number => {
  const until = Number(getSetting(db, HOLD_KEY) ?? 0);
  return until > at ? until : 0;
};

// The given feeds of one plugin, stopping at the first that can't be read. Whoever calls this has the turn.
async function readFeeds(db: DB, slug: string, kinds: FeedKind[], known: Validators, at: number) {
  const read: Partial<Record<FeedKind, Answer>> = {};
  for (const kind of kinds) {
    const got = await readFeed(slug, kind, known[kind]);
    if (got.status === 'gone') return { read, error: 'gone' as const };
    if (got.status === 'failed') {
      // It asked for a break, and gets one from every plugin's checks.
      if (got.waitSec && db.isOpen) setSetting(db, HOLD_KEY, String(at + got.waitSec));
      return { read, error: 'unreachable' as const };
    }
    read[kind] = got;
  }
  return { read, error: null };
}

export type Found = { plugin: string; feeds: Partial<Record<FeedKind, Feed>> };

// Reads a plugin's feeds now, for someone who is adding it.
export async function lookUp(db: DB, slug: string, kinds: FeedKind[]): Promise<Found | 'gone' | 'unreachable'> {
  const release = await turn.acquire();
  if (!release) return 'unreachable';
  try {
    if (!db.isOpen || heldUntil(db)) return 'unreachable';
    const { read, error } = await readFeeds(db, slug, kinds, {}, now());
    if (error) return error;
    const found: Found = { plugin: slug, feeds: {} };
    for (const kind of kinds) {
      const got = read[kind]!;
      if (got.status !== 'ok') return 'unreachable';
      found.plugin = oneLine(got.feed.plugin, NAME_MAX) || slug;
      found.feeds[kind] = got.feed;
    }
    return found;
  } finally {
    release();
  }
}

// ---- Who follows it ----

export type Hold = 'author_removed' | 'not_allowed' | 'not_member' | 'archived' | 'read_only';

// Why someone can't vouch for posts to a channel now, or null when they can.
export function personHold(db: DB, workspaceId: number, channelId: number, userId: number | null): 'author_removed' | 'not_allowed' | 'not_member' | null {
  if (userId == null || !workspaceRole(db, workspaceId, userId)) return 'author_removed';
  if (!mayInstall(db, workspaceId, userId)) return 'not_allowed';
  return canSeeChannel(db, userId, channelId) ? null : 'not_member';
}

// Why a subscription can't post now, or null when it can.
export function holdOf(deps: Pick<Deps, 'db' | 'billing'>, sub: Pick<SubscriptionRow, 'workspace_id' | 'channel_id' | 'created_by'>): Hold | null {
  const { db } = deps;
  const person = personHold(db, sub.workspace_id, sub.channel_id, sub.created_by);
  if (person) return person;
  if (one(db, 'SELECT 1 FROM channels WHERE id = ? AND archived = 1', sub.channel_id)) return 'archived';
  return deps.billing?.isReadOnlyWorkspace(sub.workspace_id) ? 'read_only' : null;
}

// The subscriptions that can post now. One on hold starts afresh when it's lifted, from what's new then.
function activeOn(deps: Deps, slug: string): SubscriptionRow[] {
  const { db } = deps;
  return all<SubscriptionRow>(db, 'SELECT * FROM wporg_subscriptions WHERE slug = ? AND paused = 0 ORDER BY id', slug).filter((sub) => {
    if (!holdOf(deps, sub)) return true;
    run(db, 'UPDATE wporg_subscriptions SET topics_since = NULL, reviews_since = NULL WHERE id = ?', sub.id);
    return false;
  });
}

const KINDS: FeedKind[] = ['topics', 'reviews'];
const sinceOf = (sub: SubscriptionRow, kind: FeedKind) => (kind === 'topics' ? sub.topics_since : sub.reviews_since);
const wants = (sub: SubscriptionRow, kind: FeedKind) => sub[kind] === 1;

// ---- Posting ----

type New = FeedItem & { kind: FeedKind };

// Where a feed starts for someone who wants what comes after it.
const markOf = (feed: Feed) => Math.min(now(), Math.max(0, ...feed.items.map((i) => i.publishedAt)));

export function markSeen(db: DB, subscriptionId: number, kind: FeedKind, feed: Feed): void {
  const since = markOf(feed);
  run(db, `UPDATE wporg_subscriptions SET ${kind}_since = ? WHERE id = ?`, since, subscriptionId);
  // One dated ahead of the clock isn't covered by the mark.
  for (const item of feed.items) if (item.publishedAt > since) record(db, subscriptionId, item, null);
}

function record(db: DB, subscriptionId: number, item: FeedItem, threadId: number | null): void {
  run(db, 'INSERT OR IGNORE INTO wporg_posts (subscription_id, topic, thread_id, published_at) VALUES (?, ?, ?, ?)', subscriptionId, item.topic, threadId, item.publishedAt);
}

const STARS = ['', '1 out of 5 stars', '2 out of 5 stars', '3 out of 5 stars', '4 out of 5 stars', '5 out of 5 stars'];

function postText(item: New, plugin: string, publicUrl: string): string {
  const name = typed(plugin);
  const stars = item.stars ? `: ${'★'.repeat(item.stars)}${'☆'.repeat(5 - item.stars)} ${STARS[item.stars]}` : '';
  const text = htmlToMarkdown(item.html, publicUrl);
  const author = typed(oneLine(item.author, NAME_MAX));
  return withoutMentions([
    item.kind === 'reviews' ? `New review of ${name}${stars}` : `New support topic for ${name}`,
    text && quote(text),
    `${author && `By ${author} · `}[View on WordPress.org](${item.url})`,
  ].filter(Boolean).join('\n\n'));
}

// How many more there were than a check posts, in words, and where they are.
function moreText(skipped: New[], slug: string, atLeast: boolean): string {
  const topics = skipped.some((i) => i.kind === 'topics');
  const reviews = skipped.some((i) => i.kind === 'reviews');
  const one = skipped.length === 1;
  const what = topics && reviews ? 'support topics and reviews' : topics ? `support topic${one ? '' : 's'}` : `review${one ? '' : 's'}`;
  return `${atLeast ? 'At least ' : ''}${skipped.length} more new ${what} came before this one: [see them on WordPress.org](${forumUrl(slug, topics ? 'topics' : 'reviews')})`;
}

// Posts what's new to one subscription, oldest first. Of a burst it posts the newest ten, and the first
// of those says how many more there were.
function deliver(deps: Deps, sub: SubscriptionRow, plugin: string, feeds: Partial<Record<FeedKind, Feed>>): void {
  const { db } = deps;
  const fresh = new Map<string, New>();
  let atLeast = false;
  for (const kind of KINDS) {
    const feed = feeds[kind];
    if (!feed || !wants(sub, kind)) continue;
    const since = sinceOf(sub, kind);
    if (since == null) {
      markSeen(db, sub.id, kind, feed);
      continue;
    }
    const found = feed.items.filter((i) => i.publishedAt > since && !one(db, 'SELECT 1 FROM wporg_posts WHERE subscription_id = ? AND topic = ?', sub.id, i.topic));
    atLeast ||= found.length > MAX_THREADS_PER_CHECK && found.length === feed.items.length;
    for (const item of found) if (!fresh.has(item.topic)) fresh.set(item.topic, { ...item, kind });
  }
  const items = [...fresh.values()].sort((a, b) => a.publishedAt - b.publishedAt);
  const skipped = items.splice(0, Math.max(0, items.length - MAX_THREADS_PER_CHECK));
  if (!items.length) return;
  const channel = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', sub.channel_id)!;
  const user = one<UserRow>(db, 'SELECT * FROM users WHERE id = ?', sub.user_id)!;
  for (const [i, item] of items.entries()) {
    const more = i === 0 ? skipped : [];
    deps.boundary.mutate(
      { operation: syntheticOperation('postWordpressOrgTopic'), credential: null, user, target: channelTarget(channel), delegation: null, requestId: newRequestId() },
      () => {
        const text = postText(item, plugin, deps.config.publicUrl);
        const thread = createThreadRecord(deps, {
          channel, title: oneLine(item.title, TITLE_MAX) || 'Untitled', content: more.length ? `${text}\n\n${moreText(more, sub.slug, atLeast)}` : text,
          creatorId: user.id, creatorName: user.name, mask: { name: user.name, avatarUrl: null }, actorId: null, preview: false,
        });
        for (const m of more) record(db, sub.id, m, null);
        record(db, sub.id, item, thread.id);
        return thread;
      },
    );
  }
}

// Forgets what was dealt with long ago, and moves the start past it so it can't come back as new.
function prune(db: DB, subscriptionId: number, at: number): void {
  const cutoff = at - KEEP_SEC;
  run(db, 'UPDATE wporg_subscriptions SET topics_since = max(topics_since, ?), reviews_since = max(reviews_since, ?) WHERE id = ?', cutoff, cutoff, subscriptionId);
  run(db, 'DELETE FROM wporg_posts WHERE subscription_id = ? AND published_at <= ?', subscriptionId, cutoff);
}

// ---- Checking ----

const spread = (sec: number) => Math.round(sec * (0.9 + Math.random() * 0.2));
export const nextCheck = (at: number) => at + spread(EVERY_SEC);

async function checkPlugin(deps: Deps, slug: string, at: number): Promise<void> {
  const { db } = deps;
  const row = getPlugin(db, slug);
  if (!row) return;
  const before = activeOn(deps, slug);
  const kinds = KINDS.filter((kind) => before.some((s) => wants(s, kind)));
  if (!kinds.length) return void run(db, 'UPDATE wporg_plugins SET next_at = ? WHERE slug = ?', nextCheck(at), slug);
  // Someone who hasn't started yet needs the whole feed, changed or not.
  const known = jsonParse<Validators>(row.validators, {});
  for (const kind of kinds) if (before.some((s) => wants(s, kind) && sinceOf(s, kind) == null)) delete known[kind];

  const { read, error } = await readFeeds(db, slug, kinds, known, at);
  if (!db.isOpen) return;
  const feeds: Partial<Record<FeedKind, Feed>> = {};
  for (const kind of kinds) {
    const got = read[kind];
    if (got?.status === 'ok') feeds[kind] = got.feed;
  }
  const feed = feeds.topics ?? feeds.reviews;
  const name = (feed && oneLine(feed.plugin, NAME_MAX)) || row.name;
  // Someone may have paused, moved or removed theirs while the feeds were on their way.
  for (const sub of activeOn(deps, slug)) {
    try {
      deliver(deps, sub, name, feeds);
      prune(db, sub.id, at);
    } catch (err) {
      // What it didn't get to is still new at the next check, which has to see the whole feed again.
      console.error('posting from WordPress.org failed, retrying', err);
      run(db, "UPDATE wporg_plugins SET validators = '{}', next_at = ? WHERE slug = ?", nextCheck(at), slug);
      return;
    }
  }
  for (const kind of kinds) {
    const got = read[kind];
    if (got?.status === 'ok') known[kind] = got.validators;
  }
  if (error) {
    const wait = spread(Math.min(EVERY_SEC * 2 ** Math.min(row.failures, 10), MAX_WAIT_SEC));
    run(db, 'UPDATE wporg_plugins SET name = ?, next_at = ?, checked_at = ?, failures = failures + 1, failing_since = coalesce(failing_since, ?), error = ?, validators = ? WHERE slug = ?',
      name, Math.max(at + wait, heldUntil(db, at)), at, at, error, JSON.stringify(known), slug);
  } else {
    run(db, 'UPDATE wporg_plugins SET name = ?, next_at = ?, checked_at = ?, failures = 0, failing_since = NULL, error = NULL, validators = ? WHERE slug = ?',
      name, nextCheck(at), at, JSON.stringify(known), slug);
  }
}

// Every plugin that's due, one after the other.
export async function checkDue(deps: Deps, at = now()): Promise<void> {
  const { db } = deps;
  run(db, 'DELETE FROM wporg_plugins WHERE slug NOT IN (SELECT slug FROM wporg_subscriptions)');
  for (const { slug } of all<{ slug: string }>(db, 'SELECT slug FROM wporg_plugins WHERE next_at <= ? ORDER BY next_at, slug', at)) {
    const release = await turn.acquire();
    if (!release) return;
    try {
      if (!db.isOpen || heldUntil(db, at)) return;
      if (one(db, 'SELECT 1 FROM wporg_plugins WHERE slug = ? AND next_at <= ?', slug, at)) await checkPlugin(deps, slug, at);
    } finally {
      release();
    }
  }
}

// Reading many plugins takes a while, and the scheduler's other work doesn't wait for it.
const checking = new WeakSet<Deps>();
registerSweep('wordpress-org', (deps, at) => {
  if (checking.has(deps)) return;
  checking.add(deps);
  void checkDue(deps, at)
    .catch((err) => deps.db.isOpen && console.error('checking WordPress.org failed', err))
    .finally(() => checking.delete(deps));
});

// ---- For the settings ----

export function subscriptionJson(deps: Pick<Deps, 'db' | 'billing'>, sub: SubscriptionRow, at = now()) {
  const plugin = getPlugin(deps.db, sub.slug);
  const hold = sub.paused ? null : holdOf(deps, sub);
  const failing = plugin?.failing_since != null && at - plugin.failing_since >= FAILING_AFTER_SEC;
  const status = sub.paused ? 'paused' as const : hold ? 'on_hold' as const : plugin?.error === 'gone' ? 'gone' as const
    : failing ? 'failing' as const : plugin?.error ? 'retrying' as const : 'ok' as const;
  return {
    object: 'wordpress_org_plugin' as const,
    id: sub.id,
    workspaceId: sub.workspace_id,
    channelId: sub.channel_id,
    slug: sub.slug,
    name: plugin?.name ?? sub.slug,
    url: `https://wordpress.org/plugins/${sub.slug}/`,
    topics: sub.topics === 1,
    reviews: sub.reviews === 1,
    paused: sub.paused === 1,
    status,
    onHold: hold,
    checkedAt: plugin?.checked_at ?? null,
    failingSince: plugin?.failing_since ?? null,
    createdBy: sub.created_by,
    createdAt: sub.created_at,
  };
}
