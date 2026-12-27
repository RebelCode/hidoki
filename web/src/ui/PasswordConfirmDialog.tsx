import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from '../api/client.ts';
import { PROVIDER_NAMES, reconfirmProviders, type Logins, type Provider } from '../lib/signIn.ts';
import { errorMessage } from '../store/actions.ts';
import { Dialog } from './Dialog.tsx';
import { PasswordInput } from './PasswordInput.tsx';
import { SignInButtons } from './SignInButtons.tsx';
import { formatList, t } from '../i18n/index.ts';

// Deleting an account or a team asks for the password, as Twist does. A wrong password gets Twist's
// wording; anything else the server says is shown as it is. An account made with Google or Apple has
// no password, so a sign-in in the last 10 minutes confirms it instead.
export function PasswordConfirmDialog({ open, onClose, title, children, confirmLabel, wrongPassword, blocked, onConfirm }: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  wrongPassword: string;
  blocked?: boolean;
  onConfirm: (password: string | undefined) => Promise<void>;
}) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [account, setAccount] = useState<Logins | null>(null);
  const [signInAgain, setSignInAgain] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setSignInAgain(false);
    api.listLogins().then((d) => live && setAccount(d), () => {});
    return () => {
      live = false;
    };
  }, [open]);
  const providers: Provider[] | null = reconfirmProviders(account);
  const close = () => {
    if (busy) return;
    setPassword('');
    setError('');
    onClose();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onConfirm(providers ? undefined : password);
    } catch (err) {
      if (providers && err instanceof ApiError && err.code === 'reauth_required') setSignInAgain(true);
      else setError(err instanceof ApiError && err.code === 'invalid_credentials' ? wrongPassword : errorMessage(err));
      setBusy(false);
    }
  };
  const here = window.location.pathname;
  return (
    <Dialog open={open} onClose={close} title={title} className="dialog-danger">
      <form className="stack danger-form" onSubmit={submit}>
        {children}
        {!blocked && !providers && (
          <label className="field">
            <span className="field-label">{t('ui.passwordConfirmDialog.password')}</span>
            <PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
          </label>
        )}
        {!blocked && providers && signInAgain && (
          <>
            <p role="alert">{t('ui.passwordConfirmDialog.signInAgainWith', { providers: formatList(providers.map((p) => PROVIDER_NAMES[p]), 'disjunction') })}</p>
            <SignInButtons providers={providers} start={{ next: here, from: here }} />
          </>
        )}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={close} disabled={busy}>{t('ui.passwordConfirmDialog.cancel')}</button>
          {!blocked && <button type="submit" className="btn btn-primary btn-danger" disabled={busy || (!providers && !password)}>{busy ? t('ui.passwordConfirmDialog.deleting') : confirmLabel}</button>}
        </div>
      </form>
    </Dialog>
  );
}
