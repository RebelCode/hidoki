import { SECRET_KEY_RULE, strongSecretKey, type Config } from '../config.ts';
import { all, getSetting, run, setSetting, type DB } from '../db/db.ts';
import { needsReseal, open, seal, type Keys } from '../sync/twist/secrets.ts';

type KeyConfig = Pick<Config, 'secretKey' | 'secretKeyPrevious'>;

const SEALED = 'v2:';
const registry = new WeakMap<DB, Keys>();

export const webhookSecretAad = (id: number) => `outgoing_webhooks:secret:${id}`;
export const VAPID_AAD = 'settings:value:vapid_private_key';
export const AUDIT_KEY_SETTING = 'audit_hmac_key';
export const AUDIT_KEY_AAD = `settings:value:${AUDIT_KEY_SETTING}`;
export const TWIST_SYNC_SEALED = ['hook_secret', 'hooks_url', 'hooks_cleanup'] as const;
export const twistSyncAad = (column: string, workspaceId: number) => `twist_sync:${column}:${workspaceId}`;
export const twistTokenAad = (workspaceId: number) => `twist_sync:sync_token:${workspaceId}`;
export const twistClientSecretAad = (workspaceId: number) => `twist_sync:client_secret:${workspaceId}`;
export const twistUserTokenAad = (kind: 'access' | 'refresh', workspaceId: number, userId: number) =>
  `twist_user_tokens:${kind}_token:${workspaceId}:${userId}`;

export type Stored = { aad: string; value: string | null; save: (v: string) => void };

// Other modules' sealed columns join the startup check and HIDOKI_SECRET_KEY rotation through this.
const sources: ((db: DB) => Stored[])[] = [];
export function addStoredSecretSource(fn: (db: DB) => Stored[]): void {
  sources.push(fn);
}

function storedSecrets(db: DB): Stored[] {
  const out: Stored[] = [];
  for (const source of sources) out.push(...source(db));
  for (const w of all<{ id: number; secret: string }>(db, 'SELECT id, secret FROM outgoing_webhooks')) {
    out.push({ aad: webhookSecretAad(w.id), value: w.secret, save: (v) => run(db, 'UPDATE outgoing_webhooks SET secret = ? WHERE id = ?', v, w.id) });
  }
  out.push({ aad: VAPID_AAD, value: getSetting(db, 'vapid_private_key'), save: (v) => setSetting(db, 'vapid_private_key', v) });
  out.push({ aad: AUDIT_KEY_AAD, value: getSetting(db, AUDIT_KEY_SETTING), save: (v) => setSetting(db, AUDIT_KEY_SETTING, v) });
  const twistCols = [...TWIST_SYNC_SEALED, 'sync_token_enc', 'hooks_token_enc', 'client_secret_enc'] as const;
  for (const s of all<Record<string, string | number | null>>(db, `SELECT workspace_id, ${twistCols.join(', ')} FROM twist_sync`)) {
    const ws = Number(s.workspace_id);
    for (const col of twistCols) {
      const aad = col === 'client_secret_enc' ? twistClientSecretAad(ws) : col.endsWith('_token_enc') ? twistTokenAad(ws) : twistSyncAad(col, ws);
      out.push({ aad, value: (s[col] as string | null) ?? null, save: (v) => run(db, `UPDATE twist_sync SET ${col} = ? WHERE workspace_id = ?`, v, ws) });
    }
  }
  for (const t of all<{ workspace_id: number; user_id: number; access_token_enc: string; refresh_token_enc: string | null }>(db,
    'SELECT workspace_id, user_id, access_token_enc, refresh_token_enc FROM twist_user_tokens')) {
    for (const kind of ['access', 'refresh'] as const) {
      out.push({
        aad: twistUserTokenAad(kind, t.workspace_id, t.user_id),
        value: t[`${kind}_token_enc`],
        save: (v) => run(db, `UPDATE twist_user_tokens SET ${kind}_token_enc = ? WHERE workspace_id = ? AND user_id = ?`, v, t.workspace_id, t.user_id),
      });
    }
  }
  return out;
}

const isSealed = (v: string | null): v is string => !!v && (v.startsWith('v1:') || v.startsWith(SEALED));

type CleanupEntry = { url: string; token: string | null };

