import { useState } from 'react';
import { api } from '../../api/client.ts';
import { setBlocked } from '../../lib/safety.ts';
import { useStore } from '../../store/store.ts';
import { Avatar } from '../../ui/Avatar.tsx';
import { Section, ResourceView, useResource } from './common.tsx';
import { t } from '../../i18n/index.ts';

export function BlockedUsers() {
  const users = useStore((s) => s.users);
  const [busy, setBusy] = useState<number | null>(null);
  const r = useResource(() => api.blockedUsers(), []);
  const unblock = async (id: number) => {
    setBusy(id);
    const done = await setBlocked(id, false);
    if (!done) setBusy(null);
  };
  return (
    <Section title={t('safety.blockedUsers')} description={t('safety.blockedUsersHint')}>
      <ResourceView r={r}>
        {(blocked) => blocked.length === 0 ? (
          <p className="muted">{t('safety.noBlocked')}</p>
        ) : (
          <ul className="rows">
            {blocked.map((b) => (
              <li key={b.userId} className="item-row">
                <Avatar user={users[b.userId]} size="s" noAway />
                <div className="item-main"><span className="item-title">{b.name}</span></div>
                <button type="button" className="btn btn-s" disabled={busy === b.userId} onClick={() => void unblock(b.userId)}>{t('safety.unblock')}</button>
              </li>
            ))}
          </ul>
        )}
      </ResourceView>
    </Section>
  );
}
