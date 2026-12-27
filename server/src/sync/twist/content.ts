import { BRAND } from '../../brand.ts';
import { LEGACY_PRODUCT_NAME } from '../../legacy.ts';

import { one, type DB } from '../../db/db.ts';
import { twistOriginOf } from '../../importers/twist/files-backfill.ts';
import { rewriteContent, type Kind, type RewriteContext } from '../../importers/twist/load.ts';
import { getFile } from '../../services/files.ts';
import { OUR_MENTIONS, replaceMentions } from '../../services/mentions.ts';
import { labelNames, stripQuoteLabels } from './quote-prefix.ts';
import { localIdOf, twistIdOf, type MapKind } from './store.ts';

export { hashParts, localHash, remoteHash } from './hash.ts';

export type LinkContext = { db: DB; workspaceId: number; twistWorkspaceId: number; publicUrl: string };

const TWIST_WEB = 'https://twist.com/a/';
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function twistUrl(ctx: LinkContext, m: string[]): string | null {
  const [, ws, ch, t, c, conv, msg] = m;
  if (Number(ws) !== ctx.workspaceId) return null;
  const tid = (kind: MapKind, id: string | undefined) => (id ? twistIdOf(ctx.db, ctx.workspaceId, kind, Number(id)) : undefined);
  const base = TWIST_WEB + ctx.twistWorkspaceId;
  if (conv) {
    const tc = tid('conversation', conv);
    if (tc === undefined) return null;
    const tm = tid('message', msg);
    return base + '/msg/' + tc + (tm !== undefined ? '/m/' + tm : '');
  }
  const tch = tid('channel', ch);
  if (tch === undefined) return null;
  if (!t) return base + '/ch/' + tch;
  const tt = tid('thread', t);
  if (tt === undefined) return null;
  const tcm = tid('comment', c);
  return base + '/ch/' + tch + '/t/' + tt + (tcm !== undefined ? '/c/' + tcm : '');
}

const PATH = '/w/(\\d+)/(?:ch/(\\d+)(?:/t/(\\d+)(?:#c(\\d+))?)?|msg/(\\d+)(?:#m(\\d+))?)';

// Links to a copy of a Twist upload (files.twist.com, copied here by the sync or the backfill) go
// back as the original Twist link, so an edit made here doesn't leave Twist with a link to this
// server. Only the copies this post's audience has (audience: thread:<id> or conversation:<id>).
function filesToTwist(ctx: LinkContext, md: string, audience: string): string {
  const link = new RegExp('(' + escapeRe(ctx.publicUrl) + ')?/api/v1/files/(tf[0-9a-f]{34})(?![0-9a-z])', 'g');
  let out = '';
  let last = 0;
  for (const m of md.matchAll(link)) {
    const start = m.index!;
    if (start < last) continue;
    if (!m[1] && md.slice(start - 2, start) !== '](') continue;
    const url = twistOriginOf(ctx.db, ctx.workspaceId, audience, m[2]!);
    if (!url) continue;
    let end = start + m[0].length;
    const f = getFile(ctx.db, m[2]!);
    const name = f ? '/' + encodeURIComponent(f.file_name) : null;
    // The copy's own file name, or else one whole path segment (with any query), never part of one.
    if (name && md.startsWith(name, end) && !/^[^\s()<>"'\[\]]/.test(md.slice(end + name.length, end + name.length + 1))) end += name.length;
    else end += /^\/[^\s()<>"'\[\]]*/.exec(md.slice(end))?.[0].length ?? 0;
    out += md.slice(last, start) + url;
    last = end;
  }
  return last ? out + md.slice(last) : md;
}

export function toTwistContent(ctx: LinkContext, md: string, audience?: string): string {
  if (!md) return md;
  if (audience) md = filesToTwist(ctx, md, audience);
  const absolute = new RegExp(escapeRe(ctx.publicUrl) + PATH, 'g');
  const relative = new RegExp('\\]\\(' + PATH + '\\)', 'g');
  const mentioned = replaceMentions(md, OUR_MENTIONS, (name, target) => {
    const kind: MapKind = target.startsWith('mention://user/') ? 'user' : 'group';
    const t = twistIdOf(ctx.db, ctx.workspaceId, kind, Number(/\d+/.exec(target)![0]));
    if (t === undefined) return name;
    return '[' + name + '](' + (kind === 'user' ? 'twist-mention://' : 'twist-group-mention://') + t + ')';
  });
  return mentioned
    .replace(absolute, (...a: any[]) => twistUrl(ctx, a.slice(0, 7)) ?? a[0])
    .replace(relative, (...a: any[]) => '](' + (twistUrl(ctx, a.slice(0, 7)) ?? ctx.publicUrl + a[0].slice(2, -1)) + ')');
}

export function rewriteContext(ctx: LinkContext): RewriteContext {
  return {
    lookup: (kind: Kind, sourceId: number) =>
      kind === 'workspace' ? (sourceId === ctx.twistWorkspaceId ? ctx.workspaceId : undefined) : localIdOf(ctx.db, ctx.workspaceId, kind, sourceId),
    threadChannels: new Map(),
    localChannelOf: (localThreadId) =>
      one<{ c: number }>(ctx.db, 'SELECT channel_id AS c FROM threads WHERE id = ? AND workspace_id = ?', localThreadId, ctx.workspaceId)?.c,
    sourceWorkspaceId: ctx.twistWorkspaceId,
    workspaceId: ctx.workspaceId,
    publicUrl: ctx.publicUrl,
  };
}

// A sync cycle's link context lives for the cycle, so the names are read once per cycle.
const names = new WeakMap<LinkContext, Set<string>>();

export function fromTwistContent(ctx: LinkContext, md: string): string {
  const out = rewriteContent(md ?? '', rewriteContext(ctx));
  if (!out.includes(' via ')) return out;
  let known = names.get(ctx);
  if (!known) names.set(ctx, (known = labelNames(ctx.db, ctx.workspaceId)));
  return stripQuoteLabels(out, known);
}

export function fallbackPrefix(template: string, name: string): string {
  return template.replaceAll('{name}', name).replaceAll('{app}', BRAND.name).trim();
}

const BLOCK_START = /^(?:>|[-*+]\s|\d{1,9}[.)]\s|#{1,6}\s|```|~~~|\|)/;

export function withPrefix(prefix: string | null, content: string): string {
  if (!prefix) return content;
  if (!content) return prefix;
  return BLOCK_START.test(content) ? prefix + '\n\n' + content : prefix + ' ' + content;
}

export function stripPrefix(prefix: string | null, content: string): string {
  if (!prefix) return content;
  for (const p of [prefix, prefix.replaceAll(BRAND.name, LEGACY_PRODUCT_NAME)]) {
    if (content.startsWith(p)) return content.slice(p.length).replace(/^(?:\r?\n)+|^ /, '');
  }
  return content;
}
