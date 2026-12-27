import { Worker } from 'node:worker_threads';

// A small MIME reader for inbound mail: text/plain with a text/html fallback, base64 and
// quoted-printable bodies, RFC 2047 headers and attachments. It works on latin1 strings so the
// bytes survive until a part's charset is known.

export type MailAttachment = { fileName: string; mime: string; data: Buffer };

export type ParsedMail = {
  from: string | null;
  fromName: string;
  recipients: string[];
  subject: string;
  messageId: string | null;
  authentication: string;
  text: string;
  attachments: MailAttachment[];
  skippedAttachments: number;
};

export const MAX_MIME_PARTS = 200;
export const MAX_MIME_DEPTH = 8;
export const MAX_ATTACHMENTS = 20;
// Mail comes from anyone, so every input is capped before it is read: the head of a message or part,
// each address header, the subject, and the text kept from a plain or html body.
export const MAX_HEAD = 64 * 1024;
export const MAX_ADDRESS_HEADER = 4 * 1024;
export const MAX_SUBJECT = 2000;
export const MAX_TEXT = 1024 * 1024;

type Headers = Map<string, string[]>;
type Param = { value: string; params: Map<string, string> };

function splitHead(raw: string): { head: string; body: string } {
  if (/^\r?\n/.test(raw)) return { head: '', body: raw.replace(/^\r?\n/, '') };
  const m = /\r?\n\r?\n/.exec(raw);
  if (!m) return { head: raw, body: '' };
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

function parseHeaders(head: string): Headers {
  const out: Headers = new Map();
  const unfolded = (head.length > MAX_HEAD ? head.slice(0, MAX_HEAD) : head).replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i < 1) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    const list = out.get(name) ?? [];
    list.push(line.slice(i + 1).trim());
    out.set(name, list);
  }
  return out;
}

const first = (h: Headers, name: string) => h.get(name)?.[0];

