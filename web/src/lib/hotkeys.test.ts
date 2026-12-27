import { describe, expect, it } from 'vitest';
import { ALL_HOTKEYS, bindingsFor, keysOf, chordLabels, chordMatches, createMatcher, HOTKEY_GROUPS, keyLabel, parseChord, type KeyLike } from './hotkeys.ts';

const k = (key: string, mods: Partial<KeyLike> = {}): KeyLike => ({ key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...mods });

describe('chordMatches', () => {
  it('matches a plain letter only without shift', () => {
    expect(chordMatches(k('j'), 'j')).toBe(true);
    expect(chordMatches(k('J', { shiftKey: true }), 'j')).toBe(false);
    expect(chordMatches(k('J', { shiftKey: true }), 'Shift+J')).toBe(true);
    expect(chordMatches(k('j'), 'Shift+J')).toBe(false);
  });
  it('ignores shift for symbols that need it to type', () => {
    expect(chordMatches(k('?', { shiftKey: true }), '?')).toBe(true);
    expect(chordMatches(k('+', { shiftKey: true }), '+')).toBe(true);
    expect(chordMatches(k('/'), '/')).toBe(true);
  });
  it('treats Mod as cmd or ctrl and refuses stray modifiers', () => {
    expect(chordMatches(k('Enter', { metaKey: true }), 'Mod+Enter')).toBe(true);
    expect(chordMatches(k('Enter', { ctrlKey: true }), 'Mod+Enter')).toBe(true);
    expect(chordMatches(k('Enter'), 'Mod+Enter')).toBe(false);
    expect(chordMatches(k('j', { metaKey: true }), 'j')).toBe(false);
    expect(chordMatches(k('j', { altKey: true }), 'j')).toBe(false);
  });
  it('matches named keys', () => {
    expect(chordMatches(k('Escape'), 'Escape')).toBe(true);
    expect(chordMatches(k('Delete'), 'Delete')).toBe(true);
    expect(chordMatches(k('Escape', { shiftKey: true }), 'Escape')).toBe(false);
  });
  it('parses stacked modifiers', () => {
    expect(parseChord('Mod+Shift+X')).toEqual({ key: 'X', shift: true, mod: true, alt: false });
    expect(parseChord('+')).toEqual({ key: '+', shift: false, mod: false, alt: false });
  });
});

describe('sequence matcher', () => {
  it('fires a single key and a two-key sequence', () => {
    let t = 0;
    const m = createMatcher(bindingsFor(), () => t);
    expect(m.feed(k('j'))).toEqual({ id: 'nextThread', pending: false });
    expect(m.feed(k('g'))).toEqual({ id: null, pending: true });
    expect(m.feed(k('i'))).toEqual({ id: 'inbox', pending: false });
  });
  it('drops a stale prefix after the timeout', () => {
    let t = 0;
    const m = createMatcher(bindingsFor(), () => t);
    m.feed(k('g'));
    t = 5000;
    // i alone is Thread details now: after the timeout it no longer finishes g i.
    expect(m.feed(k('i'))).toEqual({ id: 'threadDetails', pending: false });
  });
  it('restarts when the second key does not complete a sequence', () => {
    const m = createMatcher(bindingsFor(), () => 0);
    m.feed(k('g'));
    expect(m.feed(k('j')).id).toBe('nextThread');
  });
  it('does not fire g then a letter that is not a sequence', () => {
    const m = createMatcher(bindingsFor(undefined, true), () => 0, true);
    m.feed(k('g'));
    expect(m.feed(k('b'))).toEqual({ id: null, pending: false });
  });
  it('goes to Alerts on g then a, next to Saved and Messages', () => {
    const m = createMatcher(bindingsFor(), () => 0);
    m.feed(k('g'));
    expect(m.feed(k('a'))).toEqual({ id: 'alerts', pending: false });
    const nav = HOTKEY_GROUPS.find((g) => g.id === 'navigation')!.items.map((i) => i.id);
    expect(nav.indexOf('alerts')).toBe(nav.indexOf('messages') - 1);
  });
  it('skips bindings the caller says do not apply', () => {
    const m = createMatcher(bindingsFor(), () => 0);
    expect(m.feed(k('r'), (id) => id === 'dmReply').id).toBe('dmReply');
    expect(m.feed(k('r'), (id) => id === 'replyReopen').id).toBe('replyReopen');
  });
  it('never fires a key twice for different unscoped actions', () => {
    const m = createMatcher(bindingsFor(), () => 0);
    expect(m.feed(k('z')).id).toBe('undo');
  });
});

