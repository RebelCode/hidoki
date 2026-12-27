import { ApiError, request } from '../../api/client.ts';
import type { Id } from '../../api/types.ts';
import { t } from '../../i18n/index.ts';
import { formatDay, relativeTime } from '../../lib/time.ts';
import { errorMessage } from '../../store/actions.ts';

export type Hold = 'author_removed' | 'not_allowed' | 'not_member' | 'archived' | 'read_only';
export type WordpressOrgPlugin = {
  id: Id; channelId: Id; slug: string; name: string; url: string; topics: boolean; reviews: boolean; paused: boolean;
  status: 'ok' | 'retrying' | 'failing' | 'gone' | 'on_hold' | 'paused'; onHold: Hold | null; checkedAt: number | null; failingSince: number | null;
};
export type Picked = { channelId: Id; topics: boolean; reviews: boolean };

const base = (ws: Id) => `/workspaces/${ws}/integrations/wordpress-org/plugins`;
export const wordpressOrgApi = {
  list: (ws: Id) => request<{ data: WordpressOrgPlugin[] }>('GET', base(ws)).then((r) => r.data),
  add: (ws: Id, input: Picked & { plugin: string }) => request<WordpressOrgPlugin>('POST', base(ws), input),
  update: (ws: Id, id: Id, input: Partial<Picked & { paused: boolean }>) => request<WordpressOrgPlugin>('PATCH', `${base(ws)}/${id}`, input),
  remove: (ws: Id, id: Id) => request<unknown>('DELETE', `${base(ws)}/${id}`),
};

const HELD: Record<Hold, () => string> = {
  author_removed: () => t('admin.wordpressOrg.held.author_removed'),
  not_allowed: () => t('admin.wordpressOrg.held.not_allowed'),
  not_member: () => t('admin.wordpressOrg.held.not_member'),
  archived: () => t('admin.wordpressOrg.held.archived'),
  read_only: () => t('admin.wordpressOrg.held.read_only'),
};

// How the last check went, and whether it needs someone to do something.
export function pluginStatus(p: WordpressOrgPlugin, now?: number): { text: string; tone: 'ok' | 'quiet' | 'warning' } {
  switch (p.status) {
    case 'paused': return { text: t('admin.wordpressOrg.paused'), tone: 'quiet' };
    case 'on_hold': return { text: HELD[p.onHold!](), tone: 'warning' };
    case 'gone': return { text: t('admin.wordpressOrg.gone'), tone: 'warning' };
    case 'failing': return { text: t('admin.wordpressOrg.failing', { date: formatDay(p.failingSince!) }), tone: 'warning' };
    case 'retrying': return { text: t('admin.wordpressOrg.retrying'), tone: 'quiet' };
    case 'ok': return { text: t('admin.wordpressOrg.checked', { time: relativeTime(p.checkedAt!, now) }), tone: 'ok' };
  }
}

// Saving a held plugin makes whoever saves it the person it posts for, which is what these are waiting for.
export const canResume = (p: WordpressOrgPlugin) => p.paused || p.onHold === 'author_removed' || p.onHold === 'not_allowed' || p.onHold === 'not_member';

export const kindsText = (p: Pick<Picked, 'topics' | 'reviews'>) =>
  p.topics && p.reviews ? t('admin.wordpressOrg.both') : p.topics ? t('admin.wordpressOrg.topics') : t('admin.wordpressOrg.reviews');

export function wordpressOrgError(e: unknown): string {
  switch (e instanceof ApiError ? e.code : '') {
    case 'wordpress_org_address': return t('admin.wordpressOrg.error.address');
    case 'wordpress_org_not_found': return t('admin.wordpressOrg.error.notFound');
    case 'wordpress_org_unavailable': return t('admin.wordpressOrg.error.unavailable');
    case 'wordpress_org_exists': return t('admin.wordpressOrg.error.exists');
    case 'too_many_wordpress_org': return t('admin.wordpressOrg.error.tooMany');
    case 'archived': return t('admin.wordpressOrg.error.archived');
    default: return errorMessage(e);
  }
}
