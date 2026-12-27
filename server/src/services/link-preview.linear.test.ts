import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstPreviewUrl, parsePreview, PREVIEW_MAX_BYTES } from './link-preview.ts';

// Any site someone links to picks the page's bytes, and any member the post's text. Each of these
// held up the event loop for seconds to over a minute.
const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
const timed = (name: string, fn: () => unknown) => {
  const started = performance.now();
  fn();
  const ms = performance.now() - started;
  assert.ok(ms < 500, `${name} took ${Math.round(ms)} ms`);
};

const PAGE = PREVIEW_MAX_BYTES;
const PAGES: Record<string, string> = {
  'open meta tags': fill('<meta ', PAGE),
  'open titles': fill('<title>', PAGE),
  'open comments': fill('<!--', PAGE),
  'open scripts': fill('<script>', PAGE),
  'open styles': fill('<style ', PAGE),
  'tag openers': fill('<', PAGE),
  'a title of tag openers': `<title>${fill('<a', PAGE - 20)}</title>`,
  'a title of entities': `<title>${fill('&a', PAGE - 20)}</title>`,
  'meta tags of one long word': fill(`<meta ${'a'.repeat(16_000)}>`, PAGE),
  'meta tags with open quotes': fill(`<meta ${fill('a=" b=\' ', 16_000)}>`, PAGE),
  'small meta tags': fill('<meta name=a content=b>', PAGE),
};
for (const [name, html] of Object.entries(PAGES)) {
  test(`a full-size page of ${name} is read quickly`, () => timed(name, () => parsePreview(html, 'https://example.com/')));
}

const POST = 100_000;
const POSTS: Record<string, string> = {
  brackets: fill('[', POST),
  images: fill('![', POST),
  'open links': fill('[](', POST),
  'open links with a space at the end': `${fill('[](', POST - 2)} x`,
  'open links with titles': fill('[](u "', POST),
  'links closed far away': `${fill('[](', POST - 1)})`,
  'closing brackets on a URL': `https://example.com/${fill(')', POST - 30)}`,
  'punctuation in a URL': `https://${fill('.', POST - 30)}a`,
  'mixed URL endings': `https://e.com/${fill('.)', POST - 30)}a`,
  'short links to this server': fill('https://h.app/ ', POST),
};
for (const [name, content] of Object.entries(POSTS)) {
  test(`a full-size post of ${name} is searched for a link quickly`, () => timed(name, () => firstPreviewUrl(content, 'https://h.app')));
}

test('only the head is read, and nothing in its comments, scripts or styles', () => {
  const page = (head: string, body = '') => parsePreview(`<!doctype html><html><HEAD>${head}</HEAD><body>${body}</body></html>`, 'https://example.com/a');
  assert.equal(page('<!-- <title>No</title> --><script>"<title>No</title>"</script><style>/*<title>No</title>*/</style><Title lang=en> Yes &amp; <b>so</b> </Title>')?.title, 'Yes & so');
  assert.equal(page('<title>T</title>', '<meta property="og:title" content="From the body">')?.title, 'T');
  assert.equal(page('', '<title>In the body</title>'), null);
  assert.equal(page(`<meta name="description" content="${'x'.repeat(20_000)}"><title>T</title>`)?.description, null);
  assert.deepEqual(page("<title>T</title><meta content='D' name='Description'/><META property=og:image content=/i.png>"),
    { url: 'https://example.com/a', title: 'T', description: 'D', siteName: 'example.com', imageUrl: 'https://example.com/i.png' });
});

test('links are found in every markdown form', () => {
  const first = (content: string) => firstPreviewUrl(content, 'https://h.app', ['https://files.example/a.pdf']);
  assert.equal(first('[a](https://a.example/x)'), 'https://a.example/x');
  assert.equal(first('[a]( <https://a.example/x> "A title" ) then https://b.example'), 'https://a.example/x');
  assert.equal(first('![pic](https://a.example/x.png) and https://b.example/(y).'), 'https://b.example/(y)');
  assert.equal(first('[![pic](https://a.example/x.png)](https://b.example/z)'), 'https://b.example/z');
  assert.equal(first('[ ] todo [b](https://b.example/z)'), 'https://b.example/z');
  assert.equal(first('[broken](https://a.example/x y'), 'https://a.example/x');
  assert.equal(first('(see https://a.example/x).'), 'https://a.example/x');
  assert.equal(first('[here](https://h.app/w/1) [f](https://files.example/a.pdf) [mail](mailto:a@example.com)'), null);
});
