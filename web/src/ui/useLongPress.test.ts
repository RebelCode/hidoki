import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPressTracker, ignoreControls, LONG_PRESS_IGNORE } from './useLongPress.ts';
import { quickReactions, SHEET_REACTIONS } from '../lib/emoji.ts';

describe('long-press timing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const tracker = () => {
    const onLong = vi.fn();
    return { onLong, p: createPressTracker(() => ({ onLong })) };
  };

  it('fires after 500ms of holding still', () => {
    const { onLong, p } = tracker();
    p.down(100, 100, 'touch');
    vi.advanceTimersByTime(499);
    expect(onLong).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onLong).toHaveBeenCalledOnce();
    // The click that ends the press is swallowed once, and only once.
    expect(p.takeFired()).toBe(true);
    expect(p.takeFired()).toBe(false);
  });

  it('allows a 10px wobble but cancels on an 11px move, as a scroll does', () => {
    const { onLong, p } = tracker();
    p.down(100, 100, 'touch');
    p.move(106, 108);
    vi.advanceTimersByTime(200);
    p.move(111, 100);
    vi.advanceTimersByTime(1000);
    expect(onLong).not.toHaveBeenCalled();
    expect(p.takeFired()).toBe(false);
  });

  it('cancels when the finger lifts early or the browser takes the gesture', () => {
    const { onLong, p } = tracker();
    p.down(0, 0, 'touch');
    vi.advanceTimersByTime(300);
    p.end();
    p.down(0, 0, 'pen');
    vi.advanceTimersByTime(300);
    p.end();
    vi.advanceTimersByTime(1000);
    expect(onLong).not.toHaveBeenCalled();
  });

  it('ignores the mouse', () => {
    const { onLong, p } = tracker();
    p.down(0, 0, 'mouse');
    expect(p.pressing()).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(onLong).not.toHaveBeenCalled();
  });

  it('takes its delay and slop from the options', () => {
    const onLong = vi.fn();
    const p = createPressTracker(() => ({ onLong, delay: 300, slop: 20 }));
    p.down(0, 0, 'touch');
    p.move(15, 0);
    vi.advanceTimersByTime(300);
    expect(onLong).toHaveBeenCalledOnce();
  });

  it('forgets a fired press on reset, so the next tap is a normal click', () => {
    const { p } = tracker();
    p.down(0, 0, 'touch');
    vi.advanceTimersByTime(500);
    p.reset();
    expect(p.takeFired()).toBe(false);
  });
});

// A small stand-in for the DOM: enough of Element.closest to run the real selector list against.
interface Node {
  tag: string;
  attrs?: Record<string, string>;
  classes?: string[];
  parent?: Node;
}

function matches(n: Node, simple: string): boolean {
  const m = /^([a-z]*)((?:\[[^\]]+\])*)((?:\.[\w-]+)*)(?::not\(\[([\w-]+)="([^"]*)"\]\))?$/.exec(simple.trim());
  if (!m) throw new Error('Unsupported selector in the test: ' + simple);
  const [, tag, attrs, classes, notAttr, notValue] = m;
  if (tag && tag !== n.tag) return false;
  for (const a of attrs.match(/\[[^\]]+\]/g) ?? []) {
    const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(a)!;
    if (!(name in (n.attrs ?? {}))) return false;
    if (value !== undefined && n.attrs![name] !== value) return false;
  }
  for (const c of classes.split('.').filter(Boolean)) if (!n.classes?.includes(c)) return false;
  if (notAttr && n.attrs?.[notAttr] === notValue) return false;
  return true;
}

function el(n: Node): Element {
  const self = {
    closest(sel: string) {
      for (let at: Node | undefined = n; at; at = at.parent) if (sel.split(',').some((s) => matches(at!, s))) return elOf(at);
      return null;
    },
    contains(other: Element) {
      for (let at: Node | undefined = nodeOf.get(other); at; at = at.parent) if (at === n) return true;
      return false;
    },
  } as unknown as Element;
  nodeOf.set(self, n);
  return self;
}
const nodeOf = new Map<Element, Node>();
const elOf = (n: Node) => [...nodeOf].find(([, v]) => v === n)?.[0] ?? el(n);

describe('what a long-press leaves alone', () => {
  const article: Node = { tag: 'article', classes: ['post'] };
  const body: Node = { tag: 'div', classes: ['post-body'], parent: article };
  const para: Node = { tag: 'p', parent: body };
  const root = el(article);
  const inside = (n: Node) => ignoreControls(el(n), root);

  it('ignores links, buttons and their contents', () => {
    expect(inside({ tag: 'a', attrs: { href: '/x' }, parent: para })).toBe(true);
    expect(inside({ tag: 'span', parent: { tag: 'button', parent: body } })).toBe(true);
  });

  it('ignores mentions, author names, reaction chips, attachment tools and editors', () => {
    expect(inside({ tag: 'span', attrs: { role: 'button' }, parent: para })).toBe(true);
    expect(inside({ tag: 'span', classes: ['reaction-emoji'], parent: { tag: 'span', classes: ['reaction'], parent: body } })).toBe(true);
    expect(inside({ tag: 'div', parent: { tag: 'div', classes: ['attachment-tools'], parent: body } })).toBe(true);
    expect(inside({ tag: 'p', parent: { tag: 'div', attrs: { contenteditable: 'true' }, parent: body } })).toBe(true);
    expect(inside({ tag: 'textarea', parent: body })).toBe(true);
  });

  it('opens on plain text, images that are not links, and non-editable regions', () => {
    expect(inside(para)).toBe(false);
    expect(inside({ tag: 'img', parent: body })).toBe(false);
    expect(inside({ tag: 'span', attrs: { contenteditable: 'false' }, parent: para })).toBe(false);
  });

  it('does not count the item itself, or a control outside it', () => {
    const rowLink: Node = { tag: 'a', attrs: { href: '/t' } };
    const span: Node = { tag: 'span', parent: rowLink };
    expect(ignoreControls(el(span), el(rowLink))).toBe(false);
    expect(LONG_PRESS_IGNORE).toContain('a[href]');
  });
});

describe('quick reactions', () => {
  it('starts from the fixed set', () => {
    expect(quickReactions({ recent: [], counts: {} })).toEqual(SHEET_REACTIONS);
  });
  it('puts recent emoji first, then frequent ones, then tops up from the fixed set without repeats', () => {
    expect(quickReactions({ recent: ['🚀', '👍'], counts: { '🔥': 4, '🚀': 3 } })).toEqual(['🚀', '👍', '🔥', '❤️', '😂', '🎉']);
  });
});
