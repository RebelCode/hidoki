import { beforeEach, describe, expect, it } from 'vitest';
import { setTransport } from '../api/client.ts';
import { MockServer } from '../mock/server.ts';
import * as A from './actions.ts';
import { getState, resetState } from './store.ts';

let server: MockServer;

setTransport({
  fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const r = server.handle(init.method ?? 'GET', url.pathname + url.search, body);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  },
});

beforeEach(async () => {
  server = new MockServer();
  server.emit = () => {};
  resetState();
  await A.boot();
  await A.enterWorkspace(1);
});

const ch = (id: number) => getState().channels[id];

describe('channel management actions against the mock backend', () => {
  it('creates a private channel with members and default participants', async () => {
    const made = await A.createChannel({ name: 'Customer feedback', public: false, color: 4, userIds: [2, 3], useDefaultRecipients: true, defaultRecipients: [2], defaultGroups: [1] });
    const c = ch(made.id);
    expect(c.public).toBe(false);
    expect(c.color).toBe(4);
    expect(c.memberIds).toEqual([1, 2, 3]);
    expect(c.useDefaultRecipients).toBe(true);
    expect(c.defaultRecipients).toEqual([2]);
    expect(c.defaultGroups).toEqual([1]);
  });

  it('edits name, description, colour and defaults', async () => {
    expect(await A.updateChannel(2, { name: 'Eng', description: 'Builds', color: 9, useDefaultRecipients: true, defaultRecipients: [3] })).toBe(true);
    expect(ch(2)).toMatchObject({ name: 'Eng', description: 'Builds', color: 9, useDefaultRecipients: true, defaultRecipients: [3] });
  });

  it('adds and removes members', async () => {
    expect(await A.setChannelMembers(2, [1, 2, 3, 4, 5, 6])).toBe(true);
    expect(ch(2).memberIds).toContain(6);
    expect(await A.setChannelMembers(2, [1, 2, 3])).toBe(true);
    expect(ch(2).memberIds).toEqual([1, 2, 3]);
  });

  it('archives and unarchives', async () => {
    expect(await A.archiveChannel(2, true)).toBe(true);
    expect(ch(2).archived).toBe(true);
    expect(await A.archiveChannel(2, false)).toBe(true);
    expect(ch(2).archived).toBe(false);
  });

  it('deletes a channel and its threads from the store', async () => {
    expect(await A.deleteChannel(5)).toBe(true);
    expect(ch(5)).toBeUndefined();
  });

  it('leaves a public channel but keeps the last member of a private one', async () => {
    await A.channelAction(2, 'leave');
    expect(ch(2).isMember).toBe(false);
    await A.setChannelMembers(7, [1]);
    await A.channelAction(7, 'leave');
    expect(ch(7).isMember).toBe(true);
  });

  it('hides closed threads from the closed list until asked, and lists them on request', async () => {
    await A.loadChannelThreads(2);
    const all = getState().channelThreads[2].ids.map((id) => getState().threads[id]);
    expect(all.some((t) => t.closed)).toBe(true);
    await A.loadClosedChannelThreads(2);
    const closed = getState().channelClosed[2].ids.map((id) => getState().threads[id]);
    expect(closed.length).toBeGreaterThan(0);
    expect(closed.every((t) => t.closed)).toBe(true);
  });

  it('loads the Favorites tab from favorite channels only', async () => {
    await A.loadInboxFavorites(1);
    const list = getState().inboxFavorites;
    expect(list.status).toBe('ready');
    expect(list.ids.length).toBeGreaterThan(0);
    expect(list.ids.every((id) => getState().channels[getState().threads[id].channelId].favorited)).toBe(true);
  });

  it('marks everything in the inbox read, then done', async () => {
    await A.loadInbox('active', false, 1);
    expect(getState().inbox.active.ids.length).toBeGreaterThan(0);
    await A.markAllRead();
    expect(getState().inbox.active.ids.every((id) => getState().threads[id].lastReadObjIndex === getState().threads[id].lastObjIndex)).toBe(true);
    const ids = [...getState().inbox.active.ids];
    await A.markAllDone();
    expect(ids.every((id) => getState().threads[id].done)).toBe(true);
  });
});
