import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown.ts';
import { applyFormat, codeBlock, enterBreak, fromDisplay, syncDisplay, toDisplay, insertImage, insertLink, inlineImages, linkAt, removeInlineImage, quoteBlock, removeLink, clipboardKeyFor, markdownToCopy, shortcutFor, toggleLines, wrapSelection, type Sel } from './composerFormat.ts';

const sel = (text: string, a: string, b = a): Sel => ({ text, start: text.indexOf(a), end: text.indexOf(b) + b.length });

describe('wrapSelection', () => {
  it('wraps a selection', () => {
    const r = wrapSelection(sel('make it loud', 'loud'), '**', 'bold');
    expect(r.text).toBe('make it **loud**');
    expect(r.text.slice(r.start, r.end)).toBe('loud');
  });
  it('inserts a selected placeholder when nothing is selected', () => {
    const r = wrapSelection({ text: 'a ', start: 2, end: 2 }, '**', 'bold');
    expect(r.text).toBe('a **bold**');
    expect(r.text.slice(r.start, r.end)).toBe('bold');
  });
  it('unwraps when the markers surround the selection', () => {
    const r = wrapSelection(sel('a **loud** b', 'loud'), '**', 'bold');
    expect(r.text).toBe('a loud b');
    expect(r.text.slice(r.start, r.end)).toBe('loud');
  });
  it('unwraps when the selection includes the markers', () => {
    expect(wrapSelection(sel('a **loud** b', '**loud**'), '**', 'bold').text).toBe('a loud b');
  });
  it('does not treat bold markers as italic markers', () => {
    expect(wrapSelection(sel('a **loud** b', 'loud'), '*', 'italic').text).toBe('a ***loud*** b');
  });
  it('strikethrough and inline code', () => {
    expect(applyFormat(sel('old', 'old'), 'strike').text).toBe('~~old~~');
    expect(applyFormat(sel('x = 1', 'x = 1'), 'code').text).toBe('`x = 1`');
  });
});

describe('toggleLines', () => {
  it('prefixes a heading and replaces another heading level', () => {
    expect(toggleLines(sel('Title', 'Title'), 'h1').text).toBe('# Title');
    expect(toggleLines(sel('# Title', 'Title'), 'h2').text).toBe('## Title');
    expect(toggleLines(sel('## Title', 'Title'), 'h2').text).toBe('Title');
  });
  it('numbers every selected line and skips blank ones', () => {
    expect(toggleLines(sel('a\n\nb\nc', 'a', 'c'), 'ol').text).toBe('1. a\n\n2. b\n3. c');
  });
  it('bullets and unbullets', () => {
    const on = toggleLines(sel('a\nb', 'a', 'b'), 'ul');
    expect(on.text).toBe('- a\n- b');
    expect(toggleLines(on, 'ul').text).toBe('a\nb');
  });
  it('quotes only the selected lines', () => {
    expect(toggleLines(sel('x\ny\nz', 'y'), 'quote').text).toBe('x\n> y\nz');
  });
  it('keeps the caret in a line it prefixes', () => {
    const r = toggleLines({ text: 'abc', start: 3, end: 3 }, 'ul');
    expect(r.text).toBe('- abc');
    expect(r.start).toBe(5);
  });
});

describe('blocks, links and images', () => {
  it('fences multi-line code and unfences it', () => {
    const r = applyFormat(sel('a\nb', 'a', 'b'), 'code');
    expect(r.text).toBe('```\na\nb\n```');
    expect(codeBlock({ text: r.text, start: 0, end: r.text.length }).text).toBe('a\nb');
  });
  it('puts a fence on its own lines', () => {
    expect(codeBlock({ text: 'see ', start: 4, end: 4 }).text).toBe('see \n```\ncode\n```');
  });
  it('inserts, finds and removes a link', () => {
    const r = insertLink({ text: 'go here', start: 3, end: 7 }, 'here', 'https://example.com/a b');
    expect(r.text).toBe('go [here](https://example.com/a%20b)');
    const l = linkAt(r.text, 5, 5)!;
    expect(l.url).toBe('https://example.com/a%20b');
    expect(removeLink(r, l).text).toBe('go here');
    expect(linkAt('![img](/x.png)', 3, 3)).toBeNull();
  });
  it('uses the url when the link text is empty', () => {
    expect(insertLink({ text: '', start: 0, end: 0 }, '', 'https://example.com').text).toBe('[https://example.com](https://example.com)');
  });
  it('inserts an image on its own line', () => {
    expect(insertImage({ text: 'look', start: 4, end: 4 }, 'cat.png', '/api/v1/files/1').text).toBe('look\n![cat.png](/api/v1/files/1)\n');
  });
  it('quotes a block of text', () => {
    expect(quoteBlock('one\ntwo')).toBe('> one\n> two\n\n');
  });
});

