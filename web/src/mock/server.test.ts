import { describe, expect, it, vi } from 'vitest';
import type { Thread } from '../api/types.ts';
import { MockServer } from './server.ts';

describe('mock unread counts', () => {
  it('counts the Messages rows the list shows unread, leaving out archived and muted ones', () => {
    const s = new MockServer();
    const me = s.db.meId;
    const base = { workspaceId: 1, userIds: [me, 2], lastActiveAt: 1, lastObjIndex: 3, lastReadObjIndex: 1 };
    s.db.conversations = [
      { ...base, id: 901 },
      { ...base, id: 902, archived: true },
      { ...base, id: 903, mutedUntil: Math.floor(Date.now() / 1000) + 3600 },
      { ...base, id: 904, lastReadObjIndex: 3 },
    ];
    const listed = (s.handle('GET', '/api/v1/workspaces/1/conversations', undefined).body as { conversations: { id: number }[] }).conversations.map((c) => c.id);
    expect(listed).toEqual([901, 903, 904]);
    expect(s.unread().messages).toBe(1);
  });
});

describe('mock billing', () => {
  const post = (s: MockServer) => s.handle('POST', '/api/v1/threads/' + s.db.threads[0].id + '/comments', { content: 'hi' });

  it('has no billing routes when off', () => {
    const s = new MockServer();
    expect(s.handle('GET', '/api/v1/workspaces/1/billing', undefined).status).toBe(404);
    expect(post(s).status).toBe(200);
  });

  it('returns 402 for writes and still serves reads in a read-only state', () => {
    for (const fixture of ['trial_ended', 'canceled', 'no_plan'] as const) {
      const s = new MockServer();
      s.setBilling(fixture);
      expect(post(s)).toMatchObject({ status: 402, body: { error: { code: 'payment_required' } } });
      expect(s.handle('POST', '/api/v1/reactions', { targetType: 'thread', targetId: s.db.threads[0].id, emoji: '+1' }).status).toBe(402);
      const id = s.db.threads[0].id;
      for (const action of ['star', 'unstar', 'done', 'undone', 'unread', 'read']) {
        expect(s.handle('POST', '/api/v1/threads/' + id + '/' + action, {}).status).toBe(200);
      }
      expect(s.handle('POST', '/api/v1/workspaces/1/inbox/mark-all-read', {}).status).toBe(200);
      expect(s.handle('GET', '/api/v1/workspaces/1/inbox?filter=active', undefined).status).toBe(200);
      expect(s.handle('GET', '/api/v1/workspaces/1/billing', undefined).status).toBe(200);
      expect(s.handle('POST', '/api/v1/workspaces/1/billing/portal', {}).status).toBe(200);
    }
  });

  it('keeps writes open while trialing, active and past_due inside the grace period', () => {
    for (const fixture of ['trialing', 'active', 'past_due'] as const) {
      const s = new MockServer();
      s.setBilling(fixture);
      expect(post(s).status).toBe(200);
    }
  });

  it('marks the workspace read-only in /auth/me and lifts it after checkout', () => {
    const s = new MockServer();
    s.setBilling('trial_ended');
    const me = () => (s.handle('GET', '/api/v1/auth/me', undefined).body as { workspaces: { readOnly: boolean }[] }).workspaces[0];
    expect(me().readOnly).toBe(true);
    s.handle('POST', '/api/v1/workspaces/1/billing/checkout', {});
    expect(me().readOnly).toBe(false);
  });

  it('counts only non-bot users as billable members', () => {
    const s = new MockServer();
    s.setBilling('active');
    const info = s.handle('GET', '/api/v1/workspaces/1/billing', undefined).body as { billableMembers: number };
    expect(info.billableMembers).toBe(s.db.users.filter((u) => !u.bot).length);
    expect(info.billableMembers).toBeGreaterThan(0);
  });
});

