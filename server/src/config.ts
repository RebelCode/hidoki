import { createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { LEGACY_ENV_PREFIX } from './legacy.ts';
import { ACCENTS, DEFAULT_ACCENT, isAccent, type AccentKey } from './services/accents.ts';

export type BillingConfig = {
  secretKey: string;
  webhookSecret: string;
  priceId: string;
  trialDays: number;
  graceDays: number;
};

export type Config = {
  dataDir: string;
  port: number;
  publicUrl: string;
  smtpUrl: string | null;
  mailFrom: string;
  // Where a content-free notice of each report goes, in addition to the workspace admins.
  reportsEmail: string | null;
  supportEmail: string | null;
  vapidPublicKey: string | null;
  vapidPrivateKey: string | null;
  pushRelayUrl: string | null;
  pushRelayKey: string | null;
  twistCompat: boolean;
  secretKey: string | null;
  secretKeyPrevious: string | null;
  allowHttpWebhooks: boolean;
  // Link previews: the server fetches the title and image of the first link in a post. On unless HIDOKI_LINK_PREVIEWS=0.
  linkPreviews: boolean;
  trustProxy: false | number | 'cloudflare';
  trustedProxies: string[];
  setupCode: string | null;
  allowSignup: boolean;
  // Email-in: the domain its addresses live on and the secret the mail provider sends with each delivery; off unless both are set.
  inboundEmailDomain: string | null;
  inboundEmailSecret: string | null;
  inboundEmailMaxBytes: number;
  maxUploadBytes: number;
  workspaceQuotaBytes: number | null;
  // The accent colour new workspaces start with; each workspace's admins can change theirs.
  defaultAccent: AccentKey;
  // Bytes the Twist sync may download per workspace per day (UTC) when it copies Twist uploads here.
  twistFileCopyDailyBytes: number;
  // A session ends this long after its last use (seconds)...
  sessionLifetime: number;
  // ...and this long after sign-in, however active it is. Never shorter than sessionLifetime.
  sessionMaxLifetime: number;
  // Deleted posts and their files are erased for good this long after deletion (seconds).
  eraseDeletedAfter: number;
  webDistDir: string;
  anthropicApiKey: string | null;
  // An OpenAI-compatible chat-completions server (Ollama, llama.cpp, vLLM): its URL up to /v1.
  butlerBaseUrl: string | null;
  butlerApiKey: string | null;
  butlerModel: string;
  // Asks per workspace per day (UTC), across everyone in it.
  butlerDailyAsks: number;
  // Asks per person per workspace per day, checked before the workspace budget.
  butlerDailyAsksPerPerson: number;
  // Asks per person per day across all their workspaces, so making workspaces doesn't buy more.
  butlerDailyAsksPerAccount: number;
  // Asks per day on the whole server, across everyone.
  butlerDailyAsksServer: number;
  // Sign in with Google and Apple: each is on only when all of its settings are given.
  signIn: {
    google: { clientId: string; clientSecret: string } | null;
    apple: { clientId: string; teamId: string; keyId: string; privateKey: string } | null;
  };
  // Hosted billing: off unless HIDOKI_BILLING=stripe, which then needs its Stripe keys.
  billing: BillingConfig | null;
};

type Env = Record<string, string | undefined>;

const flag = (v: string | undefined) => v === '1' || v === 'true';
const opt = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

export function parseTrustProxy(value: string | undefined): Config['trustProxy'] {
  const v = value?.trim().toLowerCase();
  if (!v || v === '0' || v === 'false') return false;
  if (v === 'cloudflare') return 'cloudflare';
  if (v === 'true') return 1;
  const hops = Number(v);
  if (Number.isInteger(hops) && hops > 0) return hops;
  throw new Error('HIDOKI_TRUST_PROXY must be a proxy hop count or "cloudflare"');
}

export const SECRET_KEY_RULE = 'HIDOKI_SECRET_KEY must be at least 32 random bytes; generate one with: openssl rand -base64 32';

export function strongSecretKey(key: string): boolean {
  const counts = new Map<string, number>();
  for (const ch of key) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const bits = [...counts.values()].reduce((sum, n) => sum - n * Math.log2(n / key.length), 0);
  return Buffer.byteLength(key) >= 32 && bits >= 128;
}

export function parseTrustedProxies(value: string | undefined): string[] {
  const list = (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const entry of list) {
    const [ip, bits, extra] = entry.split('/');
    const family = isIP(ip ?? '');
    const max = family === 6 ? 128 : 32;
    if (!family || extra !== undefined || (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= max))) {
      throw new Error(`HIDOKI_TRUSTED_PROXIES: "${entry}" is not an IP address or CIDR range`);
    }
  }
  return list;
}

