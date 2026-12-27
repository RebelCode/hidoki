import { describe, expect, it } from 'vitest';
import { addTag, DEFAULT_NOTIFY, notifyTokens, removeToken, tagOptions, type NotifyState } from './notify.ts';

const groups = [{ id: 9, name: 'Engineering', userIds: [2, 3, 4] }, { id: 10, name: 'Support', userIds: [5] }];
const people = [{ id: 2, name: 'Hana Sato' }, { id: 3, name: 'Lena Fischer' }, { id: 5, name: 'Mateo Ruiz' }];
const ctx = { defaultLabel: 'Everyone who interacted (2)', defaultPeople: [1, 2], channelPeople: [1, 2, 3], groupById: (id: number) => groups.find((g) => g.id === id), userName: (id: number) => people.find((p) => p.id === id)?.name ?? '?' };
const custom = (userIds: number[], groupIds: number[] = []): NotifyState => ({ mode: 'custom', userIds, groupIds });

describe('notifyTokens', () => {
  it('shows the default as one chip that lists the people who interacted', () => {
    expect(notifyTokens(DEFAULT_NOTIFY, ctx)).toEqual([{ key: 'interacted', kind: 'interacted', label: 'Everyone who interacted (2)', memberIds: [1, 2] }]);
  });
  it('shows the whole channel as one chip that lists its members', () => {
    const [chip] = notifyTokens({ mode: 'channel', userIds: [], groupIds: [] }, ctx);
    expect(chip).toMatchObject({ kind: 'channel', memberIds: [1, 2, 3] });
    expect(chip.label).toContain('3');
  });
  it('gives each tagged group and person a chip, groups first', () => {
    expect(notifyTokens(custom([3], [9]), ctx).map((c) => [c.kind, c.label])).toEqual([['group', 'Engineering'], ['user', 'Lena Fischer']]);
  });
  it('shows nothing when nobody is tagged', () => {
    expect(notifyTokens({ mode: 'nobody', userIds: [], groupIds: [] }, ctx)).toEqual([]);
  });
});

describe('removeToken', () => {
  it('leaves nobody when the default chip is removed', () => {
    expect(removeToken(DEFAULT_NOTIFY, notifyTokens(DEFAULT_NOTIFY, ctx)[0]).mode).toBe('nobody');
  });
  it('removes one person and keeps the rest', () => {
    const s = custom([2, 3], [9]);
    const lena = notifyTokens(s, ctx).find((c) => c.kind === 'user' && c.id === 3)!;
    expect(removeToken(s, lena)).toEqual(custom([2], [9]));
  });
  it('falls to nobody when the last chip goes', () => {
    const s = custom([2]);
    expect(removeToken(s, notifyTokens(s, ctx)[0]).mode).toBe('nobody');
  });
});

describe('tagOptions and addTag', () => {
  const o = { defaultLabel: 'Everyone who interacted (2)', channelLabel: 'Everyone in Channel (3)', groups, people };
  it('offers the channel, groups and people, not the audience already tagged', () => {
    expect(tagOptions(DEFAULT_NOTIFY, '', o).map((x) => x.key)).toEqual(['channel', 'g9', 'g10', 'u2', 'u3', 'u5']);
  });
  it('filters by what you type and hides who is already tagged', () => {
    expect(tagOptions(custom([2]), 'a', o).map((x) => x.key)).toEqual(['interacted', 'channel', 'u3', 'u5']);
    expect(tagOptions(custom([]), 'lena', o).map((x) => x.key)).toEqual(['u3']);
  });
  it('reaches specific people and groups: tagging one replaces a whole audience, more join it', () => {
    const one = addTag(DEFAULT_NOTIFY, { key: 'u3', kind: 'user', id: 3, label: 'Lena Fischer' });
    expect(one).toEqual(custom([3]));
    expect(addTag(one, { key: 'g9', kind: 'group', id: 9, label: 'Engineering', count: 3 })).toEqual(custom([3], [9]));
  });
  it('switches back to a whole audience', () => {
    expect(addTag(custom([3]), { key: 'channel', kind: 'channel', label: '' }).mode).toBe('channel');
    expect(addTag(custom([3]), { key: 'interacted', kind: 'interacted', label: '' })).toEqual(DEFAULT_NOTIFY);
  });
});
