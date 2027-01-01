import http from 'node:http';
import { z } from 'zod';
import https from 'node:https';
import { BRAND } from '../brand.ts';
import { notFound } from '../errors.ts';
import { committed, jsonParse, now, one, run, type DB } from '../db/db.ts';
import type { Deps } from '../http.ts';
import { privateSiteFor, siteToken, type PrivateSiteRow } from '../integrations/private-sites.ts';
import { RateLimiter, Semaphore } from '../ratelimit.ts';
import { httpUrl, nextIn, stripTags } from './content.ts';
import type { Transport, UpstreamResponse } from './image-proxy.ts';
import { checkOutboundUrl, hostOf, pinnedLookup, resolvePinned, systemLookup, type Addr, type Lookup } from './ssrf.ts';

// Link previews: the title, site, description and image of the first link in a post. The server
// fetches the page once, through the shared SSRF guard (services/ssrf.ts), caches what it found by
// URL and stores a copy on the post, so readers' devices never contact the linked site.
// Redirects are followed by hand, at most three, each one checked again. Nothing about the author
// goes upstream: no cookie, no Referer, a fixed User-Agent.
// A link to one of the workspace's private sites (integrations/private-sites.ts) is fetched with the
// site's token instead. What comes back stays in that workspace: it never touches the shared cache.

// The card under a post for its first link. imageUrl is the page's own image: clients load it through /media/proxy.
export const linkPreviewSchema = () => z.object({
  url: z.string(), title: z.string(), description: z.string().nullable(), siteName: z.string(), imageUrl: z.string().nullable(),
}).nullable();

export type LinkPreview = { url: string; title: string; description: string | null; siteName: string; imageUrl: string | null };
// private marks one fetched with a private site's token. Removing it keeps its details, since the
// shared cache doesn't have them to restore.
type Stored = (LinkPreview & { private?: true; hidden?: boolean }) | { url: string; private?: undefined; hidden: true };
export type PostKind = 'thread' | 'comment' | 'message';

export const PREVIEW_MAX_BYTES = 512 * 1024;
export const PREVIEW_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
const MAX_URL_LENGTH = 2048;
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 300;
const FRESH_SECONDS = { ok: 7 * 86_400, none: 7 * 86_400, error: 86_400 } as const;
// Private pages, such as a ticket, change more often than public ones.
export const PRIVATE_FRESH_SECONDS = 10 * 60;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);

const UPSTREAM_HEADERS = {
  'user-agent': `Mozilla/5.0 (compatible; ${BRAND.name}-link-preview)`,
  accept: 'text/html',
  'accept-encoding': 'identity',
};

const TABLES: Record<PostKind, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };

// ---- Which link ----

// The post's text with code and quotes taken out, the way asksQuestion reads it (inbox-triage.ts).
function readableText(content: string): string {
  return content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .split('\n').filter((l) => !l.trimStart().startsWith('>')).join('\n');
}

const BARE_END = new Set('.,;:!?\'"*_~');
const count = (text: string, ch: string) => text.split(ch).length - 1;

// A bare URL ends before trailing punctuation and before a closing bracket it didn't open.
function trimBare(raw: string): string {
  const opened = count(raw, '(');
  let closed = count(raw, ')');
  let end = raw.length;
  for (;;) {
    while (BARE_END.has(raw[end - 1]!)) end--;
    if (raw[end - 1] !== ')' || closed <= opened) return raw.slice(0, end);
    end--;
    closed--;
  }
}

const sameHost = (a: string, b: string) => {
  try {
    return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase();
  } catch {
    return false;
  }
};

