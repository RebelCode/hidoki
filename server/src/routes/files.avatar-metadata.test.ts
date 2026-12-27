import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import sharp from 'sharp';
import { all } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const GPS = { IFD0: { Make: 'SECRETCAM' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '38/1 41/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '9/1 25/1 0/1' } };
const canvas = (width: number, height: number, channels: 3 | 4 = 3) =>
  sharp({ create: { width, height, channels, background: channels === 4 ? { r: 200, g: 40, b: 40, alpha: 0.5 } : '#c33' } });

type Client = Awaited<ReturnType<typeof world>>['bob'];
const put = (client: Client, img: Buffer, type: string) => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(img)], { type }), 'me');
  return client.req('PUT', '/me/avatar', form);
};

async function stored(client: Client, img: Buffer, type: string) {
  const res = await put(client, img, type);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const got = await client.req('GET', (res.json.user.avatarUrl as string).split('?')[0]!);
  assert.equal(got.status, 200);
  assert.equal(got.res.headers.get('content-type'), type);
  return Buffer.from(await got.res.arrayBuffer());
}

for (const [type, make] of [
  ['image/jpeg', () => canvas(300, 200).withExif(GPS).jpeg().toBuffer()],
  ['image/png', () => canvas(300, 200, 4).withExif(GPS).png().toBuffer()],
  ['image/webp', () => canvas(300, 200, 4).withExif(GPS).webp().toBuffer()],
] as const) {
  test(`a ${type} avatar is stored without its location or camera`, async () => {
    const w = await world(t);
    const img = await make();
    assert.ok((await sharp(img).metadata()).exif && img.includes('SECRETCAM'), 'control: the upload carries them');
    const out = await stored(w.bob, img, type);
    const meta = await sharp(out).metadata();
    assert.deepEqual([!!meta.exif, !!meta.xmp, !!meta.iptc, out.includes('SECRETCAM')], [false, false, false, false]);
    assert.deepEqual([meta.width, meta.height], [300, 200]);
    assert.equal(meta.hasAlpha, type !== 'image/jpeg', 'transparency is kept');
  });
}

test('a photo taken sideways is turned upright, since the tag that said so is gone', async () => {
  const w = await world(t);
  const img = await canvas(300, 200).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  assert.equal((await sharp(img).metadata()).orientation, 6, 'control: the upload is sideways');
  const meta = await sharp(await stored(w.bob, img, 'image/jpeg')).metadata();
  assert.deepEqual([meta.width, meta.height, meta.orientation], [200, 300, undefined]);
});

test('an animated GIF keeps its frames and timing, and loses its comment', async () => {
  const w = await world(t);
  const frames = Buffer.concat([Buffer.alloc(300 * 300 * 3, 40), Buffer.alloc(300 * 300 * 3, 200)]);
  const gif = await sharp(frames, { raw: { width: 300, height: 600, channels: 3, pageHeight: 300 } }).gif({ loop: 3, delay: [100, 250] }).toBuffer();
  const at = 13 + (gif[10]! & 0x80 ? 3 * 2 ** ((gif[10]! & 7) + 1) : 0);
  const note = Buffer.from('SECRETCAM');
  const img = Buffer.concat([gif.subarray(0, at), Buffer.from([0x21, 0xfe, note.length]), note, Buffer.from([0]), gif.subarray(at)]);
  const before = await sharp(img, { animated: true }).metadata();
  assert.deepEqual([before.pages, before.loop, before.delay], [2, 3, [100, 250]], 'control: the fixture is animated');
  const out = await stored(w.bob, img, 'image/gif');
  const meta = await sharp(out, { animated: true }).metadata();
  assert.deepEqual([meta.pages, meta.loop, meta.delay, meta.pageHeight], [2, 3, [100, 250], 300]);
  assert.equal(out.includes('SECRETCAM'), false);
});

test('a large photo is stored at 1024px on its long side', async () => {
  const w = await world(t);
  const meta = await sharp(await stored(w.bob, await canvas(4000, 3000).jpeg().toBuffer(), 'image/jpeg')).metadata();
  assert.deepEqual([meta.width, meta.height], [1024, 768]);
});

test('an image that cannot be read is refused, and the photo before it stays', async () => {
  const w = await world(t);
  await stored(w.bob, await canvas(300, 200).png().toBuffer(), 'image/png');
  const files = () => all(t.db, 'SELECT id FROM files');
  const before = files();
  assert.equal(before.length, 1, 'control: one photo is stored');
  const bad = Buffer.alloc(40);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bad, 0);
  bad.writeUInt32BE(13, 8);
  bad.write('IHDR', 12, 'ascii');
  bad.writeUInt32BE(640, 16);
  bad.writeUInt32BE(640, 20);
  const res = await put(w.bob, bad, 'image/png');
  assert.equal(res.status, 400);
  assert.equal(res.json.error?.code ?? res.json.code, 'not_an_image', JSON.stringify(res.json));
  assert.deepEqual(files(), before);
});
