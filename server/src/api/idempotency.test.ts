import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { createApp } from '../app.ts';
import { issueCredential, type IssueOptions } from '../auth/credentials.ts';
import { all, one, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { Hub } from '../realtime/hub.ts';
import { prepareSetupCode } from '../services/setup.ts';
import { Client, setupAdmin, testConfig } from '../testing.ts';
import { defineRoute } from './registry.ts';
import { testOperations } from './testkit.ts';

const crash = { on: false };
let gate: Promise<void> = Promise.resolve();

const p3Operations = [
  defineRoute({
    operationId: 'p3CreateRow',
    method: 'POST',
    path: '/p3/rows',
    summary: 'Write a row',
    scopes: ['threads:write'],
    body: z.object({ value: z.string() }),
    handler: async ({ deps, input, mutate }) => {
      await gate;
      const id = mutate({ type: 'row' }, () => {
        const res = run(deps.db, 'INSERT INTO p3_rows (value) VALUES (?)', input.body.value);
        if (crash.on) throw new Error('crash injected inside mutate');
        return Number(res.lastInsertRowid);
      });
      return { status: 201, body: { id, value: input.body.value } };
    },
  }),
  defineRoute({
    operationId: 'p3CreateChannelRow',
    method: 'POST',
    path: '/p3/channels/:id/rows',
    summary: 'Write a row in a channel',
    scopes: ['threads:write'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    body: z.object({ value: z.string() }),
    handler: ({ deps, input, mutate }) => {
      const id = mutate({ channelId: input.params.id }, () => Number(run(deps.db, 'INSERT INTO p3_rows (value) VALUES (?)', input.body.value).lastInsertRowid));
      return { status: 201, body: { id } };
    },
  }),
  defineRoute({
    operationId: 'p3CreateCredential',
    method: 'POST',
    path: '/p3/credentials',
    summary: 'Mint a credential',
    scopes: ['threads:write'],
    body: z.object({ name: z.string() }),
    handler: ({ deps, input, mutate, user }) => {
      const issued = mutate({ type: 'credential' }, () => issueCredential(deps.db, { userId: user!.id, kind: 'pat', scopes: ['threads:read'], name: input.body.name }));
      return { status: 201, body: { credential: { id: issued.id, name: input.body.name, token: issued.token } } };
    },
  }),
];

function makeApp() {
  const config = testConfig();
  const db = openDb(':memory:');
  migrate(db);
  db.exec('CREATE TABLE p3_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)');
  prepareSetupCode(db, config.setupCode);
  const { app, api, deps } = createApp({ db, config, hub: new Hub(db), mailer: { enabled: false, send: async () => {} }, operations: [...testOperations, ...p3Operations] });
  return {
    app, api, deps, db,
    client: () => new Client(app),
    mint: (userId: number, opts: Omit<IssueOptions, 'userId'>) => issueCredential(db, { userId, ...opts }).token,
    rows: () => (one<{ n: number }>(db, 'SELECT count(*) AS n FROM p3_rows') as { n: number }).n,
    cleanup: () => db.close(),
  };
}

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function post(app: App, url: string, bearer: string, body: unknown, key?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' };
  if (key !== undefined) headers['idempotency-key'] = key;
  const res = await app.request(`/api/v1${url}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

async function setup() {
  const t = makeApp();
  const { admin, user, workspace, token } = await setupAdmin(t as any);
  const writer = t.mint(user.id, { kind: 'pat', scopes: ['threads:read', 'threads:write'] });
  return { t, admin, user, workspace, session: token, writer };
}

test('the same key and input write one row and replay the stored response with Idempotent-Replayed', async () => {
  const { t, writer } = await setup();
  try {
    const first = await post(t.app, '/p3/rows', writer, { value: 'a' }, 'key-1');
    assert.equal(first.status, 201);
    assert.equal(first.headers.get('idempotent-replayed'), null);
    const again = await post(t.app, '/p3/rows', writer, '{ "value" :  "a" }', '"key-1"');
    assert.equal(again.status, 201);
    assert.equal(again.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(again.json, first.json);
    assert.equal(again.headers.get('content-type'), first.headers.get('content-type'));
    assert.equal(t.rows(), 1);
    const stored = all<{ operation_id: string; status: string }>(t.db, 'SELECT operation_id, status FROM idempotency_keys');
    assert.deepEqual(stored.map((r) => ({ ...r })), [{ operation_id: 'p3CreateRow', status: 'completed' }]);

    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' })).status, 201, 'no key, no dedupe');
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'key-2')).status, 201);
    assert.equal(t.rows(), 3);
  } finally {
    t.cleanup();
  }
});

test('a key is scoped to its credential, sessions included', async () => {
  const { t, user, writer, session } = await setup();
  try {
    const other = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'] });
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'shared')).status, 201);
    assert.equal((await post(t.app, '/p3/rows', other, { value: 'a' }, 'shared')).status, 201);
    const s1 = await post(t.app, '/p3/rows', session, { value: 'a' }, 'shared');
    assert.equal(s1.status, 201);
    const s2 = await post(t.app, '/p3/rows', session, { value: 'a' }, 'shared');
    assert.equal(s2.headers.get('idempotent-replayed'), 'true');
    assert.equal(t.rows(), 3);
  } finally {
    t.cleanup();
  }
});

test('the same key with changed input gets 422 idempotency-key-reused and writes nothing', async () => {
  const { t, writer } = await setup();
  try {
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'k')).status, 201);
    const changed = await post(t.app, '/p3/rows', writer, { value: 'b' }, 'k');
    assert.equal(changed.status, 422);
    assert.equal(changed.json.code, 'idempotency_key_reused');
    assert.match(changed.json.type, /\/problems\/idempotency-key-reused$/);
    const elsewhere = await post(t.app, '/p3/channels/4/rows', writer, { value: 'a' }, 'k');
    assert.equal(elsewhere.status, 422, 'another operation or target is a different request');
    assert.equal(t.rows(), 1);
  } finally {
    t.cleanup();
  }
});

test('a concurrent duplicate gets 409 idempotency-in-progress while the first is running', async () => {
  const { t, writer } = await setup();
  try {
    let open!: () => void;
    gate = new Promise((resolve) => (open = resolve));
    const first = post(t.app, '/p3/rows', writer, { value: 'a' }, 'busy');
    await new Promise((r) => setTimeout(r, 20));
    const fallback = setTimeout(() => open(), 500);
    const second = await post(t.app, '/p3/rows', writer, { value: 'a' }, 'busy');
    clearTimeout(fallback);
    assert.equal(second.status, 409);
    assert.equal(second.json.code, 'idempotency_in_progress');
    assert.equal(second.json.retryable, true);
    open();
    assert.equal((await first).status, 201);
    const third = await post(t.app, '/p3/rows', writer, { value: 'a' }, 'busy');
    assert.equal(third.headers.get('idempotent-replayed'), 'true');
    assert.equal(t.rows(), 1);
  } finally {
    gate = Promise.resolve();
    t.cleanup();
  }
});

test('a crash injected inside mutate leaves neither the key nor the row, and the retry runs once', async () => {
  const { t, writer } = await setup();
  try {
    crash.on = true;
    const failed = await post(t.app, '/p3/rows', writer, { value: 'a' }, 'crashy');
    assert.equal(failed.status, 500);
    assert.equal(t.rows(), 0);
    assert.equal((one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM idempotency_keys') as { n: number }).n, 0);
    crash.on = false;
    const retry = await post(t.app, '/p3/rows', writer, { value: 'a' }, 'crashy');
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get('idempotent-replayed'), null);
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'crashy')).headers.get('idempotent-replayed'), 'true');
    assert.equal(t.rows(), 1);

    t.deps.boundary.addCommitHook(() => {
      throw new Error('a later hook fails');
    });
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'b' }, 'hooked')).status, 500);
    assert.equal(t.rows(), 1);
    assert.equal((one<{ n: number }>(t.db, "SELECT count(*) AS n FROM idempotency_keys WHERE key = 'hooked'") as { n: number }).n, 0);
  } finally {
    crash.on = false;
    t.cleanup();
  }
});

test('a replay after the scope is revoked gets the current 403, not the stored body', async () => {
  const { t, user, writer } = await setup();
  try {
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'k')).status, 201);
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'k')).headers.get('idempotent-replayed'), 'true');
    run(t.db, "UPDATE credentials SET scopes = 'threads:read' WHERE id = (SELECT max(id) FROM credentials)");
    const replay = await post(t.app, '/p3/rows', writer, { value: 'a' }, 'k');
    assert.equal(replay.status, 403);
    assert.equal(replay.json.code, 'insufficient_scope');
    assert.equal(replay.headers.get('idempotent-replayed'), null);
    assert.equal(replay.json.id, undefined);

    const narrow = t.mint(user.id, { kind: 'pat', scopes: ['threads:write'], channelIds: [4] });
    assert.equal((await post(t.app, '/p3/channels/4/rows', narrow, { value: 'a' }, 'c')).status, 201);
    run(t.db, "UPDATE credentials SET channel_ids = '[5]' WHERE id = (SELECT max(id) FROM credentials)");
    assert.equal((await post(t.app, '/p3/channels/4/rows', narrow, { value: 'a' }, 'c')).status, 404, 'a target no longer visible is a 404');

    run(t.db, 'UPDATE credentials SET revoked_at = 1 WHERE id = (SELECT max(id) FROM credentials)');
    assert.equal((await post(t.app, '/p3/channels/4/rows', narrow, { value: 'a' }, 'c')).status, 401);
    assert.equal(t.rows(), 2);
  } finally {
    t.cleanup();
  }
});

test('a credential-creating response is stored without its secret, and the replay says it was shown once', async () => {
  const { t, writer } = await setup();
  try {
    const first = await post(t.app, '/p3/credentials', writer, { name: 'bot' }, 'mint');
    assert.equal(first.status, 201);
    const token = first.json.credential.token as string;
    assert.match(token, /^hdk_pat_/);
    const stored = one<{ response: string }>(t.db, "SELECT response FROM idempotency_keys WHERE key = 'mint'")!;
    assert.ok(stored.response.length > 0);
    assert.equal(stored.response.includes(token), false);
    assert.equal(stored.response.includes(token.slice(8, 30)), false);
    const replay = await post(t.app, '/p3/credentials', writer, { name: 'bot' }, 'mint');
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(replay.json.credential.id, first.json.credential.id);
    assert.equal(replay.json.credential.token, null);
    assert.equal(replay.json.secretShownOnce, true);
    assert.equal(replay.text.includes(token), false);
    assert.equal((one<{ n: number }>(t.db, "SELECT count(*) AS n FROM credentials WHERE name = 'bot'") as { n: number }).n, 1);
  } finally {
    t.cleanup();
  }
});

test('validation failures and scope denials are not stored, so the fixed request goes through', async () => {
  const { t, user, writer } = await setup();
  try {
    const invalid = await post(t.app, '/p3/rows', writer, { value: 5 }, 'fixme');
    assert.equal(invalid.status, 422);
    assert.equal(invalid.json.code, 'validation_error');
    const fixed = await post(t.app, '/p3/rows', writer, { value: 'five' }, 'fixme');
    assert.equal(fixed.status, 201);
    assert.equal(fixed.headers.get('idempotent-replayed'), null);
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'five' }, 'fixme')).headers.get('idempotent-replayed'), 'true');

    const reader = t.mint(user.id, { kind: 'pat', scopes: ['threads:read'] });
    assert.equal((await post(t.app, '/p3/rows', reader, { value: 'x' }, 'denied')).status, 403);
    run(t.db, "UPDATE credentials SET scopes = 'threads:write' WHERE id = (SELECT max(id) FROM credentials)");
    assert.equal((await post(t.app, '/p3/rows', reader, { value: 'x' }, 'denied')).status, 201);
    assert.equal(t.rows(), 2);
  } finally {
    t.cleanup();
  }
});

test('keys expire after 24 hours, and a malformed key is refused', async () => {
  const { t, writer } = await setup();
  try {
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'old')).status, 201);
    run(t.db, 'UPDATE idempotency_keys SET created_at = created_at - 86401');
    const later = await post(t.app, '/p3/rows', writer, { value: 'b' }, 'old');
    assert.equal(later.status, 201);
    assert.equal(later.headers.get('idempotent-replayed'), null);
    assert.equal(t.rows(), 2);

    const long = await post(t.app, '/p3/rows', writer, { value: 'a' }, 'x'.repeat(256));
    assert.equal(long.status, 400);
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, '')).status, 400);
    assert.equal(t.rows(), 2);
    assert.equal((await post(t.app, '/p3/rows', writer, { value: 'a' }, 'x'.repeat(255))).status, 201);
  } finally {
    t.cleanup();
  }
});
