import { describe, expect, it } from 'vitest';
import { badgeText, currentTab, isTextEntry, rememberTabPath, showsTabBar, tabRoot, tabTarget, type TabStorage } from './tabs.ts';

function memory(): TabStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe('currentTab', () => {
  it.each([
    ['/w/1/inbox', 'inbox'],
    ['/w/1/mentions', 'inbox'],
    ['/w/1/channels', 'channels'],
    ['/w/1/saved', 'channels'],
    ['/w/1/alerts', 'channels'],
    ['/w/1/follow-ups', 'channels'],
    ['/w/1/ch/5', 'channels'],
    ['/w/1/msg', 'messages'],
    ['/w/1/you', 'you'],
    ['/w/1/search', null],
    ['/settings', null],
  ])('%s is on %s', (path, tab) => {
    expect(currentTab(path)).toBe(tab);
  });
});

describe('showsTabBar', () => {
  it('shows on list pages and Search', () => {
    for (const p of ['/w/1/inbox', '/w/1/mentions', '/w/1/saved', '/w/1/ch/5', '/w/1/msg', '/w/1/channels', '/w/1/you', '/w/1/search']) expect(showsTabBar(p)).toBe(true);
  });

  it('hides on an open thread, an open conversation and an approval', () => {
    expect(showsTabBar('/w/1/ch/5/t/9')).toBe(false);
    expect(showsTabBar('/w/1/msg/3')).toBe(false);
    expect(showsTabBar('/w/1/approvals/4')).toBe(false);
  });
});

describe('tab memory', () => {
  it('goes back to the last list page you had open in a tab', () => {
    const s = memory();
    rememberTabPath(s, 1, '/w/1/ch/7');
    expect(tabTarget(s, 1, 'channels', false)).toBe('/w/1/ch/7');
    expect(s.data.get('hidoki-tab-last:1:channels')).toBe('/w/1/ch/7');
  });

  it('goes to the root the first time and when you tap the tab you are on', () => {
    const s = memory();
    expect(tabTarget(s, 1, 'channels', false)).toBe('/w/1/channels');
    rememberTabPath(s, 1, '/w/1/ch/7');
    expect(tabTarget(s, 1, 'channels', true)).toBe(tabRoot(1, 'channels'));
  });

  it('keeps the query, so an Inbox filter or archived messages come back', () => {
    const s = memory();
    rememberTabPath(s, 1, '/w/1/msg', '?archived=1');
    expect(tabTarget(s, 1, 'messages', false)).toBe('/w/1/msg?archived=1');
  });

  it('does not remember detail screens or Search', () => {
    const s = memory();
    rememberTabPath(s, 1, '/w/1/ch/7/t/2');
    rememberTabPath(s, 1, '/w/1/msg/3');
    rememberTabPath(s, 1, '/w/1/search');
    expect(s.data.size).toBe(0);
  });

  it('keeps each workspace apart', () => {
    const s = memory();
    rememberTabPath(s, 1, '/w/1/ch/7');
    expect(tabTarget(s, 2, 'channels', false)).toBe('/w/2/channels');
  });

  it('works without storage', () => {
    rememberTabPath(null, 1, '/w/1/ch/7');
    expect(tabTarget(null, 1, 'inbox', false)).toBe('/w/1/inbox');
  });
});

describe('badgeText', () => {
  it('caps at 99+', () => {
    expect(badgeText(3)).toBe('3');
    expect(badgeText(99)).toBe('99');
    expect(badgeText(100)).toBe('99+');
  });
});

describe('isTextEntry', () => {
  it('treats text fields, textareas and contenteditable as the keyboard being open', () => {
    expect(isTextEntry({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextEntry({ tagName: 'INPUT', type: 'search' })).toBe(true);
    expect(isTextEntry({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextEntry({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('ignores buttons, checkboxes and read-only fields', () => {
    expect(isTextEntry({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isTextEntry({ tagName: 'BUTTON' })).toBe(false);
    expect(isTextEntry({ tagName: 'INPUT', type: 'text', readOnly: true })).toBe(false);
    expect(isTextEntry(null)).toBe(false);
  });
});
