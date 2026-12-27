import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, openDb, run, tx } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser, isClaimable } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { localIdOf } from './store.ts';
import { ensureUsers, type SyncCtx } from './pull.ts';

test("Twist sync doesn't pull another workspace's pending user into this one", async () => {
  const db = openDb(':memory:');
  migrate(db);
  const ownerB = tx(db, () => insertUser(db, { email: 'owner@corp-b.example', name: 'B Owner', passwordHash: null }));
  const wsB = createWorkspace(db, 'Corp B', ownerB);
  const victim = tx(db, () => insertUser(db, { email: 'victim@corp-b.example', name: 'Victim', passwordHash: null, pending: true }));
  run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'USER', 0)", wsB, victim);
  const ownerA = tx(db, () => insertUser(db, { email: 'owner@corp-a.example', name: 'A Owner', passwordHash: null }));
  const wsA = createWorkspace(db, 'Corp A', ownerA);
  const twistUsers = [{ id: 77, email: 'VICTIM@corp-b.example', name: 'Victim', user_type: 'ADMIN' }];
  const ctx = { db, wsId: wsA, twistWs: 1, fence: () => {}, api: { v4: '', get: async () => twistUsers } } as unknown as SyncCtx;
  await ensureUsers(ctx, [77]);
  assert.notEqual(localIdOf(db, wsA, 'user', 77), victim);
  assert.deepEqual(all<{ w: number }>(db, 'SELECT workspace_id AS w FROM workspace_users WHERE user_id = ?', victim).map((r) => r.w), [wsB]);
  db.close();
});

test("Twist sync gives an account in use only a current member's posts, and keeps the others unclaimable", async () => {
  const db = openDb(':memory:');
  migrate(db);
  const add = (email: string) => tx(db, () => insertUser(db, { email, name: email, passwordHash: 'x' }));
  const ws = createWorkspace(db, 'Corp', add('owner@example.com'));
  const people = [[71, 'current@example.com', false], [72, 'left@example.com', true], [73, 'unknown@example.com', undefined]] as const;
  const accounts = people.map(([, email]) => {
    const id = add(email);
    run(db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'USER', 0)", ws, id);
    return id;
  });
  const waiting = [[81, 'a@example.com', false], [82, 'b@example.com', true], [83, 'c@example.com', undefined]] as const;
  const twistUsers = [...people, ...waiting].map(([id, email, removed]) => ({ id, email, name: email, user_type: 'USER', removed }));
  const ctx = { db, wsId: ws, twistWs: 1, fence: () => {}, api: { v4: '', get: async () => twistUsers } } as unknown as SyncCtx;
  await ensureUsers(ctx, twistUsers.map((u) => u.id));
  assert.deepEqual(people.map(([id], i) => localIdOf(db, ws, 'user', id) === accounts[i]), [true, false, false]);
  assert.deepEqual(waiting.map(([id]) => isClaimable(db, localIdOf(db, ws, 'user', id)!)), [true, false, false]);
  db.close();
});
