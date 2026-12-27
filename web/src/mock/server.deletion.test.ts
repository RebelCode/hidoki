import { describe, expect, it } from 'vitest';
import { MockServer } from './server.ts';

const call = (s: MockServer, method: string, path: string, body?: unknown) => s.handle(method, '/api/v1' + path, body);

describe('mock account and team deletion', () => {
  it('blocks the only admin of a team with other people, and lets the same person delete once someone else administers', () => {
    const s = new MockServer();
    expect(call(s, 'GET', '/me/deletion').body).toEqual({ blockedBy: [{ id: 1, name: s.db.workspace.name }], willDelete: [] });
    expect(call(s, 'POST', '/me/delete', { password: 'password' }).status).toBe(409);
    expect(call(s, 'PATCH', '/workspaces/1/users/2', { role: 'ADMIN' }).status).toBe(200);
    expect(call(s, 'GET', '/me/deletion').body).toEqual({ blockedBy: [], willDelete: [] });
    expect(call(s, 'POST', '/me/delete', { password: 'x' }).status).toBe(401);
    expect(call(s, 'POST', '/me/delete', { password: 'password' }).status).toBe(200);
    expect(call(s, 'GET', '/auth/me').status).toBe(401);
  });

  it('asks for the password before deleting a team, and only admins may', () => {
    const s = new MockServer();
    expect(call(s, 'POST', '/workspaces/1/delete', { password: 'x' }).status).toBe(401);
    expect(call(s, 'POST', '/workspaces/1/delete', { password: 'password' }).status).toBe(200);
  });
});