function decodeBytes(bytes: Buffer, charset: string | undefined): string {
  try {
    return new TextDecoder((charset ?? 'utf-8').trim().replace(/^"|"$/g, '').toLowerCase() || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const hexValue = (c: number) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

export function decodeQuotedPrintable(input: string, soft = true): Buffer {
  const out = Buffer.allocUnsafe(input.length);
  let n = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    if (ch === 0x3d) {
      // "=" at the end of a line is a soft line break.
      if (soft && input.charCodeAt(i + 1) === 10) {
        i += 1;
        continue;
      }
      if (soft && input.charCodeAt(i + 1) === 13 && input.charCodeAt(i + 2) === 10) {
        i += 2;
        continue;
      }
      const hi = hexValue(input.charCodeAt(i + 1));
      const lo = hexValue(input.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        out[n++] = hi * 16 + lo;
        i += 2;
        continue;
      }
    }
    out[n++] = ch & 0xff;
  }
  return out.subarray(0, n);
}

// "=?utf-8?B?...?=" words in a header. Whitespace between two encoded words is dropped.
export function decodeWords(value: string): string {
  const raw = value.replace(/(\?=)\s+(?==\?)/g, '$1');
  return raw.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (_m, cs: string, enc: string, text: string) => {
    const charset = cs.split('*')[0];
    const bytes = enc.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : decodeQuotedPrintable(text.replace(/_/g, ' '), false);
    return decodeBytes(bytes, charset);
  });
}

// Header bytes arrive as latin1; a raw UTF-8 header (SMTPUTF8) is read back from those bytes.
const headerText = (v: string) => decodeWords(/[\x80-\xff]/.test(v) ? Buffer.from(v, 'latin1').toString('utf8') : v);

function parseParam(value: string | undefined): Param {
  const params = new Map<string, string>();
  if (!value) return { value: '', params };
  const parts: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '"' && value[i - 1] !== '\\') quoted = !quoted;
    if (ch === ';' && !quoted) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  const pieces = new Map<string, Map<number, string>>();
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq < 1) continue;
    let key = p.slice(0, eq).trim().toLowerCase();
    let val = p.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    const cont = /^(.+?)\*(\d+)(\*?)$/.exec(key);
    const ext = key.endsWith('*');
    if (cont) key = cont[1]! + (cont[3] ? '*' : '');
    else if (ext) key = key.slice(0, -1) + '*';
    const slot = pieces.get(key) ?? new Map<number, string>();
    slot.set(cont ? Number(cont[2]) : 0, val);
    pieces.set(key, slot);
  }
  for (const [key, slot] of pieces) {
    const joined = [...slot.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]).join('');
    if (key.endsWith('*')) {
      const m = /^([^']*)'[^']*'(.*)$/.exec(joined);
      const bytes = decodeQuotedPrintable((m ? m[2]! : joined).replace(/%([0-9a-fA-F]{2})/g, '=$1'), false);
      params.set(key.slice(0, -1), decodeBytes(bytes, m?.[1] || 'utf-8'));
    } else if (!params.has(key)) {
      params.set(key, headerText(joined));
    }
  }
  return { value: parts[0]!.trim().toLowerCase(), params };
}

function decodeBody(body: string, encoding: string | undefined): Buffer {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (enc === 'quoted-printable') return decodeQuotedPrintable(body);
  return Buffer.from(body, 'latin1');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };

const SKIPPED_TAGS = new Set(['script', 'style', 'head']);
const LINE_END_TAGS = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table']);

// One pass over the tags with indexOf, never a regex across the document, so the time stays linear in
// the input whatever it holds. Script, style and head blocks and quoted blockquotes are dropped.
export function htmlToText(input: string): string {
  const html = input.length > MAX_TEXT ? input.slice(0, MAX_TEXT) : input;
  const out: string[] = [];
  const quotes: number[] = [];
  // Where the next closing tag of each skipped kind is, so an unclosed one is searched for once.
  const closeAt = new Map<string, number>();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) out.push(html.slice(i, lt));
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      out.push(html.slice(lt));
      break;
    }
    i = gt + 1;
    const tag = /^(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(lt + 1, Math.min(gt, lt + 20)));
    if (!tag) continue;
    const closing = tag[1] === '/';
    const name = tag[2]!.toLowerCase();
    if (SKIPPED_TAGS.has(name)) {
      if (closing) continue;
      let at = closeAt.get(name);
      if (at === undefined || (at !== -1 && at < i)) {
        const re = new RegExp(`</${name}\\s*>`, 'gi');
        re.lastIndex = i;
        at = re.exec(html)?.index ?? -1;
        closeAt.set(name, at);
      }
      // An unclosed head is left in, the way a browser reads it.
      if (at !== -1) i = html.indexOf('>', at) + 1;
      continue;
    }
    if (name === 'blockquote') {
      if (!closing) quotes.push(out.length);
      else if (quotes.length) out.length = quotes.pop()!;
    } else if (name === 'br') {
      out.push('\n');
    } else if (closing && LINE_END_TAGS.has(name)) {
      out.push('\n');
    } else if (!closing && name === 'li') {
      out.push('- ');
    }
  }
  const h = out.join('').replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,32});/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isInteger(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
  return h.split('\n').map(trimLineEnd).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function trimLineEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) end--;
  return end === line.length ? line : line.slice(0, end);
}

type Collected = { text: string | null; html: string | null; attachments: MailAttachment[]; skipped: number; parts: number };

