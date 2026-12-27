import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { all, jsonParse, one } from '../db/db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import type { Deps } from '../http.ts';
import { exportConversations, twistIdentity } from '../importers/twist/export-conversations.ts';
import { exportWorkspace } from '../importers/twist/export.ts';
import { assertTwistSyncOff, loadTwistDump } from '../importers/twist/load.ts';
import { requireRole } from '../permissions.ts';
import { RateLimiter } from '../ratelimit.ts';
import { isLegacy, legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { isScoped, type Credential } from '../auth/credentials.ts';
import { announce } from './agents.ts';
import { ACTIVE, getJob, insertJob, jobJson, runJob, type JobControl, type JobOutcome, type JobRow } from '../services/jobs.ts';

export const importRuntime = { exportWorkspace, exportConversations, twistIdentity, loadTwistDump };

type Scope = 'workspace' | 'conversations';
const KIND = { workspace: 'import.twist', conversations: 'import.twist_conversations' } as const;

// The shape /import-jobs/:id and the import routes have always answered with.
export const importJobJson = (j: JobRow) => ({
  id: j.id,
  workspaceId: j.workspace_id,
  source: 'twist',
  status: j.status,
  progress: jsonParse<object>(j.progress, {}),
  error: j.error,
  createdBy: j.created_by,
  createdAt: j.created_at,
  finishedAt: j.finished_at,
});

const ownCounts = (counts: Record<string, { source: number; applied: number; deleted: number; skipped: number }>) =>
  Object.fromEntries(['channels', 'threads', 'comments', 'conversations', 'messages'].flatMap((k) => {
    const c = counts[k]!;
    if (!c.source && k !== 'conversations' && k !== 'messages') return [];
    return [[k, { source: c.source, applied: c.applied, deleted: c.deleted, skipped: c.skipped }]];
  }));

// One load per workspace at a time: a load reads which Twist items are already here when it starts,
// so two members bringing the same channel or conversation over at once would both try to add it.
const loading = new WeakMap<object, Map<number, Promise<unknown>>>();
function inTurn<T>(db: object, workspaceId: number, load: () => Promise<T>): Promise<T> {
  const queues = loading.get(db) ?? new Map<number, Promise<unknown>>();
  loading.set(db, queues);
  const turn = (queues.get(workspaceId) ?? Promise.resolve()).then(load, load);
  queues.set(workspaceId, turn);
  void turn.catch(() => {}).then(() => {
    if (queues.get(workspaceId) === turn) queues.delete(workspaceId);
  });
  return turn;
}

const memberLimiters = new WeakMap<object, RateLimiter>();
const memberLimiterFor = (db: object) => {
  let l = memberLimiters.get(db);
  if (!l) memberLimiters.set(db, (l = new RateLimiter(5, 60 * 60 * 1000)));
  return l;
};

const memberJobRunning = (deps: Deps, userId: number) =>
  !!one(deps.db, `SELECT 1 FROM jobs WHERE created_by = ? AND kind = 'import.twist_conversations' AND ${ACTIVE}`, userId);

type TwistInput = { token: string; cookie?: string; twistWorkspaceId?: number };

// Fetches the Twist export (network, async), then loads it. Cancel takes effect while the export
// downloads and before the load starts; a load that has begun runs to the end, since it's resumable
// only as a whole import.
function importWork(deps: Deps, jobId: number, workspaceId: number, userId: number, input: TwistInput, scope: Scope) {
  const { db, config } = deps;
  return async (ctl: JobControl): Promise<JobOutcome> => {
    const dir = path.join(config.dataDir, 'imports', 'job-' + jobId);
    try {
      ctl.progress({ scope, phase: 'export' }, true);
      const onProgress = (p: { step: string; done: number; total: number }) => {
        ctl.checkpoint();
        ctl.progress({ scope, phase: 'export', step: p.step, done: p.done, total: p.total });
      };
      if (scope === 'conversations') {
        await importRuntime.exportConversations({ token: input.token, workspaceId: input.twistWorkspaceId, outDir: dir, privateChannels: true, onProgress });
      } else {
        const used = one<{ n: number }>(db, 'SELECT coalesce(sum(size), 0) AS n FROM files WHERE workspace_id = ?', workspaceId)!.n;
        await importRuntime.exportWorkspace({
          token: input.token, cookie: input.cookie, workspaceId: input.twistWorkspaceId, outDir: dir, onProgress,
          maxFileBytes: config.maxUploadBytes,
          maxTotalBytes: config.workspaceQuotaBytes === null ? undefined : Math.max(0, config.workspaceQuotaBytes - used),
        });
      }
      const result = await inTurn(db, workspaceId, () => {
        ctl.checkpoint();
        ctl.progress({ scope, phase: 'load' }, true);
        return importRuntime.loadTwistDump(db, {
          dumpDir: dir,
          dataDir: config.dataDir,
          publicUrl: config.publicUrl,
          quotaBytes: config.workspaceQuotaBytes,
          workspaceId,
          ...(scope === 'conversations' ? { memberId: userId } : {}),
          onProgress: (p) => ctl.progress({ scope, phase: 'load', ...p }),
          onReleased: ({ userId: gone, paused, hashes }) => {
            deps.hub.revokeUser(gone);
            for (const agentId of paused) announce(deps, agentId, 'agent.updated');
            for (const hash of hashes) deps.hub.revoke(hash);
          },
        });
      });
      const status = result.complete ? 'done' : 'incomplete';
      return {
        status,
        progress: { scope, phase: status, counts: scope === 'workspace' ? result.counts : ownCounts(result.counts), ...(scope === 'workspace' ? { unlinkedUsers: result.unlinkedUsers } : {}), attachments: result.attachments, incomplete: result.incomplete, notListed: result.notListed },
        error: result.complete ? null : 'The import is incomplete: ' + result.incomplete.join('; ') + (result.missing?.since
          ? ". Check whether that account can still open older posts in Twist, then run the import again."
          : '. Run the import again.'),
      };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

const started = (ctx: { version: string }, job: JobRow) => ({
  status: 202,
  headers: { location: `/api/v1/jobs/${job.id}` },
  body: isLegacy(ctx) ? { job: importJobJson(job) } : jobJson(job),
});

const twistToken = z.string().trim().min(1).max(1000);

// Imports stay with sessions and legacy tokens, as they were before the registry: a scoped
// credential (a channel-limited one included) never starts one.
function refuseScoped(credential: Credential | null): void {
  if (credential && isScoped(credential)) throw forbidden('Imports need a signed-in session');
}

// Both imports call Twist, so they run as jobs: the request answers 202 with the job, and the work
// starts once the job's row has committed.
export const importOperations: RouteEntry[] = legacyForPlainSessions([
  defineRoute({
    operationId: 'getImportJob',
    method: 'GET',
    path: '/import-jobs/:id',
    summary: "Read an import job's progress (an alias of the job resource)",
    tags: ['import'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const job = getJob(db, ctx.input.params.id);
      if (!job || !job.kind.startsWith('import.') || job.workspace_id == null) throw notFound('Import job not found');
      requireRole(db, job.workspace_id, user.id, job.created_by === user.id ? 'GUEST' : 'ADMIN');
      ctx.authorize({ type: 'import_job', id: job.id, workspaceId: job.workspace_id });
      return { body: { job: importJobJson(job) } };
    },
  }),
  defineRoute({
    operationId: 'startTwistImport',
    method: 'POST',
    path: '/workspaces/:ws/import/twist',
    summary: 'Import a Twist workspace as a background job',
    tags: ['import'],
    peopleOnly: true,
    params: z.object({ ws: z.coerce.number().int().positive() }),
    body: z.object({
      token: twistToken,
      cookie: z.string().trim().max(20_000).optional(),
      twistWorkspaceId: z.number().int().positive().optional(),
    }),
    problems: ['validation', 'forbidden', 'conflict'],
    handler: (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const wsId = ctx.input.params.ws;
      refuseScoped(ctx.credential);
      requireRole(db, wsId, user.id, 'ADMIN');
      assertTwistSyncOff(db, wsId);
      const body = ctx.input.body;
      const id = ctx.mutate({ type: 'workspace', id: wsId, workspaceId: wsId }, () => {
        if (one(db, `SELECT 1 FROM jobs WHERE workspace_id = ? AND kind = 'import.twist' AND ${ACTIVE}`, wsId)) {
          throw conflict('An import is already running for this workspace', 'import_running');
        }
        return insertJob(db, { kind: KIND.workspace, workspaceId: wsId, userId: user.id, progress: { scope: 'workspace' } });
      });
      const input = { token: body.token, cookie: body.cookie || undefined, twistWorkspaceId: body.twistWorkspaceId };
      void runJob(ctx.deps, id, importWork(ctx.deps, id, wsId, user.id, input, 'workspace'), [input.token, input.cookie ?? '']);
      return started(ctx, getJob(db, id)!);
    },
  }),
  defineRoute({
    operationId: 'startTwistConversationsImport',
    method: 'POST',
    path: '/me/import/twist-conversations',
    summary: 'Import your own Twist DMs and private channels as a background job',
    tags: ['import'],
    peopleOnly: true,
    body: z.object({
      token: twistToken,
      twistWorkspaceId: z.number().int().positive().optional(),
      workspaceId: z.number().int().positive().optional(),
    }),
    problems: ['validation', 'bad-request', 'forbidden', 'conflict', 'rate-limited'],
    handler: async (ctx) => {
      const { db } = ctx.deps;
      const user = ctx.user!;
      const body = ctx.input.body;
      refuseScoped(ctx.credential);
      if (memberJobRunning(ctx.deps, user.id)) throw conflict('Your Twist import is already running', 'import_running');
      if (!memberLimiterFor(db).hit('member-import', String(user.id))) throw new HttpError(429, 'rate_limited', 'Too many Twist imports; try again in an hour');
      let identity: { workspaceId: number; userId: number };
      try {
        identity = await importRuntime.twistIdentity({ token: body.token, workspaceId: body.twistWorkspaceId });
      } catch (err) {
        const message = err instanceof Error ? err.message.split(body.token).join('[redacted]') : 'Twist rejected the token';
        throw badRequest(message, 'twist_token_rejected');
      }
      const imported = all<{ w: number }>(db,
        "SELECT m.workspace_id AS w FROM import_id_map m JOIN workspace_users wu ON wu.workspace_id = m.workspace_id AND wu.user_id = ? AND wu.removed = 0 " +
          "WHERE m.source = 'twist' AND m.kind = 'workspace' AND m.source_id = ?", user.id, identity.workspaceId).map((r) => r.w)
        .filter((w) => body.workspaceId === undefined || w === body.workspaceId);
      if (imported.length === 0) throw conflict('An admin has to import this Twist workspace into one of your workspaces first', 'workspace_not_imported');
      if (imported.length > 1) throw badRequest('This Twist workspace was imported into several of your workspaces; pass workspaceId', 'workspace_ambiguous');
      const wsId = imported[0]!;
      requireRole(db, wsId, user.id, 'USER');
      ctx.deps.billing?.assertWritable(wsId);
      assertTwistSyncOff(db, wsId);
      const mappedUser = one<{ local_id: number }>(db,
        "SELECT local_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = 'user' AND source_id = ?", wsId, identity.userId)?.local_id;
      if (mappedUser !== user.id) throw forbidden('This Twist token belongs to a different person than your account');
      const id = ctx.mutate({ type: 'workspace', id: wsId, workspaceId: wsId }, () => {
        if (memberJobRunning(ctx.deps, user.id)) throw conflict('Your Twist import is already running', 'import_running');
        return insertJob(db, { kind: KIND.conversations, workspaceId: wsId, userId: user.id, progress: { scope: 'conversations' } });
      });
      const input = { token: body.token, twistWorkspaceId: identity.workspaceId };
      void runJob(ctx.deps, id, importWork(ctx.deps, id, wsId, user.id, input, 'conversations'), [input.token]);
      return started(ctx, getJob(db, id)!);
    },
  }),
]);