// Reads the target of a markdown link, `(url)`, `(<url>)` or `(url "title")`, from its opening bracket.
// Positions must not go backwards. Null when there's none there.
function linkTargets(text: string): (at: number) => { url: string; end: number } | null {
  const urlEnd = nextIn(text, /[)\s>]/g);
  const start = /\(\s*<?/y;
  const rest = />?(?:\s+"[^"]*")?\s*\)/y;
  // Whether a target ends properly depends only on where its URL ends, which many "[](" can share.
  let checked = -1;
  let end = -1;
  return (at) => {
    start.lastIndex = at;
    if (!start.test(text)) return null;
    const from = start.lastIndex;
    const to = urlEnd(from);
    if (to <= from) return null;
    if (to !== checked) {
      checked = rest.lastIndex = to;
      end = rest.test(text) ? rest.lastIndex : -1;
    }
    return end === -1 ? null : { url: text.slice(from, to), end };
  };
}

// The first http(s) link in a post outside code and quotes that isn't an embedded image, a link to
// this server (those get reference cards) or one of the post's attachments. Null when there's none.
export function firstPreviewUrl(content: string, publicUrl: string, attachmentUrls: string[] = []): string | null {
  const text = readableText(content);
  const wanted = (raw: string): string | null => {
    const url = raw.length > MAX_URL_LENGTH ? null : httpUrl(raw);
    return url && !sameHost(url, publicUrl) && !attachmentUrls.includes(url) ? url : null;
  };
  const target = linkTargets(text);
  const nextBracket = nextIn(text, /[[\]]/g);
  const links = /!?\[|https?:\/\/[^\s<>"'`]+/gi;
  for (let m = links.exec(text); m; m = links.exec(text)) {
    if (!m[0].endsWith('[')) {
      const url = wanted(trimBare(m[0]));
      if (url) return url;
      continue;
    }
    // The link's text runs to the next bracket: one opened inside it starts a link of its own.
    const close = nextBracket(links.lastIndex);
    const link = close !== -1 && text[close] === ']' ? target(close + 1) : null;
    if (!link) continue;
    const url = m[0] === '[' ? wanted(link.url) : null;
    if (url) return url;
    links.lastIndex = link.end;
  }
  return null;
}

// The cache key: URL lowercases the scheme and host; the fragment never reaches the server.
export function normalizeUrl(raw: string): string {
  const u = new URL(raw);
  u.hash = '';
  return u.href;
}

// ---- Parsing ----

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', middot: '·', copy: '©', reg: '®', trade: '™' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return NAMED[code.toLowerCase()] ?? whole;
  });
}

// Longer than any title or description that's shown, entities and stray tags included.
const RAW_TEXT_MAX = 4096;

