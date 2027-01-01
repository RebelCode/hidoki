import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizePath } from './billing/guard.ts';
import { linkTargets, MAX_POLISH_CHARS } from './butler/polish.ts';
import { plainSummary } from './butler/summary.ts';
import { mentionsIn, mentionsOut } from './compat/wire.ts';
import { rewriteContent, type RewriteContext } from './importers/twist/load.ts';
import { trimUrl } from './importers/twist/files-backfill.ts';
import { quoted } from './integrations/github-activity.ts';
import { parseFeed } from './integrations/wporg-feed.ts';
import { htmlToMarkdown, oneLine } from './integrations/wporg-text.ts';
import { scrubThreadLinks } from './routes/transcript.ts';
import { withoutLinkLines } from './services/content.ts';
import { asksQuestion } from './services/inbox-triage.ts';
import { parseMentions, referencedThreadIds } from './services/mentions.ts';
import { slackPost } from './services/slack-format.ts';
import { toTwistContent, type LinkContext } from './sync/twist/content.ts';
import { embeddedFileUrls } from './sync/twist/files.ts';

// Every place that reads a whole post, page or model answer with a pattern, given the longest text it
// can be handed, made to be as slow as possible. All of them run on the event loop.
const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
const POST = 100_000;
// 8,192 tokens of model output, at a generous 6 characters a token.
const ANSWER = 50_000;
const PATH = 16_000;
const HOOK = 256 * 1024;
const FEED = 2 * 1024 * 1024;

const importing: RewriteContext = { lookup: () => undefined, threadChannels: new Map(), sourceWorkspaceId: 1, workspaceId: 1, publicUrl: 'https://h.app' };
const syncing = { db: { prepare: () => ({ get: () => undefined }) }, workspaceId: 1, twistWorkspaceId: 1, publicUrl: 'https://h.app' } as unknown as LinkContext;

const readers: Record<string, { size: number; read: (text: string) => unknown }> = {
  parseMentions: { size: POST, read: parseMentions },
  referencedThreadIds: { size: POST, read: (t) => referencedThreadIds(t, 1, 'https://h.app') },
  mentionsOut: { size: POST, read: mentionsOut },
  mentionsIn: { size: POST, read: mentionsIn },
  rewriteContent: { size: POST, read: (t) => rewriteContent(t, importing) },
  toTwistContent: { size: POST, read: (t) => toTwistContent(syncing, t) },
  embeddedFileUrls: { size: POST, read: embeddedFileUrls },
  trimUrl: { size: POST, read: trimUrl },
  scrubThreadLinks: { size: POST, read: (t) => scrubThreadLinks(t, () => false) },
  withoutLinkLines: { size: POST, read: (t) => withoutLinkLines(t, [{ label: 'View', url: 'https://h.app' }]) },
  asksQuestion: { size: POST, read: asksQuestion },
  plainSummary: { size: ANSWER, read: plainSummary },
  linkTargets: { size: MAX_POLISH_CHARS * 2, read: linkTargets },
  normalizePath: { size: PATH, read: normalizePath },
  slackPost: { size: HOOK, read: (text) => slackPost({ text }) },
  'slackPost, plain text': { size: HOOK, read: (text) => slackPost({ blocks: [{ type: 'header', text: { text } }], attachments: [{ fallback: text }] }) },
  'slackPost, rich text': { size: HOOK, read: (text) => slackPost({ blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text, style: { bold: true } }] }, { type: 'rich_text_preformatted', elements: [{ type: 'text', text }] }] }] }) },
  parseFeed: { size: FEED, read: (t) => parseFeed(`<rss><channel><title>[x]</title>${t}`, 'topics') },
  'parseFeed, one item': { size: FEED, read: (t) => parseFeed(`<rss><channel><title>[x]</title><item><link>https://wordpress.org/support/topic/x/</link><pubDate>1 Jan 2026</pubDate><title>${t.replaceAll('<', '&lt;').slice(0, FEED)}</title><description><![CDATA[${t.replaceAll(']]>', '')}]]></description></item></channel></rss>`, 'reviews') },
  htmlToMarkdown: { size: POST, read: (t) => htmlToMarkdown(t, 'https://h.app') },
  'htmlToMarkdown, no limit': { size: POST, read: (t) => htmlToMarkdown(t, 'https://h.app', Infinity) },
  'a GitHub post': { size: POST, read: (t) => quoted(t, 'https://h.app') },
  oneLine: { size: FEED, read: (t) => oneLine(t, 200) },
};

