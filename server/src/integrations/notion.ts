import type { Deps } from '../http.ts';
import { call, IntegrationError, seg } from './http.ts';

// The Notion calls Hidoki makes, with an internal integration token. A page or data source shows
// up here only after someone in Notion shares it with the integration ("Connections" on the page).

export const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export type DestinationKind = 'page' | 'data_source';
export type Destination = { kind: DestinationKind; id: string; title: string; url: string | null; titleProperty: string | null };

const MAX_TEXT = 2000;
const MAX_BLOCKS = 100;

const plain = (rich: unknown) => (Array.isArray(rich) ? rich.map((r: any) => (typeof r?.plain_text === 'string' ? r.plain_text : '')).join('') : '');

function titleProperty(properties: unknown): { name: string | null; text: string } {
  for (const [name, p] of Object.entries((properties && typeof properties === 'object' ? properties : {}) as Record<string, any>)) {
    if (p?.type === 'title') return { name, text: plain(p.title) };
  }
  return { name: null, text: '' };
}

function destinationOf(o: any): Destination | null {
  const id = typeof o?.id === 'string' ? o.id : '';
  if (!NOTION_ID.test(id)) return null;
  if (o.object === 'page') {
    const t = titleProperty(o.properties);
    return { kind: 'page', id, title: t.text || 'Untitled', url: typeof o.url === 'string' ? o.url : null, titleProperty: null };
  }
  if (o.object === 'data_source') {
    return { kind: 'data_source', id, title: plain(o.title) || 'Untitled', url: typeof o.url === 'string' ? o.url : null, titleProperty: titleProperty(o.properties).name };
  }
  return null;
}

export async function notionAccount(deps: Deps, token: string): Promise<string> {
  const me = await call(deps, { provider: 'notion', method: 'GET', path: '/v1/users/me', token });
  const name = typeof me?.bot?.workspace_name === 'string' && me.bot.workspace_name ? me.bot.workspace_name : typeof me?.name === 'string' ? me.name : '';
  return name || 'Notion';
}

// Pages and data sources shared with the integration, for an admin to pick from.
export async function notionDestinations(deps: Deps, token: string, query = ''): Promise<Destination[]> {
  const out: Destination[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 3; i++) {
    const body: Record<string, unknown> = { page_size: 100, ...(query ? { query } : {}), ...(cursor ? { start_cursor: cursor } : {}) };
    const res = await call(deps, { provider: 'notion', method: 'POST', path: '/v1/search', token, body });
    for (const o of Array.isArray(res?.results) ? res.results : []) {
      if (o?.archived || o?.in_trash) continue;
      const d = destinationOf(o);
      if (d) out.push(d);
    }
    if (!res?.has_more || typeof res?.next_cursor !== 'string') break;
    cursor = res.next_cursor;
  }
  return out;
}

export async function notionDestination(deps: Deps, token: string, kind: DestinationKind, id: string): Promise<Destination> {
  if (!NOTION_ID.test(id)) throw new IntegrationError('invalid', "That isn't a Notion id");
  const o = await call(deps, { provider: 'notion', method: 'GET', path: kind === 'page' ? `/v1/pages/${seg(id)}` : `/v1/data_sources/${seg(id)}`, token });
  const d = destinationOf(o);
  if (!d || d.kind !== kind) throw new IntegrationError('not_found', "Notion couldn't find that page, or it isn't shared with the integration");
  if (kind === 'data_source' && !d.titleProperty) throw new IntegrationError('invalid', 'That Notion database has no title column');
  return d;
}

// Notion's block vocabulary, built only from plain text: nothing written into a page carries a
// link except the one back to the thread, which the server makes.
type RichText = { type: 'text'; text: { content: string; link?: { url: string } } };
export type Block = { object: 'block'; type: string; [key: string]: unknown };

const chunks = (text: string): RichText[] => {
  const out: RichText[] = [];
  for (let i = 0; i < text.length && out.length < 50; i += MAX_TEXT) out.push({ type: 'text', text: { content: text.slice(i, i + MAX_TEXT) } });
  return out.length ? out : [{ type: 'text', text: { content: '' } }];
};
const block = (type: string, rich: RichText[], extra: Record<string, unknown> = {}): Block => ({ object: 'block', type, [type]: { rich_text: rich, ...extra } });
export const heading = (text: string) => block('heading_2', chunks(text));
export const paragraph = (text: string) => block('paragraph', chunks(text));
export const bullet = (text: string) => block('bulleted_list_item', chunks(text));
export const todo = (text: string) => block('to_do', chunks(text), { checked: false });
export const linkParagraph = (label: string, text: string, url: string) =>
  block('paragraph', [{ type: 'text', text: { content: label } }, { type: 'text', text: { content: text, link: { url } } }]);

export async function createNotionPage(deps: Deps, token: string, dest: { kind: DestinationKind; id: string; titleProperty: string | null }, title: string, blocks: Block[]): Promise<{ id: string; url: string }> {
  const titleRich = chunks(title.slice(0, MAX_TEXT));
  const parent = dest.kind === 'page' ? { type: 'page_id', page_id: dest.id } : { type: 'data_source_id', data_source_id: dest.id };
  const properties = dest.kind === 'page' ? { title: { title: titleRich } } : { [dest.titleProperty ?? 'Name']: { title: titleRich } };
  const res = await call(deps, { provider: 'notion', method: 'POST', path: '/v1/pages', token, body: { parent, properties, children: blocks.slice(0, MAX_BLOCKS) } });
  const id = typeof res?.id === 'string' ? res.id : '';
  const url = typeof res?.url === 'string' && res.url.startsWith('https://') ? res.url : '';
  if (!id || !url) throw new IntegrationError('failed', "Notion didn't say where the page went");
  return { id, url };
}
