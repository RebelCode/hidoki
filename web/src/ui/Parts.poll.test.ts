import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { Parts } from './Parts.tsx';

// Rendered to a string here, so the store is read once.
vi.mock('../store/store.ts', async (original) => {
  const store = await original<typeof import('../store/store.ts')>();
  return { ...store, useStore: (select: (s: ReturnType<typeof store.getState>) => unknown) => select(store.getState()) };
});

it("shows a poll post's words above the card, and the poll once", () => {
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Parts, {
    parts: [{ type: 'poll', pollId: 1, question: 'Which day?', options: ['Tuesday', 'Friday'], text: 'Pick **one**' }],
    content: 'Pick **one**\n\nPoll: Which day?\n- Tuesday\n- Friday',
    target: { type: 'comment', id: 9, version: 1, authorName: 'Ann', authorId: 2 },
  })));
  expect(html).toContain('<strong>one</strong>');
  expect(html.indexOf('<strong>one</strong>')).toBeLessThan(html.indexOf('poll-card'));
  for (const s of ['Which day?', 'Tuesday', 'Friday']) expect(html.split(s).length - 1).toBe(1);
  expect(html).not.toContain('Poll:');
});
