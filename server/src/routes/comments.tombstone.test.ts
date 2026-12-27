import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { VERSION_HEADER, CURRENT_VERSION } from '../api/versions.ts';
import { issueCredential } from '../auth/credentials.ts';
import { makeTestApp } from '../testing.ts';
import { newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

// A reference into `target` from a thread in the private channel, then that reference deleted.
async function deletedReference() {
  const w = await world(t);
  const url = (id: number) => `http://localhost:8080/w/${w.ws}/ch/${w.pub}/t/${id}`;
  const target = await newThread(w.cara, w.pub, { title: 'Target' });
  await newThread(w.bob, w.priv, { title: 'Hidden', content: `see ${url(target.id)}` });
  const ref = t.db.prepare("SELECT id FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'REFERENCE'").get(target.id) as { id: number };
  assert.ok(ref, 'the reference row was written');
  t.db.prepare('UPDATE comments SET mask = ? WHERE id = ?').run(JSON.stringify({ name: 'Bob via GitHub', avatar: 'https://x.test/a.png' }), ref.id);
  const live = async (client: typeof w.bob) => ((await client.get(`/threads/${target.id}/comments`)).json.comments as any[]).find((c) => c.id === ref.id);
  const before = { forBob: await live(w.bob), forDan: await live(w.dan) };
  t.db.prepare('UPDATE comments SET deleted = 1 WHERE id = ?').run(ref.id);
  return { w, target, refId: ref.id, before };
}

const tombstoneOf = async (client: { req: (...a: any[]) => Promise<{ json: any }> }, threadId: number, refId: number, v1 = false) => {
  const res = await client.req('GET', `/threads/${threadId}/comments?includeDeleted=1`, undefined, { [VERSION_HEADER]: v1 ? CURRENT_VERSION : 'legacy' });
  const list = (v1 ? res.json.data : res.json.comments) as any[];
  return list.find((c) => c.id === refId);
};

test('a deleted reference keeps its author hidden from a reader who could not see it live', async () => {
  const { w, target, refId, before } = await deletedReference();
  assert.equal(before.forDan.creator, null, 'control: live, the reference hides its author from dan');
  assert.equal(before.forBob.creator, w.ids.bob, 'control: live, bob sees his own reference');
  for (const v1 of [false, true]) {
    const forDan = await tombstoneOf(w.dan as any, target.id, refId, v1);
    assert.equal(forDan.deleted, true);
    assert.equal(forDan.creator, null, `dan's tombstone hides the author (v1=${v1})`);
    assert.equal(forDan.mask, null, `dan's tombstone hides the poster mask too (v1=${v1})`);
    assert.equal(forDan.content, undefined);
    assert.equal(forDan.systemMessage, undefined);
    const forBob = await tombstoneOf(w.bob as any, target.id, refId, v1);
    assert.equal(forBob.creator, w.ids.bob, `control: bob's tombstone keeps the author (v1=${v1})`);
    assert.equal(forBob.mask.name, 'Bob via GitHub');
  }
});

test('a narrow credential gets the same redaction on a tombstone as on the live row', async () => {
  const { w, target, refId } = await deletedReference();
  const { token } = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['threads:read'], workspaceId: w.ws, channelIds: [w.pub] });
  const key = t.client();
  key.bearer = token;
  key.csrf = false;
  for (const v1 of [false, true]) {
    const row = await tombstoneOf(key as any, target.id, refId, v1);
    assert.ok(row, `the tombstone is listed (v1=${v1})`);
    assert.equal(row.creator, null, `a key fenced to the public channel can't learn who referenced it from the private one (v1=${v1})`);
    assert.equal(row.mask, null);
    assert.equal(row.content, undefined);
  }
  const full = (await w.bob.get(`/threads/${target.id}/comments?includeDeleted=1`)).json.comments.find((c: any) => c.id === refId);
  assert.equal(full.creator, w.ids.bob, 'control: bob\'s own session still sees his reference');
});