describe('Twist key map', () => {
  const fire = (mac: boolean, keys: KeyLike[]) => {
    const m = createMatcher(bindingsFor(undefined, mac), () => 0, mac);
    let r: ReturnType<typeof m.feed> = { id: null, pending: false };
    for (const e of keys) r = m.feed(e);
    return r.id;
  };
  it('uses the sequences Twist ships', () => {
    expect(fire(true, [k('g'), k('e')])).toBe('inboxDone');
    expect(fire(true, [k('g'), k('d')])).toBe('inboxMentions');
    expect(fire(true, [k('o'), k('s')])).toBe('settings');
    expect(fire(true, [k('g'), k('c')])).toBe('channelBrowser');
  });
  it('maps single keys to the Twist actions', () => {
    expect(fire(true, [k('n')])).toBe('nextComment');
    expect(fire(true, [k('p')])).toBe('previousComment');
    expect(fire(true, [k('M', { shiftKey: true })])).toBe('toggleMute');
    expect(fire(true, [k('P', { shiftKey: true })])).toBe('togglePin');
    expect(fire(true, [k('#', { shiftKey: true })])).toBe('close');
    expect(fire(true, [k('+', { shiftKey: true })])).toBe('commentReact');
    expect(fire(true, [k('E', { shiftKey: true })])).toBe('notDone');
    expect(fire(true, [k('ArrowDown', { altKey: true })])).toBe('nextSidebar');
  });
  it('uses Cmd on a Mac and Ctrl elsewhere', () => {
    expect(fire(true, [k('\\', { metaKey: true })])).toBe('toggleSidebar');
    expect(fire(true, [k('\\', { ctrlKey: true })])).toBeNull();
    expect(fire(false, [k('\\', { ctrlKey: true })])).toBe('toggleSidebar');
    expect(fire(false, [k('\\', { metaKey: true })])).toBeNull();
    expect(fire(true, [k('E', { shiftKey: true, metaKey: true })])).toBe('doneNext');
    expect(fire(false, [k('E', { shiftKey: true, ctrlKey: true })])).toBe('doneNext');
    expect(fire(true, [k('c', { metaKey: true })])).toBe('commentCopyText');
    expect(fire(true, [k('C', { metaKey: true, shiftKey: true })])).toBe('copyMarkdown');
    expect(fire(false, [k('C', { ctrlKey: true, shiftKey: true })])).toBe('copyMarkdown');
    expect(fire(false, [k('c', { ctrlKey: true })])).toBe('commentCopyText');
  });
  it('differs by platform only for edit and delete', () => {
    expect(fire(true, [k('e', { metaKey: true })])).toBe('commentEdit');
    expect(fire(false, [k('F2')])).toBe('commentEdit');
    expect(fire(true, [k('F2')])).toBeNull();
    expect(fire(true, [k('Backspace', { metaKey: true })])).toBe('commentDelete');
    expect(fire(false, [k('Delete', { shiftKey: true })])).toBe('commentDelete');
    expect(fire(false, [k('Backspace', { ctrlKey: true })])).toBeNull();
    const diff = ALL_HOTKEYS.filter((h) => JSON.stringify(keysOf(h, true)) !== JSON.stringify(keysOf(h, false))).map((h) => h.id);
    expect(diff).toEqual(['commentEdit', 'commentDelete']);
  });
});

