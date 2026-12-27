import { z } from 'zod';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext } from '../api/registry.ts';
import { requireRole } from '../permissions.ts';
import { decodeCursor, encodeCursor, eventLogFor, REPLAY_PAGE, Viewer } from '../services/event-log.ts';

// The agent feed (API-SPEC 3.10): polling and SSE over the persisted event log, authorized per
// credential on every event.

const MAX_SCAN = 5 * REPLAY_PAGE;
const TYPE = /^[a-z_]+(\.([a-z_]+|\*))?$/;

const csv = (s: string | undefined) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : null);

const params = z.object({ ws: z.coerce.number().int().positive() });
const cursor = z.string().max(64).refine((s) => decodeCursor(s) !== null, 'Not a cursor from this feed').optional();
const types = z.string().max(2000).optional().transform(csv).pipe(z.array(z.string().regex(TYPE, 'Not an event type')).max(50).nullable());
const channelIds = z.string().max(2000).optional().transform((s) => csv(s)?.map(Number) ?? null)
  .pipe(z.array(z.number().int().positive()).max(200).nullable());

// wait holds the request open (long-poll) until an event the caller can see arrives, up to 30 s.
const pollQuery = z.object({ after: cursor, types, channelIds, limit: z.coerce.number().int().min(1).max(200).default(50),
  wait: z.coerce.number().int().min(0).max(30).default(0) });
const streamQuery = z.object({ after: cursor, types, channelIds });

const eventSchema = z.object({
  id: z.string(),
  type: z.string(),
  createdAt: z.number().int(),
  workspaceId: z.number().int().nullable(),
  cursor: z.string(),
  actor: z.object({ userId: z.number().int(), runId: z.number().int().nullable(), via: z.string().nullable() }).nullable(),
  data: z.record(z.string(), z.unknown()),
});
const resyncSchema = z.object({ type: z.literal('resync'), cursor: z.string() });

type Filters = { types: string[] | null; channelIds: number[] | null };

// The caller's view of one workspace: the credential's binding first, then membership (404 either way).
function viewer(ctx: Pick<HandlerContext<undefined, undefined, undefined>, 'deps' | 'user' | 'credential' | 'authorize'>, workspaceId: number, q: Filters) {
  ctx.authorize({ workspaceId });
  requireRole(ctx.deps.db, workspaceId, ctx.user!.id);
  return new Viewer(ctx.deps.db, { userId: ctx.user!.id, credential: ctx.credential!, workspaceId, types: q.types, channelIds: q.channelIds });
}

export default [
  defineRoute({
    operationId: 'listEvents',
    method: 'GET',
    path: '/workspaces/:ws/events',
    summary: 'Read the event log after a cursor',
    tags: ['events'],
    scopes: ['events:read'],
    params,
    query: pollQuery,
    responses: { 200: z.object({ object: z.literal('list'), data: z.array(z.union([eventSchema, resyncSchema])), nextCursor: z.string() }) },
    problems: ['validation', 'insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: async (ctx) => {
      const ws = ctx.input.params.ws;
      const v = viewer(ctx, ws, ctx.input.query);
      const log = eventLogFor(ctx.deps.db);
      let head = log.highWater();
      const after = ctx.input.query.after ? decodeCursor(ctx.input.query.after)! : head;
      if (after < log.prunedThrough() || after > head) {
        const current = encodeCursor(head);
        return { body: { object: 'list', data: [{ type: 'resync', cursor: current }], nextCursor: current } };
      }
      const limit = ctx.input.query.limit;
      const data: ReturnType<typeof log.envelope>[] = [];
      let seq = after;
      const scan = () => {
        for (let scanned = 0; scanned < MAX_SCAN && data.length < limit;) {
          const rows = log.page(seq, head, ws, REPLAY_PAGE);
          for (const row of rows) {
            seq = row.seq;
            if (v.allows(row)) data.push(log.envelope(row, v.spec));
            if (data.length >= limit) break;
          }
          scanned += rows.length;
          if (rows.length < REPLAY_PAGE && data.length < limit) {
            seq = head;
            break;
          }
        }
      };
      scan();
      // Long-poll: nothing visible yet, so wait for the next rows in this workspace and rescan from
      // where the scan stopped. Rows the caller can't see advance the cursor and keep it waiting.
      const deadline = Date.now() + ctx.input.query.wait * 1000;
      const signal = ctx.c.req.raw.signal;
      while (!data.length && seq === head && Date.now() < deadline && !signal?.aborted) {
        if (!(await log.waitForRows(ws, deadline - Date.now(), signal))) break;
        if (!log.stillValid(ctx.credential!)) break;
        v.reset();
        head = log.highWater();
        scan();
      }
      return { body: { object: 'list', data, nextCursor: encodeCursor(seq) } };
    },
  }),
  defineRoute({
    operationId: 'streamEvents',
    method: 'GET',
    path: '/workspaces/:ws/events/stream',
    summary: 'Stream the event log over SSE, resuming from Last-Event-ID',
    tags: ['events'],
    scopes: ['events:read'],
    params,
    query: streamQuery,
    problems: ['validation', 'insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: (ctx) => {
      const ws = ctx.input.params.ws;
      const v = viewer(ctx, ws, ctx.input.query);
      const header = ctx.c.req.header('last-event-id')?.trim();
      const raw = header || ctx.input.query.after;
      const after = raw ? decodeCursor(raw) : null;
      if (raw && after === null) {
        throw problem('validation', { detail: '1 field failed validation', errors: [{ pointer: '', detail: 'Last-Event-ID is not a cursor from this feed', code: 'invalid_cursor' }] });
      }
      const stream = ctx.deps.hub.openStream({ ...v.spec, workspaceId: ws, after });
      ctx.c.req.raw.signal?.addEventListener('abort', () => stream.close(), { once: true });
      return ctx.c.body(stream.readable, 200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    },
  }),
];
