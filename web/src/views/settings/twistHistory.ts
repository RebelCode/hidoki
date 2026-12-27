import type { TwistHistory } from '../../api/sync.ts';
import { formatNumber, t } from '../../i18n/index.ts';

export function historyText(h: TwistHistory, formatDate: (at: number) => string): string | null {
  if (!h.missing) return null;
  const count = formatNumber(h.missing);
  if (h.reading) return t('settings.account.olderHistoryStillComing', { count });
  return h.since === null ? t('settings.account.olderHistoryNotRead', { count }) : t('settings.account.olderHistorySince', { count, date: formatDate(h.since) });
}
