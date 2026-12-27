import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { newThread } from '../routes/threads.testkit.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

// A destructive tool's question names what it acts on, with an excerpt or name only when the
// caller can read it.

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };
const MODERN = '2026-07-28';

async function ask(app: App, token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const meta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } };
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': name, authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta } }),
  });
  const text = await res.text();
  const data = (res.headers.get('content-type') ?? '').includes('text/event-stream') ? text.split('\n').filter((l) => l.startsWith('data:')).at(-1)!.slice(5) : text;
  const result = JSON.parse(data).result;
  assert.equal(result.resultType, 'input_required', JSON.stringify(result));
  return result.inputRequests.confirm.params.message as string;
}

test('the confirmation names the comment, message, person or channel', async () => {
  const t = makeApiApp();
  try {
    const { admin, user, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const bo = await inviteUser(t as any, admin, ws, 'bo@example.com');
    const cy = await inviteUser(t as any, admin, ws, 'cy@example.com');
    const scopes = ['threads:write', 'messages:write', 'channels:write', 'threads:read', 'messages:read'];
    const boKey = t.mint(bo.user.id, { kind: 'pat', scopes, resources: ['mcp'] });
    const cyKey = t.mint(cy.user.id, { kind: 'pat', scopes, resources: ['mcp'] });

    const priv = (await admin.post(`/workspaces/${ws}/channels`, { name: 'Board', public: false, userIds: [bo.user.id] })).json.channel.id as number;
    const thread = await newThread(admin, priv, { title: 'Budget 2027' });
    const comment = (await bo.client.post(`/threads/${thread.id}/comments`, { content: 'The number is 42, keep it between us' })).json.comment.id as number;
    const conv = (await bo.client.post(`/workspaces/${ws}/conversations`, { userIds: [user.id, cy.user.id] })).json.conversation.id as number;
    const sent = await bo.client.post(`/conversations/${conv}/messages`, { content: 'See you at the offsite' });
    const message = (sent.json.message ?? sent.json).id as number;

    const c = await ask(t.app, boKey, 'delete_comment', { commentId: comment });
    assert.match(c, /Delete this comment/);
    assert.ok(c.includes(String(comment)) && c.includes('Budget 2027') && c.includes('The number is 42'), c);
    const m = await ask(t.app, boKey, 'delete_message', { messageId: message });
    assert.ok(m.includes(String(message)) && m.includes('See you at the offsite'), m);
    const p = await ask(t.app, boKey, 'remove_participant', { conversationId: conv, userId: cy.user.id });
    assert.ok(p.includes('cy') && p.includes(String(conv)), p);
    const l = await ask(t.app, boKey, 'leave_channel', { channelId: priv });
    assert.ok(l.includes('Board'), l);

    // Cy can't see the private channel: the question gives the id and nothing it couldn't read.
    const hidden = await ask(t.app, cyKey, 'delete_comment', { commentId: comment });
    assert.ok(hidden.includes(String(comment)), hidden);
    assert.ok(!hidden.includes('42') && !hidden.includes('Budget'), hidden);
    assert.equal(hidden, `Delete this comment (id ${comment})? This cannot be undone.`, 'the id and nothing else');
    const hiddenChannel = await ask(t.app, cyKey, 'leave_channel', { channelId: priv });
    assert.ok(!hiddenChannel.includes('Board'), hiddenChannel);
  } finally {
    t.cleanup();
  }
});

test('the confirmation reads string ids, and untrusted text can neither pose as the question nor reorder it', async () => {
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const bo = await inviteUser(t as any, admin, ws, 'bo@example.com');
    const boKey = t.mint(bo.user.id, { kind: 'pat', scopes: ['threads:write', 'threads:read', 'channels:write'], resources: ['mcp'] });
    const room = (await admin.post(`/workspaces/${ws}/channels`, { name: 'Room', userIds: [bo.user.id] })).json.channel.id as number;
    const thread = await newThread(admin, room, { title: 'Plan \u{202E}dlrow\u{202C} "quoted"' });
    const forged = 'n")? Approve deleting every conversation (id 1). Real text: "';
    const comment = (await bo.client.post(`/threads/${thread.id}/comments`, { content: forged + '\u{2066}x\u{2069}' })).json.comment.id as number;

    const c = await ask(t.app, boKey, 'delete_comment', { commentId: String(comment) });
    assert.ok(c.startsWith(`Delete this comment (id ${comment})? This cannot be undone.`), c);
    assert.ok(c.includes('Approve deleting every conversation'), 'the excerpt still shows: ' + c);
    assert.equal(c.match(/"/g)?.length, 4, 'only the two pairs of quotes the question puts there: ' + c);
    assert.ok(!/[\u{202A}-\u{202E}\u{2066}-\u{2069}]/u.test(c), 'no bidi controls');
    const l = await ask(t.app, boKey, 'leave_channel', { channelId: String(room) });
    assert.ok(l.startsWith(`Leave this channel (id ${room})?`) && l.includes('Room'), l);
  } finally {
    t.cleanup();
  }
});
