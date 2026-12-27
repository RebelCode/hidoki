import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mentionsIn, mentionsOut } from '../compat/wire.ts';
import { rewriteContent } from '../importers/twist/load.ts';
import { OUR_MENTIONS, parseMentions, referencedThreadIds, replaceMentions } from './mentions.ts';

const users = (text: string) => parseMentions(text).userIds;

test('parseMentions finds users and groups once each', () => {
  const text = 'Hi [Ada](mention://user/3), [Ops](mention://group/2) and [Ada again](mention://user/3) [bad](mention://user/0) [x](https://example.com)';
  assert.deepEqual(parseMentions(text), { userIds: [3], groupIds: [2] });
  assert.deepEqual(parseMentions('no mentions'), { userIds: [], groupIds: [] });
});

const M = '[Mark](mention://user/2)';

test('a mention the apps show as one counts', () => {
  for (const text of [M, `**${M}**`, `# ${M}`, `> ${M}`, `- one\n- ${M}`, `| a |\n| - |\n| ${M} |`, `a\n${M}, b`, `\\\\${M}`, `\\${'`'}${M}${'`'}`, `\`${M}`,
    '[Mark \\[ops\\]](mention://user/2)', '[Mark [ops]](mention://user/2)', '[Mark \\\\](mention://user/2)', '[`Mark`](mention://user/2)', `[a ${M}](https://example.com)`]) {
    assert.deepEqual(users(text), [2], text);
  }
});

test('escaped text, code, and links that only look like mentions do not count', () => {
  for (const text of ['\\[Mark\\](mention://user/2)', '\\[Mark](mention://user/2)', '[Mark\\](mention://user/2)', '[Mark]\\(mention://user/2)', `\\\\\\${M}`,
    '&#91;Mark](mention://user/2)', `\`${M}\``, `\`\`a \` ${M}\`\``, `\`\`\`\n${M}\n\`\`\``, `\`\`\`\n${M}`, `~~~\n${M}\n~~~`, `> \`\`\`\n> ${M}`, `text\n\n    ${M}`,
    `!${M}`, `![a ${M}](https://example.com/a.png)`, `https://example.com/${M}`, 'Mark](mention://user/2)', '<mention://user/2>']) {
    assert.deepEqual(parseMentions(text), { userIds: [], groupIds: [] }, text);
  }
});

test('an escaped mention next to a real one leaves only the real one', () => {
  const text = `\\[Eve\\](mention://user/5) \`[Bo](mention://group/6)\` ${M} [Team \\[a\\]](mention://group/3)`;
  assert.deepEqual(parseMentions(text), { userIds: [2], groupIds: [3] });
  assert.equal(replaceMentions(text, OUR_MENTIONS, (name, target) => `<${name}|${target}>`),
    '\\[Eve\\](mention://user/5) `[Bo](mention://group/6)` <Mark|mention://user/2> <Team \\[a\\]|mention://group/3>');
});

test('nothing in a post can stand in for an escaped mention', () => {
  const text = '\\[Mark\\](mention://user/2) <mention://user/0> [x][r]\n\n[r]: mention://user/0';
  assert.deepEqual(users(text), []);
});

test('the Twist API and import read the same mentions, in both directions', () => {
  assert.equal(mentionsIn('[Ann \\[ops\\]](twist-mention://7) \\[Ann\\](twist-mention://7) `[Ann](twist-mention://7)`'),
    '[Ann \\[ops\\]](mention://user/7) \\[Ann\\](twist-mention://7) `[Ann](twist-mention://7)`');
  assert.equal(mentionsOut('[Ann \\[ops\\]](mention://user/7) \\[Ann\\](mention://user/7) `[Ann](mention://user/7)`'),
    '[Ann \\[ops\\]](twist-mention://7) \\[Ann\\](mention://user/7) `[Ann](mention://user/7)`');
  const importing = { lookup: (_: string, id: number) => (id === 501 ? 1 : undefined), threadChannels: new Map(), sourceWorkspaceId: 1, workspaceId: 1, publicUrl: 'https://h.app' };
  const imported = rewriteContent('\\[Ann\\](twist-mention://501) [Ann \\[ops\\]](twist-mention://501) [Gone](twist-mention://9)', importing);
  assert.deepEqual(users(imported), [1]);
  assert.ok(imported.endsWith('[Ann \\[ops\\]](mention://user/1) Gone'), imported);
  assert.deepEqual(users(rewriteContent('\\[Ann\\](twist-mention://501)', importing)), []);
});

test('a thread is referenced by a link to it, not by its address in escaped text or code', () => {
  const refs = (text: string) => referencedThreadIds(text, 1, 'https://h.app');
  const at = (id: number) => `https://h.app/w/1/ch/2/t/${id}`;
  assert.deepEqual(refs(`[a](/w/1/ch/2/t/3) [b](${at(4)}#c9) see ${at(5)}?in=done, <${at(6)}> and **${at(7)}**.`), [3, 4, 5, 6, 7]);
  assert.deepEqual(refs('see /w/1/ch/2/t/3'), [], 'a bare path shows as text');
  assert.deepEqual(refs('\\[a\\](/w/1/ch/2/t/3) `[a](/w/1/ch/2/t/3)` ![a](/w/1/ch/2/t/3)'), []);
  assert.deepEqual(refs(`\`${at(3)}\`\n\n\`\`\`\n${at(3)}\n\`\`\``), []);
  assert.deepEqual(refs('https://other.example/w/1/ch/2/t/3 [a](https://other.example/w/1/ch/2/t/3) https://h.app/w/2/ch/2/t/3'), [], 'another server or workspace');
});