const positive = (name: string, value: string | undefined): number | null => {
  if (!opt(value)) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
};

const LOOPBACK = (host: string) => host === 'localhost' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));

// Plain http only to this machine, unless HIDOKI_BUTLER_ALLOW_HTTP says the link is private: the
// API key and every request would otherwise cross the network unencrypted.
export function parseButlerBaseUrl(value: string | undefined, allowHttp = false): string | null {
  const v = opt(value);
  if (!v) return null;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new Error('HIDOKI_BUTLER_BASE_URL must be an http or https URL, for example http://localhost:11434/v1');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('HIDOKI_BUTLER_BASE_URL must be an http or https URL');
  if (url.protocol === 'http:' && !allowHttp && !LOOPBACK(url.hostname)) {
    throw new Error('HIDOKI_BUTLER_BASE_URL uses plain http to another machine, which sends the API key and every request unencrypted. Use https, or set HIDOKI_BUTLER_ALLOW_HTTP=1 if the link is private.');
  }
  return v.replace(/\/+$/, '');
}

// All of a provider's variables, or none: a half-configured provider is a mistake worth stopping for.
function allOrNone<K extends string>(env: Env, label: string, names: Record<K, string>): Record<K, string> | null {
  const values = Object.fromEntries(Object.entries<string>(names).map(([k, name]) => [k, opt(env[name])])) as Record<K, string | null>;
  const missing = Object.entries<string>(names).filter(([k]) => !values[k as K]).map(([, name]) => name);
  if (missing.length === Object.keys(names).length) return null;
  if (missing.length) throw new Error(`${label} needs ${missing.join(', ')} as well`);
  return values as Record<K, string>;
}

export function parseSignIn(env: Env): Config['signIn'] {
  const google = allOrNone(env, 'Sign in with Google', { clientId: 'HIDOKI_GOOGLE_CLIENT_ID', clientSecret: 'HIDOKI_GOOGLE_CLIENT_SECRET' });
  const apple = allOrNone(env, 'Sign in with Apple', {
    clientId: 'HIDOKI_APPLE_CLIENT_ID', teamId: 'HIDOKI_APPLE_TEAM_ID', keyId: 'HIDOKI_APPLE_KEY_ID', privateKey: 'HIDOKI_APPLE_PRIVATE_KEY',
  });
  if (apple) {
    // A .env value can't hold line breaks, so the key may come with literal \n in it.
    apple.privateKey = apple.privateKey.replace(/\\n/g, '\n');
    let ok = false;
    try {
      const key = createPrivateKey(apple.privateKey);
      ok = key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
    } catch {}
    if (!ok) throw new Error('HIDOKI_APPLE_PRIVATE_KEY must be the contents of the .p8 key file Apple gave you for Sign in with Apple');
  }
  return { google, apple };
}

const PREFIX = 'HIDOKI_';
// HIDOKI_* wins; a variable under the pre-rename prefix fills in only when its HIDOKI_* twin is unset.
// `legacy` lists the old names that were used, so startup can say which to rename.
export function readEnv(env: Env = process.env): { env: Env; legacy: string[] } {
  const out: Env = { ...env };
  const legacy: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith(LEGACY_ENV_PREFIX) || value === undefined) continue;
    const current = PREFIX + name.slice(LEGACY_ENV_PREFIX.length);
    if (env[current] !== undefined) continue;
    out[current] = value;
    legacy.push(name);
  }
  return { env: out, legacy: legacy.sort() };
}

export function legacyEnvWarning(legacy: string[]): string | null {
  if (!legacy.length) return null;
  return `Rename ${legacy.join(', ')} to ${legacy.map((n) => PREFIX + n.slice(LEGACY_ENV_PREFIX.length)).join(', ')}; the old ${LEGACY_ENV_PREFIX} names still work for now.`;
}

const INBOUND_SECRET_RULE = 'HIDOKI_INBOUND_EMAIL_SECRET must be at least 24 characters; generate one with: openssl rand -base64 32';

