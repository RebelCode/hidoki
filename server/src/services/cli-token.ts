import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { noteAudit, installAudit } from '../api/audit.ts';
import { Boundary, syntheticOperation } from '../api/boundary.ts';
import { SCOPES } from '../auth/credentials.ts';
import { loadConfig } from '../config.ts';
import { one, type DB } from '../db/db.ts';
import { issuePersonalToken, patGrant } from '../routes/credentials.ts';
import { useSecretKeys } from './stored-secrets.ts';
import { findUserByEmail } from './users.ts';

export function createToken(db: DB, args: string[]): { id: number; token: string; name: string; scopes: string[]; expiresAt: number | null } {
  const { values } = parseArgs({ args, options: { email: { type: 'string' }, name: { type: 'string' }, scopes: { type: 'string' }, days: { type: 'string' } } });
  if (!values.email || !values.name || !values.scopes) throw new Error('--email, --name and --scopes are required');
  const user = findUserByEmail(db, values.email);
  if (!user || user.removed || user.pending) throw new Error(`No active user with email ${values.email}`);
  const parsed = patGrant.safeParse({
    name: values.name,
    scopes: values.scopes.split(',').map((s) => s.trim()).filter(Boolean),
    expiresInDays: values.days === undefined ? undefined : Number(values.days),
  });
  if (!parsed.success) {
    const bad = parsed.error.issues[0]!;
    throw new Error(bad.path[0] === 'scopes' ? `Invalid scopes (one or more of ${SCOPES.join(', ')})` : `${bad.path.join('.')}: ${bad.message}`);
  }
  const boundary = new Boundary(db);
  installAudit({ db, boundary });
  const requestId = randomUUID();
  const { id, token } = boundary.mutate(
    { operation: syntheticOperation('createCredential'), credential: null, user, target: { type: 'credential', workspaceId: null }, delegation: null, requestId },
    () => {
      const issued = issuePersonalToken(db, user.id, parsed.data);
      noteAudit(requestId, { targetType: 'credential', targetId: issued.id, detail: { via: 'cli' } });
      return issued;
    });
  const row = one<{ expires_at: number | null }>(db, 'SELECT expires_at FROM credentials WHERE id = ?', id)!;
  return { id, token, name: parsed.data.name, scopes: [...new Set(parsed.data.scopes)], expiresAt: row.expires_at };
}

export const createTokenCommand = {
  usage: 'create-token --email <email> --name <name> --scopes <scope,scope> [--days <n>]  (prints only the token on stdout; details go to stderr)',
  run(db: DB, args: string[]) {
    useSecretKeys(db, loadConfig());
    const made = createToken(db, args);
    console.error(`credential ${made.id} "${made.name}" scopes: ${made.scopes.join(' ')}; ${made.expiresAt === null ? 'no expiry' : `expires ${new Date(made.expiresAt * 1000).toISOString()}`}`);
    process.stdout.write(`${made.token}\n`);
  },
};