const clean = (s: string | undefined | null, max: number): string | null => {
  if (!s) return null;
  const text = decodeEntities(stripTags(s.trimStart().slice(0, RAW_TEXT_MAX))).replace(/[\0-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/(?<![-a-zA-Z0-9_:.])([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    out[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

const siteOf = (url: string) => new URL(url).hostname.replace(/^www\./, '');

const MAX_META_TAGS = 500;
const MAX_META_LENGTH = 16 * 1024;
// Their contents aren't markup, so nothing inside them is read as a tag.
const RAW_TEXT_TAGS = new Set(['script', 'style', 'title']);

// The meta tags and title in a page's head, in one pass from its start to </head>.
function readHead(html: string): { meta: Record<string, string>; titleTag: string | undefined } {
  const meta: Record<string, string> = {};
  let titleTag: string | undefined;
  let metaTags = 0;
  const tagName = /<(\/?)([a-z][a-z0-9-]*)/iy;
  for (let at = html.indexOf('<'); at !== -1; at = html.indexOf('<', at)) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      if (end === -1) break;
      at = end + 3;
      continue;
    }
    tagName.lastIndex = at;
    const m = tagName.exec(html);
    if (!m) {
      at++;
      continue;
    }
    const name = m[2]!.toLowerCase();
    if (m[1] && name === 'head') break;
    const close = html.indexOf('>', tagName.lastIndex);
    if (close === -1) break;
    const tagAt = at;
    at = close + 1;
    if (m[1]) continue;
    if (name === 'meta') {
      if (++metaTags > MAX_META_TAGS) break;
      if (at - tagAt > MAX_META_LENGTH) continue;
      const a = attrs(html.slice(tagAt, at));
      const key = (a.property ?? a.name ?? '').toLowerCase();
      if (key && a.content !== undefined && meta[key] === undefined) meta[key] = a.content;
    } else if (RAW_TEXT_TAGS.has(name)) {
      const closing = new RegExp(`</${name}`, 'gi');
      closing.lastIndex = at;
      const end = closing.exec(html)?.index;
      if (end === undefined) break;
      if (name === 'title') titleTag ??= html.slice(at, end);
      at = end;
    }
  }
  return { meta, titleTag };
}

// The page's details from its og: tags, then twitter: tags, then <title> and the description meta.
// Null when the page has no title.
export function parsePreview(html: string, pageUrl: string): LinkPreview | null {
  const { meta, titleTag } = readHead(html);
  const title = clean(meta['og:title'], TITLE_MAX) ?? clean(meta['twitter:title'], TITLE_MAX) ?? clean(titleTag, TITLE_MAX);
  if (!title) return null;
  const description = clean(meta['og:description'], DESCRIPTION_MAX) ?? clean(meta['twitter:description'], DESCRIPTION_MAX) ?? clean(meta.description, DESCRIPTION_MAX);
  const siteName = clean(meta['og:site_name'], TITLE_MAX) ?? clean(meta['application-name'], TITLE_MAX) ?? siteOf(pageUrl);
  let imageUrl: string | null = null;
  const rawImage = decodeEntities((meta['og:image:secure_url'] ?? meta['og:image'] ?? meta['og:image:url'] ?? meta['twitter:image'] ?? meta['twitter:image:src'] ?? '').trim());
  if (rawImage) {
    try {
      const abs = new URL(rawImage, pageUrl).href;
      imageUrl = httpUrl(abs) && abs.length <= MAX_URL_LENGTH ? abs : null;
    } catch {
      imageUrl = null;
    }
  }
  return { url: pageUrl, title, description, siteName, imageUrl };
}

function charsetOf(contentType: string, bytes: Buffer): string {
  const fromHeader = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1];
  if (fromHeader) return fromHeader;
  const sniff = bytes.subarray(0, 2048).toString('latin1');
  return /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(sniff)?.[1] ?? 'utf-8';
}

function decodeBody(bytes: Buffer, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType, bytes)).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// ---- Fetching ----

export const nodeTransport: Transport = ({ url, pin, headers, signal }) =>
  new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      { method: 'GET', hostname: hostOf(url), port: url.port || undefined, path: url.pathname + url.search, headers, signal, agent: false, lookup: pinnedLookup(pin) },
      (res) => {
        const out: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(res.headers)) out[k] = Array.isArray(v) ? v.join(', ') : v;
        res.on('error', () => {});
        resolve({ status: res.statusCode ?? 0, headers: out, body: res, destroy: () => res.destroy() });
      },
    );
    req.on('error', reject);
    req.end();
  });

// Swapped out by tests, so no test reaches a real host.
export const previewNet: { lookup: Lookup; transport: Transport; timeoutMs: number } = { lookup: systemLookup, transport: nodeTransport, timeoutMs: PREVIEW_TIMEOUT_MS };

export type FetchResult = { status: 'ok'; preview: LinkPreview } | { status: 'none' | 'error' };

