import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { BRAND } from './src/brand.ts';
import { LEGACY_ENV_PREFIX } from './src/legacy.ts';

// Oldest engines the app must render on: Android System WebView 109 (AOSP handhelds), Safari 15.4, Firefox ESR.
// lightningcss lowers oklch() and light-dark() for these; color-mix() of var() values is covered in styles.css.
const CSS_TARGETS = {
  chrome: 109 << 16,
  android: 109 << 16,
  safari: (15 << 16) | (4 << 8),
  ios_saf: (15 << 16) | (4 << 8),
  firefox: 115 << 16,
};

const BUILD_TARGET = ['chrome109', 'safari15.4', 'firefox115'];

const PUBLIC_PRECACHE = ['/favicon.svg', '/icon-192.png', '/manifest.webmanifest'];

function manifest(): string {
  return JSON.stringify({
    name: BRAND.name,
    short_name: BRAND.name,
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#3b5bdb',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  }, null, 2);
}

function serviceWorker(files: string[], version: string): string {
  return readFileSync(new URL('./sw.js', import.meta.url), 'utf8')
    .replace('__PRECACHE__', JSON.stringify(files))
    .replace('__VERSION__', JSON.stringify(version));
}

function pwa(): Plugin {
  return {
    name: 'pwa',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === '/manifest.webmanifest') {
          res.setHeader('Content-Type', 'application/manifest+json');
          res.end(manifest());
        } else if (req.url === '/sw.js') {
          res.setHeader('Content-Type', 'text/javascript');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(serviceWorker([], 'dev'));
        } else {
          next();
        }
      });
    },
    generateBundle(_, bundle) {
      const files = [...Object.keys(bundle).filter((f) => !f.endsWith('.map') && f !== 'index.html').map((f) => '/' + f), ...PUBLIC_PRECACHE].sort();
      const version = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 12);
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: manifest() });
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: serviceWorker(files, version) });
    },
  };
}

// Brotli and gzip copies of every text file, written beside it, so the server sends the smallest one
// the browser accepts without compressing on each request.
const COMPRESSIBLE = /\.(js|css|html|svg|json|webmanifest)$/;

function precompress(): Plugin {
  return {
    name: 'precompress',
    apply: 'build',
    writeBundle(options, bundle) {
      for (const name of Object.keys(bundle)) {
        if (!COMPRESSIBLE.test(name)) continue;
        const file = path.join(options.dir!, name);
        rmSync(file + '.br', { force: true });
        rmSync(file + '.gz', { force: true });
        const raw = readFileSync(file);
        if (raw.length < 1024) continue;
        writeFileSync(file + '.br', brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }));
        writeFileSync(file + '.gz', gzipSync(raw, { level: 9 }));
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const mock = process.env.VITE_MOCK === '1' || mode === 'mock';
  return {
    plugins: [react(), pwa(), precompress()],
    css: { transformer: 'lightningcss', lightningcss: { targets: CSS_TARGETS } },
    build: { cssMinify: 'lightningcss', target: BUILD_TARGET },
    server: {
      port: 5173,
      proxy: mock
        ? undefined
        : {
            '/api': { target: `http://localhost:${process.env.HIDOKI_PORT ?? process.env[LEGACY_ENV_PREFIX + 'PORT'] ?? 8080}`, ws: true, changeOrigin: true },
          },
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.ts'],
    },
  };
});
