import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { sampleDump } from '../importers/twist/testdump.ts';
import { fakeTwist, noDownloads } from '../importers/twist/testtwist.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { importRuntime } from './import.ts';

const real = { ...importRuntime };
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => {
  Object.assign(importRuntime, real);
  t.cleanup();
});

test('an import job that kept what Twist no longer lists ends done, with the counts', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const run = async (d: ReturnType<typeof sampleDump>) => {
    importRuntime.exportWorkspace = (opts) => real.exportWorkspace({ ...opts, fetch: fakeTwist(d, { me: 501 }).fetch, baseDelayMs: 1, downloadOptions: noDownloads });
    const { id } = (await admin.post('/workspaces/' + ws.id + '/import/twist', { token: 'tok' })).json.job;
    for (let i = 0; i < 1000; i++) {
      const { job } = (await admin.get('/import-jobs/' + id)).json;
      if (['done', 'failed', 'incomplete'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('import job did not finish');
  };
  const first = await run(sampleDump());
  assert.deepEqual([first.status, first.progress.notListed], ['done', { threads: 0, conversations: 0 }]);
  const again = await run({ ...sampleDump(), conversations: [] });
  assert.deepEqual([again.status, again.error, again.progress.notListed], ['done', null, { threads: 0, conversations: 1 }]);
});
