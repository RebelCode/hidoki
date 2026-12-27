import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { open, rm } from 'node:fs/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { BRAND } from '../../brand.ts';
import { isBlockedIp, pinnedLookup } from '../../services/ssrf.ts';

export const TWIST_FILES_HOST = 'files.twist.com';
export const CREDENTIAL_HOSTS = [TWIST_FILES_HOST];

export class DownloadBlockedError extends Error {
  readonly reason: string;

  constructor(reason: string, detail = '') {
    super(`download blocked: ${reason}${detail ? ` (${detail})` : ''}`);
    this.reason = reason;
  }
}

export interface RawResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: AsyncIterable<Uint8Array>;
  destroy: () => void;
}

export type Transport = (req: { url: URL; address: string; headers: Record<string, string>; timeoutMs: number; signal: AbortSignal }) => Promise<RawResponse>;

export interface DownloadOptions {
  cookie?: string;
  // Sent with the cookie's rules: only to a credential host, never after a redirect leaves the first host.
  referer?: string;
  credentialHosts?: string[];
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  deadlineMs?: number;
  resolve?: (host: string) => Promise<string[]>;
  transport?: Transport;
  // Bytes left for a whole import, shared by its downloads; a refused download gives its bytes back.
  budget?: { remaining: number };
}

// The shared outbound guard (services/ssrf.ts), under the name this module has always exported.
export const isBlockedAddress = isBlockedIp;

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((r) => r.address);

const defaultTransport: Transport = ({ url, address, headers, timeoutMs, signal }) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        method: 'GET',
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers,
        timeout: timeoutMs,
        signal,
        lookup: pinnedLookup({ address, family: isIP(address) }),
      },
      (res) => {
        const headersOut: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(res.headers)) headersOut[k] = Array.isArray(v) ? v.join(', ') : v;
        resolve({ status: res.statusCode ?? 0, headers: headersOut, body: res, destroy: () => res.destroy() });
      },
    );
    req.on('timeout', () => req.destroy(new Error('download timeout')));
    req.on('error', reject);
    req.end();
  });

export async function safeDownload(
  startUrl: string,
  opts: DownloadOptions = {},
): Promise<{ data: Buffer; mime: string; finalUrl: string }> {
  const chunks: Buffer[] = [];
  const res = await fetchInto(startUrl, opts, (chunk) => void chunks.push(Buffer.from(chunk)));
  return { data: Buffer.concat(chunks), mime: res.mime, finalUrl: res.finalUrl };
}

// Writes the body to dest as it arrives and hashes it on the way; dest is removed on any failure.
export async function downloadToFile(
  startUrl: string,
  dest: string,
  opts: DownloadOptions = {},
): Promise<{ size: number; sha256: string; mime: string; finalUrl: string }> {
  const handle = await open(dest, 'wx');
  const hash = createHash('sha256');
  try {
    const res = await fetchInto(startUrl, opts, async (chunk) => {
      hash.update(chunk);
      await handle.write(chunk);
    });
    await handle.close();
    return { ...res, sha256: hash.digest('hex') };
  } catch (err) {
    await handle.close().catch(() => {});
    await rm(dest, { force: true });
    throw err;
  }
}

// The same request as a download, with its checks, stopped once the headers arrive: whether the
// server still serves the file, without reading it.
export function fileHeaders(startUrl: string, opts: DownloadOptions = {}): Promise<{ size: number; mime: string; finalUrl: string }> {
  return fetchInto(startUrl, opts, null);
}

async function fetchInto(
  startUrl: string,
  opts: DownloadOptions,
  write: ((chunk: Uint8Array) => void | Promise<void>) | null,
): Promise<{ size: number; mime: string; finalUrl: string }> {
  const maxBytes = opts.maxBytes ?? 250 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 3;
  const credentialHosts = opts.credentialHosts ?? CREDENTIAL_HOSTS;
  const resolveHost = opts.resolve ?? defaultResolve;
  const transport = opts.transport ?? defaultTransport;
  let current = new URL(startUrl);
  const originHost = current.hostname.toLowerCase();
  let credentialsDropped = false;
  const signal = AbortSignal.timeout(opts.deadlineMs ?? 120_000);
  const expired = new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(new DownloadBlockedError('deadline')), { once: true }),
  );
  expired.catch(() => {});
  const within = <T>(p: Promise<T>) => Promise.race([p, expired]);

  for (let hop = 0; ; hop++) {
    if (current.protocol !== 'https:') throw new DownloadBlockedError('non-https', current.protocol);
    if (current.username || current.password) throw new DownloadBlockedError('userinfo-in-url');
    const host = current.hostname.toLowerCase();
    if (host !== originHost) credentialsDropped = true;
    const bare = host.replace(/^\[|\]$/g, '');
    const addresses = isIP(bare) ? [bare] : await within(resolveHost(host));
    if (!addresses.length) throw new DownloadBlockedError('unresolvable', host);
    if (addresses.some(isBlockedAddress)) throw new DownloadBlockedError('private-address', host);

    const headers: Record<string, string> = { Host: current.host, 'User-Agent': `${BRAND.slug}-importer` };
    if (!credentialsDropped && credentialHosts.includes(host)) {
      if (opts.cookie) headers.Cookie = opts.cookie;
      if (opts.referer) headers.Referer = opts.referer;
    }

    const res = await within(transport({ url: current, address: addresses[0], headers, timeoutMs: opts.timeoutMs ?? 60_000, signal }));
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      res.destroy();
      if (hop >= maxRedirects) throw new DownloadBlockedError('too-many-redirects');
      current = new URL(res.headers.location, current);
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      res.destroy();
      throw Object.assign(new DownloadBlockedError('http-status', String(res.status)), { reason: `http${res.status}` });
    }
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.destroy();
      throw new DownloadBlockedError('too-large', String(declared));
    }
    const budget = opts.budget;
    if (budget && Number.isFinite(declared) && declared > budget.remaining) {
      res.destroy();
      throw new DownloadBlockedError('over-budget', String(declared));
    }
    if (!write) {
      res.destroy();
      return { size: Number.isFinite(declared) ? declared : 0, mime: res.headers['content-type'] ?? 'application/octet-stream', finalUrl: current.toString() };
    }
    let size = 0;
    let taken = 0;
    const it = res.body[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await within(it.next());
        if (next.done) break;
        size += next.value.length;
        if (size > maxBytes) throw new DownloadBlockedError('too-large');
        if (budget) {
          budget.remaining -= next.value.length;
          taken += next.value.length;
          if (budget.remaining < 0) throw new DownloadBlockedError('over-budget');
        }
        await within(Promise.resolve(write(next.value)));
      }
    } catch (err) {
      res.destroy();
      if (budget) budget.remaining += taken;
      throw err;
    }
    return {
      size,
      mime: res.headers['content-type'] ?? 'application/octet-stream',
      finalUrl: current.toString(),
    };
  }
}