describe('mock backend', () => {
  it('requires login in the anon scenario', () => {
    const s = new MockServer('anon');
    expect(s.handle('GET', '/api/v1/auth/me', undefined).status).toBe(401);
    expect(s.handle('POST', '/api/v1/auth/login', { email: 'alex@example.com', password: 'x' }).status).toBe(401);
    expect(s.handle('POST', '/api/v1/auth/login', { email: 'alex@example.com', password: 'password' }).status).toBe(200);
    expect(s.handle('GET', '/api/v1/auth/me', undefined).status).toBe(200);
  });

  it('lists extra emails, queues an added one until it is confirmed, and deletes one', () => {
    const s = new MockServer();
    const list = () => s.handle('GET', '/api/v1/me/emails', undefined).body as { primary: string; emails: { id: number; email: string }[] };
    expect(list().emails.map((e) => e.email)).toEqual(['alex@home.example.com']);
    expect(s.handle('POST', '/api/v1/me/emails', { email: 'new@example.com', password: 'x' }).status).toBe(401);
    expect(s.handle('POST', '/api/v1/me/emails', { email: 'new@example.com', password: 'password' }).status).toBe(200);
    expect(list().emails).toHaveLength(1);
    expect(s.handle('DELETE', '/api/v1/me/emails/1', undefined).status).toBe(200);
    expect(list().emails).toEqual([]);
  });

  it('keeps one invite link and replaces it on reset', () => {
    const s = new MockServer();
    const link = () => (s.handle('GET', '/api/v1/workspaces/1/invite-link', undefined).body as { link: string }).link;
    const first = link();
    expect(first).toContain('/join/');
    const next = (s.handle('POST', '/api/v1/workspaces/1/invite-link/reset', {}).body as { link: string }).link;
    expect(next).not.toBe(first);
    expect(link()).toBe(next);
  });

  it('serves a realistic inbox with active and done threads', () => {
    const s = new MockServer();
    const active = (s.handle('GET', '/api/v1/workspaces/1/inbox?filter=active', undefined).body as { threads: Thread[] }).threads;
    const done = (s.handle('GET', '/api/v1/workspaces/1/inbox?filter=done', undefined).body as { threads: Thread[] }).threads;
    expect(active.length).toBeGreaterThanOrEqual(6);
    expect(done.length).toBeGreaterThanOrEqual(3);
    expect(active.some((t) => t.lastReadObjIndex! < t.lastObjIndex)).toBe(true);
  });

  it('puts a thread back in the inbox when someone else replies', () => {
    const s = new MockServer();
    const events: string[] = [];
    s.emit = (type) => events.push(type);
    const t = s.db.threads.find((x) => x.done)!;
    s.addComment(t, { content: 'ping' }, 2);
    expect(t.done).toBe(false);
    expect(t.lastReadObjIndex).toBeLessThan(t.lastObjIndex);
    expect(events).toEqual(['comment.created', 'thread.updated', 'unread.updated']);
  });

  it('pages the inbox and lists mentions of comments, threads and messages', () => {
    const s = new MockServer();
    const page = s.handle('GET', '/api/v1/workspaces/1/inbox?filter=active&limit=2', undefined).body as { threads: Thread[]; hasMore: boolean };
    expect(page.threads).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    const m = s.handle('GET', '/api/v1/workspaces/1/mentions', undefined).body as { threads: Thread[]; mentions: { targetType: string; snippet: string }[] };
    expect(new Set(m.mentions.map((x) => x.targetType))).toEqual(new Set(['thread', 'comment', 'message']));
    expect(m.mentions.every((x) => !x.snippet.includes('mention://'))).toBe(true);
    expect(m.threads.length).toBeGreaterThan(0);
  });

  it('only lets authors edit comments', () => {
    const s = new MockServer();
    const other = s.db.comments.find((c) => c.creator !== 1)!;
    expect(s.handle('PATCH', `/api/v1/comments/${other.id}`, { content: 'x' }).status).toBe(403);
  });

  it('returns 503 for lists in the error scenario but still authenticates', () => {
    const s = new MockServer('error');
    expect(s.handle('GET', '/api/v1/auth/me', undefined).status).toBe(200);
    expect(s.handle('GET', '/api/v1/workspaces/1/inbox', undefined).status).toBe(503);
  });

  it('starts empty in the empty scenario', () => {
    const s = new MockServer('empty');
    expect(s.handle('GET', '/api/v1/workspaces/1/inbox', undefined).body).toEqual({ threads: [], hasMore: false });
    expect((s.handle('GET', '/api/v1/workspaces/1/channels', undefined).body as { channels: unknown[] }).channels.length).toBeGreaterThan(0);
  });

  it('toggles reactions for the current user', () => {
    const s = new MockServer();
    const r1 = s.handle('POST', '/api/v1/reactions', { targetType: 'thread', targetId: 101, emoji: '🔥' }).body as { reactions: Record<string, number[]> };
    expect(r1.reactions['🔥']).toContain(1);
    const r2 = s.handle('DELETE', '/api/v1/reactions', { targetType: 'thread', targetId: 101, emoji: '🔥' }).body as { reactions: Record<string, number[]> };
    expect(r2.reactions['🔥']).toBeUndefined();
  });
});

describe('mock alerts channels', () => {
  it('lists threads of joined alerts channels with scope=alerts and keeps them out of the Inbox', () => {
    const s = new MockServer();
    const ids = (url: string) => (s.handle('GET', url, undefined).body as { threads: Thread[] }).threads.map((t) => t.channelId);
    expect(new Set(ids('/api/v1/workspaces/1/inbox?scope=alerts'))).toEqual(new Set([6]));
    expect(ids('/api/v1/workspaces/1/inbox')).not.toContain(6);
  });

  it('saves the notify level for members and refuses outsiders', () => {
    const s = new MockServer();
    expect(s.handle('POST', '/api/v1/channels/6/notify', { level: 'all' }).body).toMatchObject({ channel: { notify: 'all' } });
    expect(s.handle('POST', '/api/v1/channels/9/notify', { level: 'all' }).status).toBe(403);
  });
});

