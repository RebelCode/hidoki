import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { all, now, one, run, tx, type DB } from '../db/db.ts';
import type { ChannelRow } from '../db/rows.ts';
import { HttpError } from '../errors.ts';
import type { Config } from '../config.ts';
import type { Deps } from '../http.ts';
import { canSeeChannel } from '../permissions.ts';
import { RateLimiter } from '../ratelimit.ts';
import { createCommentRecord } from '../routes/comments.ts';
import { createThreadRecord, getThread } from '../routes/threads.ts';
import { storeFile } from './files.ts';
import { MAX_CONTENT, normalizeAttachments, postMessage, requireConversation } from './conversations.ts';
import { cleanSubject, parseMailIsolated, parseRecipients, type ParsedMail } from './mime.ts';

// Email-in (Twist's "Email to thread / channel / message"): mail sent to a target's private address
// posts as the sender, when the From address belongs to a member who can post there.

export type EmailInKind = 'thread' | 'channel' | 'conversation';
export type EmailInOutcome = { address: string; status: 'posted' | 'rejected'; reason?: string; id?: number };

export const emailInEnabled = (config: Pick<Config, 'inboundEmailDomain' | 'inboundEmailSecret'>) => !!(config.inboundEmailDomain && config.inboundEmailSecret);
export const emailInAddress = (config: Pick<Config, 'inboundEmailDomain'>, token: string) => `${token}@${config.inboundEmailDomain}`;

type AddressRow = { id: number; workspace_id: number; kind: EmailInKind; target_id: number; token: string; created_by: number | null };

const newToken = () => randomBytes(16).toString('hex');
const TOKEN = /^[0-9a-f]{32}$/;

