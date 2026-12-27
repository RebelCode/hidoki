import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, mock, test } from 'node:test';
import { newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { advanceRead, notifyUsers } from './notify.ts';
import { levelAllows, LEVELS, type Arrival } from './notification-settings.ts';

let relay: Server;
let relayUrl: string;
const pushed: string[] = [];

before(async () => {
  relay = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      pushed.push(JSON.parse(Buffer.concat(chunks).toString()).token);
      res.statusCode = 201;
      res.end();
    });
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}/relay`;
});
after(() => new Promise<void>((r) => { relay.close(() => r()); relay.closeAllConnections(); }));

let t: ReturnType<typeof makeTestApp> | undefined;
afterEach(() => {
  mock.timers.reset();
  t?.cleanup();
  t = undefined;
  pushed.splice(0);
});

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const subscribe = (app: NonNullable<typeof t>, userId: number, token: string) => app.db.prepare(
  "INSERT INTO push_subscriptions (user_id, kind, endpoint, keys, platform, created_at) VALUES (?, 'relay', ?, '{}', 'android', 0)").run(userId, token);

// Who each surface reached: desktop is the realtime copy, mobile is push.
function spyDesktop(app: NonNullable<typeof t>) {
  const desktop: number[] = [];
  const publish = app.deps.hub.publish.bind(app.deps.hub);
  app.deps.hub.publish = ((ids: number[], event: { type: string }) => {
    if (event.type === 'notification') desktop.push(...ids);
    return publish(ids as never, event as never);
  }) as typeof app.deps.hub.publish;
  return desktop;
}

const arrivals: Record<string, Arrival> = {
  thread: { mention: false, origin: 'thread', oneOnOne: false },
  threadMention: { mention: true, origin: 'thread', oneOnOne: false },
  groupMessage: { mention: false, origin: 'message', oneOnOne: false },
  groupMention: { mention: true, origin: 'message', oneOnOne: false },
  directMessage: { mention: false, origin: 'message', oneOnOne: true },
};

test('each level lets through what Twist describes and nothing else', () => {
  const got = (level: (typeof LEVELS)[number]) => Object.entries(arrivals).filter(([, a]) => levelAllows(level, a)).map(([k]) => k);
  assert.deepEqual(got('all'), Object.keys(arrivals));
  assert.deepEqual(got('threads'), ['thread', 'threadMention']);
  assert.deepEqual(got('messages'), ['groupMessage', 'groupMention', 'directMessage']);
  assert.deepEqual(got('privateMessagesAndDirectMentions'), ['threadMention', 'groupMention', 'directMessage']);
  assert.deepEqual(got('directMentions'), ['threadMention', 'groupMention']);
  assert.deepEqual(got('privateMessages'), ['directMessage']);
  assert.deepEqual(got('none'), []);
});

test('notification settings default to all, all, email off and no delay, and each person keeps their own', async () => {
  t = makeTestApp();
  const w = await world(t);
  const url = `/workspaces/${w.ws}/notification-settings`;
  const first = await w.bob.get(url);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { object: 'notification_settings', workspaceId: w.ws, desktop: 'all', mobile: 'all', email: 'none', mobileDelay: 0 });
  const set = await w.bob.req('PATCH', url, { mobile: 'directMentions', mobileDelay: 15 });
  assert.equal(set.status, 200);
  assert.deepEqual(set.json, { object: 'notification_settings', workspaceId: w.ws, desktop: 'all', mobile: 'directMentions', email: 'none', mobileDelay: 15 });
  assert.equal((await w.bob.get(url)).json.mobile, 'directMentions');
  assert.equal((await w.cara.get(url)).json.mobile, 'all', 'cara is untouched');
  assert.equal((await w.bob.req('PATCH', url, { mobile: 'sometimes' })).status, 422);
  assert.equal((await w.bob.req('PATCH', url, { mobileDelay: 7 })).status, 422, 'not one of the offered delays');
  assert.equal((await w.bob.req('PATCH', url, { colour: 'red' })).status, 422);
  assert.equal((await t.client().get(url)).status, 401);
  assert.equal((await w.bob.get(`/workspaces/${w.ws + 99}/notification-settings`)).status, 404);
});

test('desktop and mobile follow each person\'s level', async () => {
  t = makeTestApp({ pushRelayUrl: relayUrl });
  const w = await world(t);
  const desktop = spyDesktop(t);
  for (const [name, id] of Object.entries(w.ids)) subscribe(t, id, `token-${name}`);
  await w.bob.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { desktop: 'none', mobile: 'directMentions' });
  await w.cara.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { mobile: 'none' });
  const th = await newThread(w.admin, w.pub, { title: 'Levels', recipients: [] });
  desktop.splice(0);
  pushed.splice(0);
  const base = { workspaceId: w.ws, title: 'Levels', body: 'hi', url: 'http://localhost/u', threadId: th.id };
  await notifyUsers(t.deps, { ...base, userIds: [w.ids.bob, w.ids.cara, w.ids.dan], kind: 'comment' });
  await settle();
  assert.deepEqual(desktop.sort(), [w.ids.cara, w.ids.dan].sort(), 'bob turned desktop off');
  assert.deepEqual(pushed, ['token-dan'], 'bob wants mentions only on mobile, cara nothing');
  desktop.splice(0);
  pushed.splice(0);
  await notifyUsers(t.deps, { ...base, userIds: [w.ids.bob, w.ids.cara], kind: 'mention' });
  await settle();
  assert.deepEqual(desktop, [w.ids.cara], 'a mention still honours a desktop of none');
  assert.deepEqual(pushed, ['token-bob'], 'a mention reaches mobile at the directMentions level');
});

test('a mobile delay holds the push until the wait is over, unless the person came online or read the thread', async () => {
  t = makeTestApp({ pushRelayUrl: relayUrl });
  const w = await world(t);
  for (const [name, id] of Object.entries(w.ids)) subscribe(t, id, `token-${name}`);
  for (const id of [w.ids.bob, w.ids.cara, w.ids.dan]) {
    const who = id === w.ids.bob ? w.bob : id === w.ids.cara ? w.cara : w.dan;
    assert.equal((await who.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { mobileDelay: 5 })).status, 200);
  }
  const th = await newThread(w.admin, w.pub, { title: 'Later', recipients: [] });
  pushed.splice(0);
  mock.timers.enable({ apis: ['setTimeout'] });
  const sent = await notifyUsers(t.deps, { workspaceId: w.ws, userIds: [w.ids.bob, w.ids.cara, w.ids.dan, w.ids.admin], kind: 'comment', title: 'Later', body: 'hi', url: 'http://localhost/u', threadId: th.id });
  assert.deepEqual(sent, [w.ids.admin], 'only the person with no delay is pushed at once');
  advanceRead(t.db, th.id, w.ids.cara, 9999);
  const online = new Set([w.ids.dan]);
  t.deps.hub.isOnline = (id: number) => online.has(id);
  mock.timers.tick(4 * 60_000);
  mock.timers.reset();
  await settle();
  assert.deepEqual(pushed, ['token-admin'], 'nothing else after four minutes');
  mock.timers.enable({ apis: ['setTimeout'] });
  await notifyUsers(t.deps, { workspaceId: w.ws, userIds: [w.ids.bob], kind: 'comment', title: 'Later', body: 'again', url: 'http://localhost/u', threadId: th.id });
  mock.timers.tick(5 * 60_000);
  mock.timers.reset();
  await settle();
  assert.deepEqual(pushed.sort(), ['token-admin', 'token-bob'], 'bob, still offline and unread, gets it after five minutes; cara read it and dan is online');
});
