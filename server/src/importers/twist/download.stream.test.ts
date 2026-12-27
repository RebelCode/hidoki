import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { downloadToFile, type RawResponse, type Transport } from './download.ts';

const publicIp = async () => ['93.184.216.34'];

test('a download streams to disk as it arrives instead of buffering the whole body', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-stream-'));
  try {
    const dest = join(dir, 'out.bin');
    let seenOnDisk = -1;
    const transport: Transport = async () => ({
      status: 200,
      headers: { 'content-type': 'application/pdf' },
      body: (async function* () {
        yield Buffer.alloc(1024, 1);
        seenOnDisk = (await stat(dest)).size;
        yield Buffer.alloc(1024, 2);
      })(),
      destroy: () => {},
    }) as RawResponse;
    const res = await downloadToFile('https://cdn.example.com/f', dest, { resolve: publicIp, transport });
    assert.equal(seenOnDisk, 1024, 'the first chunk was on disk before the second arrived');
    assert.equal(res.size, 2048);
    assert.equal(res.mime, 'application/pdf');
    assert.match(res.sha256, /^[0-9a-f]{64}$/);
    assert.equal((await readFile(dest)).length, 2048);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('downloads share one byte budget; the one that crosses it is refused and removed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dl-budget-'));
  try {
    const transport: Transport = async () => ({
      status: 200,
      headers: {},
      body: (async function* () {
        yield Buffer.alloc(6);
      })(),
      destroy: () => {},
    });
    const budget = { remaining: 10 };
    await downloadToFile('https://cdn.example.com/a', join(dir, 'a'), { resolve: publicIp, transport, budget });
    await assert.rejects(() => downloadToFile('https://cdn.example.com/b', join(dir, 'b'), { resolve: publicIp, transport, budget }), { reason: 'over-budget' });
    assert.deepEqual(await readdir(dir), ['a']);
    assert.equal(budget.remaining, 4, 'a refused download gives its bytes back');
    const declared: Transport = async () => ({ status: 200, headers: { 'content-length': '5' }, body: (async function* () {})(), destroy: () => {} });
    await assert.rejects(() => downloadToFile('https://cdn.example.com/c', join(dir, 'c'), { resolve: publicIp, transport: declared, budget }), { reason: 'over-budget' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
