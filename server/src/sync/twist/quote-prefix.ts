import { BRAND } from '../../brand.ts';
import { all, type DB } from '../../db/db.ts';
import { LEGACY_PRODUCT_NAME } from '../../legacy.ts';

const NAME = "\\p{Lu}[\\p{L}\\p{M}'’.-]*";
const VIA = '(?:' + BRAND.name + '|' + LEGACY_PRODUCT_NAME + ')';
// Quote markers at any depth, read in one pass; the label must follow the last one and a space.
const MARKER_RUN = /^(?:> ?)+/;
// After the markers: a name of bounded length with no marker in it, the label, and whatever followed.
const LABEL = new RegExp('^([^>\\n]{1,128}?) via ' + VIA + ':(?: +(.*))?$', 'u');
// Longer lines are left as they are.
const MAX_LINE = 8192;
// Without the workspace's names, a name is one to four capitalised words.
const SHAPED = new RegExp('^' + NAME + '(?: ' + NAME + '){0,3}$', 'u');
const MARKERS = /^(?: {0,3}> ?)*/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

// The names a label can carry in a workspace: its people and agents, past and present.
export function labelNames(db: DB, workspaceId: number): Set<string> {
  return new Set(all<{ name: string }>(db,
    `SELECT name FROM users WHERE id IN (SELECT user_id FROM workspace_users WHERE workspace_id = ? UNION SELECT user_id FROM agents WHERE workspace_id = ?)`,
    workspaceId, workspaceId).map((r) => r.name));
}

// Twist quote replies carry the sender label of a post Hidoki pushed ("> Ann via Hidoki: > text").
// The label goes and the line stays a quote at its depth. A label alone on its line becomes a bare
// quote line when the quote goes on, so the blocks around it stay apart, and goes when it ends the
// quote. Lines in fenced code are left alone. With names, only a label naming one of them counts.
export function stripQuoteLabels(md: string, names?: ReadonlySet<string>): string {
  if (!md.includes(' via ')) return md;
  const lines = md.split('\n');
  const out: string[] = [];
  let fence: { char: string; size: number } | null = null;
  for (const [i, raw] of lines.entries()) {
    if (raw.length > MAX_LINE) {
      out.push(raw);
      continue;
    }
    const cr = raw.endsWith('\r') ? '\r' : '';
    const line = cr ? raw.slice(0, -1) : raw;
    const f = FENCE.exec(line.replace(MARKERS, ''));
    if (fence) {
      if (f && f[1]![0] === fence.char && f[1]!.length >= fence.size && !f[2]!.trim()) fence = null;
      out.push(raw);
      continue;
    }
    if (f && !(f[1]![0] === '`' && f[2]!.includes('`'))) {
      fence = { char: f[1]![0]!, size: f[1]!.length };
      out.push(raw);
      continue;
    }
    const markers = MARKER_RUN.exec(line)?.[0];
    const m = markers?.endsWith('> ') ? LABEL.exec(line.slice(markers.length)) : null;
    if (!markers || !m || !(names ? names.has(m[1]!) : SHAPED.test(m[1]!))) {
      out.push(raw);
      continue;
    }
    const rest = (m[2] ?? '').trim().replace(/^>\s?/, '');
    if (rest) {
      out.push(markers + rest + cr);
      // The old glued form could put a fence right after the label.
      const opened = FENCE.exec(rest);
      if (opened) fence = { char: opened[1]![0]!, size: opened[1]!.length };
    } else if (lines[i + 1]?.startsWith('>')) out.push(markers.trimEnd() + cr);
  }
  return out.join('\n');
}
