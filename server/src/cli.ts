import { randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { uptime } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { noteAudit, writeAuditRow } from './api/audit.ts';
import { syntheticOperation } from './api/boundary.ts';
import { hashPassword } from './auth/crypto.ts';
import { createBilling, setComplimentary } from './billing/service.ts';
import { createStripeClient } from './billing/stripe.ts';
import { loadConfig, readEnv, type Config } from './config.ts';
import { all, now, one, run, tx, type DB } from './db/db.ts';
import { migrate, schemaVersion } from './db/migrate.ts';
import { backfillTwistFilesCommand, importTwistCommand } from './importers/twist/command.ts';
import { mailText, recipientLocale } from './i18n/mail.ts';
import { createMailer } from './mailer.ts';
import { databaseFile, openDataDir } from './server.ts';
import { createTokenCommand } from './services/cli-token.ts';
import { compactDatabase } from './services/compact.ts';
import { deletedContentReport } from './services/erase-deleted.ts';
import { snapshotWorkspace } from './services/export.ts';
import {
  claimablePlaceholders, claimNote, claimPlaceholder, createPasswordReset, findUserByEmail, getUser, insertUser, isClaimable, memberWorkspaces, pendingAccountCounts,
} from './services/users.ts';
import { zipStream } from './services/zip.ts';
import { addWorkspaceMember, createWorkspace } from './services/workspaces.ts';

// A readOnly command gets the database opened read-only and as it is, without migrating it. One
// without a database (alone) opens the file itself.
type Command = { usage: string; readOnly?: boolean; alone?(config: Config): void; run?(db: DB, args: string[]): Promise<void> | void };

const commands: Record<string, Command> = {
  'import-twist': importTwistCommand,
  'backfill-twist-files': backfillTwistFilesCommand,
  migrate: {
    usage: 'migrate',
    run(db) {
      const result = migrate(db);
      console.log(`schema version ${result.to}${result.applied.length ? ` (applied ${result.applied.join(', ')})` : ''}`);
    },
  },

  'pending-accounts': {
    usage: 'pending-accounts  (read only: counts imported accounts nobody has claimed, by state)',
    readOnly: true,
    run(db) {
      const n = pendingAccountCounts(db);
      console.log(`current ${n.current}  (Twist lists them as members; claimable)`);
      console.log(`removed ${n.removed}  (removed in Twist or here; not claimable)`);
      console.log(`unknown ${n.unknown}  (waiting for an import or sync to confirm they're in Twist; not claimable until then)`);
      console.log(`bots    ${n.bots}  (never claimable)`);
    },
  },

  'create-admin': {
    usage: 'create-admin --email <email> --name <name> [--workspace <id>] [--workspace-name <name>]  (password from HIDOKI_ADMIN_PASSWORD, else generated)',
    async run(db, args) {
      const { values } = parseArgs({
        args,
        options: { email: { type: 'string' }, name: { type: 'string' }, workspace: { type: 'string' }, 'workspace-name': { type: 'string' } },
      });
      if (!values.email || !values.name) throw new Error('--email and --name are required');
      const supplied = readEnv().env.HIDOKI_ADMIN_PASSWORD;
      const generated = !supplied;
      const password = supplied || randomBytes(12).toString('base64url');
      const hash = await hashPassword(password);
      const { userId, workspaceId } = tx(db, () => {
        let existing = findUserByEmail(db, values.email!);
        if (!existing) {
          // An imported placeholder waiting for this email: the operator vouches for it.
          const claims = claimablePlaceholders(db, values.email!);
          if (claims.length > 1) throw new Error(`Several imported placeholders wait for ${values.email} (users ${claims.map((p) => p.id).join(', ')}); claim one with reset-password first`);
          if (claims.length === 1) {
            const id = claims[0]!.id;
            claimPlaceholder(db, id, { name: values.name! });
            const requestId = randomUUID();
            noteAudit(requestId, { ...claimNote(id, true), workspaceIds: memberWorkspaces(db, id) });
            writeAuditRow(db, { operation: syntheticOperation('createAdmin'), credential: null, user: null, target: { type: 'user', id }, delegation: null, requestId });
            existing = getUser(db, id);
          }
        } else if (existing.pending && !isClaimable(db, existing.id)) throw new Error(NOT_CLAIMABLE);
        const userId = existing?.id ?? insertUser(db, { email: values.email!, name: values.name!, passwordHash: hash });
        if (existing) run(db, 'UPDATE users SET password_hash = ?, pending = 0, removed = 0 WHERE id = ?', hash, existing.id);
        let workspaceId = values.workspace ? Number(values.workspace) : null;
        if (workspaceId !== null && !one(db, 'SELECT 1 FROM workspaces WHERE id = ?', workspaceId)) throw new Error(`No workspace ${workspaceId}`);
        if (workspaceId === null) {
          const existingWs = all<{ id: number }>(db, 'SELECT id FROM workspaces ORDER BY id');
          if (values['workspace-name'] || existingWs.length === 0) {
            return { userId, workspaceId: createWorkspace(db, values['workspace-name'] ?? 'My workspace', userId, undefined, loadConfig().defaultAccent) };
          }
          if (existingWs.length > 1) throw new Error('Several workspaces exist; pass --workspace <id>');
          workspaceId = existingWs[0]!.id;
        }
        addWorkspaceMember(db, workspaceId, userId, 'ADMIN');
        return { userId, workspaceId };
      });
      console.log(`admin user ${userId} (${values.email}) is ADMIN of workspace ${workspaceId}`);
      if (generated) console.log(`generated password: ${password}`);
    },
  },

  'export-workspace': {
    usage: 'export-workspace <workspaceId> --full --out <file.zip>  (everything, including private channels and all conversations)',
    async run(db, args) {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { full: { type: 'boolean' }, out: { type: 'string' } } });
      const wsId = Number(positionals[0]);
      if (!Number.isSafeInteger(wsId) || !one(db, 'SELECT 1 FROM workspaces WHERE id = ?', wsId)) throw new Error('usage: export-workspace <workspaceId> --full --out <file.zip>');
      if (!values.full) throw new Error('Pass --full: this export includes private channels and every conversation. Members can export what they can see from the web app.');
      if (!values.out) throw new Error('--out <file.zip> is required');
      const { manifest, entries } = snapshotWorkspace(db, wsId, loadConfig().dataDir, 'full');
      await pipeline(Readable.from(zipStream(entries)), createWriteStream(values.out, { flags: 'wx' }));
      console.log(`wrote ${values.out}: ${Object.entries(manifest.counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    },
  },

  'deleted-content': {
    usage: 'deleted-content  (what deleted posts and files are waiting to be erased, and when; changes nothing)',
    readOnly: true,
    run(db) {
      if (schemaVersion(db) < 109) throw new Error('Start the server on this version first: it sets when deleted content is due');
      const config = loadConfig();
      const r = deletedContentReport(db, config, now(), uptime());
      const line = (label: string, x: { threads: number; comments: number; messages: number; files: number }) =>
        console.log([label.padEnd(12), ...[x.threads, x.comments, x.messages, x.files].map((n) => String(n).padStart(9))].join(''));
      console.log(`Deleted posts and their files are erased ${config.eraseDeletedAfter / 86400} days after deletion (HIDOKI_ERASE_DELETED_AFTER_DAYS).\n`);
      console.log(`${'Due (UTC)'.padEnd(12)}${['threads', 'comments', 'messages', 'files'].map((h) => h.padStart(9)).join('')}`);
      for (const d of r.days) line(d.due, d);
      line('Total due', r.total);
      console.log(`\nAlready erased: ${r.erased.threads} threads, ${r.erased.comments} comments, ${r.erased.messages} messages`);
      console.log(`Old link previews to clear from the cache: ${r.oldPreviews}`);
      console.log(`Uploads not attached to any post, with no deletion on record (kept): ${r.looseFiles}`);
    },
  },

  'compact-database': {
    usage: 'compact-database  (with the server stopped: rewrites the database file, so text deleted before this version leaves the disk)',
    alone(config) {
      const r = compactDatabase(databaseFile(config.dataDir), config.dataDir);
      const mb = (n: number) => (n / 1048576).toFixed(1);
      console.log(`Compacted the database in ${(r.ms / 1000).toFixed(1)} s: ${mb(r.before)} MB before, ${mb(r.after)} MB now`);
    },
  },

  'billing-reconcile': {
    usage: 'billing-reconcile  (needs HIDOKI_BILLING=stripe; syncs subscription state and seat counts from Stripe)',
    async run(db) {
      const { billing } = loadConfig();
      if (!billing) throw new Error('Billing is off: set HIDOKI_BILLING=stripe and the STRIPE_* variables');
      const result = await createBilling(db, billing, createStripeClient(billing.secretKey)).reconcile();
      console.log(`checked ${result.checked}, seat counts fixed ${result.fixed}, failed ${result.failed}`);
      if (result.failed) process.exitCode = 1;
    },
  },

  'create-token': createTokenCommand,

  'billing-comp': {
    usage: 'billing-comp <workspaceId> [--off] | billing-comp --list  (complimentary: never billed, never read-only; works with billing on or off)',
    run(db, args) {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { off: { type: 'boolean' }, list: { type: 'boolean' } } });
      if (values.list) {
        const rows = all<{ id: number; name: string; status: string | null; members: number }>(db,
          `SELECT w.id, w.name, w.billing_status AS status,
             (SELECT count(*) FROM workspace_users wu WHERE wu.workspace_id = w.id AND wu.removed = 0) AS members
           FROM workspaces w ORDER BY w.id`);
        for (const w of rows) console.log(`${w.id}\t${w.status ?? 'none'}\t${w.members} members\t${w.name}`);
        return;
      }
      const id = Number(positionals[0]);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('usage: billing-comp <workspaceId> [--off] | billing-comp --list');
      const w = setComplimentary(db, id, !values.off);
      console.log(`workspace ${w.id} (${w.name}): billing status ${w.billing_status ?? 'none'}`);
    },
  },

  'reset-password': {
    usage: 'reset-password <email>',
    async run(db, args) {
      const email = args[0];
      if (!email) throw new Error('usage: reset-password <email>');
      const user = findUserByEmail(db, email);
      // No account yet: one link per imported placeholder waiting for the email, naming its workspace.
      const targets = user ? [{ id: user.id, workspaces: null as string | null }] : claimablePlaceholders(db, email);
      if (user?.pending && !isClaimable(db, user.id)) throw new Error(NOT_CLAIMABLE);
      if (!targets.length) throw new Error(`No user with email ${email}`);
      const config = loadConfig();
      const links = targets.map((p) => (p.workspaces ? p.workspaces + ': ' : '') + createPasswordReset(db, config.publicUrl, p.id));
      const mailer = createMailer(config);
      const to = user?.email ?? email.trim();
      if (mailer.enabled) await mailer.send({ to, subject: mailText(recipientLocale(db, to), 'cliReset.subject'), text: links.join('\n') });
      for (const link of links) console.log(`reset link (valid for one hour): ${link}`);
    },
  },
};

const NOT_CLAIMABLE = 'That imported account belongs to someone Twist doesn’t list as a current member, so it can’t be claimed. If they’re still in the team, run the Twist import again and retry';

function openReadOnly(dataDir: string): DB {
  const file = databaseFile(dataDir);
  if (!existsSync(file)) throw new Error(`No database in ${dataDir}`);
  return new DatabaseSync(file, { readOnly: true });
}

async function main(argv: string[]) {
  const [name, ...args] = argv;
  const command = name ? commands[name] : undefined;
  if (!command) {
    console.log('usage: node server/src/cli.ts <command>\n');
    for (const c of Object.values(commands)) console.log(`  ${c.usage}`);
    process.exitCode = name ? 1 : 0;
    return;
  }
  if (command.alone) return command.alone(loadConfig());
  const db = command.readOnly ? openReadOnly(loadConfig().dataDir) : openDataDir(loadConfig());
  try {
    await command.run!(db, args);
  } finally {
    db.close();
  }
}

main(process.argv.slice(2)).catch((err: Error) => {
  console.error(err.message);
  process.exitCode = 1;
});
