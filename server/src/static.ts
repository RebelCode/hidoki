import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Hono } from 'hono';
import { errorBody } from './errors.ts';
import type { Env } from './http.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

// The web build writes .br and .gz copies of its text files next to them (see vite.config.ts).
const CODINGS = [['br', '.br'], ['gzip', '.gz']] as const;

function accepts(header: string, coding: string): boolean {
  return header.split(',').some((part) => {
    const [name, ...params] = part.toLowerCase().split(';').map((s) => s.trim());
    return name === coding && !params.some((p) => /^q=0(\.0*)?$/.test(p));
  });
}

function fileResponse(abs: string, cache: string, acceptEncoding = ''): Response {
  const headers: Record<string, string> = {
    'content-type': TYPES[path.extname(abs).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': cache,
  };
  let file = abs;
  for (const [coding, ext] of CODINGS) {
    if (!existsSync(abs + ext)) continue;
    headers.vary = 'Accept-Encoding';
    if (file === abs && accepts(acceptEncoding, coding)) {
      file = abs + ext;
      headers['content-encoding'] = coding;
    }
  }
  headers['content-length'] = String(statSync(file).size);
  return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, { headers });
}

export function serveWeb(app: Hono<Env>, distDir: string): void {
  const root = path.resolve(distDir);
  const index = path.join(root, 'index.html');
  if (!existsSync(index)) return;
  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.json(errorBody('bad_request', 'Malformed path'), 400);
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) return next();
    const abs = path.resolve(root, '.' + pathname);
    if (abs.startsWith(root + path.sep)) {
      const st = existsSync(abs) ? statSync(abs) : null;
      if (st?.isFile()) {
        const immutable = abs.startsWith(path.join(root, 'assets') + path.sep);
        return fileResponse(abs, immutable ? 'public, max-age=31536000, immutable' : 'no-cache', c.req.header('accept-encoding'));
      }
    }
    if (path.extname(pathname)) return next();
    return fileResponse(index, 'no-cache', c.req.header('accept-encoding'));
  });
}
