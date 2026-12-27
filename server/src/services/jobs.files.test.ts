import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { now, run, tx } from '../db/db.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { exportWork } from './export-job.ts';
import { insertJob, startResultPrune, sweepJobFiles } from './jobs.ts';

// Export zips don't outlive their job: expired ones go on a timer, files no job names go at boot,
// and a cancelled export leaves nothing behind.

const put = (dir: string, name: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), 'zip');
  return path.join(dir, name);
};

test('an expired result goes on the prune timer, without a new export or a restart', async () => {
  const t = makeTestApp();
  try {
    const { user, workspace } = await setupAdmin(t as any);
    const id = tx(t.db, () => insertJob(t.db, { kind: 'export', workspaceId: workspace.id, userId: user.id }));
    const file = put(path.join(t.config.dataDir, 'jobs'), `export-${id}.zip`);
    run(t.db, "UPDATE jobs SET status = 'done', result_path = ?, expires_at = ? WHERE id = ?", path.join('jobs', `export-${id}.zip`), now() - 1, id);
    const stop = startResultPrune(t.deps, 20);
    try {
      for (let i = 0; i < 50 && existsSync(file); i++) await new Promise((r) => setTimeout(r, 10));
    } finally {
      stop();
    }
    assert.ok(!existsSync(file), 'the expired zip is gone');
  } finally {
    t.cleanup();
  }
});

test('at boot, files in the jobs folder that no job names are removed and named ones stay', async () => {
  const t = makeTestApp();
  try {
    const { user, workspace } = await setupAdmin(t as any);
    const dir = path.join(t.config.dataDir, 'jobs');
    const id = tx(t.db, () => insertJob(t.db, { kind: 'export', workspaceId: workspace.id, userId: user.id }));
    const kept = put(dir, `export-${id}.zip`);
    run(t.db, "UPDATE jobs SET status = 'done', result_path = ?, expires_at = ? WHERE id = ?", path.join('jobs', `export-${id}.zip`), now() + 3600, id);
    const orphan = put(dir, 'export-999.zip');
    const partial = put(dir, `export-${id + 1}.zip.part`);
    assert.equal(await sweepJobFiles(t.deps), 2);
    assert.ok(existsSync(kept), 'a live result stays');
    assert.ok(!existsSync(orphan) && !existsSync(partial), 'orphans and partial files go');
  } finally {
    t.cleanup();
  }
});

test('a cancelled export leaves no zip behind, even one already in place', async () => {
  const t = makeTestApp();
  try {
    const { user, workspace } = await setupAdmin(t as any);
    const out = put(path.join(t.config.dataDir, 'jobs'), 'export-77.zip');
    const controller = new AbortController();
    controller.abort();
    const ctl = { signal: controller.signal, progress() {}, checkpoint() {} };
    await assert.rejects(exportWork(t.db, { workspaceId: workspace.id, viewerId: user.id, dataDir: t.config.dataDir, jobId: 77 }, ctl));
    assert.ok(!existsSync(out), 'the zip is removed');
    assert.ok(!existsSync(out + '.part'));
  } finally {
    t.cleanup();
  }
});
