import type { Channel } from '../api/types.ts';
import { t } from '../i18n/index.ts';

// The alerts channels a person has joined and that aren't archived, by name: the side menu's Alerts
// section and the Alerts page both list these.
export function joinedAlertChannels(channels: Record<string, Channel>): Channel[] {
  return Object.values(channels).filter((c) => c.alerts && c.isMember && !c.archived).sort((a, b) => a.name.localeCompare(b.name));
}

// "Deploys", "Deploys and Billing", "Deploys, Billing and Uptime", then "Deploys, Billing and 3 more".
export function alertChannelList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length > 3) return t('lists.alertsMore', { list: names.slice(0, 2).join(', '), count: names.length - 2 });
  return t('lists.alertsJoin', { list: names.slice(0, -1).join(', '), last: names[names.length - 1]! });
}
