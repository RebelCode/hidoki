import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { exportWorkspace } from './export.ts';

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    workspace: { type: 'string' },
    since: { type: 'string' },
    refresh: { type: 'boolean', default: false },
    keychain: { type: 'string' },
    concurrency: { type: 'string' },
  },
});

if (!values.out) {
  console.error('usage: export-cli.ts --out <dir> [--workspace <id>] [--since <unix ts>] [--refresh] [--keychain <service>]');
  process.exit(2);
}

const token = values.keychain
  ? execFileSync('security', ['find-generic-password', '-s', values.keychain, '-w'], { encoding: 'utf8' }).trim()
  : process.env.TWIST_TOKEN;
if (!token) {
  console.error('set TWIST_TOKEN or pass --keychain <service>');
  process.exit(2);
}

let last = '';
const manifest = await exportWorkspace({
  token,
  outDir: values.out,
  workspaceId: values.workspace ? Number(values.workspace) : undefined,
  since: values.since ? Number(values.since) : undefined,
  refresh: values.refresh,
  concurrency: values.concurrency ? Number(values.concurrency) : undefined,
  cookie: process.env.TWIST_COOKIE,
  onProgress: ({ step, done, total }) => {
    const line = `${step} ${done}/${total}`;
    if ((done % 100 === 0 || done === total) && line !== last) console.error((last = line));
  },
});
console.log(
  JSON.stringify(
    {
      status: manifest.status,
      counts: manifest.counts,
      incomplete: Object.fromEntries(Object.entries(manifest.incomplete).map(([k, v]) => [k, Object.keys(v).length])),
      warnings: manifest.warnings,
      deletions: { threads: manifest.deletions.threads.length, conversations: manifest.deletions.conversations.length },
      verification: {
        comments: { ...manifest.verification.comments, mismatchSample: undefined },
        messages: { ...manifest.verification.messages, mismatchSample: undefined },
      },
      files: manifest.files,
    },
    null,
    2,
  ),
);
