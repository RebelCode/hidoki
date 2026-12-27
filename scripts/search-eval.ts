// Measures search relevance and speed against a real or generated Hidoki database.
//   node scripts/search-eval.ts --db <hidoki.db> --queries <queries.json> --workspace <id> --user <id> [--sort newest]
// queries.json: [{ "q": "half-remembered words", "threadId": 123, "type": "typo" }]
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    queries: { type: 'string' },
    workspace: { type: 'string' },
    user: { type: 'string' },
    sort: { type: 'string' },
    runs: { type: 'string', default: '5' },
    misses: { type: 'boolean', default: false },
    // Another build of search-index.ts to compare against, such as a copy of the previous version.
    impl: { type: 'string' },
  },
});
if (!values.db || !values.queries || !values.workspace || !values.user) throw new Error('--db, --queries, --workspace and --user are required');

type Case = { q: string; threadId: number; type?: string };
const cases = JSON.parse(readFileSync(values.queries, 'utf8')) as Case[];
const { searchContent } = (await import(values.impl ? new URL(values.impl, `file://${process.cwd()}/`).href : '../server/src/services/search-index.ts')) as typeof import('../server/src/services/search-index.ts');
const db = new DatabaseSync(values.db, { readOnly: true });
const base = { userId: Number(values.user), workspaceId: Number(values.workspace), limit: 30, ...(values.sort ? { sort: values.sort } : {}) };
const search = (q: string) => searchContent(db, { ...base, q } as Parameters<typeof searchContent>[1]);

// The rank the web shows: one row per thread, in first-appearance order.
function threadRank(q: string, threadId: number): number {
  const seen: number[] = [];
  for (const r of search(q)) {
    const key = r.threadId ?? -r.id;
    if (!seen.includes(key)) seen.push(key);
  }
  const i = seen.indexOf(threadId);
  return i < 0 ? Infinity : i + 1;
}

const ranks = cases.map((c) => ({ ...c, rank: threadRank(c.q, c.threadId) }));
const share = (n: number) => ranks.filter((r) => r.rank <= n).length;
const pct = (n: number) => Math.round((1000 * n) / ranks.length) / 10;

// Speed: every eval query plus broad one- and two-word queries that match a large share of the index.
const stress = ['report', 'export', 'the', 'update', 'api', 'image', 'export data', 'invoice number', 'kestrel dashboard', 'the report is not working'];
const timed = [...cases.map((c) => c.q), ...stress];
for (const q of timed) search(q);
// Wall time includes whatever else the machine is doing; CPU time is this process's own work.
const wall: number[] = [];
const cpu: number[] = [];
for (let run = 0; run < Number(values.runs); run++) {
  for (const q of timed) {
    const c0 = process.cpuUsage();
    const t0 = performance.now();
    search(q);
    wall.push(performance.now() - t0);
    const c = process.cpuUsage(c0);
    cpu.push((c.user + c.system) / 1000);
  }
}
const at = (xs: number[], p: number) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! * 10) / 10;
};

console.log(JSON.stringify({
  queries: ranks.length,
  top1: share(1), top1Pct: pct(share(1)),
  top3: share(3), top3Pct: pct(share(3)),
  top10: share(10), top10Pct: pct(share(10)),
  notFound: ranks.filter((r) => r.rank === Infinity).length,
  timedQueries: timed.length * Number(values.runs),
  wallMs: { p50: at(wall, 0.5), p95: at(wall, 0.95), max: at(wall, 1) },
  cpuMs: { p50: at(cpu, 0.5), p95: at(cpu, 0.95), max: at(cpu, 1) },
}, null, 2));
if (values.misses) {
  for (const r of ranks.filter((x) => x.rank > 1)) console.log(String(r.rank).padStart(8), r.type ?? '', '|', r.q);
}
