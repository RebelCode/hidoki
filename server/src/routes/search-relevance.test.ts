import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import type { DB } from '../db/db.ts';
import { indexMessage, searchContent, unindex, unindexThread, workspaceToken } from '../services/search-index.ts';
import { makeApiApp } from '../api/testkit.ts';
import { comment, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeApiApp>;
beforeEach(() => (t = makeApiApp()));
afterEach(() => t.cleanup());

type W = Awaited<ReturnType<typeof world>>;
const YEAR = 365 * 86400;
const now = () => Math.floor(Date.now() / 1000);

function age(threadId: number, years: number) {
  const at = now() - years * YEAR;
  t.db.prepare('UPDATE threads SET posted_at = ? WHERE id = ?').run(at, threadId);
  t.db.prepare('UPDATE comments SET posted_at = ? WHERE thread_id = ?').run(at, threadId);
}

async function hits(w: W, q: string, extra = '') {
  const res = await w.admin.get(`/workspaces/${w.ws}/search?q=${encodeURIComponent(q)}${extra}`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.results as { kind: string; id: number; threadId?: number; snippet: string; postedAt: number }[];
}

// Thread ids in the order the web shows them: one row per thread.
const threads = (rows: { threadId?: number }[]) => [...new Set(rows.map((r) => r.threadId))];

test('the old thread that matches best comes first, ahead of newer passing mentions', async () => {
  const w = await world(t as never);
  const old = await newThread(w.bob, w.pub, { title: 'Pricing strategy experiment', content: 'Trying annual billing for Kestrel this quarter' });
  age(old.id, 3);
  for (let i = 0; i < 6; i++) await newThread(w.bob, w.pub, { title: `Weekly update ${i}`, content: 'The pricing page needs a new screenshot' });

  assert.equal(threads(await hits(w, 'kestrel pricing experiment'))[0], old.id);
  assert.equal(threads(await hits(w, 'pricing experiments'))[0], old.id, 'plural of a title word');
  assert.equal(threads(await hits(w, 'kestrel pricing zebra'))[0], old.id, 'a wrong word does not hide the thread');

  const newest = await hits(w, 'pricing', '&sort=newest');
  assert.equal(newest.length, 7);
  assert.deepEqual(newest.map((h) => h.postedAt), newest.map((h) => h.postedAt).sort((a, b) => b - a), 'newest first');
  assert.deepEqual(threads(await hits(w, 'kestrel pricing experiment', '&sort=newest')), [old.id], 'newest first still needs every word');
  assert.deepEqual(await hits(w, 'kestrel pricing zebra', '&sort=newest'), []);
});

test('words match as prefixes, stems, near spellings and split compounds', async () => {
  const w = await world(t as never);
  const migration = await newThread(w.bob, w.pub, { title: 'Database migration plan', content: 'Move the tables over the weekend' });
  const invoice = await newThread(w.bob, w.pub, { title: 'Invoice template', content: 'Use the new logo' });
  const interviews = await newThread(w.bob, w.pub, { title: 'Customer interviews', content: 'Notes from talking to five customers' });
  await newThread(w.bob, w.pub, { title: 'Customer churn', content: 'Which customer left and why' });
  const addon = await newThread(w.bob, w.pub, { title: 'Licensing', content: 'The add-on stops working after renewal' });
  const docs = await newThread(w.bob, w.pub, { title: 'Updating the docs', content: 'Screenshots are stale' });
  for (const id of [migration.id, invoice.id, interviews.id, addon.id, docs.id]) age(id, 2);

  assert.equal(threads(await hits(w, 'migr'))[0], migration.id, 'part of a word');
  assert.equal(threads(await hits(w, 'invoices'))[0], invoice.id, 'plural finds the singular');
  assert.equal(threads(await hits(w, 'docs updated'))[0], docs.id, '"updated" finds "updating"');
  assert.equal(threads(await hits(w, 'custmer interviews'))[0], interviews.id, 'a misspelling');
  assert.equal(threads(await hits(w, 'addon'))[0], addon.id, '"addon" finds "add-on"');
  const marked = (await hits(w, 'custmer interviews'))[0]!;
  assert.match(marked.snippet, /<mark>Customer<\/mark> <mark>interviews<\/mark>/, 'the snippet marks the word the misspelling found');
});

test('a thread titled with the words outranks a newer comment that mentions them', async () => {
  const w = await world(t as never);
  const titled = await newThread(w.bob, w.pub, { title: 'Pelican budget', content: 'Numbers inside' });
  age(titled.id, 4);
  const chat = await newThread(w.bob, w.pub, { title: 'Random chat', content: 'Anything goes' });
  const c = await comment(w.cara, chat.id, { content: 'what about the pelican budget?' });

  const rows = await hits(w, 'pelican budget');
  assert.deepEqual(threads(rows), [titled.id, chat.id]);
  assert.deepEqual(rows.map((r) => `${r.kind}:${r.id}`), [`thread:${titled.id}`, `comment:${c.id}`]);
});

test('one busy thread does not fill the page, and every hit is still there', async () => {
  const w = await world(t as never);
  const busy = await newThread(w.bob, w.pub, { title: 'Standup', content: 'kiwi deploy notes' });
  for (let i = 0; i < 12; i++) await comment(w.cara, busy.id, { content: `kiwi deploy notes, day ${i}` });
  const other = await newThread(w.bob, w.pub, { title: 'Kiwi deploy checklist', content: 'Steps' });
  age(other.id, 2);

  const top = await hits(w, 'kiwi deploy', '&limit=2');
  assert.deepEqual(threads(top).sort(), [busy.id, other.id].sort(), 'the first two hits are two threads');
  assert.equal(threads(top)[0], other.id, 'the title match leads');

  const all = await hits(w, 'kiwi deploy');
  assert.equal(all.length, 14);
  const paged = [];
  for (let offset = 0; offset < 20; offset += 5) paged.push(...(await hits(w, 'kiwi deploy', `&limit=5&offset=${offset}`)));
  assert.deepEqual(paged.map((r) => `${r.kind}:${r.id}`), all.map((r) => `${r.kind}:${r.id}`), 'offset pages line up');
});

test("a person's name finds what they wrote", async () => {
  const w = await world(t as never);
  t.db.prepare('UPDATE users SET name = ? WHERE id = ?').run('Cara Lopez', w.ids.cara);
  t.db.prepare('UPDATE users SET name = ? WHERE id = ?').run('Bob Smith', w.ids.bob);
  const hers = await newThread(w.cara, w.pub, { title: 'Roadmap thoughts', content: 'A roadmap draft' });
  age(hers.id, 2);
  const his = await newThread(w.bob, w.pub, { title: 'Roadmap review', content: 'A roadmap draft' });

  assert.equal(threads(await hits(w, 'cara roadmap'))[0], hers.id);
  assert.equal(threads(await hits(w, 'roadmap bob'))[0], his.id);
});

test('the v1 API pages best match by cursor and keeps newest first on request', async () => {
  const w = await world(t as never);
  for (let i = 0; i < 5; i++) {
    const th = await newThread(w.bob, w.pub, { title: i === 2 ? 'Heron migration' : `Note ${i}`, content: 'heron sighting' });
    await comment(w.cara, th.id, { content: 'heron again' });
    age(th.id, 5 - i);
  }
  const token = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['search:read', 'threads:read'] }).token;
  const get = async (url: string) => {
    const res = await t.app.request(`/api/v1/workspaces/${w.ws}/search?${url}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    return (await res.json()) as { data: { kind: string; id: number; title: string; postedAt: number }[]; nextCursor: string | null };
  };
  const pageAll = async (url: string) => {
    const out = [];
    for (let cursor: string | null = '', i = 0; cursor !== null && i < 20; i++) {
      const res = await get(url + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''));
      out.push(...res.data);
      cursor = res.nextCursor;
    }
    return out.map((h) => `${h.kind}:${h.id}`);
  };

  const best = await get('q=heron%20migration');
  assert.equal(best.data[0]!.title, 'Heron migration');
  assert.deepEqual(await pageAll('q=heron&limit=3'), await pageAll('q=heron'));
  const newest = await get('q=heron&sort=newest');
  assert.deepEqual(newest.data.map((h) => h.postedAt), newest.data.map((h) => h.postedAt).sort((a, b) => b - a));
  assert.deepEqual(await pageAll('q=heron&sort=newest&limit=3'), await pageAll('q=heron&sort=newest'));

  const first = await get('q=heron&limit=2');
  const res = await t.app.request(`/api/v1/workspaces/${w.ws}/search?q=heron&sort=newest&limit=2&cursor=${first.nextCursor}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 422, 'a best-match cursor does not page the newest-first order');
});

// Another workspace's posts sit in the same index: give it thousands of words this one also uses.
function crowdAnotherWorkspace(words: string, count: number) {
  for (let i = 0; i < count; i++) indexMessage(t.db, { id: 900_000 + i, workspace_id: 987_654, conversation_id: 1, content: words });
}

test("another workspace's words never shape this one's spellings or ranking", async () => {
  const w = await world(t as never);
  const feedback = await newThread(w.bob, w.pub, { title: 'Feedback round', content: 'One customer asked for exports' });
  const rare = await newThread(w.bob, w.pub, { title: 'Zeta notes', content: 'zeta' });
  const common = await newThread(w.bob, w.pub, { title: 'Omega notes', content: 'omega' });
  await newThread(w.bob, w.pub, { title: 'More omega', content: 'omega again' });
  const before = await hits(w, 'zeta omega');
  assert.equal(threads(before)[0], rare.id, 'the word rarer here ranks first');

  crowdAnotherWorkspace('customer customer zeta', 300);
  assert.deepEqual(await hits(w, 'zeta omega'), before, 'ranking is unchanged by the other workspace');
  assert.deepEqual(await hits(w, 'custmer'), [], 'no spelling taken from the other workspace');

  await newThread(w.bob, w.pub, { title: 'Customer call', content: 'customer wants a refund' });
  assert.ok(threads(await hits(w, 'custmer')).includes(feedback.id), 'control: once this workspace uses the word, the spelling works');
  assert.ok(common.id > 0);
});

test('best-match paging stops at a fixed depth and rejects cursors outside it', async () => {
  const w = await world(t as never);
  for (let i = 0; i < 3; i++) await newThread(w.bob, w.pub, { title: `Heron ${i}`, content: 'heron' });
  assert.equal((await hits(w, 'heron', '&offset=-5')).length, 3, 'a negative offset reads from the start');
  assert.deepEqual(await hits(w, 'heron', '&offset=1000000000'), [], 'a huge offset finds nothing, quickly');

  const token = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['search:read', 'threads:read'] }).token;
  const get = (query: string) => t.app.request(`/api/v1/workspaces/${w.ws}/search?${query}`, { headers: { authorization: `Bearer ${token}` } });
  const first = (await (await get('q=heron&limit=1')).json()) as { nextCursor: string };
  const issued = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'));
  const forge = (k: number[]) => Buffer.from(JSON.stringify({ ...issued, k })).toString('base64url');
  assert.equal((await get(`q=heron&limit=1&cursor=${forge([2])}`)).status, 200, 'control: a cursor in range');
  assert.equal((await get(`q=heron&limit=1&cursor=${forge([-1])}`)).status, 422);
  assert.equal((await get(`q=heron&limit=1&cursor=${forge([1_000_000_000])}`)).status, 422);
});