// One page through the SSRF guard: every hop is checked and pinned before it's requested. With a
// token there is only one hop, so the token never goes anywhere but the address given.
export async function fetchPreview(raw: string, opts: { allowHttp: boolean; token?: string }, net = previewNet): Promise<FetchResult> {
  const signal = AbortSignal.timeout(net.timeoutMs);
  const expired = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
  expired.catch(() => {});
  const headers: Record<string, string> = opts.token ? { ...UPSTREAM_HEADERS, authorization: `Bearer ${opts.token}` } : UPSTREAM_HEADERS;
  const within = <T>(p: Promise<T>) => Promise.race([p, expired]);
  try {
    let url = checkOutboundUrl(raw, { allowHttp: opts.allowHttp });
    url.hash = '';
    for (let hop = 0; ; hop++) {
      const pin: Addr = await within(resolvePinned(url, net.lookup));
      const res: UpstreamResponse = await within(net.transport({ url, pin, headers: { ...headers }, signal }));
      if (REDIRECTS.has(res.status)) {
        res.destroy();
        const location = res.headers.location;
        if (!location || opts.token || hop >= MAX_REDIRECTS) return { status: 'error' };
        url = checkOutboundUrl(new URL(location, url).href, { allowHttp: opts.allowHttp });
        continue;
      }
      try {
        if (res.status < 200 || res.status >= 300) return { status: 'error' };
        const contentType = res.headers['content-type'] ?? '';
        if (!HTML_TYPES.has(contentType.split(';')[0]!.trim().toLowerCase())) return { status: 'none' };
        // Only the first 512 KB is read: the details a preview needs are in the head.
        const chunks: Buffer[] = [];
        let size = 0;
        const it = res.body[Symbol.asyncIterator]();
        while (size < PREVIEW_MAX_BYTES) {
          const next = await within(it.next());
          if (next.done) break;
          const chunk = Buffer.from(next.value).subarray(0, PREVIEW_MAX_BYTES - size);
          size += chunk.length;
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        const preview = parsePreview(decodeBody(bytes, contentType), url.href);
        return preview ? { status: 'ok', preview: { ...preview, url: raw } } : { status: 'none' };
      } finally {
        res.destroy();
      }
    }
  } catch {
    // A blocked address, a bad redirect, a timeout or a reset: no preview, and nothing shown.
    return { status: 'error' };
  }
}

// ---- Cache ----

type CacheRow = { url: string; status: 'ok' | 'none' | 'error'; title: string | null; description: string | null; site_name: string | null; image_url: string | null; fetched_at: number };

const fromCache = (row: CacheRow, url: string): LinkPreview | null => (row.status === 'ok' && row.title
  ? { url, title: row.title, description: row.description, siteName: row.site_name ?? siteOf(url), imageUrl: row.image_url }
  : null);

export function cachedPreview(db: DB, url: string): LinkPreview | null {
  const row = one<CacheRow>(db, 'SELECT * FROM link_previews WHERE url = ?', normalizeUrl(url));
  return row ? fromCache(row, url) : null;
}

// At most four pages at once per process, and a budget per workspace so one busy workspace can't
// turn the server into a crawler. Cache hits spend neither.
export const previewLimits = { slots: new Semaphore(4, 200), perWorkspace: new RateLimiter(120, 60 * 60_000) };
const inflight = new Map<string, Promise<LinkPreview | null | undefined>>();

async function fetchInSlot(deps: Pick<Deps, 'config'>, url: string, net: typeof previewNet, token?: string): Promise<FetchResult | undefined> {
  const release = await previewLimits.slots.acquire();
  if (!release) return undefined;
  try {
    return await fetchPreview(url, { allowHttp: deps.config.allowHttpWebhooks, token }, net);
  } finally {
    release();
  }
}

// The page's details from the cache, or from the page when the cache has nothing fresh. Undefined
// when the fetch was skipped (out of budget), so nothing is written.
export async function previewFor(deps: Pick<Deps, 'db' | 'config'>, url: string, workspaceId: number, net = previewNet): Promise<LinkPreview | null | undefined> {
  const key = normalizeUrl(url);
  const row = one<CacheRow>(deps.db, 'SELECT * FROM link_previews WHERE url = ?', key);
  if (row && now() - row.fetched_at < FRESH_SECONDS[row.status]) return fromCache(row, url);
  const running = inflight.get(key);
  if (running) return running;
  if (!previewLimits.perWorkspace.hit('link-preview', String(workspaceId))) return undefined;
  const task = (async () => {
    const result = await fetchInSlot(deps, url, net);
    if (!result) return undefined;
    const p = result.status === 'ok' ? result.preview : null;
    run(deps.db, `INSERT INTO link_previews (url, status, title, description, site_name, image_url, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET status = excluded.status, title = excluded.title, description = excluded.description,
        site_name = excluded.site_name, image_url = excluded.image_url, fetched_at = excluded.fetched_at`,
    key, result.status, p?.title ?? null, p?.description ?? null, p?.siteName ?? null, p?.imageUrl ?? null, now());
    return p ? { ...p, url } : null;
  })();
  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

// Private pages fetched in the last few minutes, or being fetched now, in memory only. The key holds
// the workspace and the sealed token, so nothing is shared between workspaces and a site that's
// connected again starts afresh.
const privatePages = new WeakMap<DB, Map<string, { until: number; page: Promise<LinkPreview | null | undefined> }>>();

export async function privatePreviewFor(deps: Pick<Deps, 'db' | 'config'>, site: PrivateSiteRow, url: string, net = previewNet): Promise<LinkPreview | null | undefined> {
  const { db } = deps;
  const pages = privatePages.get(db) ?? new Map();
  privatePages.set(db, pages);
  for (const [k, p] of pages) if (p.until <= now()) pages.delete(k);
  const key = `${site.workspace_id} ${site.token_enc} ${normalizeUrl(url)}`;
  const known = pages.get(key);
  if (known) return known.page;
  const token = siteToken(db, site);
  if (!token) return null;
  if (!previewLimits.perWorkspace.hit('link-preview', String(site.workspace_id))) return undefined;
  const page = fetchInSlot(deps, url, net, token).then((result) => result && (result.status === 'ok' ? result.preview : null));
  pages.set(key, { until: now() + PRIVATE_FRESH_SECONDS, page });
  const found = await page;
  // Only a page that was read is kept: a site that's being set up is tried again with the next post.
  if (!found) pages.delete(key);
  return found;
}

// ---- Posts ----

export const workspacePreviewsOn = (db: DB, workspaceId: number) =>
  (one<{ enabled: number }>(db, 'SELECT link_previews AS enabled FROM workspaces WHERE id = ?', workspaceId)?.enabled ?? 1) !== 0;

// What a post's JSON carries: the preview, or null when there is none, it was removed, or the
// workspace has previews turned off.
export function linkPreviewJson(raw: string | null | undefined, on: boolean): LinkPreview | null {
  if (!on || !raw) return null;
  const p = jsonParse<Partial<Stored> | null>(raw, null);
  if (!p || p.hidden || typeof p.url !== 'string' || typeof (p as LinkPreview).title !== 'string') return null;
  const q = p as LinkPreview;
  return { url: q.url, title: q.title, description: q.description ?? null, siteName: q.siteName || siteOf(q.url), imageUrl: q.imageUrl ?? null };
}

// What an export carries: a removed preview is only its link, as in the app.
export function exportedPreview(stored: Stored | null): object | null {
  if (!stored) return null;
  const { private: _, ...preview } = stored;
  return stored.hidden ? { url: stored.url, hidden: true } : preview;
}

export const storedPreview = (raw: string | null | undefined): Stored | null => jsonParse<Stored | null>(raw ?? null, null);

type PostRow = { id: number; workspace_id: number; creator: number | null; mask: string | null; content: string; attachments: string; deleted: number; system_message: string | null; link_preview?: string | null };

const loadPost = (db: DB, kind: PostKind, id: number) => one<PostRow>(db, `SELECT * FROM ${TABLES[kind]} WHERE id = ?`, id);

const attachmentUrls = (raw: string) => jsonParse<{ url?: unknown }[]>(raw, []).flatMap((a) => (typeof a?.url === 'string' ? [a.url] : []));

export const previewUrlOf = (row: PostRow, publicUrl: string) =>
  row.deleted || row.system_message ? null : firstPreviewUrl(row.content, publicUrl, attachmentUrls(row.attachments));

export function setPostPreview(db: DB, kind: PostKind, id: number, value: Stored | null): void {
  run(db, `UPDATE ${TABLES[kind]} SET link_preview = ? WHERE id = ?`, value ? JSON.stringify(value) : null, id);
}

// Whether a private site may be read for this post: a person who is a member or an admin wrote it.
// Guests, agents, webhooks and other integrations could otherwise use the connection to read its pages.
const writtenByMember = (db: DB, row: PostRow): boolean => !row.mask && !!one(db,
  `SELECT 1 FROM users u JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ?
   WHERE u.id = ? AND u.kind = 'human' AND u.removed = 0 AND wu.removed = 0 AND wu.role IN ('USER', 'ADMIN')`, row.workspace_id, row.creator);

export type PreviewPublisher = (kind: PostKind, id: number) => void;

const pending = new Set<Promise<void>>();

// Resolves once every queued preview has been written (tests wait on it).
export async function linkPreviewsIdle(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

// After the write that created or edited a post commits, look up its first link off the request,
// store what was found and send the post's normal update event. A restart drops queued work; the
// post just has no card. publicOnly is for posts whose author isn't certain (mail): they never
// reach a private site.
export function queueLinkPreview(deps: Pick<Deps, 'db' | 'config'>, kind: PostKind, id: number, publish: PreviewPublisher, publicOnly = false): void {
  if (!deps.config.linkPreviews) return;
  const task = committed(deps.db).then((ok) => (ok ? new Promise<void>((resolve) => setImmediate(resolve)).then(() => refreshPreview(deps, kind, id, publish, publicOnly)) : undefined))
    .catch(() => {});
  pending.add(task);
  void task.finally(() => pending.delete(task));
}

export async function refreshPreview(deps: Pick<Deps, 'db' | 'config'>, kind: PostKind, id: number, publish: PreviewPublisher, publicOnly = false): Promise<void> {
  const { db, config } = deps;
  if (!db.isOpen) return;
  const row = loadPost(db, kind, id);
  if (!row || row.deleted || row.system_message || !workspacePreviewsOn(db, row.workspace_id)) return;
  const url = previewUrlOf(row, config.publicUrl);
  const current = storedPreview(row.link_preview);
  if (!url) {
    // The link was edited away.
    if (current) {
      setPostPreview(db, kind, id, null);
      publish(kind, id);
    }
    return;
  }
  // Same link as before: keep what's there, shown or removed.
  if (current && current.url === url) return;
  const site = !publicOnly && writtenByMember(db, row) ? privateSiteFor(db, row.workspace_id, url) : undefined;
  const found = site ? await privatePreviewFor(deps, site, url) : await previewFor(deps, url, row.workspace_id);
  if (!db.isOpen || found === undefined) return;
  const fresh = loadPost(db, kind, id);
  // Deleted, edited to another link, or previews turned off while the page was fetched.
  if (!fresh || fresh.deleted || previewUrlOf(fresh, config.publicUrl) !== url || !workspacePreviewsOn(db, fresh.workspace_id)) return;
  const before = fresh.link_preview ?? null;
  // Another task already stored (or someone removed) this link's preview.
  if (storedPreview(before)?.url === url) return;
  const value: Stored | null = found ? { ...found, url, ...(site && { private: true }) } : null;
  if (before === (value ? JSON.stringify(value) : null)) return;
  setPostPreview(db, kind, id, value);
  publish(kind, id);
}

// Remove a post's preview for everyone, or bring a removed one back from the cache (a private one
// from the post itself). The caller checks who may and sends the update.
export function changePostPreview(db: DB, kind: PostKind, id: number, action: 'remove' | 'restore'): void {
  const row = loadPost(db, kind, id);
  const stored = storedPreview(row?.link_preview);
  if (!row || !stored) throw notFound('This post has no link preview');
  if (action === 'remove') {
    if (!stored.hidden) setPostPreview(db, kind, id, stored.private ? { ...stored, hidden: true } : { url: stored.url, hidden: true });
    return;
  }
  if (!stored.hidden) return;
  if (stored.private) {
    const { hidden: _, ...shown } = stored;
    setPostPreview(db, kind, id, shown);
    return;
  }
  const p = cachedPreview(db, stored.url);
  if (!p) throw notFound('This link preview is no longer available');
  setPostPreview(db, kind, id, p);
}
