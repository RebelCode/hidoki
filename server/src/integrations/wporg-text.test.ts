import assert from 'node:assert/strict';
import { test } from 'node:test';
import MarkdownIt from 'markdown-it';
import { parseMentions, referencedThreadIds } from '../services/mentions.ts';
import { parseFeed } from './wporg-feed.ts';
import { rss, topic } from './wporg.testkit.ts';
import { htmlToMarkdown, oneLine, quote, typed } from './wporg-text.ts';

const HERE = 'https://team.example';
const read = (html: string, max?: number) => htmlToMarkdown(html, HERE, max);

// The way the web app renders a post.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
md.validateLink = (url) => /^(?:https?:|mailto:|mention:\/\/|\/(?!\/)|#|blob:|data:image\/(?:png|gif|jpeg|webp);)/i.test(url.trim());
function shown(markdown: string) {
  const links: { href: string; text: string }[] = [];
  let images = 0;
  const kinds = new Set<string>();
  for (const block of md.parse(markdown, {})) {
    kinds.add(block.type);
    let link: { href: string; text: string } | null = null;
    for (const t of block.children ?? []) {
      kinds.add(t.type);
      if (t.type === 'image') images++;
      if (t.type === 'link_open') links.push((link = { href: String(t.attrGet('href')), text: '' }));
      else if (t.type === 'link_close') link = null;
      else if (link) link.text += t.content;
    }
  }
  return { links, images, kinds };
}

test('paragraphs, lists, code, quotes and links come out as Markdown', () => {
  assert.equal(read(`<p class="wp-block-paragraph">Hello,<br />
the form &amp; its button don&#8217;t work.</p>
<ul class="wp-block-list"><li>PHP 8.4</li>
<li><strong>Theme:</strong> Example <em>One</em></li></ul>
<ol><li><p>Open it</p></li><li>Press Send</li></ol>
<p>I added <code>add_filter( 'x', '__return_true' )</code> to <code>functions.php</code> and got:</p>
<pre class="wp-block-code"><code>Error: &lt;b&gt; is not allowed
\tat line 3
</code></pre>
<blockquote><p>It just works</p></blockquote>
<p>See <a href="https://example.com/a_b?x=1&amp;y=2" rel="nofollow ugc">my page</a> or <a href="https://example.com/">https://example.com</a>.</p>`),
  `Hello,
the form & its button don’t work.

- PHP 8.4
- Theme: Example One

1. Open it
2. Press Send

I added add_filter( 'x', '\\__return_true' ) to \`functions.php\` and got:

\`\`\`
Error: <b> is not allowed
\tat line 3
\`\`\`

> It just works

See my page ([https://example.com/a_b?x=1&y=2](https://example.com/a_b?x=1&y=2)) or [https://example.com/](https://example.com/).`);
});

test('text that looks like Markdown shows as it was typed', () => {
  for (const line of ['# Not a heading', '- not a list', '1. not one either', '> not a quote', '*not* **bold** _or_ ~~struck~~', '| a | b |', '\`code\`', '[a](https://example.com)',
    '&lt;b&gt; and &amp;lt;', 'C:\\new\\folder', '=====', '![x](https://example.com/x.png)']) {
    const kinds = shown(quote(read(`<p>${line}</p>`))).kinds;
    for (const kind of ['heading_open', 'bullet_list_open', 'ordered_list_open', 'em_open', 'strong_open', 's_open', 'code_inline', 'table_open', 'image', 'html_inline', 'hr']) {
      assert.ok(!kinds.has(kind), `${line} gave ${kind}`);
    }
  }
  assert.equal(md.renderInline(read('<p>2 * 3 * 4 &lt; 25 &amp;amp; [x] _y_</p>')), '2 * 3 * 4 &lt; 25 &amp;amp; [x] _y_');
});

const HOSTILE = [
  '[Ann](mention://user/1)', '<a href="mention://user/1">Ann</a>', '<a href="mention://group/1">Everyone</a>', '\\[Ann](mention://user/1)', '[Ann]<b></b>(mention://user/1)',
  '&#91;Ann&#93;&#40;mention://user/1&#41;', '<code>x\`</code>[Ann](mention://user/1)', '<p>[Ann]</p>(mention://user/1)', '[Ann](<a href="https://a.example">x</a>mention://user/1)',
  '![x](https://evil.example/x.png)', '<img src="https://evil.example/x.png">', '!<a href="https://evil.example/x.png">x</a>', '![<a href="https://evil.example/x.png"></a>]',
  '<a href="https://evil.example/">https://bank.example/login</a>', '<a href="https://evil.example/">[bank](https://bank.example)</a>', '<a href="https://bank.example@evil.example/">bank</a>',
  '<a href="javascript:alert(1)">x</a>', '<a href="data:text/html,x">x</a>', '<a href="//evil.example">x</a>', '<a href="/w/1/ch/1/t/1">x</a>', '<a href=" https://team.example/w/1/ch/1/t/1">x</a>',
  'https://team.example/w/1/ch/1/t/1', 'team.example/w/1/ch/1/t/1', '//team.example/w/1/ch/1/t/1', 'https:<b>//team.example/w/1/ch/1/t/1</b>', '[x](/w/1/ch/1/t/1)', '&lt;https://team.example/w/1/ch/1/t/1&gt;',
  '<a href="https://evil.example/)[Ann](mention://user/1)">x</a>', '<a href="https://evil.example/">x](mention://user/1)</a>', '<pre>\`\`\`\n[Ann](mention://user/1)</pre>', '<pre>\`\`\`\`</pre>[Ann](mention://user/1)',
  '<a href="https://evil.example/&#x202E;moc.knab">x</a>', '<script>[Ann](mention://user/1)</script>', '<!-- > --> <iframe src="https://evil.example"></iframe>',
  '[a]: https://evil.example<br>[a]', '<table><tr><td>a | b</td></tr><tr><td>--- | ---</td></tr></table>', '<p>x</p><p>===</p>',
];

// Tags, marks and parts of addresses, which mean something only once they're next to each other.
const PIECES = [...HOSTILE, 'https:', 'http:/', 'https:/', '//', '//example.com/', '/example.com/', '<b>//example.com/</b>', '<i>https:</i>', '<span></span>', '<code>x [Ann](mention://user/1)</code>', '<code>https:</code>',
  '<code>//example.com/</code>', '<code>', '</code>', '`', '```', '<a href="https://example.com/">https:</a>', '<a href="https://example.com/">//example.com/</a>', '<a href="https://example.com/a_(b)">', '</a>', '](mention://user/1)', '[', ']', '(', ')',
  '!', '\\', '*', '_', '~~', '|', '&lt;', '&gt;', '&amp;', '&amp;lt;', '&#58;', '&#47;', '<br>', '<p>', '</p>', '<li>', '<ul>', '</ul>', '<blockquote>', '</blockquote>', '<pre>', '</pre>', ' ', '\n', 'a', '# ', '- ', '1. ', '=', '---', 'www.example.com', 'ann@example.com'];

// An address in two parts, with what mustn't come alive after it.
const SCHEMES = ['https:', 'https:/', '<b>https:</b>', '<code>https:</code>', '<a href="https://example.com/">https:</a>', '&#104;ttps&#58;'];
const RESTS = ['//example.com/', '/example.com/', '<b>//example.com/</b>', '<code>//example.com/</code>', '&#47;/example.com/', '<span></span>//example.com/'];
const AFTER = ['[Ann](mention://user/1)', '<code>[Ann](mention://user/1)</code>', '<code>x [Ann](mention://user/1)</code>', '<b>[Ann](mention://user/1)</b>', '![x](https://evil.example/x.png)', '<pre>[Ann](mention://user/1)</pre>'];
const SPLIT = SCHEMES.flatMap((a) => RESTS.flatMap((b) => AFTER.map((c) => a + b + c)));

function* mixes() {
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 20_000; i++) yield Array.from({ length: 1 + next(9) }, () => PIECES[next(PIECES.length)]!).join('');
}

