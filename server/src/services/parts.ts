import { z } from 'zod';
import { problem } from '../api/problems.ts';
import { one, type DB } from '../db/db.ts';
import { forbidden } from '../errors.ts';
import { httpUrl, snippet, withoutLinkLines } from './content.ts';

// Structured message parts (API-SPEC 3.12). Markdown content stays canonical: every part has a
// text fallback, and a post sent with parts and no content gets its content built from them.

export const MAX_PARTS = 50;
export const MAX_PARTS_BYTES = 64 * 1024;
const MAX_JSON_FIELD = 8 * 1024;

const label = () => z.string().trim().min(1).max(75);
const actionId = () => z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/, 'Letters, digits and _ . : - only');
const value = () => z.string().max(2000);
// The pattern also keeps out whitespace and control characters, which the URL parser would drop.
const url = () => z.string().max(2048).regex(/^https?:\/\/[^\s\x00-\x1f\x7f]+$/i, { message: 'Must be an http or https URL', abort: true })
  .refine((u) => httpUrl(u) !== null, 'Must be an http or https URL');
const smallJson = () => z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length <= MAX_JSON_FIELD, 'Must be 8 KB of JSON or less');

const button = z.object({
  type: z.literal('button'),
  actionId: actionId(),
  label: label(),
  style: z.enum(['default', 'primary', 'danger']).default('default'),
  value: value().optional(),
  confirm: z.object({ title: label(), text: z.string().max(300).optional(), confirm: label().optional() }).optional(),
});
const linkButton = z.object({ type: z.literal('link_button'), label: label(), url: url() });
const select = z.object({
  type: z.literal('select'),
  actionId: actionId(),
  placeholder: label().optional(),
  options: z.array(z.object({ label: label(), value: value() })).min(1).max(25),
});

export const partSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), markdown: z.string().max(100_000) }),
  z.object({
    type: z.literal('tool_call'),
    id: z.string().min(1).max(100),
    name: z.string().min(1).max(100),
    title: z.string().max(200).default(''),
    input: smallJson().optional(),
    status: z.enum(['pending', 'running', 'done', 'error']),
    output: smallJson().optional(),
    durationMs: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('citation'),
    id: z.string().min(1).max(100),
    title: z.string().max(300),
    url: url().optional(),
    ref: z.object({ type: z.enum(['thread', 'comment', 'message', 'file']), id: z.union([z.number().int().positive(), z.string().min(1).max(64)]) }).optional(),
    quote: z.string().max(2000).optional(),
  }).refine((c) => (c.url === undefined) !== (c.ref === undefined), 'A citation needs a url or a ref, not both'),
  z.object({
    type: z.literal('card'),
    title: z.string().min(1).max(200),
    subtitle: z.string().max(200).optional(),
    body: z.string().max(10_000).optional(),
    fields: z.array(z.object({ label: z.string().min(1).max(100), value: z.string().max(500) })).max(10).optional(),
    imageFileId: z.string().min(1).max(64).optional(),
    accent: z.enum(['default', 'info', 'success', 'warning', 'danger']).optional(),
  }),
  z.object({
    type: z.literal('actions'),
    elements: z.array(z.discriminatedUnion('type', [button, linkButton, select])).min(1).max(5),
  }).refine((a) => {
    const ids = a.elements.flatMap((e) => ('actionId' in e ? [e.actionId] : []));
    return new Set(ids).size === ids.length;
  }, 'Each actionId appears once'),
  z.object({ type: z.literal('approval'), approvalId: z.number().int().positive(), title: z.string().max(300).optional() }),
  // Written by the server only, from a post's poll field. The question and options are copied in so
  // the text fallback (Twist, search, push, email) needs no database. `text` is the post's own words,
  // shown above the poll: as a part of their own, an app without polls would draw them and leave the
  // poll out; this way it knows no part of the post and draws the content, which has both.
  z.object({
    type: z.literal('poll'),
    pollId: z.number().int().positive(),
    question: z.string().max(300),
    options: z.array(z.string().max(100)).max(10),
    text: z.string().optional(),
  }),
]);

export type Part = z.output<typeof partSchema>;

export const partsSchema = z.array(partSchema).min(1).max(MAX_PARTS)
  .refine((parts) => JSON.stringify(parts).length <= MAX_PARTS_BYTES, 'Parts must be 64 KB of JSON or less')
  .refine((parts) => {
    const ids = parts.flatMap((p) => (p.type === 'actions' ? p.elements.flatMap((e) => ('actionId' in e ? [e.actionId] : [])) : []));
    return new Set(ids).size === ids.length;
  }, 'Each actionId appears once in a post');

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

