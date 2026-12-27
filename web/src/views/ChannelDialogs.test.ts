import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Channel, ChannelSymbol } from '../api/types.ts';
import { CHANNEL_ICONS } from '../lib/channelSymbols.ts';
import { ChannelIcon, iconPath } from '../ui/Icon.tsx';
import type { MenuItem } from '../ui/Menu.tsx';
import { channelInfoEntries, channelMenuEntries, logoProblem, sameSymbol, SymbolGrid, SymbolPicker } from './ChannelDialogs.tsx';
import { menuText } from './channelText.ts';

const channel = { id: 1, workspaceId: 1, name: 'general', public: true, archived: false, isMember: true, favorited: false, creator: 2, memberIds: [1, 2] } as Channel;
const ops = () => ({ open: vi.fn(), integrations: vi.fn(), copyLink: vi.fn(), favorite: vi.fn(), autoRead: vi.fn(), notify: vi.fn(), toggleClosed: vi.fn() });
const entries = (admin: boolean) => channelMenuEntries(channel, { admin, manager: admin, member: true, canEdit: true, emailIn: false, showClosed: false }, ops());
const del = (admin: boolean) => entries(admin).find((e): e is MenuItem => 'label' in e && e.label === menuText.deleteChannel);

describe('channel menu', () => {
  it('shows Delete channel but disabled for a member who is not an admin', () => {
    expect(del(false)).toMatchObject({ icon: 'bin', disabled: true });
  });

  it('enables Delete channel for an admin', () => {
    expect(del(true)?.disabled).toBe(false);
  });

  it('shows the auto mark read toggle to members, checked when on', () => {
    const toggle = (c: Channel, member = true) => channelMenuEntries(c, { admin: false, manager: false, member, canEdit: false, emailIn: false, showClosed: false }, ops())
      .find((e): e is MenuItem => 'label' in e && e.label === menuText.autoMarkReadDaily);
    expect(toggle(channel)?.checked).toBe(false);
    expect(toggle({ ...channel, autoReadDaily: true })?.checked).toBe(true);
    expect(toggle(channel, false)).toBeUndefined();
  });

  it('offers Notifications to members of an alerts channel only, with the current level checked', () => {
    const find = (c: Channel, member = true, o = ops()) => channelMenuEntries(c, { admin: false, manager: false, member, canEdit: false, emailIn: false, showClosed: false }, o)
      .find((e): e is MenuItem => 'label' in e && e.label === menuText.notifications);
    expect(find(channel)).toBeUndefined();
    expect(find({ ...channel, alerts: true }, false)).toBeUndefined();
    const sub = find({ ...channel, alerts: true })?.submenu ?? [];
    expect(sub.map((i) => i.label)).toEqual([menuText.notifyAll, menuText.notifyMentions, menuText.notifyNone]);
    expect(sub.every((i) => i.radio)).toBe(true);
    expect(sub.map((i) => i.checked)).toEqual([false, true, false]);
    expect(find({ ...channel, alerts: true, notify: 'none' })?.submenu?.map((i) => i.checked)).toEqual([false, false, true]);
    const o = ops();
    find({ ...channel, alerts: true }, true, o)?.submenu?.[0]?.onSelect();
    expect(o.notify).toHaveBeenCalledWith('all');
  });

  it('offers Recurring threads to members who are not guests, after Auto mark read daily', () => {
    const labels = (member: boolean, guest = false) => channelMenuEntries(channel, { admin: false, manager: false, member, canEdit: false, emailIn: false, showClosed: false, guest }, ops())
      .filter((e): e is MenuItem => 'label' in e).map((e) => e.label);
    const shown = labels(true);
    expect(shown.indexOf(menuText.recurringThreads)).toBe(shown.indexOf(menuText.autoMarkReadDaily) + 1);
    expect(labels(false)).not.toContain(menuText.recurringThreads);
    expect(labels(true, true)).not.toContain(menuText.recurringThreads);
    const open = vi.fn();
    const entry = channelMenuEntries(channel, { admin: false, manager: false, member: true, canEdit: false, emailIn: false, showClosed: false }, { ...ops(), open })
      .find((e): e is MenuItem => 'label' in e && e.label === menuText.recurringThreads);
    entry?.onSelect();
    expect(open).toHaveBeenCalledWith('recurring');
    expect(shown.indexOf(menuText.manageTemplates)).toBe(shown.indexOf(menuText.recurringThreads) + 1);
    expect(labels(false)).not.toContain(menuText.manageTemplates);
    expect(labels(true, true)).not.toContain(menuText.manageTemplates);
  });
});

describe('channel info sheet', () => {
  const labels = (canEdit: boolean) => channelInfoEntries(canEdit, { edit: vi.fn() }).map((e) => ('label' in e ? e.label : '-'));
  it('offers Edit channel, then Close, to people who can edit', () => {
    expect(labels(true)).toEqual([menuText.editChannel, 'Close']);
  });
  it('offers only Close to everyone else', () => {
    expect(labels(false)).toEqual(['Close']);
  });
});