describe('round trip through the renderer', () => {
  it('renders what the toolbar writes', () => {
    const cases: [string, RegExp][] = [
      ['**b**', /<strong>b<\/strong>/],
      ['*i*', /<em>i<\/em>/],
      ['~~s~~', /<s>s<\/s>/],
      ['`c`', /<code>c<\/code>/],
      ['# h1', /<h1>h1<\/h1>/],
      ['## h2', /<h2>h2<\/h2>/],
      ['- a\n- b', /<ul>\s*<li>a<\/li>\s*<li>b<\/li>/],
      ['1. a\n2. b', /<ol>\s*<li>a<\/li>/],
      ['> q', /<blockquote>\s*<p>q<\/p>/],
      ['[t](https://example.com)', /<a href="https:\/\/example.com"/],
      ['```\ncode\n```', /<pre><code>code/],
      ['![n](/api/v1/files/1)', /<img src="\/api\/v1\/files\/1"/],
    ];
    for (const [md, re] of cases) expect(renderMarkdown(md), md).toMatch(re);
  });
});

describe('clipboard shortcuts', () => {
  const ev = (key: string, o: object = {}) => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o });
  it('maps Mod+Shift+C and Mod+Shift+V', () => {
    expect(clipboardKeyFor(ev('C', { metaKey: true, shiftKey: true }))).toBe('copyMarkdown');
    expect(clipboardKeyFor(ev('V', { ctrlKey: true, shiftKey: true }))).toBe('pastePlain');
  });
  it('leaves the plain copy and paste keys alone', () => {
    expect(clipboardKeyFor(ev('c', { metaKey: true }))).toBeNull();
    expect(clipboardKeyFor(ev('v', { metaKey: true }))).toBeNull();
    expect(clipboardKeyFor(ev('C', { shiftKey: true }))).toBeNull();
  });
  it('copies the selection, or the whole draft when nothing is selected', () => {
    expect(markdownToCopy(sel('make it **loud**', 'loud'))).toBe('loud');
    expect(markdownToCopy({ text: '# Hi\n\n- one', start: 3, end: 3 })).toBe('# Hi\n\n- one');
  });
});

describe('shortcutFor', () => {
  const k = (key: string, extra: Partial<{ shiftKey: boolean; code: string }> = {}) => ({ key, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, ...extra });
  it('maps the format keys', () => {
    expect(shortcutFor(k('b'))).toBe('bold');
    expect(shortcutFor(k('i'))).toBe('italic');
    expect(shortcutFor(k('k'))).toBe('link');
    expect(shortcutFor(k('e'))).toBe('code');
    expect(shortcutFor(k('X', { shiftKey: true }))).toBe('strike');
    expect(shortcutFor(k('E', { shiftKey: true }))).toBe('codeBlock');
    expect(shortcutFor(k('&', { shiftKey: true, code: 'Digit7' }))).toBe('ol');
    expect(shortcutFor(k('(', { shiftKey: true, code: 'Digit9' }))).toBe('quote');
  });
  it('ignores plain keys and unmapped combos', () => {
    expect(shortcutFor({ key: 'b', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false })).toBeNull();
    expect(shortcutFor(k('z'))).toBeNull();
  });
});

describe('inline images in the composer', () => {
  const img = (name: string) => '![' + name + '](/api/v1/files/' + name + '.png)';

  it('finds images that sit on their own line, as insertImage writes them', () => {
    const inserted = insertImage({ text: 'before', start: 6, end: 6 }, 'cat.png', '/api/v1/files/cat.png');
    const found = inlineImages(inserted.text);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ alt: 'cat.png', url: '/api/v1/files/cat.png' });
  });

  it('ignores images in the middle of a sentence and non-http urls', () => {
    expect(inlineImages('see ' + img('a') + ' here')).toEqual([]);
    expect(inlineImages('![x](javascript:alert(1))')).toEqual([]);
  });

  it('removes the image line and nothing else', () => {
    const text = 'hello\n' + img('a') + '\nworld';
    const [image] = inlineImages(text);
    const next = removeInlineImage({ text, start: text.length, end: text.length }, image);
    expect(next.text).toBe('hello\nworld');
    expect(next.start).toBe('hello\nworld'.length);
  });

  it('removes one of two identical-looking images by position', () => {
    const text = img('a') + '\n' + img('b') + '\n';
    const imgs = inlineImages(text);
    expect(imgs).toHaveLength(2);
    expect(removeInlineImage({ text, start: 0, end: 0 }, imgs[0]).text).toBe(img('b') + '\n');
    expect(removeInlineImage({ text, start: 0, end: 0 }, imgs[1]).text).toBe(img('a') + '\n');
  });

  it('removes an image on the last line without a trailing newline', () => {
    const text = 'x\n' + img('a');
    expect(removeInlineImage({ text, start: 0, end: 0 }, inlineImages(text)[0]).text).toBe('x\n');
  });
});

