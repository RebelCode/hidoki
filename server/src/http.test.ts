import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { parseTrustProxy, type Config } from './config.ts';
import { clientIp } from './http.ts';
import { makeTestApp, setupAdmin } from './testing.ts';

function ipFor(trust: Config['trustProxy'], headers: Record<string, string>, peer = '127.0.0.1', trustedProxies = ['127.0.0.1', '172.17.0.0/16', 'fd00::/8']) {
  const app = new Hono();
  app.get('/', (c) => c.text(clientIp(c, { trustProxy: trust, trustedProxies })));
  const env = { incoming: { socket: { remoteAddress: peer, remoteFamily: peer.includes(':') ? 'IPv6' : 'IPv4', remotePort: 40000 } } };
  return Promise.resolve(app.request('/', { headers }, env)).then((r) => r.text());
}

const xff = { 'x-forwarded-for': '6.6.6.6, 10.0.0.1, 10.0.0.2', 'cf-connecting-ip': '7.7.7.7' };

test('client ip never trusts the leftmost X-Forwarded-For entry', async () => {
  assert.equal(await ipFor(false, xff), '127.0.0.1');
  assert.equal(await ipFor(1, xff), '10.0.0.2');
  assert.equal(await ipFor(2, xff), '10.0.0.1');
  assert.equal(await ipFor(3, xff), '6.6.6.6');
  assert.equal(await ipFor(4, xff), '127.0.0.1');
  assert.equal(await ipFor('cloudflare', xff), '7.7.7.7');
  assert.equal(await ipFor('cloudflare', { 'x-forwarded-for': '6.6.6.6' }), '127.0.0.1');
});

test('forwarding headers count only when the request comes from a trusted proxy, and must hold an IP', async () => {
  assert.equal(await ipFor(1, xff, '203.0.113.9'), '203.0.113.9', 'a direct request from the internet is counted by its own address');
  assert.equal(await ipFor('cloudflare', xff, '203.0.113.9'), '203.0.113.9');
  assert.equal(await ipFor('cloudflare', xff, '104.16.1.1'), '7.7.7.7', 'Cloudflare edge');
  assert.equal(await ipFor('cloudflare', xff, '::ffff:172.17.0.1'), '7.7.7.7', 'a tunnel on the docker network');
  assert.equal(await ipFor(1, xff, 'fd00::5'), '10.0.0.2');
  assert.equal(await ipFor(1, { 'x-forwarded-for': 'not-an-ip' }), '127.0.0.1');
  assert.equal(await ipFor('cloudflare', { 'cf-connecting-ip': 'evil' }), '127.0.0.1');
  assert.equal(await ipFor(false, {}, '::ffff:198.51.100.4'), '198.51.100.4');
});

test('a private peer is not a proxy unless listed, and addresses are compared in one canonical form', async () => {
  assert.equal(await ipFor(1, xff, '10.1.2.3'), '10.1.2.3');
  assert.equal(await ipFor('cloudflare', xff, '192.168.1.5'), '192.168.1.5', 'a LAN host cannot pass its own CF-Connecting-IP');
  assert.equal(await ipFor(1, { 'x-forwarded-for': '2001:DB8:0:0:0:0:0:1' }), '2001:db8::1');
  assert.equal(await ipFor(1, { 'x-forwarded-for': '::ffff:7f00:1' }), '127.0.0.1');
  assert.equal(await ipFor(false, {}, '::ffff:c633:6404'), '198.51.100.4');
});

test('HIDOKI_TRUST_PROXY parsing', () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy('0'), false);
  assert.equal(parseTrustProxy('true'), 1);
  assert.equal(parseTrustProxy('2'), 2);
  assert.equal(parseTrustProxy('Cloudflare'), 'cloudflare');
  assert.throws(() => parseTrustProxy('yes please'));
});

test('spoofing the leftmost X-Forwarded-For does not escape the login rate limit', async () => {
  const t = makeTestApp({ trustProxy: 1 });
  try {
    await setupAdmin(t);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const c = t.client();
      const res = await c.req('POST', '/auth/login', { email: `user${i}@example.com`, password: 'wrong-pass' },
        { 'x-forwarded-for': `203.0.113.${i}, 198.51.100.7` });
      statuses.push(res.status);
    }
    assert.equal(statuses[10], 429);
  } finally {
    t.cleanup();
  }
});
