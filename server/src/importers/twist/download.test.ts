import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DownloadBlockedError, isBlockedAddress, safeDownload, type RawResponse, type Transport } from './download.ts';

const body = (...parts: string[]) =>
  (async function* () {
    for (const p of parts) yield Buffer.from(p);
  })();

const ok = (text: string, headers: Record<string, string> = {}): RawResponse => ({
  status: 200,
  headers: { 'content-type': 'image/png', ...headers },
  body: body(text),
  destroy: () => {},
});

const redirect = (location: string): RawResponse => ({ status: 302, headers: { location }, body: body(''), destroy: () => {} });

const publicIp = async () => ['93.184.216.34'];

function script(responses: RawResponse[]) {
  const seen: Array<{ host: string; address: string; cookie?: string }> = [];
  const transport: Transport = async ({ url, address, headers }) => {
    seen.push({ host: url.hostname, address, cookie: headers.Cookie });
    return responses.shift() as RawResponse;
  };
  return { seen, transport };
}

test('blocks private, loopback, link-local, metadata and mapped addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '224.0.0.1', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '0:0:0:0:0:ffff:7f00:1', '::ffff:0:0', '0:0:0:0:0:0:0:0', 'FE80:0:0:0:0:0:0:1', 'fc00:0:0:0:0:0:0:1', '64:ff9b::7f00:1', '2002:7f00:1::1', '2002:a9fe:a9fe::', '2001:db8::1', 'fe80::1%eth0', '::127.0.0.1', '::ffff:10.0.0.1', 'not-an-ip']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '2606:4700:4700:0:0:0:0:1111', '2002:5db8:d822::1']) assert.equal(isBlockedAddress(ip), false, ip);
});

test('rejects non-https urls', async () => {
  await assert.rejects(() => safeDownload('http://files.twist.com/x', { resolve: publicIp }), { reason: 'non-https' });
});

test('rejects hosts that resolve to private addresses, including when only one record is private', async () => {
  const { transport } = script([ok('x')]);
  await assert.rejects(
    () => safeDownload('https://evil.example.com/x', { resolve: async () => ['93.184.216.34', '169.254.169.254'], transport }),
    { reason: 'private-address' },
  );
  await assert.rejects(() => safeDownload('https://[::1]/x', { transport }), { reason: 'private-address' });
  await assert.rejects(() => safeDownload('https://127.0.0.1/x', { transport }), { reason: 'private-address' });
});

test('connects to the validated address, not a fresh lookup', async () => {
  const { seen, transport } = script([ok('data')]);
  await safeDownload('https://cdn.example.com/a.png', { resolve: async () => ['93.184.216.34'], transport });
  assert.equal(seen[0].address, '93.184.216.34');
});

test('sends the cookie only to allowlisted hosts', async () => {
  const a = script([ok('x')]);
  await safeDownload('https://files.twist.com/f', { cookie: 'secret', resolve: publicIp, transport: a.transport });
  assert.equal(a.seen[0].cookie, 'secret');
  const b = script([ok('x')]);
  await safeDownload('https://attacker.example.com/f', { cookie: 'secret', resolve: publicIp, transport: b.transport });
  assert.equal(b.seen[0].cookie, undefined);
});

test('drops credentials after a cross-host hop, even when returning to an allowlisted host', async () => {
  const { seen, transport } = script([
    redirect('https://other.example.com/hop'),
    redirect('https://files.twist.com/back'),
    ok('x'),
  ]);
  await safeDownload('https://files.twist.com/f', { cookie: 'secret', resolve: publicIp, transport });
  assert.deepEqual(seen.map((s) => s.cookie), ['secret', undefined, undefined]);
});

test('re-checks every redirect hop and rejects a hop to a private address or http', async () => {
  const resolve = async (host: string) => (host === 'internal.example.com' ? ['10.0.0.5'] : ['93.184.216.34']);
  const a = script([redirect('https://internal.example.com/x'), ok('x')]);
  await assert.rejects(() => safeDownload('https://cdn.example.com/f', { resolve, transport: a.transport }), { reason: 'private-address' });
  assert.equal(a.seen.length, 1);
  const b = script([redirect('http://cdn.example.com/x'), ok('x')]);
  await assert.rejects(() => safeDownload('https://cdn.example.com/f', { resolve, transport: b.transport }), { reason: 'non-https' });
});

test('stops after 3 redirects', async () => {
  const { transport } = script([redirect('/1'), redirect('/2'), redirect('/3'), redirect('/4'), ok('x')]);
  await assert.rejects(() => safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport }), { reason: 'too-many-redirects' });
  const ok3 = script([redirect('/1'), redirect('/2'), redirect('/3'), ok('fine')]);
  const res = await safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport: ok3.transport });
  assert.equal(res.data.toString(), 'fine');
});

test('enforces the size cap from content-length and while streaming', async () => {
  const declared = script([ok('x', { 'content-length': '1000' })]);
  await assert.rejects(() => safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport: declared.transport, maxBytes: 10 }), { reason: 'too-large' });
  const streamed = script([{ ...ok(''), body: body('123456', '789012') }]);
  await assert.rejects(() => safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport: streamed.transport, maxBytes: 10 }), { reason: 'too-large' });
  const fits = script([ok('1234567890')]);
  assert.equal((await safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport: fits.transport, maxBytes: 10 })).data.length, 10);
});

test('rejects urls with embedded credentials and non-2xx statuses', async () => {
  await assert.rejects(() => safeDownload('https://user:pw@cdn.example.com/f', { resolve: publicIp }), { reason: 'userinfo-in-url' });
  const { transport } = script([{ status: 404, headers: {}, body: body(''), destroy: () => {} }]);
  await assert.rejects(() => safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport }), { reason: 'http404' });
  assert.ok(new DownloadBlockedError('x') instanceof Error);
});

test('overall deadline stops a slow drip that never trips an idle timeout', async () => {
  let destroyed = false;
  const drip: RawResponse = {
    status: 200,
    headers: {},
    body: (async function* () {
      for (;;) {
        await new Promise((r) => setTimeout(r, 15));
        yield Buffer.from('x');
      }
    })(),
    destroy: () => {
      destroyed = true;
    },
  };
  const started = Date.now();
  await assert.rejects(
    () => safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport: async () => drip, deadlineMs: 100 }),
    { reason: 'deadline' },
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(destroyed, true);
});

test('deadline covers a server that never sends headers and the redirect chain as a whole', async () => {
  await assert.rejects(
    () => safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport: () => new Promise(() => {}), deadlineMs: 50 }),
    { reason: 'deadline' },
  );
  let hops = 0;
  const slowRedirects: Transport = async () => {
    hops++;
    await new Promise((r) => setTimeout(r, 40));
    return redirect('/next');
  };
  await assert.rejects(
    () => safeDownload('https://cdn.example.com/f', { resolve: publicIp, transport: slowRedirects, deadlineMs: 100 }),
    { reason: 'deadline' },
  );
  assert.ok(hops <= 3);
});
