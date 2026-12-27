import assert from 'node:assert/strict';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import { parseMentions } from './mentions.ts';
import { slackMessage, slackPost } from './slack-format.ts';

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
// The links and images the web app allows (web/src/lib/markdown.ts).
md.validateLink = (url) => /^(?:https?:|mailto:|mention:\/\/|\/(?!\/)|#|blob:|data:image\/(?:png|gif|jpeg|webp);)/i.test(url.trim());
const content = (message: Record<string, unknown>) => slackPost(message)?.content;
const text = (mrkdwn: string) => content({ text: mrkdwn });

const cases: Record<string, [slack: string, markdown: string]> = {
  'a link with a label': ['<https://example.com/a?b=1&amp;c=2|the *docs*>', '[the **docs**](https://example.com/a?b=1&c=2)'],
  'a link on its own, and one as typed': ['<https://example.com/a_b> or https://example.com/c.', '[https://example.com/a_b](https://example.com/a_b) or [https://example.com/c](https://example.com/c).'],
  'an email address': ['<mailto:ann@example.com|Ann>', '[Ann](mailto:ann@example.com)'],
  'other addresses': ['<javascript:alert(1)|here> <mention://user/1|Bob> <tel:123|call>', 'here Bob call'],
  'bold, italic and strike': ['*bold* _italic_ ~gone~ *_both_*', '**bold** _italic_ ~~gone~~ **_both_**'],
  'marks that aren’t': ['2 * 3 * 4, snake_case_name, _x_y, *open', '2 \\* 3 \\* 4, snake_case_name, \\_x_y, \\*open'],
  code: ['`a *b* <x> &lt;y&gt;` ```\nif (a &lt; b) {\n  c\n}\n``` done', '`a *b* <x> <y>`\n\n```\nif (a < b) {\n  c\n}\n```\n\ndone'],
  'code never closed': ['```open', '\\`\\`\\`open'],
  quotes: ['before\n&gt; one\n> two\nafter', 'before\n\n> one\n> two\n\nafter'],
  'a quote to the end': ['&gt;&gt;&gt; one\n\ntwo', '> one\n>\n> two'],
  lists: ['To do:\n• one\n- two\nafter', 'To do:\n\n- one\n- two\n\nafter'],
  'entities, decoded once': ['Tom &amp; Ann &amp;lt; &lt;b&gt; &quot;', 'Tom & Ann \\&lt; \\<b\\> \\&quot;'],
  'people, channels, groups and dates': [
    '<@U1> <@U1|ann> <!channel> <!here|here> <!subteam^S1|@ops> <!subteam^S1> <#C1|general> <!date^1^{date}|1 May>',
    '@U1 @ann @channel @here @ops @group #general 1 May'],
  'Markdown that Slack doesn’t have': [
    '# one\n1. two\n+ three\n[a](https://example.com) ![b](https://example.com/b.png)\na|b\n-|-\n===',
    '\\# one\n1\\. two\n\\+ three\n\\[a\\]([https://example.com](https://example.com/)) !\\[b\\]([https://example.com/b.png](https://example.com/b.png))\na|b\n\\-|-\n\\==='],
};
for (const [name, [slack, markdown]] of Object.entries(cases)) {
  test(`mrkdwn: ${name}`, () => assert.equal(text(slack), markdown));
}

test('“!” before a link doesn’t make it an image', () => {
  assert.equal(text('Hi!<https://example.com|x> <@U1|bob!><https://example.com|y>'), 'Hi\\![x](https://example.com/) @bob\\![y](https://example.com/)');
});

test('an address made up of two parts takes no escape or backtick with it', () => {
  const code = 'x [Bob](mention://user/1)';
  for (const [scheme, rest] of [['https:', '//example.com/'], ['https:/', '/example.com/']]) {
    const section = { type: 'rich_text_section', elements: [{ type: 'text', text: scheme }, { type: 'text', text: rest }, { type: 'text', text: code, style: { code: true } }] };
    for (const message of [{ text: `${scheme}<a:|${rest}>\`${code}\`` }, { blocks: [{ type: 'rich_text', elements: [section] }] }]) {
      assert.equal(slackPost(message)!.content, `${scheme}\\${rest}\`${code}\``);
    }
  }
});

test('blocks', () => {
  const post = slackPost({ text: 'fallback', blocks: [
    { type: 'divider' },
    { type: 'header', text: { type: 'plain_text', text: 'Disk *full*' } },
    { type: 'section', text: { type: 'mrkdwn', text: '*db-1*' }, accessory: { type: 'image', image_url: 'https://example.com/a.png', alt_text: 'graph [1]' } },
    { type: 'section', text: { type: 'plain_text', text: '*as typed*' }, accessory: { type: 'button', text: { type: 'plain_text', text: 'Open' }, url: 'https://example.com/o' } },
    { type: 'section', fields: [{ type: 'mrkdwn', text: '*Used:* 91%' }, { type: 'plain_text', text: 'Free: 9%' }] },
    { type: 'divider' },
    { type: 'video', title: 'skipped' },
    { type: 'divider' },
    { type: 'context', elements: [{ type: 'image', image_url: 'https://example.com/i.png', alt_text: 'i' }, { type: 'mrkdwn', text: 'from _cron_' }] },
    { type: 'image', image_url: 'https://example.com/b.png', title: { type: 'plain_text', text: 'Usage' }, alt_text: 'b' },
    { type: 'image', image_url: 'data:image/png;base64,AAAA', alt_text: 'no' },
    { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Ack' }, url: 'https://example.com/ack' }, { type: 'button', text: { type: 'plain_text', text: 'No address' } }] },
    { type: 'divider' },
  ] })!;
  assert.equal(post.title, 'Disk *full*');
  assert.equal(post.content, `**Disk \\*full\\***\n\n${post.body}`);
  assert.equal(post.body, [
    '**db-1**', '![graph \\[1\\]](https://example.com/a.png)', '\\*as typed\\*', '[Open](https://example.com/o)', '**Used:** 91%\nFree: 9%', '---',
    'from _cron_', '![Usage](https://example.com/b.png)', '[Ack](https://example.com/ack)',
  ].join('\n\n'));
});

test('rich text', () => {
  assert.equal(content({ blocks: [{ type: 'rich_text', elements: [
    { type: 'rich_text_section', elements: [
      { type: 'text', text: 'Now ' }, { type: 'text', text: 'live ', style: { bold: true } }, { type: 'link', url: 'https://example.com', text: 'here' },
      { type: 'text', text: ' ' }, { type: 'user', user_id: 'U1' }, { type: 'text', text: ' ' }, { type: 'broadcast', range: 'channel' }, { type: 'text', text: '\n# [x](mention://user/1)' },
    ] },
    { type: 'rich_text_list', style: 'ordered', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }, { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] }] },
    { type: 'rich_text_preformatted', elements: [{ type: 'text', text: '```\nout' }] },
  ] }] }), 'Now **live** [here](https://example.com/) @U1 @channel\n\\# \\[x\\](mention\\://user/1)\n\n1. one\n2. two\n\n````\n```\nout\n````');
});

