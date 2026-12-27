import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { BRAND } from '../brand.ts';
import { getSetting, one, run, setSetting, type DB } from '../db/db.ts';

const KEY = 'setup_code_hash';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const MIN_SETUP_CODE_LENGTH = 12;

const normalize = (code: string) => code.replace(/[\s-]/g, '').toUpperCase();
const digest = (code: string) => createHash('sha256').update(normalize(code)).digest();

function generate(): string {
  const chars = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8)}`;
}

export function needsSetup(db: DB): boolean {
  return !one(db, 'SELECT 1 FROM users LIMIT 1');
}

export function prepareSetupCode(db: DB, fromEnv: string | null): { code: string | null; source: 'env' | 'generated' | 'none' } {
  if (!needsSetup(db)) {
    clearSetupCode(db);
    return { code: null, source: 'none' };
  }
  if (fromEnv) {
    if (normalize(fromEnv).length < MIN_SETUP_CODE_LENGTH) {
      throw new Error(`HIDOKI_SETUP_CODE must be at least ${MIN_SETUP_CODE_LENGTH} characters`);
    }
    setSetting(db, KEY, digest(fromEnv).toString('hex'));
    return { code: null, source: 'env' };
  }
  const code = generate();
  setSetting(db, KEY, digest(code).toString('hex'));
  return { code, source: 'generated' };
}

export function setupCodeMatches(db: DB, input: string): boolean {
  const stored = getSetting(db, KEY);
  if (!stored) return false;
  const expected = Buffer.from(stored, 'hex');
  const actual = digest(input);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function clearSetupCode(db: DB): void {
  run(db, 'DELETE FROM settings WHERE key = ?', KEY);
}

export function setupCodeNotice(publicUrl: string, code: string): string {
  return [
    '',
    `No ${BRAND.name} accounts exist yet. To create the first admin account, open`,
    `  ${publicUrl}/setup`,
    'and enter this one-time setup code:',
    '',
    `  ${code}`,
    '',
    'Anyone with this code can take over the instance until setup is done, so keep it private.',
    'It stops working once setup completes. Restarting before then prints a new code.',
    '',
  ].join('\n');
}
