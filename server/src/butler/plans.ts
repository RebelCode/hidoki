import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ensureAuditKey } from '../api/audit.ts';
import { now, run, tx, type DB } from '../db/db.ts';
import { actionSchema, type ButlerAction } from './actions.ts';

// A plan is the exact list of changes a person confirms. The server signs it, bound to the person,
// the workspace and a nonce, for ten minutes, and runs only what it signed, once. The key comes
// from the audit HMAC key, the server's own secret sealed with HIDOKI_SECRET_KEY, so it exists on
// every install and survives a key rotation.

export const PLAN_TTL = 10 * 60;
// A step's description as signed and as accepted back: one limit, applied when signing.
export const DESCRIPTION_MAX = 500;

export type PlanStep = { action: ButlerAction; description: string };
export type SignedPlan = { id: string; token: string; expiresAt: number; steps: PlanStep[] };

// A plan's public id, for the audit log and the client; the nonce itself stays inside the token.
export const planIdOf = (nonce: string) => `plan_${createHash('sha256').update(nonce).digest('base64url').slice(0, 16)}`;

const payloadSchema = z.strictObject({
  v: z.literal(1),
  u: z.number().int(),
  w: z.number().int(),
  n: z.string().min(16).max(64),
  e: z.number().int(),
  s: z.array(z.strictObject({ action: actionSchema, description: z.string().max(DESCRIPTION_MAX) })).min(1),
});

const keys = new WeakMap<DB, Buffer>();
const planKey = (db: DB) => {
  let key = keys.get(db);
  if (!key) keys.set(db, (key = createHmac('sha256', ensureAuditKey(db)).update('butler-plan:v1').digest()));
  return key;
};
const mac = (db: DB, body: string) => createHmac('sha256', planKey(db)).update(body).digest();

const clip = (text: string) => (text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX - 1)}…` : text);

// Descriptions carry titles and names of any length, so they're clipped here to the limit openPlan
// accepts, and the payload is checked against the same schema: the server never signs a plan it
// would refuse. The limit stays on the way back too, so a plan is the same shape both ways.
export function signPlan(db: DB, o: { userId: number; workspaceId: number; steps: PlanStep[] }): SignedPlan {
  const expiresAt = now() + PLAN_TTL;
  const steps = o.steps.map((s) => ({ action: s.action, description: clip(s.description) }));
  const payload = payloadSchema.parse({ v: 1, u: o.userId, w: o.workspaceId, n: randomBytes(18).toString('base64url'), e: expiresAt, s: steps });
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { id: planIdOf(payload.n), token: `${body}.${mac(db, body).toString('base64url')}`, expiresAt, steps };
}

export type Opened =
  | { ok: true; id: string; steps: PlanStep[]; nonce: string; expiresAt: number }
  | { ok: false; reason: 'invalid' | 'expired' | 'spent' };

// Checks the signature, the person, the workspace and the expiry, then spends the nonce, so a plan
// runs at most once even when two confirmations race.
export function openPlan(db: DB, token: string, o: { userId: number; workspaceId: number }): Opened {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return { ok: false, reason: 'invalid' };
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(db, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const p = parsed.data;
  if (p.u !== o.userId || p.w !== o.workspaceId) return { ok: false, reason: 'invalid' };
  const t = now();
  if (p.e <= t) return { ok: false, reason: 'expired' };
  const fresh = tx(db, () => {
    run(db, 'DELETE FROM butler_plan_nonces WHERE expires_at <= ?', t);
    return Number(run(db, 'INSERT OR IGNORE INTO butler_plan_nonces (nonce, user_id, expires_at) VALUES (?, ?, ?)', p.n, p.u, p.e).changes) === 1;
  });
  if (!fresh) return { ok: false, reason: 'spent' };
  return { ok: true, id: planIdOf(p.n), steps: p.s as PlanStep[], nonce: p.n, expiresAt: p.e };
}
