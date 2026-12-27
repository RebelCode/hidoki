import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, readdirSync, rmSync, statSync, type WriteStream } from 'node:fs';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import type { Context } from 'hono';
import { badRequest, HttpError } from './errors.ts';

export type UploadedFile = { tempPath: string; name: string; type: string; size: number; sha256: string; head: Buffer };
export type Upload = { fields: Record<string, string>; file: UploadedFile | null; discard(): Promise<void> };
export type UploadBudget = { check(bytes: number): boolean; release(): void };

const HEAD_BYTES = 1024 * 1024;
const MAX_PART_HEADERS = 16 * 1024;
const MAX_FIELD_BYTES = 64 * 1024;
const MAX_PADDING = 1024;
const HEARTBEAT_MS = 5 * 60_000;
const STALE_MS = 30 * 60_000;
const OWNER = '.owner';
const CRLF2 = Buffer.from('\r\n\r\n');

const invalid = () => badRequest('Expected a multipart/form-data body', 'invalid_body');
export const MULTIPART_OVERHEAD = 64 * 1024;

const tooLarge = () => new HttpError(413, 'too_large', 'Upload is too large');
const quotaFull = () => new HttpError(413, 'quota_exceeded', 'This workspace has used all of its file storage');

const STAGING = randomBytes(12).toString('hex');
const beating = new Set<string>();

export const uploadTempDir = (dataDir: string) => path.join(dataDir, 'tmp', STAGING);

async function stagingDir(dataDir: string): Promise<string> {
  const dir = uploadTempDir(dataDir);
  await mkdir(dir, { recursive: true });
  const owner = path.join(dir, OWNER);
  if (!beating.has(dir)) {
    beating.add(dir);
    setInterval(() => {
      const t = new Date();
      utimes(owner, t, t).catch(() => writeFile(owner, '').catch(() => {}));
    }, HEARTBEAT_MS).unref();
  }
  await writeFile(owner, '');
  return dir;
}

export function reapUploadTemp(dataDir: string): void {
  const root = path.join(dataDir, 'tmp');
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const t = Date.now();
  for (const name of names) {
    if (name === STAGING) continue;
    const abs = path.join(root, name);
    const info = statSync(abs, { throwIfNoEntry: false });
    if (!info) continue;
    const beat = info.isDirectory() ? (statSync(path.join(abs, OWNER), { throwIfNoEntry: false }) ?? info).mtimeMs : info.mtimeMs;
    if (t - beat > (info.isDirectory() ? STALE_MS : 3600_000)) rmSync(abs, { recursive: true, force: true });
  }
}

function param(header: string, name: string): string | null {
  const m = new RegExp(`(?:^|;)\\s*${name}=(?:"([^"]*)"|([^;\\s]*))`, 'i').exec(header);
  return m ? (m[1] ?? m[2]!) : null;
}

export const multipartBoundary = (contentType: string | undefined): string | null =>
  (contentType && /^multipart\/form-data\b/i.test(contentType) ? param(contentType, 'boundary') : null);

type Part = { name: string; filename: string | null; type: string };