// The database, with a count of the full-text lookups run through it.
function countingLookups(db: DB) {
  let n = 0;
  const bind = (target: object, key: string | symbol) => {
    const v = Reflect.get(target, key);
    return typeof v === 'function' ? v.bind(target) : v;
  };
  const proxy = new Proxy(db, {
    get(target, key) {
      if (key !== 'prepare') return bind(target, key);
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!/\bMATCH\b/.test(sql)) return stmt;
        return new Proxy(stmt, {
          get(s, k) {
            if (k !== 'all') return bind(s, k);
            return (...args: never[]) => (n++, s.all(...args));
          },
        });
      };
    },
  });
  return { db: proxy, count: () => n };
}

test('a post leaves the index by its rowid, never by scanning the index', async () => {
  const w = await world(t as never);
  const thread = await newThread(w.bob, w.pub, { title: 'Heron notes', content: 'heron by the lake' });
  const note = await comment(w.cara, thread.id, { content: 'heron again' });
  await comment(w.cara, thread.id, { content: 'and once more' });

  const statements: string[] = [];
  const traced = new Proxy(t.db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => (statements.push(sql), target.prepare(sql));
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  unindex(traced, 'comment', note.id);
  unindexThread(traced, thread.id);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM search_refs').get()!.n, 0, 'every post left the index');

  // The full-text table itself, not search_refs, search_terms or search_content.
  const plans = statements.filter((sql) => /\bsearch\b/.test(sql))
    .map((sql) => (t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(' | '));
  assert.ok(plans.some((p) => /VIRTUAL TABLE INDEX \d+:=/.test(p)), `control: a rowid lookup ran: ${plans.join(' || ')}`);
  for (const plan of plans) assert.doesNotMatch(plan, /VIRTUAL TABLE INDEX \d+:( \||$)/, 'no statement reads the whole index');
});

// Which of these words the workspace's spelling list still holds.
const termsHeld = (workspaceId: number, ...words: string[]) => (t.db.prepare(
  'SELECT term FROM search_terms WHERE workspace_id = ? AND term IN (SELECT value FROM json_each(?)) ORDER BY term',
).all(workspaceId, JSON.stringify(words)) as { term: string }[]).map((r) => r.term);

test('edited, deleted and erased posts leave none of their words in the spelling list', async () => {
  const w = await world(t as never);
  const trip = await newThread(w.bob, w.pub, { title: 'Zanzibar trip', content: 'flights to zanzibar' });
  const first = await comment(w.cara, trip.id, { content: 'quixotic plan, marmoset included' });
  const second = await comment(w.cara, trip.id, { content: 'quixotic again' });
  assert.deepEqual(termsHeld(w.ws, 'marmoset', 'quixotic', 'zanzibar'), ['marmoset', 'quixotic', 'zanzibar'], 'control: the words are listed');

  assert.equal((await w.cara.patch(`/comments/${first.id}`, { content: 'quixotic plan' })).status, 200);
  assert.deepEqual(termsHeld(w.ws, 'marmoset', 'quixotic'), ['quixotic'], 'an edit drops a word no post holds any more');
  assert.equal((await w.cara.del(`/comments/${first.id}`)).status, 200);
  assert.deepEqual(termsHeld(w.ws, 'quixotic'), ['quixotic'], 'a word another post still holds stays');
  assert.equal((await w.cara.del(`/comments/${second.id}`)).status, 200);
  assert.deepEqual(termsHeld(w.ws, 'quixotic'), []);
  assert.equal((await w.bob.del(`/threads/${trip.id}`)).status, 200);
  assert.deepEqual(termsHeld(w.ws, 'zanzibar', 'flights'), []);

  const channel = await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Temp', userIds: [w.ids.bob] });
  assert.equal(channel.status, 201);
  const inside = await newThread(w.bob, channel.json.channel.id, { title: 'Pangolin', content: 'pangolin notes' });
  await comment(w.bob, inside.id, { content: 'axolotl sighting' });
  assert.deepEqual(termsHeld(w.ws, 'axolotl', 'pangolin'), ['axolotl', 'pangolin'], 'control: listed before the channel goes');
  assert.equal((await w.admin.del(`/channels/${channel.json.channel.id}`)).status, 200);
  assert.deepEqual(termsHeld(w.ws, 'axolotl', 'pangolin', 'sighting'), [], 'deleting a channel drops its words');
});

test("another workspace's near spellings can't crowd out this one's", async () => {
  const w = await world(t as never);
  const call = await newThread(w.bob, w.pub, { title: 'Customer call', content: 'customer wants a refund' });
  await newThread(w.bob, w.pub, { title: 'Feedback round', content: 'One customer asked for exports' });
  const lookups = () => {
    const c = countingLookups(t.db);
    searchContent(c.db, { userId: w.ids.bob, workspaceId: w.ws, q: 'custmer', limit: 30 });
    return c.count();
  };
  assert.ok(threads(await hits(w, 'custmer')).includes(call.id), 'control: the misspelling finds the thread');
  const before = lookups();

  // Words one letter from "custmer" that sort ahead of "customer", used only in another workspace.
  crowdAnotherWorkspace('castmer cbstmer ccstmer cdstmer cestmer cfstmer cgstmer chstmer', 3);
  assert.ok(threads(await hits(w, 'custmer')).includes(call.id), 'still found once the other workspace has closer-sorting spellings');
  assert.equal(lookups(), before, "the other workspace's words add no lookups");
});

test("a busy workspace can't push this one's matches out of the index lookup", async () => {
  const w = await world(t as never);
  const mine = await newThread(w.bob, w.pub, { title: 'Quokka sightings', content: 'quokka on the trail' });
  assert.deepEqual(threads(await hits(w, 'quokka')), [mine.id], 'control: found before the other workspace posts');

  // More than any fixed scan window, all newer than this workspace's post and all matching it.
  t.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101000)
    INSERT INTO search (kind, ref_id, workspace_id, scope_id, title, body, workspace)
    SELECT 'message', 900000 + i, 987654, 1, '', 'quokka quokka', ? FROM n`).run(workspaceToken(987654));
  assert.deepEqual(threads(await hits(w, 'quokka')), [mine.id]);
  assert.deepEqual(threads(await hits(w, 'quokka sightings')), [mine.id]);
});

test('a query of long words runs a bounded number of index lookups', async () => {
  const w = await world(t as never);
  const base = 'qwrtzpkdghjmnbvcxlfwrtzpkdghjk';
  // Eight long words, and every head and tail of each one as a word of its own, so every split point
  // has both halves in this workspace's word list.
  const words = Array.from({ length: 8 }, (_, k) => base.slice(k) + base.slice(0, k) + 'k');
  const pieces = words.flatMap((word) => Array.from({ length: word.length - 3 }, (_, i) => [word.slice(0, i + 2), word.slice(i + 2)]).flat());
  await newThread(w.bob, w.pub, { title: 'Glossary', content: pieces.join(' ') });

  const short = countingLookups(t.db);
  searchContent(short.db, { userId: w.ids.bob, workspaceId: w.ws, q: 'glossary', limit: 30 });
  assert.ok(short.count() > 0, 'control: lookups are counted');

  const long = countingLookups(t.db);
  searchContent(long.db, { userId: w.ids.bob, workspaceId: w.ws, q: words.join(' '), limit: 30 });
  assert.ok(long.count() <= 80, `${long.count()} lookups for one query`);

  const medium = countingLookups(t.db);
  searchContent(medium.db, { userId: w.ids.bob, workspaceId: w.ws, q: words.map((word) => word.slice(0, 20)).join(' '), limit: 30 });
  assert.ok(medium.count() <= 80, `${medium.count()} lookups for twenty-letter words`);
});

