import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext } from '../api/registry.ts';
import { channelFenced, hasScope, isScoped } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import { conflict, HttpError, notFound } from '../errors.ts';
import { requireRole, workspaceRole } from '../permissions.ts';
import { exportWork } from '../services/export-job.ts';
import { ACTIVE, getJob, insertJob, jobJson, pruneResults, requestCancel, runJob, type JobKind, type JobRow } from '../services/jobs.ts';

// The job resource (API-SPEC 3.8): status, progress, cancel and the result download, plus the
// export that runs as one.

const KIND_SCOPE: Record<JobKind, string> = { export: 'export:admin', 'import.twist': 'members:admin', 'import.twist_conversations': 'messages:write' };

const params = z.object({ id: z.coerce.number().int().positive() });

const jobSchema = z.object({
  object: z.literal('job'),
  id: z.number().int(),
  kind: z.enum(['export', 'import.twist', 'import.twist_conversations']),
  workspaceId: z.number().int().nullable(),
  status: z.enum(['queued', 'running', 'done', 'incomplete', 'failed', 'cancelled']),
  progress: z.record(z.string(), z.unknown()),
  error: z.string().nullable(),
  result: z.object({ url: z.string(), filename: z.string().nullable(), size: z.number().int().nullable(), expiresAt: z.number().int().nullable() }).nullable(),
  createdBy: z.number().int().nullable(),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  cancelRequestedAt: z.number().int().nullable(),
}).meta({ id: 'Job' });

type Ctx = Pick<HandlerContext<any, any, any>, 'deps' | 'user' | 'credential' | 'authorize'>;

// The creator, or an admin of the job's workspace; anyone else gets 404. A scoped credential also
// needs the scope the job's kind was started under.
function loadJob(ctx: Ctx, id: number): JobRow {
  const { db } = ctx.deps;
  const user = ctx.user!;
  // A job spans the whole workspace (an export holds every channel), so a credential fenced into
  // some channels reaches none.
  if (ctx.credential && channelFenced(ctx.credential)) throw new HttpError(403, 'forbidden', 'A channel-limited credential cannot reach jobs');
  const job = getJob(db, id);
  const mine = job?.created_by === user.id;
  if (!job || job.workspace_id == null) throw notFound('Job not found');
  const role = workspaceRole(db, job.workspace_id, user.id);
  if (!role || (!mine && role !== 'ADMIN')) throw notFound('Job not found');
  const cred = ctx.credential;
  if (cred && isScoped(cred) && !hasScope(cred, KIND_SCOPE[job.kind])) {
    throw problem('insufficient-scope', { headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${KIND_SCOPE[job.kind]}"` } });
  }
  ctx.authorize({ type: 'job', id: job.id, workspaceId: job.workspace_id });
  return job;
}

const accepted = (job: JobRow) => ({ status: 202, headers: { location: `/api/v1/jobs/${job.id}` }, body: jobJson(job) });

export default [
  defineRoute({
    operationId: 'createExportJob',
    method: 'POST',
    path: '/workspaces/:ws/exports',
    summary: 'Export the workspace as a zip, as a background job',
    tags: ['jobs'],
    scopes: ['export:admin'],
    cost: 10,
    params: z.object({ ws: z.coerce.number().int().positive() }),
    responses: { 202: jobSchema },
    problems: ['insufficient-scope', 'forbidden', 'not-found', 'conflict'],
    stability: 'beta',
    handler: (ctx) => {
      const { db, config } = ctx.deps;
      const user = ctx.user!;
      const wsId = ctx.input.params.ws;
      requireRole(db, wsId, user.id, 'ADMIN');
      // The export holds every channel, so a credential fenced into some of them can't take it.
      if (channelFenced(ctx.credential!)) throw new HttpError(403, 'forbidden', 'A channel-limited credential cannot export the workspace');
      const id = ctx.mutate({ type: 'workspace', id: wsId, workspaceId: wsId }, () => {
        if (one(db, `SELECT 1 FROM jobs WHERE workspace_id = ? AND kind = 'export' AND ${ACTIVE}`, wsId)) {
          throw conflict('An export is already running for this workspace', 'export_running');
        }
        return insertJob(db, { kind: 'export', workspaceId: wsId, userId: user.id });
      });
      void pruneResults(ctx.deps);
      void runJob(ctx.deps, id, (ctl) => exportWork(db, { jobId: id, workspaceId: wsId, viewerId: user.id, dataDir: config.dataDir }, ctl));
      return accepted(getJob(db, id)!);
    },
  }),
  defineRoute({
    operationId: 'getJob',
    method: 'GET',
    path: '/jobs/:id',
    summary: "Read a job's status and progress",
    tags: ['jobs'],
    params,
    responses: { 200: jobSchema },
    problems: ['insufficient-scope', 'not-found'],
    stability: 'beta',
    handler: (ctx) => ({ body: jobJson(loadJob(ctx, ctx.input.params.id)) }),
  }),
  defineRoute({
    operationId: 'cancelJob',
    method: 'POST',
    path: '/jobs/:id/cancel',
    summary: 'Ask a job to stop',
    tags: ['jobs'],
    params,
    responses: { 202: jobSchema },
    problems: ['insufficient-scope', 'not-found', 'conflict'],
    stability: 'beta',
    handler: (ctx) => {
      const { db } = ctx.deps;
      const job = loadJob(ctx, ctx.input.params.id);
      ctx.mutate({ type: 'job', id: job.id, workspaceId: job.workspace_id }, () => {
        const current = getJob(db, job.id)!;
        if (current.status !== 'queued' && current.status !== 'running') throw conflict('This job has already finished', 'job_finished');
        requestCancel(ctx.deps, job.id);
      });
      return accepted(getJob(db, job.id)!);
    },
  }),
  defineRoute({
    operationId: 'getJobResult',
    method: 'GET',
    path: '/jobs/:id/result',
    summary: "Download a finished job's result",
    tags: ['jobs'],
    scopes: ['export:admin'],
    params,
    problems: ['insufficient-scope', 'forbidden', 'not-found', 'conflict'],
    stability: 'beta',
    handler: (ctx) => {
      const { db, config } = ctx.deps;
      const job = loadJob(ctx, ctx.input.params.id);
      // The zip is the creator's own view of the workspace, and only while they're still its admin.
      if (job.created_by !== ctx.user!.id) throw notFound('Job not found');
      requireRole(db, job.workspace_id!, ctx.user!.id, 'ADMIN');
      if (channelFenced(ctx.credential!)) throw new HttpError(403, 'forbidden', 'A channel-limited credential cannot export the workspace');
      if (job.status !== 'done') throw conflict("This job hasn't finished", 'job_not_finished');
      const abs = job.result_path ? path.join(config.dataDir, job.result_path) : null;
      if (!abs || !existsSync(abs)) throw notFound('This result has expired');
      return new Response(ReadableStream.from(createReadStream(abs)) as ReadableStream<Uint8Array>, {
        headers: {
          'content-type': 'application/zip',
          ...(job.result_size != null ? { 'content-length': String(job.result_size) } : {}),
          'content-disposition': `attachment; filename="${job.result_name}"`,
          'cache-control': 'no-store',
        },
      });
    },
  }),
];