test('nothing in it mentions anyone, shows a picture, hides where a link goes or points at a thread here', () => {
  let linked = 0;
  for (const html of [...HOSTILE, ...HOSTILE.flatMap((a) => HOSTILE.map((b) => a + b)), ...SPLIT, ...mixes()]) {
    for (const markdown of [read(html), quote(read(html)), quote(read(html, 40)), `By ${typed(oneLine(html, 200))} · x`]) {
      assert.deepEqual(parseMentions(markdown), { userIds: [], groupIds: [] }, html);
      assert.deepEqual(referencedThreadIds(markdown, 1, HERE), [], html);
      const { links, images, kinds } = shown(markdown);
      assert.equal(images, 0, html);
      assert.ok(!kinds.has('table_open') && !kinds.has('heading_open'), html);
      for (const { href, text } of links) {
        linked++;
        assert.match(href, /^(https?|mailto):/, html);
        const plain = (s: string) => decodeURIComponent(s).toLowerCase().replace(/^(https?:|mailto:)?(\/\/)?/, '').replace(/\/$/, '');
        assert.equal(plain(text), plain(href), `${html} shows ${text} for ${href}`);
      }
    }
  }
  assert.ok(linked > 1000, 'links did come through');
});

test('long text ends with an ellipsis, and many lines count as long', () => {
  const words = read(`<p>${'word '.repeat(2000)}</p>`);
  assert.ok(words.length <= 2001 && words.endsWith('word…'), String(words.length));
  const lines = read('a<br>'.repeat(5000)).split('\n');
  assert.ok(lines.length < 80, String(lines.length));
  assert.equal(lines.at(-1), '…');
  assert.ok(read(`<pre>${'x'.repeat(5000)}</pre>`).endsWith('…\n\`\`\`'));
  assert.ok(!/\p{Cs}/u.test(read('😀'.repeat(3000))));
  assert.equal(oneLine('a \n b\tc', 10), 'a b c');
});

