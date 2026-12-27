import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import type { Env } from './http.ts';

// /llms.txt and the Markdown and JSON pages under /llms/, for agents that read docs. They're the
// files in the repository's docs/api directory, so the served copy can't differ from the source.
// Not under /docs: the marketing site owns that path.

const TYPES: Record<string, string> = { '.md': 'text/markdown; charset=utf-8', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };
const docsRoot = path.resolve(import.meta.dirname, '../../docs');

export function mountDocs(app: Hono<Env>, root = docsRoot): void {
  const send = (abs: string) => {
    const type = TYPES[path.extname(abs)];
    if (!type || !existsSync(abs) || !statSync(abs).isFile()) return null;
    return new Response(readFileSync(abs), { headers: { 'content-type': type, 'cache-control': 'public, max-age=300' } });
  };
  app.get('/llms.txt', (c) => send(path.join(root, 'llms.txt')) ?? c.notFound());
  app.get('/llms/*', (c) => {
    let rel: string;
    try {
      rel = decodeURIComponent(new URL(c.req.url).pathname.slice('/llms/'.length));
    } catch {
      return c.notFound();
    }
    const abs = path.resolve(root, 'api', rel);
    if (!abs.startsWith(path.join(root, 'api') + path.sep)) return c.notFound();
    return send(abs) ?? c.notFound();
  });
}
