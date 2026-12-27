import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { BRAND } from '../brand.ts';
import type { DB } from '../db/db.ts';
import { snapshotWorkspace } from './export.ts';
import type { JobControl, JobOutcome } from './jobs.ts';
import { zipStream } from './zip.ts';

export type ExportInput = { workspaceId: number; viewerId: number; dataDir: string; outFile: string; dbFile?: string };
export type ExportMessage = { type: 'counts'; counts: Record<string, number> } | { type: 'bytes'; bytes: number } | { type: 'done'; size: number };

// Writes the zip to a temporary name, renamed into place only once it's whole.
export async function writeExportZip(db: DB, input: ExportInput, report: (m: ExportMessage) => void, signal?: AbortSignal): Promise<number> {
  const { manifest, entries } = snapshotWorkspace(db, input.workspaceId, input.dataDir, { viewerId: input.viewerId });
  report({ type: 'counts', counts: manifest.counts });
  const tmp = input.outFile + '.part';
  let bytes = 0;
  let told = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      if (bytes - told >= 1024 * 1024) {
        told = bytes;
        report({ type: 'bytes', bytes });
      }
      done(null, chunk);
    },
  });
  try {
    await pipeline(Readable.from(zipStream(entries)), count, createWriteStream(tmp), { signal });
    await rename(tmp, input.outFile);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return (await stat(input.outFile)).size;
}

// The export runs in a worker_threads worker on its own read connection (API-SPEC 3.16), so a
// large workspace never stalls requests. An in-memory database (the tests) can't be shared with
// another thread, so it's exported here, on the loop.
export async function exportWork(db: DB, input: Omit<ExportInput, 'outFile' | 'dbFile'> & { jobId: number }, ctl: JobControl): Promise<JobOutcome> {
  const dir = path.join(input.dataDir, 'jobs');
  await mkdir(dir, { recursive: true });
  const rel = path.join('jobs', `export-${input.jobId}.zip`);
  const outFile = path.join(input.dataDir, rel);
  const date = new Date().toISOString().slice(0, 10);
  const name = `${BRAND.slug}-workspace-${input.workspaceId}-${date}.zip`;
  let counts: Record<string, number> = {};
  const report = (m: ExportMessage) => {
    if (m.type === 'counts') {
      counts = m.counts;
      ctl.progress({ phase: 'zip', counts, bytes: 0 }, true);
    } else if (m.type === 'bytes') {
      ctl.progress({ phase: 'zip', counts, bytes: m.bytes });
    }
  };
  ctl.progress({ phase: 'snapshot' }, true);
  const dbFile = db.location() ?? undefined;
  let size: number;
  try {
    size = dbFile
      ? await inWorker({ ...input, outFile, dbFile }, report, ctl.signal)
      : await writeExportZip(db, { ...input, outFile }, report, ctl.signal);
  } catch (err) {
    // A cancel can land after the worker renamed the zip into place; nothing names it then.
    await rm(outFile, { force: true });
    throw err;
  }
  return { status: 'done', progress: { phase: 'done', counts, bytes: size }, result: { path: rel, name, size } };
}

export let exportWorkerUsed = 0;

function inWorker(input: ExportInput, report: (m: ExportMessage) => void, signal: AbortSignal): Promise<number> {
  exportWorkerUsed++;
  const worker = new Worker(new URL('./export-worker.ts', import.meta.url), { workerData: input });
  return new Promise<number>((resolve, reject) => {
    const abort = () => void worker.terminate().then(() => rm(input.outFile + '.part', { force: true })).finally(() => reject(signal.reason));
    signal.addEventListener('abort', abort, { once: true });
    worker.on('message', (m: ExportMessage) => {
      if (m.type === 'done') resolve(m.size);
      else report(m);
    });
    worker.on('error', reject);
    worker.on('exit', (code) => {
      signal.removeEventListener('abort', abort);
      if (code !== 0) reject(new Error(`The export worker stopped with code ${code}`));
    });
  });
}
