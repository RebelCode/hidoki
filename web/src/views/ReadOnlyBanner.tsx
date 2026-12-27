import { Link } from 'react-router';
import type { Id } from '../api/types.ts';
import { t } from '../i18n/index.ts';
import { useReadOnly } from '../store/billing.ts';
import { useStore } from '../store/store.ts';

export function ReadOnlyBanner({ ws }: { ws: Id }) {
  const readOnly = useReadOnly();
  const admin = useStore((s) => s.workspaces.find((w) => w.id === ws)?.role === 'ADMIN');
  if (!readOnly) return null;
  return (
    <div className="readonly-banner" role="status">
      {admin ? (
        <p>{t('billing.readOnlyShort')} <Link to={`/w/${ws}/settings/billing`}>{t('billing.restoreInSettings')}</Link></p>
      ) : (
        <p>{t('billing.readOnly')}</p>
      )}
    </div>
  );
}
