import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTestApp } from './testing.ts';

// hidoki.app puts a marketing Worker in front of the app; it serves these paths, so nothing in
// the server, the web router or the public assets may live at or under them. The app keeps /.
const EXACT_AND_UNDER = ['/apps', '/docs', '/features', '/moving-from-twist', '/open-source', '/pricing', '/privacy', '/self-hosting', '/terms'];
const UNDER = ['/_astro', '/art', '/shots'];
const CATCH_ALL = new Set(['*', '/*']);

const web = path.resolve(import.meta.dirname, '../../web');

function collides(p: string): boolean {
  const clean = p.length > 1 ? p.replace(/\/+$/, '') : p;
  if (CATCH_ALL.has(clean)) return false;
  const first = clean.split('/')[1] ?? '';
  if (first.startsWith(':') || first.includes('*')) return true;
  return EXACT_AND_UNDER.some((r) => clean === r || clean.startsWith(r + '/')) || UNDER.some((r) => clean.startsWith(r + '/'));
}

function serverRoutes(): { method: string; path: string }[] {
  const t = makeTestApp({ twistCompat: true });
  try {
    return t.app.routes.map((r) => ({ method: r.method, path: r.path }));
  } finally {
    t.cleanup();
  }
}

function webRoutes(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.name.endsWith('.tsx')) for (const m of readFileSync(abs, 'utf8').matchAll(/<Route\s[^>]*path="([^"]+)"/g)) out.push(m[1]!);
    }
  };
  walk(path.join(web, 'src'));
  return out.filter((p) => p.startsWith('/') || p === '*');
}

function publicAssets(): string[] {
  const files = readdirSync(path.join(web, 'public'), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => '/' + path.relative(path.join(web, 'public'), path.join(e.parentPath, e.name)).split(path.sep).join('/'));
  const emitted = [...readFileSync(path.join(web, 'vite.config.ts'), 'utf8').matchAll(/fileName: '([^']+)'/g)].map((m) => '/' + m[1]);
  return [...files, ...emitted];
}

test('control: the reserved-path check catches what it should and nothing else', () => {
  for (const p of ['/pricing', '/pricing/', '/pricing/team', '/privacy', '/privacy/', '/privacy/app', '/terms', '/terms/', '/terms/app', '/docs', '/docs/api/x.md', '/apps', '/self-hosting/docker', '/_astro/x.css', '/art/a.png', '/shots/1.png', '/:slug', '/:ws/x', '/*splat']) {
    assert.equal(collides(p), true, p);
  }
  for (const p of ['/', '*', '/*', '/api/v1/pricing', '/w/:ws/*', '/login', '/appsx', '/privacyx', '/termsx', '/documents', '/art', '/shots', '/settings/*', '/favicon.svg']) {
    assert.equal(collides(p), false, p);
  }
});

test('no server route sits at or under a marketing path', () => {
  const routes = serverRoutes();
  assert.ok(routes.length > 50, `expected the full route table, got ${routes.length}`);
  assert.ok(routes.some((r) => r.path.startsWith('/api/v3')), 'Twist compat routes are in the table');
  const bad = routes.filter((r) => collides(r.path) || (r.path === '/' && r.method !== 'GET'));
  assert.deepEqual(bad, []);
  assert.deepEqual(routes.filter((r) => r.path === '/'), [], 'nothing but the SPA shell answers at /');
});

test('no web route sits at or under a marketing path', () => {
  const routes = webRoutes();
  assert.ok(routes.length >= 10, `expected the router's paths, got ${routes.length}`);
  assert.ok(routes.includes('/login'));
  assert.deepEqual(routes.filter(collides), []);
});

test('no public asset sits at or under a marketing path', () => {
  const assets = publicAssets();
  assert.ok(assets.length >= 5, `expected the public files, got ${assets.length}`);
  assert.ok(assets.includes('/favicon.svg') && assets.includes('/sw.js'));
  assert.deepEqual(assets.filter(collides), []);
});
