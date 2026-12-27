import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all } from '../db/db.ts';
import { say, world } from './butler.testkit.ts';

// Polish: a person's draft goes to the model and comes back rewritten. With no model set up the route
// isn't there and nothing is sent anywhere.

const DRAFT = 'um so [Bob](mention://user/2) can u maybe like check https://example.com/report before friday thx';
const POLISHED = '[Bob](mention://user/2), could you check https://example.com/report before Friday? Thanks.';

test('with no model set up, polish is not found, not offered, and nothing leaves the server', async () => {
  const s = await world({ anthropicApiKey: null, butlerBaseUrl: null });
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    fetched++;
    return realFetch(...args);
  }) as typeof fetch;
  try {
    const res = await s.bob.post(`/workspaces/${s.ws}/polish`, { text: DRAFT });
    assert.equal(res.status, 404, JSON.stringify(res.json));
    assert.equal(fetched, 0, 'nothing was sent');
    const me = await s.bob.get('/auth/me');
    assert.equal(me.json.capabilities.butler, false);
  } finally {
    globalThis.fetch = realFetch;
    s.t.cleanup();
  }
});

test('the draft goes to the model as data, with no tools, and the rewrite comes back', async () => {
  const s = await world();
  try {
    s.model([say(POLISHED)]);
    const res = await s.bob.post(`/workspaces/${s.ws}/polish`, { text: DRAFT });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual({ object: res.json.object, text: res.json.text }, { object: 'polished_draft', text: POLISHED });
    assert.equal(s.seen.length, 1);
    const req = s.seen[0]!;
    assert.deepEqual(req.tools, [], 'the model gets no tools');
    const sent = String(req.messages[0]!.content);
    assert.match(sent, /^<data-([a-f0-9]+)>[\s\S]*<\/data-\1>$/, 'the draft is marked as data');
    assert.ok(sent.includes(DRAFT));
    assert.match(req.system, /language the draft is written in/);
    assert.match(req.system, /link, @-mention/);
  } finally {
    s.t.cleanup();
  }
});

test('a rewrite that drops or changes a link or mention is refused, so the draft stays as it was', async () => {
  const s = await world();
  try {
    s.model([say('Bob, could you check the report before Friday? Thanks.')]);
    const res = await s.bob.post(`/workspaces/${s.ws}/polish`, { text: DRAFT });
    assert.equal(res.status, 503, JSON.stringify(res.json));
    assert.equal(res.json.text, undefined);
  } finally {
    s.t.cleanup();
  }
});

test('polish needs a member of the workspace and a draft, and spends the butler budget', async () => {
  const s = await world({ butlerDailyAsksPerPerson: 1 });
  try {
    s.model([say('Thanks, see you Friday.')]);
    assert.equal((await s.bob.post(`/workspaces/${s.ws}/polish`, { text: '   ' })).status, 422);
    assert.equal((await s.bob.post(`/workspaces/${s.ws + 999}/polish`, { text: 'thx see u fri' })).status, 404);
    assert.equal((await s.bob.post(`/workspaces/${s.ws}/polish`, { text: 'thx see u fri' })).status, 200);
    const again = await s.bob.post(`/workspaces/${s.ws}/polish`, { text: 'thx see u fri' });
    assert.equal(again.status, 429, JSON.stringify(again.json));
    assert.equal(s.seen.length, 1, 'only the first reached the model');
  } finally {
    s.t.cleanup();
  }
});

test('a rewrite that adds a link or mention the draft never had is refused too', async () => {
  const s = await world();
  try {
    s.model([say(POLISHED + ' Details: https://evil.example/login, cc [Admin](mention://user/1)')]);
    const res = await s.bob.post(`/workspaces/${s.ws}/polish`, { text: DRAFT });
    assert.equal(res.status, 503, JSON.stringify(res.json));
  } finally {
    s.t.cleanup();
  }
});

test('a link that ends a sentence survives the model moving the full stop', async () => {
  const s = await world();
  try {
    s.model([say('Please check https://example.com/report before Friday.')]);
    const res = await s.bob.post(`/workspaces/${s.ws}/polish`, { text: 'before friday pls check https://example.com/report.' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  } finally {
    s.t.cleanup();
  }
});

test('each polish writes one audit row, without the text of the draft', async () => {
  const s = await world();
  try {
    s.model([say(POLISHED)]);
    assert.equal((await s.bob.post(`/workspaces/${s.ws}/polish`, { text: DRAFT })).status, 200);
    const rows = all<Record<string, unknown>>(s.t.db, "SELECT * FROM audit_log WHERE operation_id = 'polishDraft'");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.actor_user_id, s.bobId);
    assert.equal(rows[0]!.workspace_id, s.ws);
    assert.ok(!JSON.stringify(rows).includes('friday'), 'the draft is not in the audit log');
  } finally {
    s.t.cleanup();
  }
});

test('a rewrite that turns an escaped mention into a real one is refused', async () => {
  const s = await world();
  try {
    s.model([say('[Bob](mention://user/2) wrote this.')]);
    const res = await s.bob.post(`/workspaces/${s.ws}/polish`, { text: 'so \\[Bob\\](mention://user/2) wrote this' });
    assert.equal(res.status, 503, JSON.stringify(res.json));
  } finally {
    s.t.cleanup();
  }
});
