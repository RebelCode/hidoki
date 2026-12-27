import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { all, jsonParse, now, one, run, type DB } from '../db/db.ts';
import type { Deps } from '../http.ts';
import { eventLogFor } from './event-log.ts';

// Work slower than a request (API-SPEC 3.8): a row per job, run off the request after its creating
// write commits, with progress, cancel and a downloadable result. job.updated goes to the creator.

export type JobKind = 'export' | 'import.twist' | 'import.twist_conversations';
export type JobStatus = 'queued' | 'running' | 'done' | 'incomplete' | 'failed' | 'cancelled';

export type JobRow = {
  id: number;
  workspace_id: number | null;
  kind: JobKind;
  status: JobStatus;
  progress: string;
  error: string | null;
  result_path: string | null;
  result_name: string | null;
  result_size: number | null;
  expires_at: number | null;
  created_by: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  cancel_requested_at: number | null;
};

export const ACTIVE = "status IN ('queued', 'running')";
export const RESULT_TTL_S = 7 * 86400;
const PROGRESS_SAVE_MS = 500;
const PROGRESS_EVENT_MS = 2000;

export class JobCancelled extends Error {
  constructor() {
    super('Cancelled');
  }
}

export type JobResult = { path: string; name: string; size: number };
export type JobOutcome = { status: 'done' | 'incomplete'; progress: object; error?: string | null; result?: JobResult };
export type JobControl = {
  signal: AbortSignal;
  progress(p: object, force?: boolean): void;
  // Throws JobCancelled once a cancel was asked for; work calls it at points where stopping is safe.
  checkpoint(): void;
};

export const getJob = (db: DB, id: number) => one<JobRow>(db, 'SELECT * FROM jobs WHERE id = ?', id);

export function jobJson(j: JobRow) {
  const result = j.status === 'done' && j.result_path
    ? { url: `/api/v1/jobs/${j.id}/result`, filename: j.result_name, size: j.result_size, expiresAt: j.expires_at }
    : null;
  return {
    object: 'job' as const,
    id: j.id,
    kind: j.kind,
    workspaceId: j.workspace_id,
    status: j.status,
    progress: jsonParse<Record<string, unknown>>(j.progress, {}),
    error: j.error,
    result,
    createdBy: j.created_by,
    createdAt: j.created_at,
    startedAt: j.started_at,
    finishedAt: j.finished_at,
    cancelRequestedAt: j.cancel_requested_at,
  };
}