describe('channel icon picker', () => {
  const grid = (symbol: ChannelSymbol | null) => renderToStaticMarkup(createElement(SymbolGrid, { symbol, color: 3, onSymbol: () => undefined }));

  it('lists "No icon" then every allowlisted icon as radios in one group', () => {
    const html = grid(null);
    expect(html).toContain('role="radiogroup" aria-label="Channel icon"');
    expect(html.match(/role="radio"/g)).toHaveLength(CHANNEL_ICONS.length + 1);
    expect(html.indexOf('aria-label="No icon"')).toBeLessThan(html.indexOf('aria-label="Bell"'));
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="No icon"/);
  });

  it('marks the current icon and keeps one tab stop', () => {
    const html = grid({ kind: 'icon', name: 'bug' });
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="Bug"/);
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
    expect(html).toContain('var(--ch-3)');
  });

  it('checks nothing in the grid when the channel has an emoji', () => {
    expect(grid({ kind: 'emoji', emoji: '🚀' })).not.toContain('aria-checked="true"');
  });

  it('saves the symbol only when it changed', () => {
    expect(sameSymbol({ kind: 'icon', name: 'bug' }, { kind: 'icon', name: 'bug' })).toBe(true);
    expect(sameSymbol(null, { kind: 'icon', name: 'bug' })).toBe(false);
    expect(sameSymbol(null, null)).toBe(true);
  });
});

describe('channel glyph', () => {
  const glyph = (c: Partial<Channel>) => renderToStaticMarkup(createElement(ChannelIcon, { channel: { id: 1, color: 2, public: true, ...c } }));

  it('draws # or the lock without a symbol', () => {
    expect(glyph({})).toContain(iconPath('hash'));
    expect(glyph({ public: false })).toContain(iconPath('lock'));
    expect(glyph({ symbol: { kind: 'icon', name: 'rocket' } })).toContain(iconPath('hash'));
  });

  it('draws the icon in the channel colour, or the emoji', () => {
    const icon = glyph({ symbol: { kind: 'icon', name: 'bug' } });
    expect(icon).toContain(iconPath('bug'));
    expect(icon).toContain('var(--ch-2)');
    expect(icon).not.toContain('ch-lock-badge');
    const emoji = glyph({ symbol: { kind: 'emoji', emoji: '🚀' } });
    expect(emoji).toContain('class="icon ch-emoji" aria-hidden="true">🚀<');
  });

  it('adds the lock badge to a private channel symbol', () => {
    const html = glyph({ public: false, symbol: { kind: 'emoji', emoji: '🚀' } });
    expect(html).toContain('ch-lock-badge');
    expect(html).toContain(iconPath('lock'));
    expect(html).toContain('aria-hidden="true"');
  });
});

describe('channel logo', () => {
  const icon = (c: Partial<Channel>) => renderToStaticMarkup(createElement(ChannelIcon, { channel: { id: 1, color: 2, public: true, symbol: null, ...c } }));
  const logoUrl = '/api/v1/files/abc/avatar?w=192';

  it('draws the logo as a decorative lazy image, with the # in its place until it loads', () => {
    const html = icon({ logoUrl });
    expect(html).toContain('class="ch-logo"');
    expect(html).toContain(`src="${logoUrl.replace('&', '&amp;')}"`);
    expect(html).toContain('alt=""');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain(iconPath('hash'));
    expect(html).not.toContain('ch-lock-badge');
  });

  it('falls back to the symbol, or the lock on a private channel, while the logo loads', () => {
    expect(icon({ logoUrl, symbol: { kind: 'icon', name: 'bug' } })).toContain(iconPath('bug'));
    const priv = icon({ logoUrl, public: false });
    expect(priv).toContain(iconPath('lock'));
    expect(priv).not.toContain(iconPath('hash'));
  });

  it('draws no image without a logo', () => {
    expect(icon({ logoUrl: null })).not.toContain('<img');
  });

  it('checks the type and size before uploading', () => {
    expect(logoProblem({ type: 'image/png', size: 1000 })).toBeNull();
    expect(logoProblem({ type: 'image/webp', size: 4 * 1024 * 1024 })).toBeNull();
    expect(logoProblem({ type: 'image/gif', size: 1000 })).toBe('Pick a PNG, JPEG or WebP image.');
    expect(logoProblem({ type: 'image/svg+xml', size: 10 })).toBe('Pick a PNG, JPEG or WebP image.');
    expect(logoProblem({ type: 'image/webp', size: 4 * 1024 * 1024 + 1 })).toBe('That image is over 4 MB.');
  });

  const picker = (logoChannel?: Channel) => renderToStaticMarkup(createElement(SymbolPicker, { color: 2, onColor: () => undefined, symbol: null, onSymbol: () => undefined, logoChannel }));

  it('shows the Upload logo tab only when given the channel (admins in Channel settings)', () => {
    expect(picker()).not.toContain('Upload logo');
    const html = picker(channel);
    expect(html.indexOf('>Icons<')).toBeLessThan(html.indexOf('>Emoji<'));
    expect(html.indexOf('>Emoji<')).toBeLessThan(html.indexOf('>Upload logo<'));
  });
});
