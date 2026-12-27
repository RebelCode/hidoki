import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import type { Approval } from '../api/types.ts';
import { ApprovalCard } from './ApprovalCard.tsx';

vi.mock('../store/store.ts', async (original) => {
  const store = await original<typeof import('../store/store.ts')>();
  return { ...store, useStore: (select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()) };
});

it.each([
  ['a comment', { operationId: 'createComment', body: { content: 'Pick a day', poll: { question: 'Which day?', options: ['Tuesday', 'Friday'] } } }],
  ['a poll alone', { operationId: 'createThread', body: { title: 'Pick a day', poll: { question: 'Which day?', options: ['Tuesday', 'Friday'] } } }],
  ['a scheduled post', { operationId: 'sendScheduledPostNow', body: null, post: { title: null, content: 'Pick a day', attachments: [], poll: { question: 'Which day?', options: ['Tuesday', 'Friday'] } } }],
])('the card for %s shows the poll it would post', (_name, command) => {
  const approval = { id: 1, workspaceId: 1, kind: 'gated', status: 'pending', title: 'Post', requestedBy: 2, approvers: {}, approverRules: [], createdAt: 0, expiresAt: 0, command: { params: { id: 3 }, target: {}, ...command } } as unknown as Approval;
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ApprovalCard, { approval, onChange: () => {} })));
  for (const text of ['Pick a day', 'Poll: Which day?', '<li>Tuesday</li>', '<li>Friday</li>']) expect(html).toContain(text);
});