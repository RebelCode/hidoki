import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTestApp, setupAdmin } from '../../server/src/testing.ts';
import { Hidoki } from './index.ts';

async function setup(onTokenExchanged?: (token: string) => void | Promise<void>) {
  const t = makeTestApp();
  const { admin } = await setupAdmin(t);
  const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
  const calls: { method: string; url: string; auth: string | null }[] = [];
  const fetch = ((url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(url), auth: new Headers(init?.headers).get('authorization') });
    return t.app.request(String(url), init);
  }) as typeof globalThis.fetch;
  const sdk = new Hidoki({ baseUrl: 'http://localhost:8080', token: legacy, fetch, onTokenExchanged });
  const exchanges = () => calls.filter((c) => c.url.endsWith('/me/tokens/exchange')).length;
  return { t, legacy, sdk, calls, exchanges };
}

test('a client on a legacy token trades it once, hands the new token over to be stored and uses it from then on', async () => {
  const stored: string[] = [];
  const { t, legacy, sdk, calls, exchanges } = await setup((token) => void stored.push(token));
  try {
    await sdk.call('listWorkspaces');
    await sdk.call('listWorkspaces');
    await sdk.call('listWorkspaces');
    assert.equal(exchanges(), 1);
    assert.equal(stored.length, 1);
    assert.match(stored[0]!, /^hdk_pat_/);
    assert.equal(calls.at(-1)!.auth, `Bearer ${stored[0]}`);
    assert.equal(calls.filter((c) => c.auth === `Bearer ${legacy}`).length, 2, 'the first call and the trade itself');
  } finally {
    t.cleanup();
  }
});

test('a store that throws is called again with the same token after the next answer; the trade happens once', async () => {
  let fail = true;
  const offered: string[] = [];
  const { t, legacy, sdk, calls, exchanges } = await setup((token) => {
    offered.push(token);
    if (fail) throw new Error('disk full');
  });
  try {
    await sdk.call('listWorkspaces');
    assert.equal(exchanges(), 1);
    assert.equal(offered.length, 1);
    fail = false;
    await sdk.call('listWorkspaces');
    assert.notEqual(calls.at(-1)!.auth, `Bearer ${legacy}`, 'the client moved to the new token even though storing it failed');
    assert.equal(offered.length, 2);
    assert.equal(offered[1], offered[0], 'the same token is offered again');
    await sdk.call('listWorkspaces');
    assert.equal(offered.length, 2, 'stored, so not offered again');
    assert.equal(exchanges(), 1, 'the server trades a legacy token only once');
  } finally {
    t.cleanup();
  }
});

test('a store that calls the client itself finishes, and is called once', async () => {
  let sdkRef: { call: (op: 'listWorkspaces') => Promise<unknown> } | null = null;
  let calledStore = 0;
  const { t, sdk, exchanges } = await setup(async () => {
    calledStore++;
    await sdkRef!.call('listWorkspaces');
  });
  sdkRef = sdk as never;
  try {
    await sdk.call('listWorkspaces');
    await sdk.call('listWorkspaces');
    assert.equal(calledStore, 1);
    assert.equal(exchanges(), 1);
  } finally {
    t.cleanup();
  }
});

test('an exchange answer without a token leaves the working token in place', async () => {
  const stored: string[] = [];
  const t = makeTestApp();
  try {
    const { admin } = await setupAdmin(t);
    const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
    const auths: (string | null)[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get('authorization'));
      if (String(url).endsWith('/me/tokens/exchange')) return new Response(JSON.stringify({ credential: null, token: null, secretShownOnce: true }), { status: 201, headers: { 'content-type': 'application/json' } });
      return t.app.request(String(url), init);
    }) as typeof globalThis.fetch;
    const sdk = new Hidoki({ baseUrl: 'http://localhost:8080', token: legacy, fetch, onTokenExchanged: (tk) => void stored.push(tk) });
    await sdk.call('listWorkspaces');
    await sdk.call('listWorkspaces');
    assert.equal(stored.length, 0);
    assert.equal(auths.at(-1), `Bearer ${legacy}`);
  } finally {
    t.cleanup();
  }
});

test('without onTokenExchanged the client never trades its token', async () => {
  const { t, legacy, sdk, calls, exchanges } = await setup();
  try {
    await sdk.call('listWorkspaces');
    await sdk.call('listWorkspaces');
    assert.equal(exchanges(), 0);
    assert.ok(calls.every((c) => c.auth === `Bearer ${legacy}`));
  } finally {
    t.cleanup();
  }
});
