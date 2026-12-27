import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../../api/client.ts';
import type { AccountDeletion } from '../../api/types.ts';
import { BRAND } from '../../brand.ts';
import { signedOut } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { PasswordConfirmDialog } from '../../ui/PasswordConfirmDialog.tsx';
import { Section } from './common.tsx';
import { formatList, t } from '../../i18n/index.ts';

const names = (list: { name: string }[]) => formatList(list.map((w) => w.name));

// Twist's Delete account. Posts stay under a deleted user; a team's only admin has to hand over or delete first.
export function DeleteAccount() {
  const me = useStore((s) => s.me)!;
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const [impact, setImpact] = useState<AccountDeletion | null>(null);
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    if (!asking) return;
    let live = true;
    setImpact(null);
    setLoadError('');
    api.accountDeletion().then((i) => live && setImpact(i), () => live && setLoadError(t('settings.deleteAccount.couldnTCheckYour')));
    return () => { live = false; };
  }, [asking]);
  const remove = async (password: string | undefined) => {
    await api.deleteAccount(password);
    signedOut();
    navigate('/login', { replace: true, state: { deleted: me.email } });
  };
  const blocked = !!impact?.blockedBy.length || !!loadError || !impact;
  return (
    <Section title={t('settings.deleteAccount.deleteAccount')} description={t('settings.deleteAccount.byDeletingYourAccount', { name: BRAND.name })}>
      <div className="row"><button type="button" className="btn btn-danger" onClick={() => setAsking(true)}>{t('settings.deleteAccount.deleteMyAccount')}</button></div>
      <PasswordConfirmDialog open={asking} onClose={() => setAsking(false)} title={t('settings.deleteAccount.deleteAccount')} confirmLabel={t('settings.deleteAccount.deleteMyAccount')} blocked={blocked}
        wrongPassword={t('settings.deleteAccount.couldnTDeleteYour')} onConfirm={remove}>
        <p>{t('settings.deleteAccount.areYouSureYou', { name: BRAND.name })}</p>
        <p>{t('settings.deleteAccount.thisWillImmediatelyDelete', { name: BRAND.name })} <strong>{me.email}</strong>{t('settings.deleteAccount.youLlLoseAccess')}</p>
        <p>{t('settings.deleteAccount.thisIsWhatTo')}</p>
        <ul>
          <li>{t('settings.deleteAccount.contentYouPostedIn')}</li>
          <li>{t('settings.deleteAccount.integrationsThatYouInstalled')}</li>
        </ul>
        {impact?.blockedBy.length ? <p className="field-error" role="alert">{t('settings.deleteAccount.youReTheOnly', { names: names(impact.blockedBy) })}</p> : null}
        {impact?.willDelete.length ? <p>{t('settings.deleteAccount.youReTheOnly2', { names: names(impact.willDelete) })} {impact.willDelete.length > 1 ? t('settings.deleteAccount.thoseTeamsAre') : t('settings.deleteAccount.thatTeamIs')} {t('settings.deleteAccount.deletedWithYourAccount')}</p> : null}
        {loadError ? <p className="field-error" role="alert">{loadError}</p> : null}
      </PasswordConfirmDialog>
    </Section>
  );
}