function inboundEmail(env: Env): Pick<Config, 'inboundEmailDomain' | 'inboundEmailSecret' | 'inboundEmailMaxBytes'> {
  const domain = opt(env.HIDOKI_INBOUND_EMAIL_DOMAIN)?.toLowerCase() ?? null;
  const secret = opt(env.HIDOKI_INBOUND_EMAIL_SECRET);
  if (!!domain !== !!secret) throw new Error('Email-in needs both HIDOKI_INBOUND_EMAIL_DOMAIN and HIDOKI_INBOUND_EMAIL_SECRET');
  if (domain && !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) throw new Error('HIDOKI_INBOUND_EMAIL_DOMAIN must be a domain name, for example in.example.com');
  if (secret && secret.length < 24) throw new Error(INBOUND_SECRET_RULE);
  const mb = positive('HIDOKI_INBOUND_EMAIL_MAX_MB', env.HIDOKI_INBOUND_EMAIL_MAX_MB) ?? 25;
  return { inboundEmailDomain: domain, inboundEmailSecret: secret, inboundEmailMaxBytes: Math.floor(mb * 1024 * 1024) };
}

const days = (name: string, value: string | undefined, fallback: number): number => {
  if (!opt(value)) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number of days`);
  return n;
};

export function parseEraseDeletedAfter(value: string | undefined): number {
  const n = days('HIDOKI_ERASE_DELETED_AFTER_DAYS', value, 30);
  // Never 0: an upgrade starts the clock for everything deleted before it, and the owner gets time to look.
  if (n < 1) throw new Error('HIDOKI_ERASE_DELETED_AFTER_DAYS must be 1 or more');
  return n * 86400;
}

export function parseBilling(env: Env): BillingConfig | null {
  if (env.HIDOKI_BILLING !== 'stripe') return null;
  const secretKey = opt(env.STRIPE_SECRET_KEY);
  const webhookSecret = opt(env.STRIPE_WEBHOOK_SECRET);
  const priceId = opt(env.STRIPE_PRICE_ID);
  if (!secretKey || !webhookSecret || !priceId) {
    throw new Error('HIDOKI_BILLING=stripe needs STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and STRIPE_PRICE_ID');
  }
  return { secretKey, webhookSecret, priceId, trialDays: days('HIDOKI_TRIAL_DAYS', env.HIDOKI_TRIAL_DAYS, 14), graceDays: days('HIDOKI_BILLING_GRACE_DAYS', env.HIDOKI_BILLING_GRACE_DAYS, 7) };
}

export function parseDefaultAccent(value: string | undefined): AccentKey {
  const key = opt(value)?.toLowerCase();
  if (!key) return DEFAULT_ACCENT;
  if (!isAccent(key)) throw new Error(`HIDOKI_DEFAULT_ACCENT must be one of ${ACCENTS.join(', ')}`);
  return key;
}

export function loadConfig(raw: Env = process.env): Config {
  const { env } = readEnv(raw);
  const port = Number(env.HIDOKI_PORT ?? 8080);
  const sessionLifetime = Math.round((positive('HIDOKI_SESSION_LIFETIME_DAYS', env.HIDOKI_SESSION_LIFETIME_DAYS) ?? 30) * 86400);
  const sessionMaxLifetime = Math.max(sessionLifetime, Math.round((positive('HIDOKI_SESSION_MAX_LIFETIME_DAYS', env.HIDOKI_SESSION_MAX_LIFETIME_DAYS) ?? 180) * 86400));
  const quotaMb = positive('HIDOKI_WORKSPACE_QUOTA_MB', env.HIDOKI_WORKSPACE_QUOTA_MB);
  const trustProxy = parseTrustProxy(env.HIDOKI_TRUST_PROXY);
  const trustedProxies = parseTrustedProxies(env.HIDOKI_TRUSTED_PROXIES);
  if (typeof trustProxy === 'number' && !trustedProxies.length) {
    throw new Error('HIDOKI_TRUST_PROXY needs HIDOKI_TRUSTED_PROXIES: the addresses or CIDR ranges of the proxies allowed to set X-Forwarded-For');
  }
  const butlerBaseUrl = parseButlerBaseUrl(env.HIDOKI_BUTLER_BASE_URL, flag(env.HIDOKI_BUTLER_ALLOW_HTTP));
  const butlerModel = opt(env.HIDOKI_BUTLER_MODEL) ?? (butlerBaseUrl ? null : 'claude-sonnet-5-5');
  if (!butlerModel) throw new Error('HIDOKI_BUTLER_BASE_URL needs HIDOKI_BUTLER_MODEL: the model name the server knows, for example qwen3:8b');
  const publicUrl = (opt(env.HIDOKI_PUBLIC_URL) ?? `http://localhost:${port}`).replace(/\/+$/, '');
  return {
    dataDir: path.resolve(env.HIDOKI_DATA_DIR ?? './data'),
    port,
    publicUrl,
    smtpUrl: opt(env.HIDOKI_SMTP_URL),
    mailFrom: opt(env.HIDOKI_MAIL_FROM) ?? `no-reply@${new URL(publicUrl).hostname}`,
    reportsEmail: opt(env.HIDOKI_REPORTS_EMAIL),
    supportEmail: opt(env.HIDOKI_SUPPORT_EMAIL),
    vapidPublicKey: opt(env.HIDOKI_VAPID_PUBLIC_KEY),
    vapidPrivateKey: opt(env.HIDOKI_VAPID_PRIVATE_KEY),
    pushRelayUrl: opt(env.HIDOKI_PUSH_RELAY_URL),
    pushRelayKey: opt(env.HIDOKI_PUSH_RELAY_KEY),
    twistCompat: flag(env.HIDOKI_TWIST_COMPAT),
    secretKey: opt(env.HIDOKI_SECRET_KEY),
    secretKeyPrevious: opt(env.HIDOKI_SECRET_KEY_PREVIOUS),
    allowHttpWebhooks: flag(env.HIDOKI_ALLOW_HTTP_WEBHOOKS),
    linkPreviews: !['0', 'false'].includes((env.HIDOKI_LINK_PREVIEWS ?? '').trim().toLowerCase()),
    trustProxy,
    trustedProxies,
    setupCode: opt(env.HIDOKI_SETUP_CODE),
    allowSignup: flag(env.HIDOKI_ALLOW_SIGNUP),
    ...inboundEmail(env),
    maxUploadBytes: Number(env.HIDOKI_MAX_UPLOAD_MB ?? 50) * 1024 * 1024,
    workspaceQuotaBytes: quotaMb === null ? null : Math.floor(quotaMb * 1024 * 1024),
    defaultAccent: parseDefaultAccent(env.HIDOKI_DEFAULT_ACCENT),
    twistFileCopyDailyBytes: Math.floor((positive('HIDOKI_TWIST_FILE_COPY_DAILY_MB', env.HIDOKI_TWIST_FILE_COPY_DAILY_MB) ?? 1024) * 1024 * 1024),
    sessionLifetime,
    sessionMaxLifetime,
    eraseDeletedAfter: parseEraseDeletedAfter(env.HIDOKI_ERASE_DELETED_AFTER_DAYS),
    webDistDir: path.resolve(import.meta.dirname, '../../web/dist'),
    anthropicApiKey: opt(env.HIDOKI_ANTHROPIC_API_KEY),
    butlerBaseUrl,
    butlerApiKey: opt(env.HIDOKI_BUTLER_API_KEY),
    butlerModel,
    butlerDailyAsks: Math.floor(positive('HIDOKI_BUTLER_DAILY_ASKS', env.HIDOKI_BUTLER_DAILY_ASKS) ?? 500),
    butlerDailyAsksPerPerson: Math.floor(positive('HIDOKI_BUTLER_DAILY_ASKS_PER_PERSON', env.HIDOKI_BUTLER_DAILY_ASKS_PER_PERSON) ?? 100),
    butlerDailyAsksPerAccount: Math.floor(positive('HIDOKI_BUTLER_DAILY_ASKS_PER_ACCOUNT', env.HIDOKI_BUTLER_DAILY_ASKS_PER_ACCOUNT) ?? 200),
    butlerDailyAsksServer: Math.floor(positive('HIDOKI_BUTLER_DAILY_ASKS_SERVER', env.HIDOKI_BUTLER_DAILY_ASKS_SERVER) ?? 5000),
    signIn: parseSignIn(env),
    billing: parseBilling(env),
  };
}