function cleanupLists(db: DB, config: KeyConfig) {
  const out: { ws: number; list: CleanupEntry[] }[] = [];
  for (const r of all<{ workspace_id: number; c: string | null }>(db, 'SELECT workspace_id, hooks_cleanup AS c FROM twist_sync WHERE hooks_cleanup IS NOT NULL')) {
    const raw = isSealed(r.c) ? open(config, r.c, twistSyncAad('hooks_cleanup', r.workspace_id)) : r.c;
    if (!raw?.startsWith('[')) continue;
    try {
      out.push({ ws: r.workspace_id, list: JSON.parse(raw) as CleanupEntry[] });
    } catch {}
  }
  return out;
}

export function checkStoredSecrets(db: DB, config: KeyConfig): void {
  const nested = cleanupLists(db, config).flatMap(({ ws, list }) => list.filter((e) => isSealed(e.token) && open(config, e.token, twistTokenAad(ws)) === null));
  const unreadable = storedSecrets(db).filter((s) => isSealed(s.value) && open(config, s.value, s.aad) === null).length + nested.length;
  if (!unreadable) return;
  throw new Error(config.secretKey
    ? `${unreadable} stored secret(s) can't be decrypted with HIDOKI_SECRET_KEY. Start with the key they were sealed with, or put that key in HIDOKI_SECRET_KEY_PREVIOUS while rotating.`
    : `${unreadable} stored secret(s) are encrypted, but HIDOKI_SECRET_KEY is not set. Start with the key they were sealed with.`);
}

export const plaintextSecrets = (db: DB): number => storedSecrets(db).filter((s) => s.value !== null && !isSealed(s.value)).length;

export function acceptsSecretKey(db: DB, config: KeyConfig): 'strong' | 'legacy' | 'none' {
  if (!config.secretKey) return 'none';
  if (strongSecretKey(config.secretKey)) return 'strong';
  const sealed = storedSecrets(db).filter((s) => isSealed(s.value));
  if (sealed.length && sealed.every((s) => open({ secretKey: config.secretKey }, s.value, s.aad) !== null)) return 'legacy';
  throw new Error(`${SECRET_KEY_RULE}. A weaker key is only accepted while it is the key that already encrypts the stored secrets.`);
}

export function sealStored(config: KeyConfig, aad: string, plain: string): string {
  return config.secretKey ? seal(config, plain, aad) : plain;
}

export function openStored(config: KeyConfig, aad: string, stored: string | null): string | null {
  if (stored === null) return null;
  return stored.startsWith(SEALED) ? open(config, stored, aad) : stored;
}

export function useSecretKeys(db: DB, config: KeyConfig): void {
  registry.set(db, { secretKey: config.secretKey, secretKeyPrevious: config.secretKeyPrevious });
}

export const secretKeysFor = (db: DB): KeyConfig => {
  const keys = registry.get(db);
  return { secretKey: keys?.secretKey ?? null, secretKeyPrevious: keys?.secretKeyPrevious ?? null };
};

export function sealStoredSecrets(db: DB, config: KeyConfig): number {
  if (!config.secretKey) return 0;
  let changed = 0;
  for (const s of storedSecrets(db)) {
    if (s.value === null) continue;
    if (s.value.startsWith(SEALED) && !needsReseal(config, s.value, s.aad)) continue;
    const plain = isSealed(s.value) ? open(config, s.value, s.aad) : s.value;
    if (plain === null) continue;
    s.save(seal(config, plain, s.aad));
    changed++;
  }
  for (const { ws, list } of cleanupLists(db, config)) {
    const aad = twistTokenAad(ws);
    let moved = 0;
    for (const e of list) {
      if (!isSealed(e.token) || (e.token.startsWith(SEALED) && !needsReseal(config, e.token, aad))) continue;
      const plain = open(config, e.token, aad);
      if (plain === null) continue;
      e.token = seal(config, plain, aad);
      moved++;
    }
    if (!moved) continue;
    run(db, 'UPDATE twist_sync SET hooks_cleanup = ? WHERE workspace_id = ?', seal(config, JSON.stringify(list), twistSyncAad('hooks_cleanup', ws)), ws);
    changed += moved;
  }
  return changed;
}
