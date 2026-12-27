import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../../db/db.ts';
import { inviteUser } from '../../testing.ts';
import { syncPair } from './testkit.ts';

const fault = (status: number) => new Response('{}', { status, headers: { 'retry-after': '0' } });

type Pair = Awaited<ReturnType<typeof syncPair>>;

// The conversation as sync knows it here, and its messages.
const conversation = (p: Pair, twistId: number) =>
  one<{ local_id: number; suspended: string | null }>(p.a.db, "SELECT local_id, suspended FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", twistId);
const has = (p: Pair, content: string) => !!one(p.a.db, 'SELECT 1 FROM conversation_messages WHERE content = ?', content);

for (const [name, half] of [['the member list', 'current'], ['the list of removed members', 'removed']] as const) {
  for (const status of [429, 503]) {
    test(`chats with someone new wait while Twist answers ${status} to ${name}`, async () => {
      const p = await syncPair();
      const dan = await inviteUser(p.b, p.B.admin, p.B.workspace.id, 'dan@example.com');
      const inner = p.engine.options.fetch!;
      let failing = true;
      let failed = 0;
      p.engine.options.fetch = (async (input: any, init?: RequestInit) => {
        const url = new URL(String(input));
        if (!failing || !url.pathname.endsWith('/workspace_users/get')) return inner(input, init);
        if (!!url.searchParams.get('archived') === (half === 'removed')) {
          failed++;
          return fault(status);
        }
        const res = await inner(input, init) as Response;
        return half === 'removed' ? Response.json((await res.json() as any[]).filter((u) => u.id !== dan.user.id)) : res;
      }) as typeof fetch;
      const chats: number[] = [];
      for (const others of [[dan.user.id], [dan.user.id, p.benB.user.id]]) {
        const id = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: others })).json.conversation.id as number;
        await p.B.admin.post(`/conversations/${id}/messages`, { content: 'hello ' + chats.length });
        chats.push(id);
      }
      await p.cycle();
      assert.ok(failed > 0, 'control: the list was asked for');
      for (const id of chats) assert.equal(conversation(p, id)?.suspended ?? null, null);
      failing = false;
      p.engine.options.sweepEvery = 1;
      await p.cycle();
      for (const [n, id] of chats.entries()) {
        assert.equal(conversation(p, id)!.suspended, null);
        assert.ok(has(p, 'hello ' + n));
      }
      p.cleanup();
    });
  }
}

for (const status of [429, 503]) {
  test(`a message waits, and its chat goes on syncing, while Twist answers ${status} to who is in the chat`, async () => {
    const p = await syncPair();
    const id = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.benB.user.id] })).json.conversation.id as number;
    await p.B.admin.post(`/conversations/${id}/messages`, { content: 'first' });
    await p.cycle();
    const local = conversation(p, id)!.local_id;
    const inner = p.engine.options.fetch!;
    let failing = true;
    p.engine.options.fetch = (async (input: any, init?: RequestInit) =>
      (failing && new URL(String(input)).pathname.endsWith('/conversations/getone') ? fault(status) : inner(input, init))) as typeof fetch;
    assert.equal((await p.A.admin.post(`/conversations/${local}/messages`, { content: 'from here' })).status, 201);
    const sent = () => one<{ status: string }>(p.a.db, "SELECT status FROM twist_outbox WHERE kind = 'message' AND op = 'create'")!.status;
    await p.cycle();
    assert.equal(sent(), 'pending');
    assert.equal(conversation(p, id)!.suspended, null);
    failing = false;
    p.a.db.exec('UPDATE twist_outbox SET next_at = 0');
    await p.cycle();
    assert.equal(sent(), 'done');
    assert.ok(one(p.b.db, "SELECT 1 FROM conversation_messages WHERE content = 'from here'"));
    p.cleanup();
  });
}