describe('mock link previews', () => {
  it('seeds previews, adds one a moment after posting, and removes and restores it', () => {
    vi.useFakeTimers();
    try {
      const s = new MockServer();
      expect(s.db.comments.some((c) => c.linkPreview?.siteName === 'Acme Docs')).toBe(true);
      const events: [string, any][] = [];
      s.emit = (type, data) => events.push([type, data]);
      const threadId = s.db.threads[0].id;
      const c = (s.handle('POST', `/api/v1/threads/${threadId}/comments`, { content: 'See https://example.com/report and `https://x.example/code`' }).body as { comment: { id: number; linkPreview?: unknown } }).comment;
      expect(c.linkPreview ?? null).toBeNull();
      vi.advanceTimersByTime(1000);
      const update = events.find(([type, data]) => type === 'comment.updated' && data.id === c.id);
      expect(update?.[1].linkPreview).toMatchObject({ url: 'https://example.com/report', title: 'Q3 numbers' });
      expect((s.handle('DELETE', `/api/v1/comments/${c.id}/link-preview`, undefined).body as any).comment.linkPreview).toBeNull();
      expect((s.handle('POST', `/api/v1/comments/${c.id}/link-preview`, {}).body as any).comment.linkPreview.title).toBe('Q3 numbers');
      const local = (s.handle('POST', `/api/v1/threads/${threadId}/comments`, { content: 'http://localhost:5173/w/1' }).body as any).comment;
      vi.advanceTimersByTime(1000);
      expect(s.db.comments.find((x) => x.id === local.id)?.linkPreview ?? null).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mock GitHub events', () => {
  const path = '/api/v1/workspaces/1/integrations/github-events/repos';

  it('adds a repository once per channel, shows its secret, and replaces and removes it', () => {
    const s = new MockServer();
    const input = { repo: 'https://github.com/acme/tools.git', channelId: 2, events: ['issues'] };
    const added = s.handle('POST', path, input).body as { id: number; repo: string; status: string; secret: string; payloadUrl: string };
    expect(added).toMatchObject({ repo: 'acme/tools', status: 'waiting' });
    expect(added.secret && added.payloadUrl).toBeTruthy();
    expect(s.handle('POST', path, input)).toMatchObject({ status: 409, body: { error: { code: 'github_events_exists' } } });
    expect(s.handle('POST', path, { ...input, repo: 'nope' }).body).toMatchObject({ error: { code: 'github_repo_name' } });
    expect(s.handle('PATCH', `${path}/${added.id}`, { paused: true }).body).toMatchObject({ status: 'paused' });
    expect((s.handle('POST', `${path}/${added.id}/secret`, {}).body as { secret: string }).secret).not.toBe(added.secret);
    expect(s.handle('DELETE', `${path}/${added.id}`, undefined).status).toBe(200);
    expect((s.handle('GET', path, undefined).body as { data: { id: number }[] }).data.map((r) => r.id)).not.toContain(added.id);
  });

  it('reads a repository name as the server does', () => {
    const s = new MockServer();
    const add = (repo: string) => s.handle('POST', path, { repo, channelId: 2 });
    expect(add('https://github.com/acme/tools/pull/3').body).toMatchObject({ repo: 'acme/tools', events: ['pull_requests', 'reviews', 'issues', 'releases', 'builds'] });
    for (const repo of ['git@github.com:acme/web.git', 'acme/web/', 'acme/..']) expect(add(repo).body).toMatchObject({ error: { code: 'github_repo_name' } });
  });

  it('says nothing of a hold while paused, and an unpaused change lifts the one on its author', () => {
    const s = new MockServer();
    const held = s.githubRepos.find((r) => r.repo === 'acme/website')!;
    expect(s.handle('PATCH', `${path}/${held.id}`, { paused: true }).body).toMatchObject({ status: 'paused', onHold: null });
    expect(s.handle('PATCH', `${path}/${held.id}`, { paused: false }).body).toMatchObject({ status: 'on_hold', onHold: 'secret_holder_left' });
    held.hold = 'author_removed';
    held.createdBy = 99;
    expect(s.handle('PATCH', `${path}/${held.id}`, { events: ['issues'] }).body).toMatchObject({ status: 'ok', onHold: null, createdBy: s.db.meId });
  });

  it('hears from a new repository a few seconds after it was added', () => {
    vi.useFakeTimers();
    const s = new MockServer();
    const { id } = s.handle('POST', path, { repo: 'acme/tools', channelId: 2 }).body as { id: number };
    const status = () => (s.handle('GET', path, undefined).body as { data: { id: number; status: string }[] }).data.find((r) => r.id === id)!.status;
    expect(status()).toBe('waiting');
    vi.advanceTimersByTime(10_000);
    expect(status()).toBe('ok');
    vi.useRealTimers();
  });
});
