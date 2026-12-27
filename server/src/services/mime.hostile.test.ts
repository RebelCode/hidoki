import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanSubject, htmlToText, parseMail, parseRecipients } from './mime.ts';

// The inputs a security review measured stalling the server for seconds to minutes. Each must now
// parse in well under 100 ms.
const LIMIT_MS = 100;
const RUNS = 3;

// The fastest of a few runs counts, so a busy machine pausing one run doesn't fail the test; a
// parser that is really slow on the input is slow on every run.
function timed<T>(label: string, fn: () => T, limit = LIMIT_MS): T {
  let out = fn();
  let best = Infinity;
  for (let i = 0; i < RUNS && best >= limit; i++) {
    const start = performance.now();
    out = fn();
    best = Math.min(best, performance.now() - start);
  }
  assert.ok(best < limit, `${label} took ${best.toFixed(1)} ms at best of ${RUNS} runs`);
  return out;
}

const mail = (head: string[], body: string) => Buffer.from([...head, '', body].join('\r\n'), 'latin1');

// Folded encoded words, every line under 78 characters, that decode to one long run of spaces.
const spaceWords = (lines: number) => Array.from({ length: lines }, () => ' =?utf-8?b?' + Buffer.from(' '.repeat(39)).toString('base64') + '?=').join('\r\n');

test('an address header of encoded spaces parses in linear time', () => {
  const raw = mail(['From:' + spaceWords(60), 'To:' + spaceWords(60), 'Cc:' + spaceWords(60), 'Content-Type: text/plain'], 'hi');
  const m = timed('spaces in From', () => parseMail(raw));
  assert.equal(m.from, null);
  timed('spaces in recipients', () => parseRecipients(raw));
  const quoted = mail(['From: "' + ' '.repeat(3000) + '" <' + 'a'.repeat(1000) + '@' + ' '.repeat(3000), 'Content-Type: text/plain'], 'hi');
  timed('unclosed quote and angle in From', () => parseMail(quoted));
});

test('addresses still read the usual shapes', () => {
  const m = parseMail(mail([
    'From: "Doe, Ann" <Ann@Example.com>',
    'To: plain@example.com, Bob <bob@example.com>; "Cy \\"C\\"" <cy@example.com>, undisclosed-recipients:;',
    'Cc: <not an address>, x y z@example.com (comment)',
    'Content-Type: text/plain'], 'hi'));
  assert.equal(m.from, 'ann@example.com');
  assert.equal(m.fromName, 'Doe, Ann');
  assert.deepEqual(m.recipients, ['plain@example.com', 'bob@example.com', 'cy@example.com', 'z@example.com']);
});

test('html of repeated or unclosed tags converts in linear time', () => {
  const size = 1024 * 1024;
  for (const [label, chunk] of [['<head', '<head'], ['<script>', '<script>'], ['<', '<'], ['<li', '<li x'], ['<blockquote>', '<blockquote>'], ['spaces', ' '], ['&', '&abc']] as const) {
    const html = chunk.repeat(Math.ceil(size / chunk.length));
    timed(label + ' (htmlToText)', () => htmlToText(html));
    const raw = mail(['From: a@example.com', 'Content-Type: text/html'], html);
    timed(label + ' (html-only mail)', () => parseMail(raw));
  }
  assert.equal(htmlToText('<html><head><title>T</title></head><body><p>Hello <b>world</b></p><script>x()</script><blockquote>old<blockquote>older</blockquote></blockquote><ul><li>one</li></ul></body>'), 'Hello world\n- one');
  assert.equal(htmlToText('<head><title>No end tag'), 'No end tag');
  assert.equal(htmlToText('<header>Kept</header>&amp; &#x41;&#66; &nbsp;x   \n\n\n\nend'), 'Kept& AB  x\n\nend');
});

test('a big message nested to the depth limit is walked without copying it at each level', () => {
  const depth = 8;
  const leaf = 'x'.repeat(76) + '\r\n';
  const body = leaf.repeat(Math.floor((24 * 1024 * 1024) / leaf.length));
  let part = 'Content-Type: application/octet-stream; name=big.bin\r\n\r\n' + body;
  for (let i = 0; i < depth; i++) part = `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n${part}\r\n--b${i}--\r\n`;
  const raw = Buffer.from('From: a@example.com\r\n' + part, 'latin1');
  const before = process.memoryUsage().rss;
  const m = timed('24 MB nested 8 deep', () => parseMail(raw), 1000);
  assert.equal(m.attachments.length, 1);
  assert.ok(m.attachments[0]!.data.length >= body.length - 2);
  const grew = (process.memoryUsage().rss - before) / 1024 / 1024;
  assert.ok(grew < 400, `memory grew ${grew.toFixed(0)} MB`);
});

test('boundary-like lines and long subjects cost linear time', () => {
  const lines = mail(['From: a@example.com', 'Content-Type: multipart/mixed; boundary=a'], '--a\r\nContent-Type: text/plain\r\n\r\n' + '--a'.repeat(400_000) + '\r\n--a--');
  timed('a line of boundary markers', () => parseMail(lines));
  const subject = 'Re' + ' '.repeat(60_000) + 'x';
  timed('a reply prefix of spaces', () => cleanSubject(subject));
  assert.equal(cleanSubject('Re: Fwd [2] : RE:Plans'), 'Plans');
  const head = mail(['From: a@example.com', 'Subject: ' + 'Re'.padEnd(60_000, ' ') + 'x', 'Content-Type: text/plain'], 'hi');
  timed('a long subject header', () => parseMail(head));
});