describe('hotkey table', () => {
  it('has a label and a key for every entry', () => {
    expect(ALL_HOTKEYS.length).toBeGreaterThan(55);
    for (const h of ALL_HOTKEYS) {
      expect(h.label.length).toBeGreaterThan(0);
      expect(keysOf(h, true).length).toBeGreaterThan(0);
    }
    expect(HOTKEY_GROUPS.map((g) => g.title)).toEqual(['General', 'Navigation', 'Inbox', 'Threads', 'DMs', 'Comments & messages', 'Attachments preview', 'Compose', 'Format']);
  });
  it('has no two global keys that collide in the same scope', () => {
    const scopeOf = (id: string) => (id.startsWith('dm') ? 'dm' : id.startsWith('comment') ? 'comment' : 'main');
    const seen = new Map<string, string>();
    for (const b of bindingsFor()) {
      const key = scopeOf(b.id) + ':' + b.seq.join(' ');
      expect(seen.has(key) ? seen.get(key) + ' vs ' + b.id : '').toBe('');
      seen.set(key, b.id);
    }
  });
  it('renders sequences with the Twist separator', () => {
    expect(keyLabel('g i', false)).toBe('G then I');
    expect(keyLabel('Mod+Shift+X', false)).toBe('Ctrl+Shift+X');
    expect(chordLabels('Mod+Enter', true)).toEqual(['⌘', 'Enter']);
    expect(chordLabels('Escape', false)).toEqual(['Esc']);
  });
});

describe('send later', () => {
  it('opens with Mod+Shift+Enter, in the Compose group, clashing with no other composer key', () => {
    const compose = HOTKEY_GROUPS.find((g) => g.id === 'compose')!;
    const later = compose.items.find((h) => h.id === 'sendLater')!;
    expect(keysOf(later, false)).toEqual(['Mod+Shift+Enter']);
    const local = HOTKEY_GROUPS.filter((g) => g.id === 'compose' || g.id === 'format').flatMap((g) => g.items).filter((h) => h.id !== 'sendLater');
    for (const h of local) expect(keysOf(h, false)).not.toContain('Mod+Shift+Enter');
    expect(keysOf(HOTKEY_GROUPS.find((g) => g.id === 'format')!.items.find((h) => h.id === 'codeBlock')!, false)).toEqual(['Mod+Shift+E']);
  });
});

describe('remind me', () => {
  it('opens with Shift+S, next to Save in the thread keys', () => {
    const threads = HOTKEY_GROUPS.find((g) => g.id === 'threads')!;
    const ids = threads.items.map((h) => h.id);
    expect(ids.indexOf('remindMe')).toBe(ids.indexOf('toggleSave') + 1);
    expect(keysOf(threads.items.find((h) => h.id === 'remindMe')!, false)).toEqual(['Shift+S']);
    expect(keysOf(threads.items.find((h) => h.id === 'remindMe')!, true)).toEqual(['Shift+S']);
  });
});

describe('follow-ups', () => {
  it('opens the view with g f, next to g s for Saved, and creates one on a focused post with Shift+F', () => {
    const nav = HOTKEY_GROUPS.find((g) => g.id === 'navigation')!;
    const ids = nav.items.map((h) => h.id);
    expect(ids.indexOf('followUps')).toBe(ids.indexOf('saved') + 1);
    expect(keysOf(nav.items.find((h) => h.id === 'followUps')!, false)).toEqual(['g f']);
    const comments = HOTKEY_GROUPS.find((g) => g.id === 'comments')!;
    expect(keysOf(comments.items.find((h) => h.id === 'commentFollowUp')!, false)).toEqual(['Shift+F']);
    const all = HOTKEY_GROUPS.flatMap((g) => g.items).filter((h) => !['followUps', 'commentFollowUp'].includes(h.id));
    for (const h of all) {
      expect(keysOf(h, false)).not.toContain('g f');
      expect(keysOf(h, false)).not.toContain('Shift+F');
    }
  });
});

describe('thread details', () => {
  it('toggles with i, listed under Threads as Show thread details, and g i still goes to the Inbox', () => {
    const threads = HOTKEY_GROUPS.find((g) => g.id === 'threads')!;
    const def = threads.items.find((h) => h.id === 'threadDetails')!;
    expect(def.label).toBe('Show thread details');
    expect(keysOf(def, true)).toEqual(['i']);
    expect(keysOf(def, false)).toEqual(['i']);
    for (const h of ALL_HOTKEYS.filter((x) => x.id !== 'threadDetails')) expect(keysOf(h, false)).not.toContain('i');
    const m = createMatcher(bindingsFor(undefined, false), () => 0, false);
    expect(m.feed(k('i')).id).toBe('threadDetails');
    expect(m.feed(k('g')).pending).toBe(true);
    expect(m.feed(k('i')).id).toBe('inbox');
  });
});
