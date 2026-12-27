import { all, now, one, run, type DB } from '../db/db.ts';
import type { Deps } from '../http.ts';
import { addStoredSecretSource, openStored, sealStored, secretKeysFor } from '../services/stored-secrets.ts';
import { IntegrationError, type Provider } from './http.ts';

// A workspace's GitHub and Notion tokens. Sealed at rest with HIDOKI_SECRET_KEY, opened only here,
// right before a call, and never returned by a route, logged or audited.

export const PROVIDERS = ['github', 'notion'] as const;

const tokenAad = (workspaceId: number, provider: Provider) => `integration_connections:token_enc:${workspaceId}:${provider}`;

addStoredSecretSource((db) => {
  if (!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'integration_connections'")) return [];
  return all<{ workspace_id: number; provider: Provider; token_enc: string }>(db, 'SELECT workspace_id, provider, token_enc FROM integration_connections')
    .map((r) => ({
      aad: tokenAad(r.workspace_id, r.provider),
      value: r.token_enc,
      save: (v: string) => run(db, 'UPDATE integration_connections SET token_enc = ? WHERE workspace_id = ? AND provider = ?', v, r.workspace_id, r.provider),
    }));
});

export type ConnectionRow = { workspace_id: number; provider: Provider; token_enc: string; account: string; created_by: number | null; created_at: number };

export const connectionRow = (db: DB, workspaceId: number, provider: Provider) =>
  one<ConnectionRow>(db, 'SELECT * FROM integration_connections WHERE workspace_id = ? AND provider = ?', workspaceId, provider);

export function saveConnection(db: DB, o: { workspaceId: number; provider: Provider; token: string; account: string; userId: number }): void {
  const sealed = sealStored(secretKeysFor(db), tokenAad(o.workspaceId, o.provider), o.token);
  run(db,
    `INSERT INTO integration_connections (workspace_id, provider, token_enc, account, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, provider) DO UPDATE SET token_enc = excluded.token_enc, account = excluded.account,
       created_by = excluded.created_by, created_at = excluded.created_at`,
    o.workspaceId, o.provider, sealed, o.account, o.userId, now());
}

export const deleteConnection = (db: DB, workspaceId: number, provider: Provider) =>
  Number(run(db, 'DELETE FROM integration_connections WHERE workspace_id = ? AND provider = ?', workspaceId, provider).changes) > 0;

// The token for a call, or a missing-connection error that names who can fix it.
export function tokenFor(deps: Deps, workspaceId: number, provider: Provider): string {
  const row = connectionRow(deps.db, workspaceId, provider);
  const name = provider === 'github' ? 'GitHub' : 'Notion';
  if (!row) throw new IntegrationError('not_connected', `${name} isn't connected to this workspace. An admin can connect it in Integrations.`);
  const token = openStored(secretKeysFor(deps.db), tokenAad(workspaceId, provider), row.token_enc);
  if (!token) throw new IntegrationError('auth', `The ${name} token can't be read on this server. An admin can reconnect it.`);
  return token;
}

export const connectionJson = (db: DB, workspaceId: number) => PROVIDERS.map((provider) => {
  const row = connectionRow(db, workspaceId, provider);
  return {
    object: 'integration' as const,
    provider,
    connected: !!row,
    account: row?.account ?? null,
    connectedAt: row?.created_at ?? null,
    connectedBy: row?.created_by ?? null,
  };
});
