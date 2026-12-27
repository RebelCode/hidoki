import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { registerSweep, runSweeps, startScheduler, sweepNames, unregisterSweep } from './scheduler.ts';
import './scheduled-posts.ts';

test('scheduled posts register their sweep', () => {
  assert.ok(sweepNames().includes('scheduled-posts'));
});

test('runSweeps runs every sweep with the clock and keeps going past one that throws', async () => {
  const t = makeTestApp();
  const seen: string[] = [];
  try {
    registerSweep('test-a', (_deps, at) => void seen.push(`a@${at}`));
    registerSweep('test-boom', () => {
      throw new Error('boom');
    });
    registerSweep('test-b', { run: async (_deps, at) => void seen.push(`b@${at}`) });
    const errors = console.error;
    console.error = () => {};
    let failed: string[];
    try {
      failed = await runSweeps(t.deps, 1000);
    } finally {
      console.error = errors;
    }
    assert.deepEqual(failed, ['test-boom']);
    assert.deepEqual(seen, ['a@1000', 'b@1000']);
  } finally {
    for (const n of ['test-a', 'test-boom', 'test-b']) unregisterSweep(n);
    t.cleanup();
  }
});

test('startScheduler runs start hooks once, ticks at startup, never overlaps, and stops', async () => {
  const t = makeTestApp();
  let starts = 0;
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  try {
    registerSweep('test-slow', {
      start: () => void starts++,
      run: async () => {
        runs++;
        await gate;
      },
    });
    const s = startScheduler(t.deps, { everyMs: 5 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(starts, 1);
    assert.equal(runs, 1, 'a tick still running holds back the next');
    release();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(runs > 1, 'ticks go on once it finishes');
    s.stop();
    const after = runs;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(runs, after, 'stopped');
  } finally {
    unregisterSweep('test-slow');
    t.cleanup();
  }
});
