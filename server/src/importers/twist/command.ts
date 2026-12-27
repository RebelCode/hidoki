import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../../config.ts';
import { one, type DB } from '../../db/db.ts';
import { exportWorkspace } from './export.ts';
import { backfillLogPath, backfillTwistFiles } from './files-backfill.ts';
import { assertTwistSyncOff, loadTwistDump } from './load.ts';

function readToken(values: { keychain?: string; 'token-env'?: string }): string {
  if (values.keychain) {
    return execFileSync('security', ['find-generic-password', '-s', values.keychain, '-w'], { encoding: 'utf8' }).trim();
  }
  const name = values['token-env'] ?? 'TWIST_TOKEN';
  const token = process.env[name]?.trim();
  if (!token) throw new Error('No Twist token: set ' + name + ' or pass --keychain <service>');
  return token;
}

function throttled(prefix: string) {
  let last = 0;
  return (p: { step: string; done: number; total: number }) => {
    const t = Date.now();
    if (p.done !== p.total && t - last < 1000) return;
    last = t;
    console.error(prefix + ' ' + p.step + ' ' + p.done + '/' + p.total);
  };
}

export const importTwistCommand = {
  usage:
    'import-twist --workspace <id|new> [--dump <dir>] [--out <dir>] [--since <unix ts>] [--refresh] [--twist-workspace <id>] [--keychain <service> | --token-env <VAR>] [--cookie-env <VAR>] [--link-existing-users]',
  async run(db: DB, args: string[]) {
    const { values } = parseArgs({
      args,
      options: {
        workspace: { type: 'string' },
        dump: { type: 'string' },
        out: { type: 'string' },
        since: { type: 'string' },
        refresh: { type: 'boolean', default: false },
        'twist-workspace': { type: 'string' },
        keychain: { type: 'string' },
        'token-env': { type: 'string' },
        'cookie-env': { type: 'string' },
        'link-existing-users': { type: 'boolean', default: false },
      },
    });
    if (!values.workspace) throw new Error('--workspace <id|new> is required');
    if (values.dump && values.refresh) throw new Error('--refresh reads everything from Twist again, so it does not go with --dump');
    const target = values.workspace === 'new' ? 'new' : Number(values.workspace);
    if (target !== 'new' && (!Number.isSafeInteger(target) || target <= 0)) throw new Error('--workspace must be a workspace id or "new"');
    if (target !== 'new') assertTwistSyncOff(db, target);
    const config = loadConfig();
    let dumpDir = values.dump;
    if (!dumpDir) {
      dumpDir = values.out ?? path.join(config.dataDir, 'imports', 'twist-' + Date.now());
      const started = performance.now();
      await exportWorkspace({
        token: readToken(values),
        cookie: values['cookie-env'] ? process.env[values['cookie-env']] : undefined,
        outDir: dumpDir,
        workspaceId: values['twist-workspace'] ? Number(values['twist-workspace']) : undefined,
        since: values.since ? Number(values.since) : undefined,
        refresh: values.refresh,
        onProgress: throttled('export'),
      });
      console.error('export finished in ' + Math.round((performance.now() - started) / 1000) + 's: ' + dumpDir);
    }
    const started = performance.now();
    const result = await loadTwistDump(db, {
      dumpDir, dataDir: config.dataDir, publicUrl: config.publicUrl, quotaBytes: config.workspaceQuotaBytes, workspaceId: target, linkExistingUsers: values['link-existing-users'], onProgress: throttled('load'),
    });
    const { workspaceId, complete, incomplete, notListed, unlinkedUsers, attachments, counts } = result;
    console.log(JSON.stringify({ workspaceId, seconds: Math.round(performance.now() - started) / 1000, complete, incomplete, notListed, unlinkedUsers, attachments, counts }, null, 2));
    if (notListed.threads || notListed.conversations) {
      console.error(notListed.threads + ' threads and ' + notListed.conversations + " conversations imported earlier aren't in the lists Twist gives this account now. They're still here.");
    }
    if (!complete) {
      console.error('import incomplete: ' + incomplete.join('; ') + '. Re-run the export to fetch the missing parts.');
      process.exitCode = 1;
    }
  },
};

