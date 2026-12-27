import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../db/db.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { importRuntime } from './import.ts';

const real = { ...importRuntime };
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ workspaceQuotaBytes: 10_000, maxUploadBytes: 4_000 })));
afterEach(() => {
  Object.assign(importRuntime, real);
  t.cleanup();
});

test("the Twist export gets the workspace's remaining quota as its byte budget", async () => {
  const { admin, user, workspace: ws } = await setupAdmin(t);
  run(t.db, "INSERT INTO files (id, workspace_id, uploader, file_name, mime, size, sha256, created_at, path) VALUES ('f1', ?, ?, 'a', 'text/plain', 3000, 'x', 0, 'files/x')", ws.id, user.id);
  let seen: { maxFileBytes?: number; maxTotalBytes?: number } = {};
  importRuntime.exportWorkspace = (async (opts: any) => {
    seen = { maxFileBytes: opts.maxFileBytes, maxTotalBytes: opts.maxTotalBytes };
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: 'tok' });
  assert.equal(res.status, 202);
  for (let i = 0; i < 200; i++) {
    const job = (await admin.get('/import-jobs/' + res.json.job.id)).json.job;
    if (['done', 'failed', 'incomplete'].includes(job.status)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(seen, { maxFileBytes: 4_000, maxTotalBytes: 7_000 });
});
