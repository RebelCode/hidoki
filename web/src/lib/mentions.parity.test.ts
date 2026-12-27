import { expect, test } from 'vitest';
import { parseMentions, referencedThreadIds } from '../../../server/src/services/mentions.ts';
import { renderMarkdown } from './markdown.ts';

// The server notifies exactly the people a post shows as mentioned.
const shown = (content: string) => {
  const ids = { user: new Set<number>(), group: new Set<number>() };
  for (const m of renderMarkdown(content).matchAll(/<span class="mention" data-kind="(user|group)" data-id="(\d+)">/g)) ids[m[1] as 'user' | 'group'].add(Number(m[2]));
  return { userIds: [...ids.user].sort(), groupIds: [...ids.group].sort() };
};
const counted = (content: string) => {
  const { userIds, groupIds } = parseMentions(content);
  return { userIds: userIds.sort(), groupIds: groupIds.sort() };
};

const PIECES = ['[Ann](mention://user/7)', '[Ops](mention://group/3)', '](mention://user/7)', '](mention://user/8)', '](mention://group/3)', '[', '[', ']', '(', ')', '\\', '\\[', '\\]', '!', '`', '``',
  '\n```\n', '\n~~~\n', '\n', '\n\n', '    ', '\t', ' ', '> ', '- ', '1. ', '# ', '|', '\n|-|\n', '*', '_', '~~', '&#91;', '&amp;', '<', '>', 'a', 'B.', '](https://example.com)', 'https://example.com/',
  '[r]', '\n[r]: https://example.com\n', '"'];

test('the server counts the mentions the web app shows', () => {
  let seed = 11;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let some = 0;
  let hidden = 0;
  for (let i = 0; i < 40_000; i++) {
    const text = Array.from({ length: 1 + next(12) }, () => PIECES[next(PIECES.length)]).join('');
    const expected = shown(text);
    expect(counted(text), JSON.stringify(text)).toEqual(expected);
    if (expected.userIds.length || expected.groupIds.length) some++;
    else if (/\]\(mention:/.test(text)) hidden++;
  }
  expect(some).toBeGreaterThan(5000);
  expect(hidden).toBeGreaterThan(5000);
});

test('the server counts the thread links the web app shows', () => {
  const link = 'http://localhost:8080/w/1/ch/2/t/3';
  for (const [text, is] of [[link, true], ['[a](/w/1/ch/2/t/3)', true], [`\`${link}\``, false], ['\\[a\\](/w/1/ch/2/t/3)', false], ['/w/1/ch/2/t/3', false]] as const) {
    expect(/<a [^>]*href="[^"]*\/w\/1\/ch\/2\/t\/3"/.test(renderMarkdown(text)), text).toBe(is);
    expect(referencedThreadIds(text, 1, 'http://localhost:8080').length === 1, text).toBe(is);
  }
});