async function readCookie(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('--cookie-stdin reads the cookie from a pipe, so it is never typed into a terminal that echoes it. See docs/importing-from-twist.md.');
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error('--cookie-stdin: more than 64 KB on stdin; expected one cookie line');
  }
  const cookie = raw.split(/\r?\n/)[0]!.trim();
  if (!cookie) throw new Error('--cookie-stdin: stdin was empty');
  return cookie;
}

export const backfillTwistFilesCommand = {
  usage:
    'backfill-twist-files --workspace <id> [--dry-run | --cookie-stdin] [--max-bytes <n>[K|M|G]] [--inline-before <ISO date>] [--allow-posts <file>] [--concurrency <1-4>] [--limit <copies>] [--log <file>]  (copies Twist uploads still served from files.twist.com into this server; the cookie is read from stdin for this run only)',
  async run(db: DB, args: string[]) {
    const { values } = parseArgs({
      args,
      options: {
        workspace: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        'cookie-stdin': { type: 'boolean', default: false },
        'max-bytes': { type: 'string' },
        'inline-before': { type: 'string' },
        'allow-posts': { type: 'string' },
        concurrency: { type: 'string' },
        limit: { type: 'string' },
        log: { type: 'string' },
      },
    });
    const workspaceId = Number(values.workspace);
    if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0) throw new Error('--workspace <id> is required');
    if (!one(db, 'SELECT 1 FROM workspaces WHERE id = ?', workspaceId)) throw new Error('No workspace ' + workspaceId);
    const count = (name: string, v: string | undefined) => {
      if (v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error('--' + name + ' must be a positive whole number');
      return n;
    };
    let maxBytes: number | undefined;
    if (values['max-bytes'] !== undefined) {
      const m = /^(\d+)([KMG]?)$/i.exec(values['max-bytes']);
      if (!m || Number(m[1]) <= 0) throw new Error('--max-bytes must be a positive whole number, optionally with K, M or G');
      maxBytes = Number(m[1]) * 1024 ** ' KMG'.indexOf((m[2] || ' ').toUpperCase());
    }
    let inlineBefore: number | undefined;
    if (values['inline-before'] !== undefined) {
      const t = Date.parse(values['inline-before']);
      if (!Number.isFinite(t)) throw new Error('--inline-before must be a date, for example 2026-11-27T00:00:00Z');
      if (t > Date.now()) throw new Error('--inline-before is in the future: a cutoff after now would let links written today through');
      inlineBefore = Math.floor(t / 1000);
    }
    // Posts an admin reviewed: one line per post, copied from review.allow in an earlier summary or log
    // (thread:12@<baseline>); # starts a comment. The baseline ties the allow to the reviewed post.
    let allowPosts: Set<string> | undefined;
    if (values['allow-posts'] !== undefined) {
      allowPosts = new Set();
      for (const [i, raw] of readFileSync(values['allow-posts'], 'utf8').split(/\r?\n/).entries()) {
        const line = raw.replace(/#.*/, '').trim();
        if (!line) continue;
        if (!/^(thread|comment|message):[1-9]\d*@[0-9a-f]{40}:[0-9a-f]{40}$/.test(line)) {
          throw new Error(`--allow-posts line ${i + 1}: expected an entry from review.allow, such as thread:12@<baseline>`);
        }
        allowPosts.add(line);
      }
    }
    const config = loadConfig();
    // The cookie is one person's Twist session, so it lives for this run only: never in the
    // environment, a file or the log.
    const cookie = values['cookie-stdin'] && !values['dry-run'] ? await readCookie() : undefined;
    const result = await backfillTwistFiles(db, {
      workspaceId,
      dataDir: config.dataDir,
      publicUrl: config.publicUrl,
      quotaBytes: config.workspaceQuotaBytes,
      cookie,
      dryRun: values['dry-run'],
      concurrency: count('concurrency', values.concurrency),
      limit: count('limit', values.limit),
      maxBytes,
      inlineBefore,
      allowPosts,
      logPath: values.log ?? backfillLogPath(config.dataDir, workspaceId),
      onProgress: (() => {
        let last = 0;
        return (p: { done: number; total: number; bytes: number }) => {
          const t = Date.now();
          if (p.done !== p.total && t - last < 5000) return;
          last = t;
          console.error('files ' + p.done + '/' + p.total + ', ' + Math.round(p.bytes / 1048576) + ' MB stored');
        };
      })(),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.failed || result.stoppedEarly) process.exitCode = 1;
  },
};
