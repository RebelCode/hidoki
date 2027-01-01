import { serve } from '@hono/node-server';
import { existsSync, mkdirSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { startAuditPrune } from './api/audit.ts';
import { createApp } from './app.ts';
import { BRAND } from './brand.ts';
import { LEGACY_DB_FILE } from './legacy.ts';
import type { Config } from './config.ts';
import { openDb } from './db/db.ts';
import { clampSessions } from './auth/sessions.ts';
import { migrate } from './db/migrate.ts';
import { createMailer } from './mailer.ts';
import { startAutoRead } from './services/auto-read.ts';
import { startDigest } from './services/digest.ts';
import { startScheduler } from './services/scheduler.ts';
import './services/scheduled-posts.ts';
import './services/saved-items.ts';
import './services/polls.ts';
import './services/recurring-threads.ts';
import './services/follow-ups.ts';
import './integrations/wporg.ts';
import './integrations/github-events.ts';
import './services/erase-deleted.ts';
import { Hub } from './realtime/hub.ts';
import { twistSync } from './sync/twist/engine.ts';
import { twistFiles } from './sync/twist/files.ts';
import { prepareSetupCode, setupCodeNotice } from './services/setup.ts';
import { acceptsSecretKey, checkStoredSecrets, plaintextSecrets, sealStoredSecrets } from './services/stored-secrets.ts';
import { createWebhookWorker } from './services/webhook-delivery.ts';
import { reapUploadTemp } from './upload.ts';

// hidoki.db, unless only a database from before the rename is there. That file is used where it
// is and never renamed, so an existing install keeps its data, WAL files and backups as they were.
export function databaseFile(dataDir: string): string {
  const current = path.join(dataDir, `${BRAND.slug}.db`);
  const legacy = path.join(dataDir, LEGACY_DB_FILE);
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export function openDataDir(config: Config) {
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDb(databaseFile(config.dataDir));
  try {
    migrate(db, { dataDir: config.dataDir });
    reapUploadTemp(config.dataDir);
    clampSessions(db, config);
    checkStoredSecrets(db, config);
    if (acceptsSecretKey(db, config) === 'legacy') {
      console.warn('HIDOKI_SECRET_KEY is shorter or less random than 32 random bytes. It still opens the stored secrets, but rotate it: set the old key as HIDOKI_SECRET_KEY_PREVIOUS and a new one from openssl rand -base64 32 as HIDOKI_SECRET_KEY.');
    }
  } catch (err) {
    db.close();
    throw err;
  }
  const sealed = sealStoredSecrets(db, config);
  if (sealed) console.log(`Encrypted ${sealed} stored secret(s) with HIDOKI_SECRET_KEY.`);
  const plain = config.secretKey ? 0 : plaintextSecrets(db);
  if (plain) console.warn(`${plain} stored secret(s), such as webhook signing secrets or the web push key, are unencrypted because HIDOKI_SECRET_KEY is not set.`);
  return db;
}

export async function startServer(config: Config, opts: { hostname?: string } = {}) {
  const db = openDataDir(config);
  const setup = prepareSetupCode(db, config.setupCode);
  if (setup.code) console.log(setupCodeNotice(config.publicUrl, setup.code));
  if (setup.source === 'env') console.log('No accounts exist yet. Finish setup at /setup with the code from HIDOKI_SETUP_CODE.');
  const hub = new Hub(db, { publicUrl: config.publicUrl });
  const { app, deps } = createApp({ db, config, hub, mailer: createMailer(config) });
  const server = await new Promise<Server>((resolve) => {
    const s = serve({ fetch: app.fetch, port: config.port, hostname: opts.hostname }, () => resolve(s as Server)) as Server;
  });
  hub.attach(server);
  twistSync(deps).start();
  twistFiles(deps).start();
  deps.billing?.startReconcile();
  const auditPrune = startAuditPrune(db);
  const digest = startDigest(deps);
  const autoRead = startAutoRead(deps);
  const scheduler = startScheduler(deps);
  const webhookWorker = createWebhookWorker(deps);
  webhookWorker.start();
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    deps,
    db,
    hub,
    server,
    port,
    async close() {
      deps.billing?.stop();
      autoRead.stop();
      scheduler.stop();
      await twistSync(deps).stop();
      await twistFiles(deps).stop();
      auditPrune.stop();
      digest.stop();
      await webhookWorker.stop();
      hub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      db.close();
    },
  };
}
