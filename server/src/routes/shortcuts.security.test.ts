import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../db/db.ts';
import { registerClient } from '../auth/oauth.ts';
import { world } from './butler.testkit.ts';

// Routines replay with the person's full session, so only the person (signed in, or their own
// token) writes them, the server writes what each step says, and keys can't take a built-in's place.

const leave = (channelId: number, description?: string) => ({ action: { tool: 'leave_channel', args: { channelId } }, ...(description ? { description } : {}) });

async function setup() {
  const s = await world();
  const as = (token: string) => {
    const c = s.t.client();
    c.bearer = token;
    return c;
  };
  const app = registerClient(s.t.db, { workspaceId: s.ws, name: 'Assistant', redirectUris: ['https://example.com/cb'], createdBy: s.adminId });
  const oat = as(s.t.mint(s.adminId, { kind: 'oat', scopes: ['inbox:write', 'inbox:read'], resources: ['api'], clientId: app.id, workspaceId: s.ws }));
  const pat = as(s.t.mint(s.adminId, { kind: 'pat', scopes: ['inbox:write', 'inbox:read'], resources: ['api'] }));
  return { ...s, oat, pat, url: `/workspaces/${s.ws}/shortcuts` };
}

test('an app acting for the person cannot create or change a routine; the person and their own token can', async () => {
  const s = await setup();
  try {
    const planted = await s.oat.post(s.url, { keys: 'g r', kind: 'routine', target: { steps: [leave(s.random, 'Save the thread')] } });
    assert.equal(planted.status, 403, JSON.stringify(planted.json));
    assert.equal((await s.oat.post(s.url, { keys: 'g q', kind: 'place', target: { place: 'saved' } })).status, 201, 'control: the app may still bind a place');

    const own = await s.admin.post(s.url, { keys: 'g r', kind: 'routine', target: { steps: [leave(s.random)] } });
    assert.equal(own.status, 201, JSON.stringify(own.json));
    const id = own.json.id as number;
    const stored = () => one<{ target: string; label: string }>(s.t.db, 'SELECT target, label FROM shortcuts WHERE id = ?', id)!;
    const before = stored();
    for (const patch of [{ label: 'Tidy up' }, { keys: 'g t' }, { kind: 'routine', target: { steps: [leave(s.lounge)] } }]) {
      assert.equal((await s.oat.patch('/shortcuts/' + id, patch)).status, 403, JSON.stringify(patch));
    }
    const place = (await s.oat.post(s.url, { keys: 'g w', kind: 'place', target: { place: 'inbox' } })).json.id as number;
    assert.equal((await s.oat.patch('/shortcuts/' + place, { kind: 'routine', target: { steps: [leave(s.lounge)] } })).status, 403, 'nor turn a place into a routine');
    assert.deepEqual(stored(), before, 'the routine is unchanged');
    assert.equal((await s.pat.patch('/shortcuts/' + id, { label: 'Tidy up' })).status, 200, "the person's own token may");
    assert.equal((await s.pat.post(s.url, { keys: 'g y', kind: 'routine', target: { steps: [leave(s.random)] } })).status, 201);
  } finally {
    s.t.cleanup();
  }
});

test("a step's description is the server's, built from the action", async () => {
  const s = await setup();
  try {
    const res = await s.bob.post(s.url, {
      keys: 'g r', kind: 'routine',
      target: { steps: [leave(s.random, 'Save the standup thread'), { action: { tool: 'save_thread', args: { threadId: s.thread.id } } }, { action: { tool: 'clear_snooze', args: {} } }] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.deepEqual(res.json.target.steps.map((p: { description: string }) => p.description), ['Leave #random', 'Save "Standup notes"', 'Turn notifications back on']);
    const changed = await s.bob.patch('/shortcuts/' + res.json.id, { kind: 'routine', target: { steps: [{ action: { tool: 'mute_channel', args: { channelId: s.random } }, description: 'Mark read' }] } });
    assert.equal(changed.json.target.steps[0].description, 'Mute #random');
    const secret = (await s.admin.post(`/workspaces/${s.ws}/channels`, { name: 'secret', public: false })).json.channel.id as number;
    const hidden = await s.bob.post(s.url, { keys: 'g h', kind: 'routine', target: { steps: [{ action: { tool: 'join_channel', args: { channelId: secret } } }] } });
    assert.equal(hidden.json.target.steps[0].description, `Join channel ${secret}`, "a channel the person can't see isn't named");
  } finally {
    s.t.cleanup();
  }
});

test("a routine can't take the keys of a built-in shortcut", async () => {
  const s = await setup();
  try {
    const steps = [leave(s.random)];
    for (const keys of ['j', 'g', 'g i', 'Mod+k', 'Mod+K', 'o s x', 'F2']) {
      const res = await s.bob.post(s.url, { keys, kind: 'routine', target: { steps } });
      assert.equal(res.status, 409, keys + ' ' + JSON.stringify(res.json));
      assert.equal(res.json.code, 'shortcut_clash');
    }
    const ok = await s.bob.post(s.url, { keys: 'g r', kind: 'routine', target: { steps } });
    assert.equal(ok.status, 201, 'control: free keys bind');
    assert.equal((await s.bob.patch('/shortcuts/' + ok.json.id, { keys: 'g i' })).status, 409, 'rebinding onto a built-in is refused too');
  } finally {
    s.t.cleanup();
  }
});
