// Webhook endpoints sign deliveries the Standard Webhooks way: webhook-id, webhook-timestamp and
// webhook-signature ("v1,<base64>", space-separated while a rotated secret overlaps), an HMAC-SHA256
// over "id.timestamp.body" keyed with the decoded secret. The older outgoing webhooks send
// X-Hidoki-Signature: sha256=<hex> over the body alone, with no timestamp, so a captured delivery
// replays forever; verifyWebhook accepts it only when asked with { legacy: true }. Verify against
// the raw bytes before parsing.

import { LEGACY_SIGNATURE_HEADER } from './legacy.ts';

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const base64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));

async function hmac(key: Uint8Array, data: string | Uint8Array): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key as never, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, (typeof data === 'string' ? enc.encode(data) : data) as never);
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const secretBytes = (secret: string) => Uint8Array.from(atob(secret.startsWith('whsec_') ? secret.slice(6) : secret), (c) => c.charCodeAt(0));

export async function signStandardWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  return 'v1,' + base64(await hmac(secretBytes(secret), `${id}.${timestamp}.${body}`));
}

export async function signWebhookBody(secret: string, body: string | Uint8Array): Promise<string> {
  return 'sha256=' + hex(await hmac(enc.encode(secret), body));
}

export async function verifyWebhook(
  headers: Headers | Record<string, string | undefined>,
  body: string | Uint8Array,
  secret: string,
  opts: { toleranceSec?: number; now?: number; legacy?: boolean } = {},
): Promise<boolean> {
  const read = (name: string) => (headers instanceof Headers ? headers.get(name) : Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1]) ?? null;
  const signature = read('webhook-signature');
  if (signature) {
    const id = read('webhook-id');
    const ts = Number(read('webhook-timestamp'));
    if (!id || !Number.isFinite(ts)) return false;
    const now = opts.now ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - ts) > (opts.toleranceSec ?? 300)) return false;
    const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
    const expected = await signStandardWebhook(secret, id, ts, text);
    return signature.split(' ').some((s) => same(s, expected));
  }
  if (!opts.legacy) return false;
  const given = read('x-hidoki-signature') ?? read(LEGACY_SIGNATURE_HEADER);
  return given ? same(given, await signWebhookBody(secret, body)) : false;
}