test('an attachment', () => {
  const post = slackPost({ text: 'Build done', attachments: { 1: {
    pretext: 'On *main*', author_name: 'CI', author_link: 'https://example.com/ci', title: 'Build <42>', text: 'All _green_',
    fields: [{ title: 'Took', value: '3 min' }, { title: 'Log:', value: '- a\n- b' }, { title: 'Alone' }],
    image_url: 'https://example.com/g.png', footer: 'ci_bot', fallback: 'unused',
  } } })!;
  assert.equal(post.title, 'Build <42>');
  assert.equal(post.body, ['Build done', 'On **main**', '[CI](https://example.com/ci)', 'All _green_', '**Took:** 3 min', '**Log:**\n- a\n- b', '**Alone**',
    '![Build \\<42\\>](https://example.com/g.png)', 'ci_bot'].join('\n\n'));
});

test('the title is the header, else an attachment’s title, else the first line', () => {
  const title = (m: Record<string, unknown>) => slackPost(m)!.title;
  assert.equal(title({ blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'a' } }, { type: 'header', text: { text: 'Head' } }], attachments: [{ title: 'T' }] }), 'Head');
  assert.equal(title({ text: 'line', attachments: [{ title: 'T_1' }] }), 'T_1');
  assert.equal(title({ text: '\n```\nx\n```\nsecond' }), 'x');
  assert.equal(title({ text: '> *New* <https://example.com|order> &amp; [more]\nsecond' }), 'New order & [more]');
  assert.equal(title({ text: '*:rocket: [Shop] Test* :tada:\n' }), '[Shop] Test');
  assert.equal(title({ text: ':eyes:\nat 10:30:45' }), 'at 10:30:45');
  const long = slackPost({ attachments: [{ title: 'word '.repeat(60), text: 'x' }] })!;
  assert.ok(long.title.length <= 100 && long.title.endsWith('…'));
  assert.ok(long.body.includes('word '.repeat(59)), 'a title cut short is still whole in the post');
});

test('the fallback is used when nothing else can be read, and nothing at all is null', () => {
  assert.equal(content({ text: 'Seen in *lists*', blocks: [{ type: 'video' }, { type: 'divider' }] }), 'Seen in **lists**');
  assert.equal(content({ attachments: [{ color: '#f00', fallback: 'A *plain* line' }] }), 'A \\*plain\\* line');
  for (const m of [{ text: ' ' }, { text: '', attachments: [] }, { blocks: [{ type: 'divider' }] }, { blocks: 'x' }, { text: { a: 1 } }, { attachments: [null, 3, {}] }]) assert.equal(slackPost(m), null, JSON.stringify(m));
});