// The Markdown an old client, search, push and the Twist sync see instead of the parts.
export function partsFallback(parts: readonly Part[]): string {
  const blocks: string[] = [];
  const citations: string[] = [];
  for (const p of parts) {
    switch (p.type) {
      case 'text':
        if (p.markdown.trim()) blocks.push(p.markdown.trim());
        break;
      case 'tool_call':
        blocks.push(`Ran ${oneLine(p.title || p.name)}`);
        break;
      case 'citation':
        citations.push(`${citations.length + 1}. ${p.url ? `[${oneLine(p.title) || p.url}](${p.url})` : oneLine(p.title)}`);
        break;
      case 'card':
        blocks.push([`**${oneLine(p.title)}**`, p.subtitle, p.body, ...(p.fields ?? []).map((f) => `${oneLine(f.label)}: ${oneLine(f.value)}`)]
          .filter((l) => l?.trim()).join('\n'));
        break;
      case 'approval':
        blocks.push(`Approval requested: ${oneLine(p.title ?? '') || `#${p.approvalId}`}`);
        break;
      case 'poll':
        if (p.text?.trim()) blocks.push(p.text.trim());
        blocks.push([`Poll: ${oneLine(p.question)}`, ...p.options.map((o) => `- ${oneLine(o)}`)].join('\n'));
        break;
      case 'actions':
        break;
    }
  }
  if (citations.length) blocks.push(citations.join('\n'));
  return blocks.join('\n\n');
}

export type InteractiveElement = { kind: 'button'; value: string | undefined } | { kind: 'select'; values: string[] };

// The buttons and selects a post carries, by actionId.
export function interactiveElements(parts: readonly Part[] | null): Map<string, InteractiveElement> {
  const out = new Map<string, InteractiveElement>();
  for (const p of parts ?? []) {
    if (p.type !== 'actions') continue;
    for (const e of p.elements) {
      if (e.type === 'button') out.set(e.actionId, { kind: 'button', value: e.value });
      if (e.type === 'select') out.set(e.actionId, { kind: 'select', values: e.options.map((o) => o.value) });
    }
  }
  return out;
}

export function readParts(raw: string | null | undefined): Part[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// A post with link buttons repeats them as links in its content, for places that don't draw buttons.
// Previews and search excerpts leave those out.
export function withoutButtons(post: { content: string; parts?: string | null }): string {
  const buttons = (readParts(post.parts) ?? []).flatMap((p) => (p.type === 'actions' ? p.elements.filter((e) => e.type === 'link_button') : []));
  return withoutLinkLines(post.content, buttons);
}

// The preview of a post in a list or a notification.
export const postSnippet = (post: { content: string; parts?: string | null }, max?: number) => snippet(withoutButtons(post), max);

// Stored parts and a version for the JSON a client renders from. A post without parts gains no
// keys, so older clients and their fixtures see the shape they always have.
export function partsJson(row: { parts?: string | null; version?: number }) {
  const parts = readParts(row.parts);
  return parts ? { parts, version: row.version ?? 1 } : {};
}

// An approval part shows a working Approve button, so it may only name the author's own request.
// A poll part can't be sent at all.
export function authorParts(db: DB, authorId: number, content: string, parts: Part[] | undefined) {
  for (const p of parts ?? []) {
    // A poll part only ever comes from the poll field, so a post can't show a poll it didn't create.
    if (p.type === 'poll') {
      const detail = 'Add a poll with the poll field';
      throw problem('validation', { detail, legacy: { status: 400, code: 'validation_error', message: detail } });
    }
    if (p.type !== 'approval') continue;
    if (one<{ requested_by: number }>(db, 'SELECT requested_by FROM approvals WHERE id = ?', p.approvalId)?.requested_by !== authorId) {
      const detail = 'An approval part can only show an approval you requested';
      throw problem('validation', { detail, legacy: { status: 400, code: 'validation_error', message: detail } });
    }
  }
  return resolveParts(one<{ kind: string; bot: number }>(db, 'SELECT kind, bot FROM users WHERE id = ?', authorId) ?? null, content, parts);
}

// The content and parts a write stores. Only agents and integrations may post actions.
export function resolveParts(author: { kind?: string; bot?: number } | null, content: string, parts: Part[] | undefined): { content: string; parts: string | null } {
  if (!parts) return { content, parts: null };
  const kind = author?.kind ?? (author?.bot ? 'integration' : 'human');
  if (kind === 'human' && parts.some((p) => p.type === 'actions')) {
    throw forbidden('Only agents and integrations can post buttons and selects');
  }
  const text = content.trim() ? content : partsFallback(parts);
  if (!text.trim()) {
    throw problem('validation', { detail: 'The post has no text to show', legacy: { status: 400, code: 'validation_error', message: 'The post has no text to show' } });
  }
  return { content: text, parts: JSON.stringify(parts) };
}