function walk(raw: string, depth: number, into: Collected): void {
  if (depth > MAX_MIME_DEPTH || into.parts++ > MAX_MIME_PARTS) return;
  const { head, body } = splitHead(raw);
  const headers = parseHeaders(head);
  const type = parseParam(first(headers, 'content-type') ?? 'text/plain');
  const disp = parseParam(first(headers, 'content-disposition'));
  if (type.value.startsWith('multipart/')) {
    const boundary = type.params.get('boundary');
    if (!boundary) return;
    const marker = '--' + boundary;
    // Each part runs from the line after one boundary line to the newline before the next. The parts
    // are slices of the body, which share its memory, so nesting copies nothing.
    let partStart = -1;
    let from = 0;
    for (;;) {
      const at = body.indexOf(marker, from);
      if (at === -1) break;
      from = at + marker.length;
      if (at > 0 && body.charCodeAt(at - 1) !== 10) continue;
      let k = from;
      const closing = body.startsWith('--', k);
      if (closing) k += 2;
      while (k < body.length && (body.charCodeAt(k) === 32 || body.charCodeAt(k) === 9 || body.charCodeAt(k) === 13)) k++;
      if (k < body.length && body.charCodeAt(k) !== 10) continue;
      if (partStart >= 0) walk(body.slice(partStart, at - 1), depth + 1, into);
      if (closing || into.parts > MAX_MIME_PARTS) return;
      partStart = k + 1;
      from = k;
    }
    if (partStart >= 0 && partStart <= body.length) walk(body.slice(partStart), depth + 1, into);
    return;
  }
  const bytes = (src = body) => decodeBody(src, first(headers, 'content-transfer-encoding'));
  const name = disp.params.get('filename') ?? type.params.get('name');
  const textual = type.value === '' || type.value === 'text/plain' || type.value === 'text/html';
  if (textual && disp.value !== 'attachment' && !name) {
    const html = type.value === 'text/html';
    if ((html ? into.html : into.text) !== null) return;
    // The encoded source is capped too, at a size that still holds MAX_TEXT of ordinary text.
    const decoded = decodeBytes(bytes(body.length > MAX_TEXT * 4 ? body.slice(0, MAX_TEXT * 4) : body), type.params.get('charset'));
    const text = decoded.length > MAX_TEXT ? decoded.slice(0, MAX_TEXT) : decoded;
    if (html) into.html = text;
    else into.text = text;
    return;
  }
  // A logo or image in a signature is inline with a Content-ID and isn't an attachment.
  const embedded = disp.value !== 'attachment' && !name && headers.has('content-id');
  if (embedded) return;
  if (into.attachments.length >= MAX_ATTACHMENTS) {
    into.skipped++;
    return;
  }
  const data = bytes();
  into.attachments.push({ fileName: name ?? (type.value === 'message/rfc822' ? 'message.eml' : 'attachment'), mime: type.value || 'application/octet-stream', data });
}

type Address = { address: string; name: string };

const isAddress = (s: string) => {
  const at = s.indexOf('@');
  return at > 0 && at < s.length - 1;
};

// One entry of an address list: "Name" <a@b>, or a bare a@b anywhere in it.
function addressEntry(entry: string, out: Address[]): void {
  const lt = entry.lastIndexOf('<');
  const gt = lt === -1 ? -1 : entry.indexOf('>', lt);
  const inner = gt === -1 ? '' : entry.slice(lt + 1, gt);
  if (isAddress(inner) && !/[\s<>]/.test(inner)) {
    let name = entry.slice(0, lt).trim();
    if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, '$1').trim();
    out.push({ address: inner.toLowerCase(), name });
    return;
  }
  for (const word of entry.split(/[\s<>"']+/)) if (isAddress(word)) out.push({ address: word.toLowerCase(), name: '' });
}

// Split on the commas and semicolons outside quotes and angle brackets, in one pass: no regex here
// can backtrack, whatever the header holds.
function addresses(value: string | undefined): Address[] {
  if (!value) return [];
  const v = value.length > MAX_ADDRESS_HEADER ? value.slice(0, MAX_ADDRESS_HEADER) : value;
  const out: Address[] = [];
  let start = 0;
  let quoted = false;
  let angle = false;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === '"' && v[i - 1] !== '\\') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === '<') angle = true;
    else if (ch === '>') angle = false;
    else if (!angle && (ch === ',' || ch === ';')) {
      addressEntry(v.slice(start, i), out);
      start = i + 1;
    }
  }
  addressEntry(v.slice(start), out);
  return out;
}