export async function readUpload(
  c: Context,
  opts: { maxBytes: number; dataDir: string; fileField?: string; budget?: (fields: Record<string, string>) => UploadBudget | null },
): Promise<Upload> {
  const fileField = opts.fileField ?? 'file';
  const boundary = multipartBoundary(c.req.header('content-type'));
  if (!boundary) throw invalid();
  if (Number(c.req.header('content-length') ?? 0) > opts.maxBytes) throw tooLarge();
  const body = c.req.raw.body;
  if (!body) throw invalid();

  const delim = Buffer.from('\r\n--' + boundary);
  const fields: Record<string, string> = {};
  let fieldBytes = 0;
  let fieldChunks: Buffer[] = [];
  let file: UploadedFile | null = null;
  let out: { stream: WriteStream; hash: ReturnType<typeof createHash>; head: Buffer[]; headSize: number; size: number } | null = null;
  let budget: UploadBudget | null = null;
  let part: Part | null = null;
  let state = 'preamble' as 'preamble' | 'delimiter' | 'headers' | 'body' | 'done';
  let buf = Buffer.from('\r\n');
  let total = 0;
  let padding = 0;
  const tempPaths: string[] = [];

  const discard = async () => {
    budget?.release();
    if (out) {
      out.stream.destroy();
      await finished(out.stream).catch(() => {});
    }
    await Promise.all(tempPaths.map((p) => rm(p, { force: true })));
  };

  const startPart = async (headerText: string) => {
    const headers: Record<string, string> = {};
    for (const line of headerText.split('\r\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const disposition = headers['content-disposition'] ?? '';
    const name = param(disposition, 'name');
    if (!name) throw invalid();
    part = { name, filename: param(disposition, 'filename'), type: headers['content-type'] ?? '' };
    fieldChunks = [];
    if (part.filename !== null && part.name === fileField && !file && !out) {
      const dir = await stagingDir(opts.dataDir);
      const tempPath = path.join(dir, randomBytes(12).toString('hex'));
      tempPaths.push(tempPath);
      const stream = createWriteStream(tempPath, { flags: 'wx' });
      stream.on('error', () => {});
      out = { stream, hash: createHash('sha256'), head: [], headSize: 0, size: 0 };
      budget = opts.budget?.(fields) ?? null;
    }
  };

  const emit = async (chunk: Buffer) => {
    if (!chunk.length || !part) return;
    if (out && part.name === fileField && part.filename !== null && !file) {
      out.size += chunk.length;
      if (budget && !budget.check(out.size)) throw quotaFull();
      out.hash.update(chunk);
      if (out.headSize < HEAD_BYTES) {
        const take = chunk.subarray(0, HEAD_BYTES - out.headSize);
        out.head.push(Buffer.from(take));
        out.headSize += take.length;
      }
      if (!out.stream.write(chunk)) await once(out.stream, 'drain');
      return;
    }
    if (part.filename !== null) return;
    fieldBytes += chunk.length;
    if (fieldBytes > MAX_FIELD_BYTES) throw tooLarge();
    fieldChunks.push(Buffer.from(chunk));
  };

  const endPart = async () => {
    if (!part) return;
    if (out && part.name === fileField && part.filename !== null && !file) {
      out.stream.end();
      await finished(out.stream);
      const size = out.stream.bytesWritten;
      file = { tempPath: tempPaths.at(-1)!, name: part.filename, type: part.type, size, sha256: out.hash.digest('hex'), head: Buffer.concat(out.head) };
      out = null;
    } else if (part.filename === null) {
      fields[part.name] = Buffer.concat(fieldChunks).toString('utf8');
    }
    part = null;
  };

  const consume = async () => {
    for (;;) {
      if (state === 'preamble') {
        const i = buf.indexOf(delim);
        if (i < 0) {
          buf = buf.subarray(Math.max(0, buf.length - delim.length + 1));
          return;
        }
        buf = buf.subarray(i + delim.length);
        state = 'delimiter';
      } else if (state === 'delimiter') {
        if (buf.length < 2) return;
        if (!padding && buf[0] === 0x2d && buf[1] === 0x2d) {
          state = 'done';
          return;
        }
        let i = 0;
        while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09)) i++;
        padding += i;
        if (padding > MAX_PADDING) throw invalid();
        buf = buf.subarray(i);
        if (buf.length < 2) return;
        if (buf[0] !== 0x0d || buf[1] !== 0x0a) throw invalid();
        buf = buf.subarray(2);
        padding = 0;
        state = 'headers';
      } else if (state === 'headers') {
        const i = buf.indexOf(CRLF2);
        if (i < 0) {
          if (buf.length > MAX_PART_HEADERS) throw invalid();
          return;
        }
        await startPart(buf.subarray(0, i).toString('utf8'));
        buf = buf.subarray(i + 4);
        state = 'body';
      } else if (state === 'body') {
        const i = buf.indexOf(delim);
        if (i < 0) {
          const keep = delim.length - 1;
          if (buf.length > keep) {
            await emit(buf.subarray(0, buf.length - keep));
            buf = buf.subarray(buf.length - keep);
          }
          return;
        }
        await emit(buf.subarray(0, i));
        await endPart();
        buf = buf.subarray(i + delim.length);
        state = 'delimiter';
      } else {
        return;
      }
    }
  };

  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > opts.maxBytes) throw tooLarge();
      if (state === 'done') continue;
      buf = buf.length ? Buffer.concat([buf, value]) : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      await consume();
    }
    if (state !== 'done') throw invalid();
  } catch (err) {
    await reader.cancel().catch(() => {});
    await discard();
    throw err;
  }
  return { fields, file, discard };
}
