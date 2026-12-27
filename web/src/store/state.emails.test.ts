import { describe, expect, it } from 'vitest';
import { applyEvent, initialState, type State } from './state.ts';

const base = (): State => ({
  ...initialState(),
  wsId: 1,
  me: { id: 9, email: 'me@example.com', name: 'Me', shortName: 'Me' },
  users: { 2: { id: 2, email: 'bo@example.com', name: 'Bo', shortName: 'Bo', displayEmail: true, role: 'USER' } },
});

describe('user.updated and emails', () => {
  it('drops a coworker\'s email once an update arrives without it', () => {
    const s = applyEvent(base(), { type: 'user.updated', data: { id: 2, name: 'Bo', shortName: 'Bo', displayEmail: false } });
    expect(s.users[2].displayEmail).toBe(false);
    expect(s.users[2].email).toBeUndefined();
  });

  it('keeps an email the update carries', () => {
    const s = applyEvent(base(), { type: 'user.updated', data: { id: 2, email: 'bo@example.com', name: 'Bo B', shortName: 'Bo' } });
    expect(s.users[2].email).toBe('bo@example.com');
    expect(s.users[2].name).toBe('Bo B');
  });
});
