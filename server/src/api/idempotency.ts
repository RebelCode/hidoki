import { createHash } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { TOKEN_PREFIX } from '../auth/credentials.ts';
import { now, one, run, type DB } from '../db/db.ts';
import type { Api, Auth, Deps, Env } from '../http.ts';
import type { Target } from './boundary.ts';
import { problem } from './problems.ts';
import { CURRENT_VERSION } from './versions.ts';
import { registeredRoutes, type RouteEntry } from './registry.ts';

// Idempotency-Key on registry POSTs (API-SPEC 3.5). The key row is written by a commit hook, so it
// commits or rolls back with the mutation itself; the response is recorded right after the
// handler returns. While a request runs, its key sits in memory and a duplicate gets 409.

export const IDEMPOTENCY_WINDOW_SEC = 24 * 60 * 60;
export const MAX_KEY_LENGTH = 255;
const PRUNE_EVERY_SEC = 60;
const PRUNE_BATCH = 1000;

const sha256 = (s: string | Uint8Array) => createHash('sha256').update(s).digest('base64url');

// The registry operation a request is routed to, or undefined for routes outside the registry.
export function registryEntry(c: Context, api: Api): RouteEntry | undefined {
  const entries = registeredRoutes(api);
  if (!entries.length) return undefined;
  for (const r of matchedRoutes(c)) {
    if (r.method === 'ALL') continue;
    const rel = r.basePath === '/' ? r.path : r.path.slice(r.basePath.length) || '/';
    const entry = entries.find((e) => e.spec.method === r.method && e.spec.path === rel);
    if (entry) return entry;
  }
  return undefined;
}

// Stored credentials by id; sessions (no credentials row) by a digest of their token hash.
export function credentialKey(auth: Auth): string {
  const cr = auth.credential;
  if (cr.id != null) return `c:${cr.id}`;
  return `${cr.kind === 'session' ? 's' : 't'}:${sha256(cr.tokenHash).slice(0, 32)}`;
}

// draft-ietf-httpapi-idempotency-key-header: an sf-string; a bare token is accepted too.
function parseKey(header: string): string {
  let key = header.trim();
  if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) key = key.slice(1, -1).replace(/\\(["\\])/g, '$1');
  if (!key.length || key.length > MAX_KEY_LENGTH) {
    const message = `Idempotency-Key must be 1 to ${MAX_KEY_LENGTH} characters`;
    throw problem('bad-request', { detail: message, code: 'invalid_idempotency_key', legacy: { status: 400, code: 'invalid_idempotency_key', message } });
  }
  // apr_<id> is the key an approved command runs under; a client can't claim one ahead of it.
  if (/^apr_/i.test(key)) {
    const message = 'Idempotency-Key must not start with apr_, which is reserved for approvals';
    throw problem('bad-request', { detail: message, code: 'invalid_idempotency_key', legacy: { status: 400, code: 'invalid_idempotency_key', message } });
  }
  return key;
}

const canonical = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  }
  return v;
};

// A hash of the operation, its target (the path below the API root, and the query) and the input
// in canonical form, so header order or JSON whitespace doesn't change it.
async function fingerprintOf(c: Context, entry: RouteEntry): Promise<string> {
  const route = matchedRoutes(c).find((r) => r.method === entry.spec.method);
  const base = route && route.basePath !== '/' ? route.basePath : '';
  const path = c.req.path.startsWith(base) ? c.req.path.slice(base.length) : c.req.path;
  const type = c.req.header('content-type') ?? '';
  let input: unknown;
  if (!type || /json/i.test(type)) {
    const text = await c.req.text();
    try {
      input = canonical(text ? JSON.parse(text) : {});
    } catch {
      input = { raw: text };
    }
  } else {
    input = { bytes: sha256(new Uint8Array(await c.req.raw.clone().arrayBuffer())) };
  }
  return sha256(JSON.stringify([entry.spec.operationId, path, canonical(c.req.query()), input]));
}

const SECRET_FIELD = /^(token|secret|client_?secret|access_?token|refresh_?token|password|signing_?secret|payload_?url)$/i;
const SECRET_VALUE = new RegExp(`^(${TOKEN_PREFIX}_[a-z]{3}_|whsec_)`);

