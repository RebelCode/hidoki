import { z } from 'zod';
import { legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { channelFenced } from '../auth/credentials.ts';
import { hasCsrfHeader } from '../auth/middleware.ts';
import { BRAND } from '../brand.ts';
import { HttpError } from '../errors.ts';
import { requireRole } from '../permissions.ts';
import { RateLimiter } from '../ratelimit.ts';
import { snapshotWorkspace } from '../services/export.ts';
import { zipStream } from '../services/zip.ts';

// An export snapshots the workspace on the event loop, so a Markdown image pointing here mustn't
// start one from an admin's browser, and a workspace gets two a minute, per server.
const limiters = new WeakMap<object, RateLimiter>();
const limiterFor = (db: object) => {
  let l = limiters.get(db);
  if (!l) limiters.set(db, (l = new RateLimiter(2, 60_000)));
  return l;
};

export const exportOperations: RouteEntry[] = legacyForPlainSessions([defineRoute({
  operationId: 'exportWorkspace',
  method: 'GET',
  path: '/workspaces/:ws/export',
  summary: 'Download the whole workspace as a zip',
  tags: ['workspaces'],
  scopes: ['export:admin'],
  cost: 50,
  params: z.object({ ws: z.coerce.number().int().positive() }),
  handler: (ctx) => {
    const { c, deps } = ctx;
    const auth = ctx.auth!;
    if (auth.cookie && !hasCsrfHeader(c)) throw new HttpError(403, 'csrf', 'Missing X-Requested-With header');
    const wsId = ctx.input.params.ws;
    requireRole(deps.db, wsId, auth.user.id, 'ADMIN');
    ctx.authorize({ type: 'workspace', id: wsId, workspaceId: wsId });
    // The export holds every channel, so a credential fenced into some of them can't take it.
    if (channelFenced(auth.credential)) throw new HttpError(403, 'forbidden', 'A channel-limited credential cannot export the workspace');
    if (!limiterFor(deps.db).hit('export', String(wsId))) {
      c.header('retry-after', '60');
      throw new HttpError(429, 'rate_limited', 'This workspace was exported a moment ago; try again in a minute');
    }
    const { entries } = snapshotWorkspace(deps.db, wsId, deps.config.dataDir, { viewerId: auth.user.id });
    const date = new Date().toISOString().slice(0, 10);
    return new Response(ReadableStream.from(zipStream(entries)), {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${BRAND.slug}-workspace-${wsId}-${date}.zip"`,
        'cache-control': 'no-store',
      },
    });
  },
})]);
