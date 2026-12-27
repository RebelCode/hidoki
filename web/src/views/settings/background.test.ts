import { describe, expect, it } from 'vitest';
import { settingsLayer, type Where } from './background.ts';

const member = (ids: number[]) => (ws: number) => ids.includes(ws);
const thread: Where = { pathname: '/w/4/ch/3/t/128', search: '?in=inbox', hash: '#c-9' };

describe('settingsLayer', () => {
  it('is nothing outside settings', () => {
    expect(settingsLayer('/w/4/inbox', thread, null, member([4]), [4])).toBeNull();
  });

  it('keeps the page settings were opened from, search and hash included, and lists its team', () => {
    expect(settingsLayer('/settings', thread, null, member([4]), [1])).toEqual({ background: thread, keep: thread, ws: 4 });
  });

  it('keeps that page after a pane switch drops the router state', () => {
    expect(settingsLayer('/settings/profile', undefined, thread, member([4]), [1])).toEqual({ background: thread, keep: thread, ws: 4 });
  });

  it('never keeps a settings URL as the page behind', () => {
    const layer = settingsLayer('/settings', { pathname: '/settings/dnd', search: '', hash: '' }, null, member([1]), [1]);
    expect(layer?.background?.pathname).toBe('/w/1/inbox');
  });

  it('opened directly, shows the inbox of the team in the URL', () => {
    expect(settingsLayer('/w/4/settings/members', undefined, null, member([1, 4]), [1])).toEqual({ background: { pathname: '/w/4/inbox', search: '', hash: '' }, keep: null, ws: 4 });
  });

  it("puts a team you're in behind the dialog when the URL names one you're not in", () => {
    const layer = settingsLayer('/w/999/settings', undefined, null, member([1]), [undefined, 1]);
    expect(layer?.background?.pathname).toBe('/w/1/inbox');
    expect(layer?.ws).toBe(999);
  });

  it('shows nothing behind when you have no team', () => {
    expect(settingsLayer('/settings', undefined, null, member([]), [undefined, undefined])).toEqual({ background: null, keep: null, ws: undefined });
  });
});
