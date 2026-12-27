import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../errors.ts';

export const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };
type Params = { N: number; r: number; p: number };
const KEYLEN = 64;
const MAXMEM = 256 * 1024 * 1024;

type Waiter = { start: () => void };
export const hashQueue = { parallel: 2, maxWaiting: 32, running: 0, admitted: 0, waiting: [] as Waiter[] };
export const scryptWork = new Map<string, number>();

const busy = () => new HttpError(503, 'busy', 'The server is busy, try again in a moment');

function acquire(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  hashQueue.admitted++;
  if (hashQueue.running < hashQueue.parallel) {
    hashQueue.running++;
    return Promise.resolve();
  }
  if (hashQueue.waiting.length >= hashQueue.maxWaiting) return Promise.reject(busy());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const i = hashQueue.waiting.indexOf(waiter);
      if (i >= 0) hashQueue.waiting.splice(i, 1);
      reject(signal!.reason);
    };
    const waiter: Waiter = {
      start: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    hashQueue.waiting.push(waiter);
  });
}

function release() {
  const next = hashQueue.waiting.shift();
  if (next) next.start();
  else hashQueue.running--;
}

async function withSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  await acquire(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

function scryptRaw(password: string, salt: Buffer, { N, r, p }: Params): Promise<Buffer> {
  const k = `${N}:${r}:${p}`;
  scryptWork.set(k, (scryptWork.get(k) ?? 0) + 1);
  return new Promise((resolve, reject) =>
    scrypt(password, salt, KEYLEN, { N, r, p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string, signal?: AbortSignal): Promise<string> {
  const salt = randomBytes(16);
  const { N, r, p } = SCRYPT;
  const key = await withSlot(signal, () => scryptRaw(password, salt, { N, r, p }));
  return ['scrypt', N, r, p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export function hashParams(stored: string | null): Params | null {
  const [algo, n, r, p, salt, hash] = (stored ?? '').split('$');
  if (algo !== 'scrypt' || !salt || !hash) return null;
  return { N: Number(n), r: Number(r), p: Number(p) };
}

export const currentHashPrefix = () => `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$`;

const sameParams = (a: Params, b: Params) => a.N === b.N && a.r === b.r && a.p === b.p;

export async function verifyPassword(
  password: string,
  stored: string | null,
  opts: { signal?: AbortSignal; pad?: () => Params[] } = {},
): Promise<boolean> {
  const params = hashParams(stored);
  const schedule: Params[] = [];
  for (const p of [params ?? SCRYPT, SCRYPT, ...(opts.pad?.() ?? [])]) {
    if (!schedule.some((s) => sameParams(s, p))) schedule.push({ N: p.N, r: p.r, p: p.p });
  }
  schedule.sort((a, b) => a.N - b.N || a.r - b.r || a.p - b.p);
  const [, , , , salt, hash] = (stored ?? '').split('$');
  return withSlot(opts.signal, async () => {
    for (const p of schedule) {
      if (params && sameParams(p, params)) {
        const expected = Buffer.from(hash!, 'base64url');
        const key = await scryptRaw(password, Buffer.from(salt!, 'base64url'), p);
        if (key.length === expected.length && timingSafeEqual(key, expected)) return true;
      } else {
        await scryptRaw(password, randomBytes(16), p);
      }
    }
    return false;
  });
}

export function needsRehash(stored: string): boolean {
  const [, n, r, p] = stored.split('$');
  return Number(n) < SCRYPT.N || Number(r) !== SCRYPT.r || Number(p) !== SCRYPT.p;
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
