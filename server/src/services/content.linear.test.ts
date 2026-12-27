import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainText, snippet } from './content.ts';
import { parseMentions } from './mentions.ts';

// A post can hold 100,000 characters, and every list row, notification and email makes a snippet of
// one on the event loop. Each of these took seconds to minutes when the syntax was matched by regex.
const POST_MAX = 100_000;
const fill = (unit: string) => unit.repeat(Math.ceil(POST_MAX / unit.length)).slice(0, POST_MAX);
const HOSTILE: Record<string, string> = {
  brackets: fill('['),
  'open links': fill('[]('),
  'open images': fill('![]('),
  'one bracket pair after many opens': `${fill('[').slice(0, 50_000)}](mention://user/${'1'.repeat(49_000)}`,
  tags: fill('<a'),
  backticks: `${fill('`')}\n`,
  fences: fill('```x'),
  'open emphasis': fill(' *a'),
  'open emphasis with underscores': fill('(_a'),
  bold: fill('**a'),
  strike: fill('~~\n'),
  'mention ends': fill('](mention://user/1)'),
  spaces: `${fill(' ')}x`,
  'list numbers': fill('1'),
};

for (const [name, content] of Object.entries(HOSTILE)) {
  test(`a full-size post of ${name} is read quickly`, () => {
    const started = performance.now();
    assert.ok(snippet(content).length <= 140);
    parseMentions(content);
    const ms = performance.now() - started;
    assert.ok(ms < 500, `${name} took ${Math.round(ms)} ms`);
  });
}

// The regexes plainText replaced, to check the scans read every small text the same way.
function byRegex(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/\[([^\]]*)\]\(mention:\/\/(user|group)\/(\d+)\)/g, (_, name: string) => `@${name}`)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/^\s{0,3}(#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2')
    .replace(/(^|\W)[*_](\S(?:.*?\S)?)[*_](?=\W|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

test('the scans read markdown exactly as the regexes did', () => {
  const pieces = ['[', ']', '(', ')', '!', '<', '>', '/', 'a', 'B', '1', '*', '_', '*', '_', '`', '```', '\n', '\r', ' ', '.', '~~', '](', '](mention://user/7)', '<b>', '-'];
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let changed = 0;
  for (let i = 0; i < 60_000; i++) {
    const text = Array.from({ length: 1 + next(14) }, () => pieces[next(pieces.length)]).join('');
    const expected = byRegex(text);
    if (expected !== text) changed++;
    assert.equal(plainText(text), expected, JSON.stringify(text));
  }
  assert.ok(changed > 30_000, `only ${changed} texts had anything to strip`);
});
