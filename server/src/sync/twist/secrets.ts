import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export type Keys = { secretKey: string | null; secretKeyPrevious?: string | null };

export class MissingSecretKey extends Error {}

const derive = (secret: string) => Buffer.from(hkdfSync('sha256', secret, 'twist-sync', 'token-encryption', 32));

export function seal(keys: Keys, plain: string, aad?: string): string {
  if (!keys.secretKey) throw new MissingSecretKey('HIDOKI_SECRET_KEY is not set');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(keys.secretKey), iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return (aad === undefined ? 'v1:' : 'v2:') + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function openWith(secret: string, raw: Buffer, aad: string | undefined): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', derive(secret), raw.subarray(0, 12));
    if (aad !== undefined) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function parse(sealed: string | null, aad: string | undefined): { raw: Buffer; aad: string | undefined } | null {
  if (sealed?.startsWith('v1:')) return { raw: Buffer.from(sealed.slice(3), 'base64url'), aad: undefined };
  if (sealed?.startsWith('v2:') && aad !== undefined) return { raw: Buffer.from(sealed.slice(3), 'base64url'), aad };
  return null;
}

export function open(keys: Keys, sealed: string | null, aad?: string): string | null {
  const p = parse(sealed, aad);
  if (!p) return null;
  for (const secret of [keys.secretKey, keys.secretKeyPrevious]) {
    if (!secret) continue;
    const plain = openWith(secret, p.raw, p.aad);
    if (plain !== null) return plain;
  }
  return null;
}

export function needsReseal(keys: Keys, sealed: string | null, aad?: string): boolean {
  const p = parse(sealed, aad);
  if (!p || !keys.secretKey) return false;
  return openWith(keys.secretKey, p.raw, p.aad) === null && open(keys, sealed, aad) !== null;
}