// Inside the creating write's transaction.
export function insertJob(db: DB, input: { kind: JobKind; workspaceId: number | null; userId: number; progress?: object }): number {
  const res = run(db, 'INSERT INTO jobs (workspace_id, kind, status, progress, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    input.workspaceId, input.kind, 'queued', JSON.stringify(input.progress ?? {}), input.userId, now());
  return Number(res.lastInsertRowid);
}

function emit(deps: Deps, id: number): void {
  const job = getJob(deps.db, id);
  if (job?.created_by == null) return;
  deps.events.toUsers([job.created_by], 'job.updated', job.workspace_id, jobJson(job));
}

const running = new WeakMap<DB, Map<number, AbortController>>();
const controllersFor = (db: DB) => {
  let m = running.get(db);
  if (!m) running.set(db, (m = new Map()));
  return m;
};

// Jobs a restart cut short can't resume (their input, a Twist token, was never stored), and results
// past their expiry go. The read side (the job's creator) keeps the projection.
export function installJobs(deps: Deps): void {
  const { db } = deps;
  run(db, "UPDATE jobs SET status = 'failed', error = 'Interrupted by a server restart', finished_at = ? WHERE " + ACTIVE, now());
  eventLogFor(db).addProjector('job', (row, viewer) => {
    const job = row.object_id == null ? undefined : getJob(db, row.object_id);
    return job && job.created_by === viewer.userId ? jobJson(job) : undefined;
  });
  void sweepJobFiles(deps).catch(() => {});
  startResultPrune(deps);
}

const PRUNE_EVERY_MS = 3600 * 1000;

// Expired results go hourly, not only when the next export starts or the server restarts.
export function startResultPrune(deps: Deps, everyMs = PRUNE_EVERY_MS): () => void {
  const timer = setInterval(() => {
    if (!deps.db.isOpen) return void clearInterval(timer);
    void pruneResults(deps).catch(() => {});
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

// At boot nothing is running, so a file in the jobs folder that no job names (a zip a cancel
// orphaned, a .part a restart cut short) belongs to nobody.
export async function sweepJobFiles(deps: Deps): Promise<number> {
  const dir = path.join(deps.config.dataDir, 'jobs');
  const names = await readdir(dir).catch(() => [] as string[]);
  const live = new Set(all<{ result_path: string }>(deps.db, 'SELECT result_path FROM jobs WHERE result_path IS NOT NULL').map((j) => path.basename(j.result_path)));
  let removed = 0;
  for (const name of names) {
    if (live.has(name)) continue;
    await rm(path.join(dir, name), { force: true, recursive: true });
    removed++;
  }
  await pruneResults(deps);
  return removed;
}

export async function pruneResults(deps: Deps, at = now()): Promise<number> {
  const expired = all<{ id: number; result_path: string }>(deps.db,
    'SELECT id, result_path FROM jobs WHERE result_path IS NOT NULL AND expires_at < ? LIMIT 50', at);
  for (const j of expired) {
    await rm(path.join(deps.config.dataDir, j.result_path), { force: true }).catch(() => {});
    run(deps.db, 'UPDATE jobs SET result_path = NULL, result_size = NULL WHERE id = ?', j.id);
  }
  return expired.length;
}

// Asks a job to stop. A running job stops at its next checkpoint and ends cancelled; one with no
// worker in this process ends cancelled at once. Finished jobs are left as they are.
export function requestCancel(deps: Deps, id: number): void {
  const job = getJob(deps.db, id);
  if (!job || (job.status !== 'queued' && job.status !== 'running') || job.cancel_requested_at != null) return;
  run(deps.db, 'UPDATE jobs SET cancel_requested_at = ? WHERE id = ?', now(), id);
  const controller = controllersFor(deps.db).get(id);
  if (controller) controller.abort();
  else run(deps.db, "UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?", now(), id);
  emit(deps, id);
}

// Runs a committed job. secrets are scrubbed from any error message before it's stored. Nothing
// awaits a job, so a failure to record its end (a database closed by shutdown) is only logged.
export function runJob(deps: Deps, id: number, work: (ctl: JobControl) => Promise<JobOutcome>, secrets: string[] = []): Promise<void> {
  return execute(deps, id, work, secrets).catch((err) => {
    if (deps.db.isOpen) console.error(`job ${id} failed`, err);
  });
}

async function execute(deps: Deps, id: number, work: (ctl: JobControl) => Promise<JobOutcome>, secrets: string[]): Promise<void> {
  const { db } = deps;
  const controller = new AbortController();
  controllersFor(db).set(id, controller);
  let saved = 0;
  let announced = 0;
  const ctl: JobControl = {
    signal: controller.signal,
    progress(p, force = false) {
      const t = Date.now();
      if (!force && t - saved < PROGRESS_SAVE_MS) return;
      saved = t;
      run(db, 'UPDATE jobs SET progress = ? WHERE id = ?', JSON.stringify(p), id);
      if (force || t - announced >= PROGRESS_EVENT_MS) {
        announced = t;
        emit(deps, id);
      }
    },
    checkpoint() {
      if (controller.signal.aborted) throw new JobCancelled();
    },
  };
  try {
    run(db, "UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'", now(), id);
    emit(deps, id);
    ctl.checkpoint();
    const out = await work(ctl);
    const r = out.result;
    run(db, 'UPDATE jobs SET status = ?, progress = ?, error = ?, result_path = ?, result_name = ?, result_size = ?, expires_at = ?, finished_at = ? WHERE id = ?',
      out.status, JSON.stringify(out.progress), out.error ?? null, r?.path ?? null, r?.name ?? null, r?.size ?? null,
      r ? now() + RESULT_TTL_S : null, now(), id);
  } catch (err) {
    if (controller.signal.aborted) {
      run(db, "UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ?", now(), id);
    } else {
      let message = err instanceof Error ? err.message : String(err);
      for (const secret of secrets) if (secret) message = message.split(secret).join('[redacted]');
      run(db, "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", message.slice(0, 1000), now(), id);
    }
  } finally {
    controllersFor(db).delete(id);
  }
  emit(deps, id);
}
