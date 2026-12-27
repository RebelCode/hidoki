import { Hono } from 'hono';
import { z } from 'zod';
import { createApp } from '../app.ts';
import { issueCredential, type IssueOptions } from '../auth/credentials.ts';
import { BRAND } from '../brand.ts';
import type { Config } from '../config.ts';
import { one, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import type { Mail, Mailer } from '../mailer.ts';
import { Hub } from '../realtime/hub.ts';
import { prepareSetupCode } from '../services/setup.ts';
import { Client, testConfig } from '../testing.ts';
import { notFound } from '../errors.ts';
import { defineRoute } from './registry.ts';

export const testOperations = [
  defineRoute({
    operationId: 'testCreateNote',
    method: 'POST',
    path: '/test/notes',
    summary: 'Write a note',
    scopes: ['threads:write'],
    body: z.object({ key: z.string().min(1), value: z.string(), n: z.number().int().optional() }),
    handler: ({ deps, input, mutate }) => {
      mutate({}, () => run(deps.db, 'INSERT INTO settings (key, value) VALUES (?, ?)', `note:${input.body.key}`, input.body.value));
      return { status: 201, body: { key: input.body.key } };
    },
  }),
  defineRoute({
    operationId: 'testReadNote',
    method: 'GET',
    path: '/test/notes/:key',
    summary: 'Read a note',
    scopes: ['threads:read'],
    params: z.object({ key: z.string() }),
    handler: ({ deps, input }) => {
      const row = one<{ value: string }>(deps.db, 'SELECT value FROM settings WHERE key = ?', `note:${input.params.key}`);
      if (!row) throw notFound('Note not found');
      return { body: { value: row.value } };
    },
  }),
  defineRoute({
    operationId: 'testSessionOnly',
    method: 'POST',
    path: '/test/secret',
    summary: 'A session-only write',
    sessionOnly: true,
    handler: ({ deps, mutate, requestId }) => {
      mutate({}, () => run(deps.db, 'INSERT INTO settings (key, value) VALUES (?, ?)', `secret:${requestId}`, 'x'));
      return { body: { ok: true } };
    },
  }),
  defineRoute({
    operationId: 'testChannelNote',
    method: 'POST',
    path: '/test/channels/:id/notes',
    summary: 'Write a note in a channel',
    scopes: ['threads:write'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    body: z.object({ value: z.string() }),
    handler: ({ deps, input, mutate }) => {
      mutate({ channelId: input.params.id }, () =>
        run(deps.db, 'INSERT INTO settings (key, value) VALUES (?, ?)', `channel-note:${input.params.id}`, input.body.value));
      return { status: 201, body: { ok: true } };
    },
  }),
];

export const countNotes = (db: ReturnType<typeof openDb>, prefix: string) =>
  (one<{ n: number }>(db, 'SELECT count(*) AS n FROM settings WHERE key LIKE ?', `${prefix}%`) as { n: number }).n;

export function makeApiApp(overrides: Partial<Config> = {}) {
  const config = testConfig(overrides);
  const db = openDb(':memory:');
  migrate(db);
  prepareSetupCode(db, config.setupCode);
  const mails: Mail[] = [];
  const mailer: Mailer = { enabled: false, send: async (m) => void mails.push(m) };
  const hub = new Hub(db);
  const { app, api, deps } = createApp({ db, config, hub, mailer, operations: testOperations });
  return {
    app,
    api,
    deps,
    db,
    config,
    client: () => new Client(app),
    mint: (userId: number, opts: Omit<IssueOptions, 'userId'>) => issueCredential(db, { userId, ...opts }).token,
    cleanup: () => db.close(),
  };
}

// Re-dispatches into the inner API the way compat/twist.ts does: same credential, CSRF header added.
export function compatStyle(api: { request(input: string, init?: RequestInit): Response | Promise<Response> }) {
  const outer = new Hono();
  outer.all('/compat/*', async (c) => {
    const headers = new Headers({ 'x-requested-with': BRAND.slug });
    const auth = c.req.header('authorization');
    if (auth) headers.set('authorization', auth);
    const body = c.req.method === 'GET' ? undefined : await c.req.text();
    if (body) headers.set('content-type', 'application/json');
    return api.request(c.req.path.slice('/compat'.length), { method: c.req.method, headers, body });
  });
  return outer;
}