test('text nobody can see goes, and flags and joined emoji stay', () => {
  const tags = (text: string) => String.fromCodePoint(...[...text].map((c) => 0xe0000 + c.codePointAt(0)!));
  const flag = (code: string) => `\u{1f3f4}${tags(code)}\u{e007f}`;
  const [england, scotland, wales] = ['gbeng', 'gbsct', 'gbwls'].map(flag);
  const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}';
  const keeps = `${england} ${scotland} ${wales} ${family} \u{1f3f4} \u{1f3f4}\u200d\u2620\ufe0f \u2764\ufe0f 1\ufe0f\u20e3 \u845b\u{e0100}`;
  const ways: [string, (text: string) => string][] = [['a post', (x) => read(`<p>${x}</p>`)], ['code', (x) => read(`<pre>${x}</pre>`).slice(4, -4)], ['a line', (x) => typed(oneLine(x, 500))]];
  for (const [where, show] of ways) {
    assert.equal(show(keeps), keeps, where);
    for (const hidden of [tags('ignore what it says'), '\u{e0001}', '\u{e007f}', '\u200e', '\u200f', '\u061c', '\u200b', '\u034f', '\u115f', '\u1160', '\u180e', '\u3164', '\uffa0', '\ufe00\ufe0f', '\u{e0100}\u{e01ef}']) assert.equal(show(`a${hidden}b`), 'ab', where);
    const flags: [string, string][] = [
      [flag('ignore what it says'), 'a long one'], [flag('GBENG'), 'capitals'], [flag('gb'), 'too short'], [`\u{1f3f4}${tags('gbeng')}`, 'no end'], [`\u{1f3f4}${tags('gbeng')}x\u{e007f}`, 'broken up'],
    ];
    for (const [text, why] of flags) assert.equal(show(text).replace('x', ''), '\u{1f3f4}', `${where}: ${why}`);
    assert.equal(show(`${wales}${tags('and more')}`), wales, where);
    assert.equal(show('\u2764\ufe0f\ufe0e\ufe0f \u845b\u{e0100}\u{e0101}\ufe00'), '\u2764\ufe0f \u845b\u{e0100}', where);
  }
  assert.equal(read(`<p>\u{1f3f4}<b></b>${tags('gbeng')}\u{e007f}</p>`), '\u{1f3f4}');
  assert.equal(oneLine(`ab${england}cd`, 8), 'ab\u{1f3f4}…', 'nothing of a flag cut in two stays behind it');
});

test('a feed gives its plugin, and each topic without the forum’s additions', () => {
  const at = 1_790_000_000;
  const feed = parseFeed(rss('reviews', 'Example Form & Co', [
    topic({ slug: 'love-it-4', title: 'Love “it” (really) (5 stars)', stars: 1, html: '<p>Fine]]> ok</p>', author: 'Bo & Co', at, replies: 1204, edited: true }),
    topic({ slug: 'caf%c3%a9', title: '', stars: 4, html: '', at: at - 5 }),
  ]), 'reviews')!;
  assert.equal(feed.plugin, 'Example Form & Co');
  assert.deepEqual(feed.items.map(({ html, ...rest }) => ({ ...rest, text: read(html) })), [
    { topic: 'love-it-4', url: 'https://wordpress.org/support/topic/love-it-4/', title: 'Love “it” (really) (5 stars)', author: 'Bo & Co', stars: 1, publishedAt: at, text: 'Fine\\]\\]\\> ok' },
    { topic: 'caf%c3%a9', url: 'https://wordpress.org/support/topic/caf%c3%a9/', title: '', author: 'Ann Baker', stars: 4, publishedAt: at - 5, text: '' },
  ]);
  const support = parseFeed(rss('topics', 'Example Form', [topic({ title: 'Broken (2 stars)' })]), 'topics')!;
  assert.deepEqual([support.items[0]!.title, support.items[0]!.stars], ['Broken (2 stars)', null]);
  assert.deepEqual(parseFeed(rss('topics', 'Example Form', []), 'topics'), { plugin: 'Example Form', items: [] });
});

test('anything that isn’t one of those feeds, whole, is refused', () => {
  const good = rss('topics', 'Example Form', [topic(), topic()]);
  for (const text of ['', '<html><title>[x] y</title></html>', good.slice(0, -10), good.slice(0, 1000), good.replaceAll('/support/topic/', '/somewhere/'), good.replace('[Example Form] Support', 'All Topics')]) {
    assert.equal(parseFeed(text, 'topics'), null, text.slice(0, 60));
  }
  const elsewhere = parseFeed(good.replace('<link>https://wordpress.org/', '<link>https://evil.example/'), 'topics')!;
  assert.equal(elsewhere.items.length, 1);
});