test('which bodies are Slack’s', async () => {
  const form = 'application/x-www-form-urlencoded';
  assert.deepEqual(await slackMessage('{"text":"a"}', form), { text: 'a' }, 'JSON sent under the form type');
  assert.deepEqual(await slackMessage(`payload=${encodeURIComponent('{"text":"a+b & c"}')}`, form), { text: 'a+b & c' });
  assert.deepEqual(await slackMessage('--b\r\nContent-Disposition: form-data; name="payload"\r\n\r\n{"text":"a"}\r\n--b--\r\n', 'multipart/form-data; boundary=b'), { text: 'a' });
  assert.equal(await slackMessage('payload=nope', form), null);
  assert.equal(await slackMessage('payload=[1]', form), null);
  for (const raw of ['', '{', '[]', '"x"', '{}', '{"title":"x"}', '{"content":"a","text":"b"}', '{"content":null,"text":"b"}']) assert.equal(await slackMessage(raw, 'application/json'), undefined, raw);
  assert.equal(await slackMessage('text=a', form), undefined);
  assert.equal(await slackMessage('payload={"text":"a"}', 'text/plain'), undefined);
});

// Everything outsiders can put in a message, in every place it can go: only what Slack marks up comes out marked up.
test('no mix of marks makes a mention, an image, a heading or a link to anything but the web and email', () => {
  const pieces = ['[Bob](mention://user/1)', '](mention://user/1)', '<mention://user/1|Bob>', '<https://example.com|', '<https://example.com|[a](mention://user/1)>', '<@U1>', '<!channel>', '<', '>', '|', '&lt;', '&gt;', '&amp;',
    '&amp;lt;', '&#91;', '[', ']', '(', ')', '!', '![', '`', '```', '*', '_', '~', '~~', '\\', '\n', '\r', ' ', '    ', '\t', '# ', '- ', '• ', '1. ', '+ ', '=', '---', ':-', '|-|', 'a', 'é', '🎉', 'https://example.com/a_(b)',
    'https://example.com/](mention://user/1)', 'mailto:a@example.com', 'javascript:alert(1)', '[x]: mention://user/1', '<mention://user/1>', '&lt;mention://user/1&gt;', 'www.example.com', 'http://', 'https:', 'https:/', '//example.com/', '/example.com/', '<a:|//example.com/>', '<a:|https:>', '`x [Bob B](mention://user/1)`', '\0', '\u{2028}', '"', "'"];
  const allowed = new Set(['paragraph', 'bullet_list', 'list_item', 'blockquote', 'inline', 'fence', 'text', 'softbreak', 'hardbreak', 'link', 'strong', 'em', 's', 'code_inline'].flatMap((t) => [t, `${t}_open`, `${t}_close`]));
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let links = 0;
  for (let round = 0; round < 6000; round++) {
    const typed = Array.from({ length: 1 + next(12) }, () => pieces[next(pieces.length)]!).join('');
    const mrkdwn = { type: 'mrkdwn', text: typed };
    const plain = { type: 'plain_text', text: typed };
    const rich = ['section', 'quote', 'preformatted', 'list'].map((kind) => ({ type: `rich_text_${kind}`, elements: [
      ...(kind === 'list' ? [{ type: 'rich_text_section', elements: [{ type: 'text', text: typed }] }] : []),
      { type: 'text', text: typed, style: { bold: next(2) === 1, italic: next(2) === 1, code: next(2) === 1 } }, { type: 'link', url: 'https://example.com', text: typed }, { type: 'user', user_id: typed },
    ] }));
    const messages: Record<string, unknown>[] = [
      { text: typed },
      { text: typed, mrkdwn: false },
      { blocks: [{ type: 'header', text: plain }, { type: 'section', text: plain, fields: [mrkdwn, plain, mrkdwn], accessory: { type: 'button', text: plain, url: typed } }, { type: 'context', elements: [mrkdwn, plain] }] },
      { blocks: [{ type: 'rich_text', elements: rich }] },
      { attachments: [{ pretext: typed, author_name: typed, author_link: typed, title: typed, title_link: 'https://example.com', text: typed, fields: [{ title: typed, value: typed }, { title: 'a', value: typed }], footer: typed }, { fallback: typed }] },
    ];
    for (const message of messages) {
      const out = content(message);
      if (out === undefined) continue;
      const why = JSON.stringify([message, out]);
      assert.deepEqual(parseMentions(out), { userIds: [], groupIds: [] }, why);
      for (const token of md.parse(out, {}).flatMap((t) => [t, ...(t.children ?? [])])) {
        assert.ok(allowed.has(token.type), `${token.type}: ${why}`);
        if (token.type !== 'link_open') continue;
        links++;
        assert.match(String(token.attrGet('href')), /^(?:https?:\/\/|mailto:)/, why);
      }
    }
  }
  assert.ok(links > 1000, 'links did come through');
});

test('text with none of Slack’s marks reads exactly as it was typed', () => {
  const typed = ['a|b', '-|-', '# x', '1. y', '+ z', '\\[q\\](r)', '![s](t)', '[u]: v', '&quot; &#91; <b>w</b>', '~~~', '==='].join('\n');
  const shown = md.parse(content({ blocks: [{ type: 'section', text: { type: 'plain_text', text: typed } }] })!, {}).flatMap((t) => t.children ?? []).map((t) => (t.type === 'softbreak' ? '\n' : t.content)).join('');
  assert.equal(shown, typed);
});
