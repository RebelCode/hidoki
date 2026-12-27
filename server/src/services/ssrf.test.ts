import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { isBlockedAddress } from '../importers/twist/download.ts';
import { checkOutboundUrl, isBlockedIp, postPinned, resolvePinned, SsrfError, type Lookup } from './ssrf.ts';

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port };
}

test('private, reserved and documentation ranges are refused in every spelling, public ones pass', () => {
  const blocked = [
    '10.0.0.1', '172.16.5.4', '192.168.0.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '192.0.2.10', '198.51.100.7',
    '203.0.113.9', '198.19.255.1', '240.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '2001:db8::1', '::ffff:10.0.0.1',
    '::ffff:a9fe:a9fe', '64:ff9b::a00:1', '2002:c0a8:101::', '3fff::1',
  ];
  const allowed = ['93.184.215.14', '1.1.1.1', '2606:4700:4700::1111', '::ffff:93.184.215.14', '64:ff9b::808:808'];
  assert.ok(blocked.length > 20 && allowed.length >= 5);
  for (const ip of blocked) assert.equal(isBlockedIp(ip), true, ip);
  for (const ip of allowed) assert.equal(isBlockedIp(ip), false, ip);
  assert.equal(isBlockedAddress, isBlockedIp, 'the Twist importer uses the same guard');
});

test('URLs: https only unless the operator allows http, no credentials, no literal private host', () => {
  assert.throws(() => checkOutboundUrl('http://hooks.example.com/', { allowHttp: false }), SsrfError);
  assert.equal(checkOutboundUrl('http://hooks.example.com/', { allowHttp: true }).hostname, 'hooks.example.com');
  assert.throws(() => checkOutboundUrl('https://u:p@hooks.example.com/', { allowHttp: false }), /credentials/);
  for (const u of ['https://10.1.2.3/', 'https://[::1]/', 'https://0x7f000001/', 'https://[::ffff:192.168.0.1]/']) {
    assert.throws(() => checkOutboundUrl(u, { allowHttp: false }), /private/, u);
  }
  assert.equal(checkOutboundUrl('https://93.184.215.14/x', { allowHttp: false }).pathname, '/x', 'control: a public literal passes');
});

test('a host is refused when any DNS answer is private, so one public record cannot carry it', async () => {
  const mixed: Lookup = async () => [{ address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }];
  await assert.rejects(resolvePinned(new URL('https://rebind.example/'), mixed), /private or reserved/);
  const none: Lookup = async () => [];
  await assert.rejects(resolvePinned(new URL('https://gone.example/'), none), /did not resolve/);
  const pub: Lookup = async () => [{ address: '93.184.215.14', family: 4 }];
  assert.deepEqual(await resolvePinned(new URL('https://ok.example/'), pub), { address: '93.184.215.14', family: 4 });
});

test('DNS rebinding: the request goes to the address that was checked, never a second answer', async () => {
  const { server, port } = await listen((_req, res) => res.writeHead(204).end());
  let lookups = 0;
  const lookup: Lookup = async () => (lookups++ === 0 ? [{ address: '93.184.215.14', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
  try {
    // First answer public, so it's checked and pinned; the connection must not re-resolve to the second.
    const url = new URL(`http://rebind.invalid:${port}/hook`);
    const pin = await resolvePinned(url, lookup);
    assert.equal(pin.address, '93.184.215.14');
    assert.equal(lookups, 1);
    // A later attempt that re-resolves sees the private answer and is refused before any connection.
    await assert.rejects(resolvePinned(url, lookup), /private or reserved/);
    // The connection dials the pin and never resolves the name: .invalid can't resolve, yet pinned to
    // the local server it connects. (No request goes to the public address, so nothing leaves the machine.)
    const res = await postPinned(url, { address: '127.0.0.1', family: 4 }, '{}', {}, 2000);
    assert.equal(res.status, 204);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('redirects are returned, never followed', async () => {
  let hits = 0;
  const { server, port } = await listen((_req, res) => {
    hits++;
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end();
  });
  try {
    const res = await postPinned(new URL(`http://hooks.invalid:${port}/`), { address: '127.0.0.1', family: 4 }, '{}', {}, 2000);
    assert.equal(res.status, 302);
    assert.equal(hits, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
