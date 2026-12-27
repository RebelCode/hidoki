import { nextId, now, one, run, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import type { Deps } from '../http.ts';
import { userJson } from './serialize.ts';

// An integration's own author: an integration user with no password or credentials, a guest of the
// workspace so clients can resolve the name on its posts.
export function createIntegrationUser(db: DB, workspaceId: number, name: string): number {
  const id = nextId(db, 'users');
  const t = now();
  run(db, "INSERT INTO users (id, email, name, short_name, password_hash, bot, kind, created_at) VALUES (?, ?, ?, ?, NULL, 1, 'integration', ?)",
    id, `integration-${id}@integrations.invalid`, name, name.split(/\s+/)[0] || name, t);
  run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'GUEST', ?)", workspaceId, id, t);
  return id;
}

export function announceIntegrationUser(deps: Pick<Deps, 'db' | 'events'>, workspaceId: number, userId: number): void {
  const author = one<UserRow>(deps.db, 'SELECT * FROM users WHERE id = ?', userId)!;
  deps.events.toWorkspace(workspaceId, 'workspace.users_updated', { userId, role: 'GUEST', user: userJson(author, false) });
}

// It leaves with its integration; what it posted keeps its author.
export function removeIntegrationUser(db: DB, workspaceId: number, userId: number): void {
  run(db, "UPDATE users SET removed = 1 WHERE id = ? AND kind = 'integration'", userId);
  run(db, 'UPDATE workspace_users SET removed = 1 WHERE workspace_id = ? AND user_id = ?', workspaceId, userId);
}
