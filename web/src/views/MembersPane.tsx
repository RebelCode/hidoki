import { useState, type FormEvent } from 'react';
import { api } from '../api/client.ts';
import type { Id, Role } from '../api/types.ts';
import { errorMessage, toast } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { CopyField } from './settings/common.tsx';
import { sidebarText } from './channelText.ts';
import { t } from '../i18n/index.ts';

const ROLE: Record<Role, string> = { get ADMIN() { return t('membersPane.admin'); }, get USER() { return t('membersPane.member'); }, get GUEST() { return t('membersPane.guest'); } };

export function InviteDialog({ open, onClose, ws }: { open: boolean; onClose: () => void; ws: Id }) {
  const admin = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'ADMIN' : false));
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('USER');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [link, setLink] = useState<{ email: string; url: string } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await api.createInvite(ws, email.trim(), role);
      if (res.link) setLink({ email: res.invite.email, url: res.link });
      else {
        toast({ message: t('membersPane.inviteEmailedTo', { email: res.invite.email }) });
        onClose();
      }
      setEmail('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const close = () => { setLink(null); setError(''); onClose(); };
  return (
    <Dialog open={open} onClose={close} title={sidebarText.invitePeople} className="dialog-channel">
      <div className="stack cd-form">
        {link ? (
          <div className="reveal" role="status">
            <CopyField label={t('membersPane.inviteLinkFor', { email: link.email })} value={link.url} hint={t('membersPane.shareThisLinkWith')} />
            <div className="row-end"><button type="button" className="btn btn-primary" onClick={close}>{t('membersPane.done')}</button></div>
          </div>
        ) : (
          <form className="stack" onSubmit={submit}>
            <label className="field"><span className="field-label">{t('membersPane.email')}</span><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t('membersPane.nameExampleCom')} required autoFocus /></label>
            {admin && (
              <label className="field"><span className="field-label">{t('membersPane.role')}</span>
                <select className="input" value={role} onChange={(e) => setRole(e.target.value as Role)}>{(['USER', 'GUEST', 'ADMIN'] as Role[]).map((r) => <option key={r} value={r}>{ROLE[r]}</option>)}</select>
              </label>
            )}
            {error && <p className="field-error" role="alert">{error}</p>}
            <div className="row-end">
              <button type="button" className="btn btn-ghost" onClick={close}>{t('membersPane.cancel')}</button>
              <button type="submit" className="btn btn-primary" disabled={busy || !email.trim()}>{busy ? t('membersPane.inviting') : t('membersPane.sendInvite')}</button>
            </div>
          </form>
        )}
      </div>
    </Dialog>
  );
}
