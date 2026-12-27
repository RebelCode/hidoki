import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from './app.ts';
import { SCRYPT } from './auth/crypto.ts';
import { BRAND } from './brand.ts';
import { loadConfig, type Config } from './config.ts';
import { openDb } from './db/db.ts';
import { migrate } from './db/migrate.ts';
import type { StripeClient } from './billing/stripe.ts';
import type { Mail, Mailer } from './mailer.ts';
import { Hub } from './realtime/hub.ts';
import { prepareSetupCode } from './services/setup.ts';

export const TEST_SETUP_CODE = 'TEST-SETUP-CODE';

SCRYPT.N = 2 ** 14;

export function testConfig(overrides: Partial<Config> = {}): Config {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'app-test-'));
  // Link previews stay off unless a test turns them on, so no test reaches out to a linked page.
  return { ...loadConfig({}), dataDir, publicUrl: 'http://localhost:8080', webDistDir: path.join(dataDir, 'web'), setupCode: TEST_SETUP_CODE, trustedProxies: ['127.0.0.1'], linkPreviews: false, ...overrides };
}

export function makeTestApp(overrides: Partial<Config> = {}, stripe?: StripeClient) {
  const config = testConfig(overrides);
  const db = openDb(':memory:');
  migrate(db);
  prepareSetupCode(db, config.setupCode);
  const mails: Mail[] = [];
  const mailer: Mailer = { enabled: false, send: async (m) => void mails.push(m) };
  const hub = new Hub(db);
  const { app, deps } = createApp({ db, config, hub, mailer, stripe });
  return {
    app,
    deps,
    db,
    config,
    mails,
    client: () => new Client(app),
    cleanup: () => {
      deps.billing?.stop();
      db.close();
      rmSync(config.dataDir, { recursive: true, force: true });
    },
  };
}

type Fetcher = { request(input: string, init?: RequestInit): Response | Promise<Response> };

export class Client {
  app: Fetcher;
  cookie: string | null = null;
  bearer: string | null = null;
  csrf = true;

  constructor(app: Fetcher) {
    this.app = app;
  }

  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (this.bearer) h.authorization = `Bearer ${this.bearer}`;
    if (this.csrf) h['x-requested-with'] = BRAND.slug;
    let payload: RequestInit['body'];
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      h['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await this.app.request(url.startsWith('/api') ? url : `/api/v1${url}`, { method, headers: h, body: payload });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0]!;
      this.cookie = pair.endsWith('=') ? null : pair;
    }
    const type = res.headers.get('content-type') ?? '';
    const json = type.includes('json') ? await res.json() : null;
    return { status: res.status, json: json as any, res };
  }

  get = (url: string) => this.req('GET', url);
  post = (url: string, body?: unknown) => this.req('POST', url, body ?? {});
  patch = (url: string, body?: unknown) => this.req('PATCH', url, body ?? {});
  put = (url: string, body?: unknown) => this.req('PUT', url, body ?? {});
  del = (url: string, body?: unknown) => this.req('DELETE', url, body);
}

// AI is off in a new workspace. Here every workspace gets it on as it's made, so tests of the AI
// features start from teams that use them; pass { ai: false } for workspaces as people get them.
export async function setupAdmin(t: ReturnType<typeof makeTestApp>, opts: { ai?: boolean } = {}) {
  if (opts.ai !== false) {
    t.db.exec('CREATE TEMP TRIGGER IF NOT EXISTS ai_on AFTER INSERT ON main.workspaces BEGIN UPDATE workspaces SET ai_enabled = 1 WHERE id = new.id; END');
  }
  const admin = t.client();
  const res = await admin.post('/setup', {
    setupCode: TEST_SETUP_CODE,
    name: 'Ada Admin', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme',
  });
  if (res.status !== 201) throw new Error(`setup failed: ${JSON.stringify(res.json)}`);
  return { admin, user: res.json.user, workspace: res.json.workspace, token: res.json.token as string };
}

export async function inviteUser(
  t: ReturnType<typeof makeTestApp>,
  admin: Client,
  workspaceId: number,
  email: string,
  role: 'ADMIN' | 'USER' | 'GUEST' = 'USER',
) {
  const inv = await admin.post(`/workspaces/${workspaceId}/invites`, { email, role });
  if (inv.status !== 201) throw new Error(`invite failed: ${JSON.stringify(inv.json)}`);
  const token = (inv.json.link as string).split('/invite/')[1]!;
  const client = t.client();
  const acc = await client.post(`/invites/${token}/accept`, { name: email.split('@')[0], password: 'password123' });
  if (acc.status !== 200) throw new Error(`accept failed: ${JSON.stringify(acc.json)}`);
  return { client, user: acc.json.user };
}