// A GitHub runner takes about three times as long as a laptop. A pattern that backtracks still takes far longer.
const tooSlow = process.env.CI ? 1500 : 500;
// CPU time, so a busy machine doesn't count against the reader.
const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

// Reads the same as the pattern it replaced on ordinary text.
test('links to threads out of sight go, and everything else stays', () => {
  const scrub = (text: string) => scrubThreadLinks(text, (id) => id === 1);
  const at = (id: number) => `https://h.app/w/9/ch/8/t/${id}`;
  assert.equal(scrub(`[Pay cuts](${at(2)}) and [Lunch](${at(1)})`), `[unavailable thread] and [Lunch](${at(1)})`);
  assert.equal(scrub(`see (${at(2)}#c4). Then ${at(1)}, /w/9/ch/8/t/3!`), `see ([unavailable thread]). Then ${at(1)}, [unavailable thread]`);
  assert.equal(scrub(`${at(1)}?next=/w/9/ch/8/t/2 ${at(2)}?next=/w/9/ch/8/t/1`), '[unavailable thread] [unavailable thread]');
  assert.equal(scrub('[ ] todo [x] done [docs](https://example.com/w/a) https://example.com'), '[ ] todo [x] done [docs](https://example.com/w/a) https://example.com');
});

test('mentions convert to and from the Twist form', () => {
  const here = '[Ann](mention://user/7) [Ops [on call]](mention://group/1) [Team](mention://group/12) [x](https://example.com)';
  const there = '[Ann](twist-mention://7) [Ops [on call]](twist-group-mention://2000000001) [Team](twist-group-mention://12) [x](https://example.com)';
  assert.equal(mentionsOut(here), there);
  assert.equal(mentionsIn('[Ann](twist-mention://7) [Everyone](twist-group-mention://2000000001)'), '[Ann](mention://user/7) [Everyone](mention://group/1)');
});

const units = ['[', '![', '[[a](mention://user/1)', '\\[a\\](twist-mention://1)', '| a\n|-\n', '- ', '](', '[](', '[](mention://user/', '![](https://files.twist.com/', '](/w/1/ch/1', '<', '<a', '`', '```x', '*a ', ' *a', '_', '(', ')',
  '.', 'a.', 'a-', 'a', ' ', 'a ', '\n', '/', '//', 'https://', 'https://a/w/', '/w/1/ch/1/t/', 'data:', 'www.', '&#', '&a', '\\', '"', '!', '1', '-', '>', '*', '~a ', '&lt;', '<https://a|', '```',
  '<p>', '<li>', '<ul>', '</ul>', '<blockquote>', '<br>', '<pre>', '<pre></pre>', '<code>', '<code>a</code>', '<script>', '<!--', '<![CDATA[', ']]>', '<item>', '<title>', '<a href="https://a">', '<a href="', '<p>Replies: 1</p>', '[a'];

for (const [name, { size, read }] of Object.entries(readers)) {
  test(`${name} reads hostile text quickly`, () => {
    let slowest = { ms: 0, unit: '' };
    for (const unit of units) {
      for (const text of [fill(unit, size), `${fill(unit, size - 1)}\n`, `${fill(unit, size - 1)}q`, `https://${fill(unit, size - 9)}q`,
        `${fill(unit, size - 60)}[a](mention://user/1) [b](twist-mention://1) /w/1/ch/1/t/1`]) {
        const started = cpuMs();
        read(text);
        const ms = cpuMs() - started;
        if (ms > slowest.ms) slowest = { ms, unit };
      }
    }
    assert.ok(slowest.ms < tooSlow, `${name} took ${Math.round(slowest.ms)} ms on repeated ${JSON.stringify(slowest.unit)}`);
  });
}
