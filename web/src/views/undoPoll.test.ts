import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { api, setTransport } from '../api/client.ts';
import { draftStorageKey, loadPollDraft } from '../lib/drafts.ts';
import { editableText, pollInput, type PollDraft } from '../lib/polls.ts';
import { MockServer } from '../mock/server.ts';
import { initialState } from '../store/state.ts';
import { getState, setState } from '../store/store.ts';
import { Parts } from '../ui/Parts.tsx';
import { scheduleFor } from './scheduledNote.tsx';

vi.mock('../store/store.ts', async (original) => {
  const store = await original<typeof import('../store/store.ts')>();
  return { ...store, useStore: (select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()) };
});

const kept = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
  removeItem: (k: string) => void kept.delete(k),
};

it('a post with a poll, scheduled, undone and posted again, has its words and its poll once each', async () => {
  const server = new MockServer();
  setTransport({ fetch: async (input, init) => {
    const url = new URL(input, 'http://test');
    const r = server.handle(init.method ?? 'GET', url.pathname + url.search, typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  } });
  setState(() => ({ ...initialState(), wsId: 1, me: { id: server.db.meId, email: 'me@example.com', name: 'Me', shortName: 'Me' } }));
  const threadId = server.db.threads.find((t) => !t.closed)!.id;
  const poll = { question: 'Which day?', options: ['Tuesday', 'Friday'], closesIn: 86_400 };

  await scheduleFor(1, { kind: 'comment', threadId }, 't' + threadId)({ content: 'Pick a day', poll }, Math.floor(Date.now() / 1000) + 3600);
  expect(Object.values(getState().scheduled.items).map((p) => p.content)).toEqual(['Pick a day']);
  getState().toasts.at(-1)!.action!();
  await vi.waitFor(() => expect(loadPollDraft('t' + threadId)).not.toBeNull());
  const text = kept.get(draftStorageKey('t' + threadId))!;
  expect(text).toBe('Pick a day');
  expect(Object.keys(getState().scheduled.items)).toEqual([]);

  const posted = await api.addComment(threadId, { content: text, poll: pollInput(loadPollDraft<PollDraft>('t' + threadId)!) });
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Parts, {
    parts: posted.parts, content: posted.content, target: { type: 'comment', id: posted.id, version: 1, authorName: 'Me', authorId: 1 },
  })));
  for (const s of ['Pick a day', 'Which day?', 'Tuesday', 'Friday']) {
    expect(posted.content.split(s).length - 1, s + ' in the content').toBe(1);
    expect(html.split('>' + s).length - 1, s + ' on the page').toBe(1);
  }
  expect(html).not.toContain('Poll:');
  expect(editableText(posted).initialContent).toBe('Pick a day');
});