const capped = (v: string | undefined, max: number) => (v && v.length > max ? v.slice(0, max) : v ?? '');

const RECIPIENT_HEADERS = ['to', 'cc', 'delivered-to', 'x-original-to', 'envelope-to', 'x-envelope-to'];

const recipientsOf = (headers: Headers) => [...new Set(RECIPIENT_HEADERS
  .flatMap((n) => (headers.get(n) ?? []).flatMap((v) => addresses(headerText(capped(v, MAX_ADDRESS_HEADER))).map((a) => a.address))))];

const headOf = (raw: Buffer) => parseHeaders(splitHead(raw.toString('latin1', 0, Math.min(raw.length, MAX_HEAD))).head);

// The addresses a message is for, read from its head alone, so mail to no address here is turned
// away before its body is touched.
export const parseRecipients = (raw: Buffer): string[] => recipientsOf(headOf(raw));

export function parseMail(raw: Buffer): ParsedMail {
  const text = raw.toString('latin1');
  const headers = headOf(raw);
  const from = addresses(headerText(capped(first(headers, 'from'), MAX_ADDRESS_HEADER)))[0];
  const into: Collected = { text: null, html: null, attachments: [], skipped: 0, parts: 0 };
  walk(text, 0, into);
  const body = into.text ?? (into.html ? htmlToText(into.html) : '');
  return {
    from: from?.address ?? null,
    fromName: from?.name ?? '',
    recipients: recipientsOf(headers),
    subject: headerText(capped(first(headers, 'subject'), MAX_SUBJECT)).slice(0, MAX_SUBJECT).trim(),
    authentication: (headers.get('authentication-results') ?? []).join(' ').toLowerCase(),
    messageId: first(headers, 'message-id')?.replace(/^<|>$/g, '').trim() || null,
    text: body.replace(/\r\n?/g, '\n'),
    attachments: into.attachments,
    skippedAttachments: into.skipped,
  };
}

export class MailParseError extends Error {}

export type ParseLimits = { timeoutMs: number; maxHeapMb: number; concurrent: number };
export const PARSE_LIMITS: ParseLimits = { timeoutMs: 10_000, maxHeapMb: 256, concurrent: 4 };

let parsing = 0;

// parseMail off the main thread, with a heap cap and a time cap, so no message can stall or crash the
// server. Past the concurrent limit it refuses at once and the provider retries later.
export function parseMailIsolated(raw: Buffer, limits: ParseLimits = PARSE_LIMITS): Promise<ParsedMail> {
  if (parsing >= limits.concurrent) return Promise.reject(new MailParseError('busy'));
  parsing++;
  return new Promise<ParsedMail>((resolve, reject) => {
    const worker = new Worker(new URL('./mime-worker.ts', import.meta.url), {
      workerData: raw,
      resourceLimits: { maxOldGenerationSizeMb: limits.maxHeapMb, maxYoungGenerationSizeMb: Math.min(64, limits.maxHeapMb) },
    });
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      parsing--;
      clearTimeout(timer);
      fn();
      void worker.terminate();
    };
    const timer = setTimeout(() => done(() => reject(new MailParseError('timeout'))), limits.timeoutMs);
    worker.once('message', (m: ParsedMail) => done(() => resolve({
      ...m,
      attachments: m.attachments.map((a) => ({ ...a, data: Buffer.from(a.data.buffer, a.data.byteOffset, a.data.byteLength) })),
    })));
    worker.once('error', (err: Error) => done(() => reject(new MailParseError(err.message))));
    worker.once('exit', (code) => done(() => reject(new MailParseError(`exited with code ${code}`))));
  });
}

// No two whitespace runs meet, so a subject of spaces can't make this backtrack.
const REPLY_PREFIX = /^\s*(?:(?:re|fw|fwd|aw|wg|sv|vs|rv|r|tr)\s*(?:\[\d+\]\s*)?:\s*)+/i;
export const cleanSubject = (s: string) => s.replace(REPLY_PREFIX, '').trim();
