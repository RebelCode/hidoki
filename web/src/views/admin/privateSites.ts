import { ApiError, request } from '../../api/client.ts';
import type { Id } from '../../api/types.ts';
import { t } from '../../i18n/index.ts';
import { errorMessage } from '../../store/actions.ts';

export type PrivateSite = { id: Id; name: string; origin: string; createdAt: number };

const base = (ws: Id) => `/workspaces/${ws}/integrations/private-sites`;
export const privateSitesApi = {
  list: (ws: Id) => request<{ data: PrivateSite[] }>('GET', base(ws)).then((r) => r.data),
  add: (ws: Id, input: { name: string; origin: string; token: string }) => request<PrivateSite>('POST', base(ws), input),
  remove: (ws: Id, id: Id) => request<unknown>('DELETE', `${base(ws)}/${id}`),
};

export function privateSiteError(e: unknown): string {
  switch (e instanceof ApiError ? e.code : '') {
    case 'private_site_address': return t('admin.privateSites.error.address');
    case 'private_site_exists': return t('admin.privateSites.error.exists');
    default: return errorMessage(e);
  }
}
