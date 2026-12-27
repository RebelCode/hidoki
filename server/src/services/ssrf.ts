import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

// The one guard for every request the server makes to a URL someone else chose: webhook
// endpoints, legacy outgoing webhooks, OAuth client metadata documents and Twist file downloads.
// A URL must be https (or http where the operator allows it), carry no credentials, and resolve
// only to public addresses. The connection is then pinned to the address that was checked, so a
// second DNS answer (rebinding) can't steer it inward, and redirects are never followed.

export class SsrfError extends Error {}

export type Addr = { address: string; family: number };
export type Lookup = (hostname: string) => Promise<Addr[]>;

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

const v4ToInt = (parts: number[]) => ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;

function blockedV4(parts: number[]): boolean {
  const n = v4ToInt(parts);
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (v4ToInt(base.split('.').map(Number)) & mask) >>> 0;
  });
}

function parseV6(ip: string): number[] | null {
  let s = ip.split('%')[0]!;
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':');
    const v4 = s.slice(idx + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !(n >= 0 && n <= 255))) return null;
    s = `${s.slice(0, idx + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

const embeddedV4 = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255];

// Anything that isn't a public unicast address, including v4 hidden inside v6 forms.
export function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return blockedV4(ip.split('.').map(Number));
  if (family !== 6) return true;
  const g = parseV6(ip);
  if (!g) return true;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return blockedV4(embeddedV4(g[6]!, g[7]!));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return blockedV4(embeddedV4(g[6]!, g[7]!));
  if (g[0] === 0x2002) return blockedV4(embeddedV4(g[1]!, g[2]!));
  if (g[0]! < 0x2000 || g[0]! > 0x3fff) return true;
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true;
  if (g[0] === 0x3fff && (g[1]! & 0xf000) === 0) return true;
  return false;
}

export const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');

export type UrlRules = { allowHttp: boolean; allowPrivate?: boolean };

// The synchronous half: scheme, no userinfo, no literal private host. resolvePinned does the rest.
export function checkOutboundUrl(raw: string, opts: UrlRules): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError('Not a valid URL');
  }
  if (url.protocol !== 'https:' && !(opts.allowHttp && url.protocol === 'http:')) throw new SsrfError('Webhook URLs must use https');
  if (url.username || url.password) throw new SsrfError('Webhook URLs cannot contain credentials');
  const host = hostOf(url);
  if (!opts.allowPrivate && net.isIP(host) && isBlockedIp(host)) throw new SsrfError('Webhook URL points at a private or reserved address');
  return url;
}

export const systemLookup: Lookup = async (hostname) =>
  (await dns.promises.lookup(hostname, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family }));

// Resolves once and refuses the host if any answer is private, so one public record among private
// ones can't slip through. The caller connects to the address returned, never re-resolving.
export async function resolvePinned(url: URL, lookup: Lookup = systemLookup, allowPrivate = false): Promise<Addr> {
  const host = hostOf(url);
  const family = net.isIP(host);
  const addrs = family ? [{ address: host, family }] : await lookup(host);
  if (addrs.length === 0) throw new SsrfError('Host did not resolve');
  if (!allowPrivate && addrs.some((a) => isBlockedIp(a.address))) throw new SsrfError('Host resolves to a private or reserved address');
  return addrs[0]!;
}

// The lookup option for http(s).request that answers with the pinned address only. It answers on a
// later turn of the event loop, as DNS does: the socket connects as soon as it has an address, and a
// connect that fails at once would otherwise report it before the request listens for errors. A
// request given up in between never connects, because net drops an answer it no longer waits for.
export const pinnedLookup = (pin: Addr) =>
  ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) =>
    void setImmediate(() => (options?.all ? cb(null, [pin]) : cb(null, pin.address, pin.family)))) as never;

export type PinnedResponse = { status: number; headers: Record<string, string | undefined> };

// One POST to the pinned address. The body of the reply is discarded and a 3xx is returned as is,
// never followed.
export function postPinned(url: URL, pin: Addr, body: string, headers: Record<string, string>, timeoutMs: number): Promise<PinnedResponse> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: hostOf(url),
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        signal: AbortSignal.timeout(timeoutMs),
        lookup: pinnedLookup(pin),
      },
      (res) => {
        res.resume();
        const retryAfter = res.headers['retry-after'];
        resolve({ status: res.statusCode ?? 0, headers: { 'retry-after': Array.isArray(retryAfter) ? retryAfter[0] : retryAfter } });
      },
    );
    req.on('error', reject);
    // A 101 nobody asked for closes the request with neither a response nor an error.
    req.on('close', () => reject(new Error('The connection closed without an answer')));
    req.end(body);
  });
}
