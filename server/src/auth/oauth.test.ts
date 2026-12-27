import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, openDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { configureOAuth, loadClient, OAuthError, redirectUriAllowed } from './oauth.ts';

const doc = (id: string, over: Record<string, unknown> = {}) => ({
  client_id: id, client_name: 'Inspector', client_uri: 'https://tools.example', redirect_uris: ['http://localhost:6274/oauth/callback'],
  token_endpoint_auth_method: 'none', ...over,
});

const rejects = async (p: Promise<unknown>, error: string) => {
  await assert.rejects(p, (e: unknown) => e instanceof OAuthError && e.error === error);
};

test('redirect URIs match exactly, except the port of a loopback redirect', () => {
  const reg = ['https://app.example/cb', 'http://127.0.0.1/cb', 'http://localhost:8000/done', 'http://[::1]/x'];
  assert.ok(redirectUriAllowed(reg, 'https://app.example/cb'));
  assert.ok(!redirectUriAllowed(reg, 'https://app.example/cb/'));
  assert.ok(!redirectUriAllowed(reg, 'https://app.example/cb?x=1'));
  assert.ok(!redirectUriAllowed(reg, 'https://app.example:8443/cb'));
  assert.ok(!redirectUriAllowed(reg, 'https://APP.example/cb'));
  assert.ok(redirectUriAllowed(reg, 'http://127.0.0.1:51234/cb'));
  assert.ok(redirectUriAllowed(reg, 'http://localhost:9999/done'));
  assert.ok(redirectUriAllowed(reg, 'http://[::1]:4000/x'));
  assert.ok(!redirectUriAllowed(reg, 'http://127.0.0.1:51234/cb/'));
  assert.ok(!redirectUriAllowed(reg, 'http://127.0.0.1:51234/other'));
  assert.ok(!redirectUriAllowed(reg, 'http://localhost:51234/cb'), 'loopback host must match too');
  assert.ok(!redirectUriAllowed(reg, 'not a url'));
});

test('a client ID metadata document is fetched once, validated and cached', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const id = 'https://tools.example/oauth/client.json';
  let fetched = 0;
  configureOAuth(db, { fetchDocument: async (url) => (fetched++, assert.equal(url.href, id), doc(id)) });
  const client = await loadClient(db, id);
  assert.equal(client.name, 'Inspector');
  assert.equal(client.kind, 'metadata');
  assert.deepEqual(client.redirectUris, ['http://localhost:6274/oauth/callback']);
  await loadClient(db, id);
  assert.equal(fetched, 1);
  assert.equal(all(db, "SELECT id FROM oauth_clients WHERE kind = 'metadata'").length, 1);
});

test('a metadata document that names another client, lacks redirects or wants a secret is refused', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const id = 'https://tools.example/client.json';
  for (const bad of [doc('https://evil.example/client.json'), doc(id, { redirect_uris: [] }), doc(id, { redirect_uris: ['javascript:alert(1)'] }),
    doc(id, { token_endpoint_auth_method: 'client_secret_basic' }), 'not json', null]) {
    configureOAuth(db, { fetchDocument: async () => bad });
    await rejects(loadClient(db, id), 'invalid_client');
  }
  configureOAuth(db, { fetchDocument: async () => { throw new Error('boom'); } });
  await rejects(loadClient(db, id), 'invalid_client');
  assert.equal(all(db, 'SELECT id FROM oauth_clients').length, 0);
});

test('the default fetcher refuses http, IP literals in private ranges and hosts that resolve to private addresses', async () => {
  const db = openDb(':memory:');
  migrate(db);
  let looked = 0;
  configureOAuth(db, { lookup: async () => (looked++, [{ address: '10.0.0.7', family: 4 }]) });
  await rejects(loadClient(db, 'https://rebind.example/client.json'), 'invalid_client');
  assert.equal(looked, 1);
  await rejects(loadClient(db, 'https://192.168.1.10/client.json'), 'invalid_client');
  await rejects(loadClient(db, 'http://tools.example/client.json'), 'invalid_client');
  await rejects(loadClient(db, 'https://tools.example'), 'invalid_client');
  await rejects(loadClient(db, 'unregistered-id'), 'invalid_client');
});