// Stored responses never hold secrets: a credential or webhook secret is nulled, and the body says
// it was shown once.
export function redactSecrets(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  let found = false;
  const walk = (v: unknown, field?: string): unknown => {
    if (typeof v === 'string' && ((field && SECRET_FIELD.test(field)) || SECRET_VALUE.test(v))) {
      found = true;
      return null;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  const clean = walk(parsed);
  if (!found) return body;
  return JSON.stringify(clean && typeof clean === 'object' && !Array.isArray(clean) ? { ...clean, secretShownOnce: true } : clean);
}

type Pending = { owner: string; credentialId: number | null; key: string; fingerprint: string; operationId: string };
type State = { inflight: Set<string>; pending: Map<string, Pending>; pruned: number };
type KeyRow = { operation_id: string; fingerprint: string; target: string | null; status: string; response: string | null };
type StoredResponse = { status: number; contentType: string | null; location: string | null; body: string };

const states = new WeakMap<Deps, State>();

function stateFor(deps: Deps): State {
  let state = states.get(deps);
  if (state) return state;
  const s: State = (state = { inflight: new Set(), pending: new Map(), pruned: 0 });
  states.set(deps, s);
  deps.boundary.addCommitHook((ctx) => {
    const p = s.pending.get(ctx.requestId);
    if (!p || p.operationId !== ctx.operation.operationId) return;
    run(deps.db, 'DELETE FROM idempotency_keys WHERE credential = ? AND key = ? AND created_at <= ?', p.owner, p.key, now() - IDEMPOTENCY_WINDOW_SEC);
    run(deps.db,
      `INSERT INTO idempotency_keys (credential, key, credential_id, operation_id, fingerprint, target, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'committed', ?) ON CONFLICT (credential, key) DO NOTHING`,
      p.owner, p.key, p.credentialId, p.operationId, p.fingerprint, JSON.stringify(ctx.target ?? null), now());
  });
  return s;
}

function prune(db: DB, state: State): void {
  const t = now();
  if (t - state.pruned < PRUNE_EVERY_SEC) return;
  state.pruned = t;
  run(db, 'DELETE FROM idempotency_keys WHERE rowid IN (SELECT rowid FROM idempotency_keys WHERE created_at <= ? LIMIT ?)',
    t - IDEMPOTENCY_WINDOW_SEC, PRUNE_BATCH);
}

// The caller is reauthorized against the operation and the stored target first, so one who lost
// access gets today's 403 or 404, never the stored body.
function replay(deps: Deps, entry: RouteEntry, auth: Auth, row: KeyRow): Response {
  const target = row.target ? (JSON.parse(row.target) as Target | null) : null;
  for (const t of target ? [null, target] : [null]) {
    const decision = deps.boundary.authorize(entry.operation, t, auth.credential);
    if (decision.outcome === 'deny') throw decision.problem;
  }
  if (row.status !== 'completed' || !row.response) {
    throw problem('conflict', { code: 'idempotency_unrecorded', detail: "The original request committed, but its response wasn't recorded" });
  }
  const stored = JSON.parse(row.response) as StoredResponse;
  const headers = new Headers({ 'idempotent-replayed': 'true' });
  if (stored.contentType) headers.set('content-type', stored.contentType);
  if (stored.location) headers.set('location', stored.location);
  return new Response(stored.status === 204 ? null : stored.body, { status: stored.status, headers });
}

async function record(db: DB, owner: string, key: string, res: Response): Promise<void> {
  const row = one<{ status: string }>(db, 'SELECT status FROM idempotency_keys WHERE credential = ? AND key = ?', owner, key);
  if (row?.status !== 'committed') return;
  const stored: StoredResponse = {
    status: res.status,
    contentType: res.headers.get('content-type'),
    location: res.headers.get('location'),
    body: redactSecrets(await res.clone().text()),
  };
  run(db, "UPDATE idempotency_keys SET status = 'completed', response = ? WHERE credential = ? AND key = ? AND status = 'committed'",
    JSON.stringify(stored), owner, key);
}

export function idempotency(deps: Deps, api: Api): MiddlewareHandler<Env> {
  const state = stateFor(deps);
  return async (c, next) => {
    const header = c.req.header('idempotency-key');
    const auth = c.get('auth');
    if (c.req.method !== 'POST' || header === undefined || !auth) return next();
    const entry = registryEntry(c, api);
    if (!entry) return next();
    const key = parseKey(header);
    const owner = credentialKey(auth);
    const slot = `${owner}\n${key}`;
    if (state.inflight.has(slot)) {
      throw problem('idempotency-in-progress', { detail: 'A request with this Idempotency-Key is still running; retry shortly', headers: { 'retry-after': '1' } });
    }
    state.inflight.add(slot);
    const requestId = c.get('requestId');
    try {
      // The effective version rides on the fingerprint: a stored body is in its version's shape.
      const version = c.get('apiVersion') ?? CURRENT_VERSION;
      const fingerprint = `${await fingerprintOf(c, entry)}.${version}`;
      prune(deps.db, state);
      const row = one<KeyRow>(deps.db,
        'SELECT operation_id, fingerprint, target, status, response FROM idempotency_keys WHERE credential = ? AND key = ? AND created_at > ?',
        owner, key, now() - IDEMPOTENCY_WINDOW_SEC);
      if (row) {
        // Rows written before versions were recorded carry the hash alone.
        const [hash, storedVersion] = row.fingerprint.split('.');
        if (hash !== fingerprint.split('.')[0]) {
          throw problem('idempotency-key-reused', { detail: 'This Idempotency-Key was already used with a different request' });
        }
        if (storedVersion !== undefined && storedVersion !== version) {
          throw problem('conflict', {
            code: 'idempotency_version_mismatch',
            detail: `This Idempotency-Key was used under API version ${storedVersion}; retry it under that version or use a new key`,
          });
        }
        return replay(deps, entry, auth, row);
      }
      state.pending.set(requestId, { owner, credentialId: auth.credential.id, key, fingerprint, operationId: entry.spec.operationId });
      await next();
      await record(deps.db, owner, key, c.res);
    } finally {
      state.inflight.delete(slot);
      state.pending.delete(requestId);
    }
  };
}