export function getOrCreateAddress(db: DB, kind: EmailInKind, targetId: number, workspaceId: number, userId: number): AddressRow {
  return tx(db, () => {
    const existing = one<AddressRow>(db, 'SELECT * FROM email_in_addresses WHERE kind = ? AND target_id = ?', kind, targetId);
    if (existing) return existing;
    run(db, 'INSERT INTO email_in_addresses (workspace_id, kind, target_id, token, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      workspaceId, kind, targetId, newToken(), userId, now());
    return one<AddressRow>(db, 'SELECT * FROM email_in_addresses WHERE kind = ? AND target_id = ?', kind, targetId)!;
  });
}

// "Disable current email": the old address stops working at once and a new one takes its place.
export function resetAddress(db: DB, kind: EmailInKind, targetId: number, workspaceId: number, userId: number): AddressRow {
  return tx(db, () => {
    const current = getOrCreateAddress(db, kind, targetId, workspaceId, userId);
    run(db, 'UPDATE email_in_addresses SET token = ?, created_by = ?, created_at = ? WHERE id = ?', newToken(), userId, now(), current.id);
    return one<AddressRow>(db, 'SELECT * FROM email_in_addresses WHERE id = ?', current.id)!;
  });
}

export function secretMatches(given: string | null | undefined, secret: string): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

const REPLY_HEADER = /^\s*(?:On|Le|El|Am|Il|Op)\s.{1,300}?(?:wrote|écrit|escribió|schrieb|scritto|schreef):\s*$/i;
const ORIGINAL_MARKER = /^\s*-{2,}\s*(?:Original Message|Original Appointment|Reply Message)\s*-{2,}\s*$/i;
const HEADER_FROM = /^\s*(?:From|De|Von):\s*\S/i;
const HEADER_FOLLOW = /^\s*(?:Sent|Date|To|Subject|Cc|Enviado|Gesendet):\s/i;
const SIGNATURE = /^(?:--|-- |—)\s*$/;
const DEVICE = /^\s*(?:Sent from my [\w ().-]{1,40}|Sent from (?:Mail|Outlook|Yahoo Mail|Proton Mail)[\w ().-]{0,40}|Get Outlook for [\w ]{1,20})\.?\s*$/i;

// What the sender wrote above the quoted reply and their signature, the way Twist does. A forward
// with no text of its own keeps the forwarded text, so it isn't posted empty.
export function stripQuoted(input: string): string {
  const lines = input.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const joined = i + 1 < lines.length ? `${line} ${lines[i + 1]}` : line;
    const outlook = HEADER_FROM.test(line) && lines.slice(i + 1, i + 6).filter((l) => HEADER_FOLLOW.test(l)).length >= 2;
    if (REPLY_HEADER.test(line) || REPLY_HEADER.test(joined) || ORIGINAL_MARKER.test(line) || outlook || SIGNATURE.test(line) || DEVICE.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    kept.push(line);
  }
  const trimmed = kept.join('\n').replace(/^\n+/, '').trimEnd();
  if (trimmed) return trimmed;
  const everything = lines.filter((l) => !SIGNATURE.test(l)).map((l) => l.replace(/^(?:\s*>)+ ?/, '')).join('\n').trim();
  return /^(?:-+\s*Forwarded message\s*-+|Begin forwarded message:)/im.test(everything) ? everything : '';
}

const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function senderId(db: DB, email: string): number | null {
  const row = one<{ id: number }>(db,
    `SELECT u.id FROM users u WHERE u.email = ? AND u.removed = 0 AND u.pending = 0 AND u.bot = 0
     UNION SELECT u.id FROM user_emails e JOIN users u ON u.id = e.user_id WHERE e.email = ? AND u.removed = 0 AND u.pending = 0 AND u.bot = 0`, email, email);
  return row?.id ?? null;
}

export function matchAddresses(config: Pick<Config, 'inboundEmailDomain'>, db: DB, candidates: string[]): AddressRow[] {
  const found = new Map<number, AddressRow>();
  for (const c of candidates) {
    const [local, domain] = c.toLowerCase().split('@');
    if (!local || domain !== config.inboundEmailDomain || !TOKEN.test(local)) continue;
    const row = one<AddressRow>(db, 'SELECT * FROM email_in_addresses WHERE token = ?', local);
    if (row) found.set(row.id, row);
  }
  return [...found.values()];
}

export type EmailInLimits = { perAddress: RateLimiter; perSender: RateLimiter };
export const emailInLimits = (): EmailInLimits => ({ perAddress: new RateLimiter(30, 60_000), perSender: new RateLimiter(20, 60_000) });

const reject = (address: string, reason: string): EmailInOutcome => ({ address, status: 'rejected', reason });

// The envelope recipient decides, when the provider sends one; otherwise the To and Cc headers do.
// Either way, mail for no address here is turned away before its body is parsed.
export async function receiveMail(deps: Deps, limits: EmailInLimits, raw: Buffer, hints: string[], parse = parseMailIsolated): Promise<EmailInOutcome[] | null> {
  const { db, config } = deps;
  const targets = matchAddresses(config, db, hints.length ? hints : parseRecipients(raw));
  if (!targets.length) return null;
  const mail = await parse(raw);
  const out: EmailInOutcome[] = [];
  for (const target of targets) out.push(await deliver(deps, limits, mail, raw, target));
  return out;
}

async function deliver(deps: Deps, limits: EmailInLimits, mail: ParsedMail, raw: Buffer, target: AddressRow): Promise<EmailInOutcome> {
  const { db, config } = deps;
  const address = emailInAddress(config, target.token);
  const userId = mail.from ? senderId(db, mail.from) : null;
  if (userId === null) return reject(address, 'unknown_sender');
  if (/dmarc=fail/.test(mail.authentication)) return reject(address, 'unauthenticated');
  const user = one<{ id: number; name: string }>(db, 'SELECT id, name FROM users WHERE id = ?', userId)!;
  const content = stripQuoted(mail.text).slice(0, MAX_CONTENT);
  if (!content.trim() && mail.attachments.length === 0) return reject(address, 'empty');

  const seen = hash(mail.messageId ?? raw);
  const forget = () => run(db, 'DELETE FROM email_in_seen WHERE address_id = ? AND message_hash = ?', target.id, seen);
  const cutoff = now() - 7 * 86400;
  run(db, 'DELETE FROM email_in_seen WHERE created_at < ?', cutoff);
  if (one(db, 'SELECT 1 FROM email_in_seen WHERE address_id = ? AND message_hash = ?', target.id, seen)) return reject(address, 'duplicate');

  try {
    // Access is checked before any attachment is written to disk.
    const can = canPost(db, target, user.id);
    if (!can) return reject(address, 'not_allowed');
    // Only mail that would post spends the limits, so a stranger's mail can't use them up. A
    // rate-limited message isn't marked seen, and the 429 it gets brings it back later.
    if (!limits.perAddress.hit('email-in-address', String(target.id))) return reject(address, 'rate_limited');
    // A read-only workspace (hosted billing lapsed) is waiting on payment, so its mail comes back later the same way.
    if (deps.billing?.isReadOnlyWorkspace(target.workspace_id)) return reject(address, 'read_only');
    if (!limits.perSender.hit('email-in-sender', String(user.id))) return reject(address, 'rate_limited');
    run(db, 'INSERT INTO email_in_seen (address_id, message_hash, created_at) VALUES (?, ?, ?)', target.id, seen, now());
    const files: { fileId: string }[] = [];
    for (const a of mail.attachments) {
      if (a.data.length === 0 || a.data.length > config.maxUploadBytes) continue;
      try {
        const f = await storeFile(db, config, { workspaceId: target.workspace_id, uploader: user.id, fileName: a.fileName, mime: a.mime, data: a.data });
        files.push({ fileId: f.id });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
      }
    }
    if (!content.trim() && files.length === 0) {
      forget();
      return reject(address, 'empty');
    }
    const id = post(deps, target, user, content, mail, files);
    return { address, status: 'posted', id };
  } catch (err) {
    forget();
    throw err;
  }
}

// Can this person post where the address points: they're in the workspace, see the place, and it isn't archived.
function canPost(db: DB, target: AddressRow, userId: number): boolean {
  if (!one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', target.workspace_id, userId)) return false;
  if (target.kind === 'conversation') {
    try {
      return requireConversation(db, userId, target.target_id).workspace_id === target.workspace_id;
    } catch {
      return false;
    }
  }
  const channelId = target.kind === 'channel' ? target.target_id
    : one<{ channel_id: number; deleted: number }>(db, 'SELECT channel_id, deleted FROM threads WHERE id = ?', target.target_id);
  if (typeof channelId === 'object' && (!channelId || channelId.deleted)) return false;
  const cid = typeof channelId === 'number' ? channelId : channelId!.channel_id;
  const ch = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', cid);
  return !!ch && ch.workspace_id === target.workspace_id && !ch.archived && canSeeChannel(db, userId, cid);
}

// Mail can carry someone else's From address, so its links never reach a private site.
function post(deps: Deps, target: AddressRow, user: { id: number; name: string }, content: string, mail: ParsedMail, files: { fileId: string }[]): number {
  const { db } = deps;
  if (target.kind === 'thread') {
    const thread = getThread(db, target.target_id)!;
    return createCommentRecord(deps, { content, attachments: files, creatorId: user.id, creatorName: user.name, thread, preview: 'public' }).id;
  }
  if (target.kind === 'channel') {
    const channel = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', target.target_id)!;
    const firstLine = content.split('\n').find((l) => l.trim()) ?? '';
    const title = (cleanSubject(mail.subject) || firstLine.trim() || 'No subject').slice(0, 300);
    return createThreadRecord(deps, { content, attachments: files, creatorId: user.id, creatorName: user.name, channel, title, preview: 'public' }).id;
  }
  const attachments = normalizeAttachments(db, target.workspace_id, files);
  return postMessage(deps, { conversationId: target.target_id, creator: user.id, content, attachments, markReadFor: user.id, preview: 'public' }).id;
}

export function addressRow(db: DB, kind: EmailInKind, targetId: number): AddressRow | undefined {
  return one<AddressRow>(db, 'SELECT * FROM email_in_addresses WHERE kind = ? AND target_id = ?', kind, targetId);
}

export const addressesFor = (db: DB, workspaceId: number) => all<AddressRow>(db, 'SELECT * FROM email_in_addresses WHERE workspace_id = ?', workspaceId);