import { isRemoteImage } from './composerFormat.ts';

describe('isRemoteImage', () => {
  it('previews only absolute http and https addresses', () => {
    expect(isRemoteImage('https://example.com/a.png')).toBe(true);
    expect(isRemoteImage('http://example.com/a.png')).toBe(true);
    expect(isRemoteImage('/api/v1/files/1')).toBe(false);
    expect(isRemoteImage('//evil.example/a.png')).toBe(false);
    expect(isRemoteImage('javascript:alert(1)')).toBe(false);
    expect(isRemoteImage('data:image/png;base64,AAAA')).toBe(false);
    expect(isRemoteImage('')).toBe(false);
  });
});

const at = (text: string, caret = text.length): Sel => ({ text, start: caret, end: caret });
const typed = (r: Sel | null) => (r ? r.text.slice(0, r.start) + '|' + r.text.slice(r.start) : null);

describe('list markers in the textarea', () => {
  it('shows bullet items as real bullets and keeps the length', () => {
    const md = 'Plan\n- one\n  - nested\n* star\n1. first';
    const shown = toDisplay(md);
    expect(shown).toBe('Plan\n• one\n  • nested\n• star\n1. first');
    expect(shown.length).toBe(md.length);
  });

  it('stores plain Markdown dashes', () => {
    expect(fromDisplay('• one\n  • nested')).toBe('- one\n  - nested');
    expect(fromDisplay(toDisplay('- a\n- b'))).toBe('- a\n- b');
    expect(renderMarkdown(fromDisplay('• a\n• b'))).toContain('<ul>');
  });

  it('leaves code, rules and mid-line dashes alone', () => {
    const md = '```\n- not a list\n```\n- - -\na - b\n-no space';
    expect(toDisplay(md)).toBe(md);
    expect(fromDisplay('```\n• kept\n```')).toBe('```\n• kept\n```');
  });
});

describe('syncDisplay', () => {
  const field = (value: string, caret: number) => {
    const f = { value, selectionStart: caret, selectionEnd: caret, setSelectionRange(a: number, b: number) { f.selectionStart = a; f.selectionEnd = b; } };
    return f;
  };

  it('turns a dash typed mid-draft into a bullet without moving the caret', () => {
    const f = field('Intro\n- \nOutro', 8);
    expect(syncDisplay(f)).toBe('Intro\n- \nOutro');
    expect(f.value).toBe('Intro\n• \nOutro');
    expect(f.selectionStart).toBe(8);
    expect(f.selectionEnd).toBe(8);
  });

  it('leaves the field alone when it already shows the display form', () => {
    const f = field('• one\nplain', 3);
    f.setSelectionRange = () => { throw new Error('not touched'); };
    expect(syncDisplay(f)).toBe('- one\nplain');
    expect(f.value).toBe('• one\nplain');
  });
});

describe('enterBreak', () => {
  it('continues a bullet list', () => {
    expect(typed(enterBreak(at('- milk')))).toBe('- milk\n- |');
    expect(typed(enterBreak(at('  * eggs')))).toBe('  * eggs\n  * |');
  });

  it('numbers the next item', () => {
    expect(typed(enterBreak(at('1. first')))).toBe('1. first\n2. |');
    expect(typed(enterBreak(at('9) ninth')))).toBe('9) ninth\n10) |');
  });

  it('moves the rest of the line into the new item', () => {
    expect(typed(enterBreak(at('- milk eggs', 6)))).toBe('- milk\n- | eggs');
  });

  it('ends the list on an empty item', () => {
    const r = enterBreak(at('- milk\n- '))!;
    expect(typed(r)).toBe('- milk\n\n|');
    expect(renderMarkdown(r.text + 'after')).toBe('<ul>\n<li>milk</li>\n</ul>\n<p>after</p>\n');
  });

  it('starts a new paragraph elsewhere, as Twist does', () => {
    const r = enterBreak(at('Hello there'))!;
    expect(typed(r)).toBe('Hello there\n\n|');
    expect(renderMarkdown(r.text + 'Next')).toBe('<p>Hello there</p>\n<p>Next</p>\n');
  });

  it('keeps the plain newline in code, quotes, empty lines and selections', () => {
    expect(enterBreak(at('```\nconst a = 1'))).toBeNull();
    expect(enterBreak(at('> quoted'))).toBeNull();
    expect(enterBreak(at('Hello\n\n'))).toBeNull();
    expect(enterBreak(at(''))).toBeNull();
    expect(enterBreak({ text: 'Hello', start: 0, end: 5 })).toBeNull();
    expect(enterBreak(at('- milk', 1))).toBeNull();
  });
});
