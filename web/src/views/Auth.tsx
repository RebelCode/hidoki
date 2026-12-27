import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { api, ApiError, request } from '../api/client.ts';
import type { InvitePreview, PasswordResetResult, User, Workspace } from '../api/types.ts';
import { BRAND } from '../brand.ts';
import { boot, errorMessage, login, logout, setMe, signedOut } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { CONFIRMATION_TEXT, inboxLink } from '../lib/mailInbox.ts';
import { passwordResetLead } from './settings/credentials.ts';
import { PasswordInput } from '../ui/PasswordInput.tsx';
import { SignInButtons } from '../ui/SignInButtons.tsx';
import { isProvider, opensForgotPassword, type Provider } from '../lib/signIn.ts';
import { AuthLoading, AuthScene } from './AuthLoading.tsx';
import { t } from '../i18n/index.ts';

function AuthFrame({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · ${BRAND.name}`;
  }, [title]);
  return (
    <AuthScene>
      <div className="auth-card">
        <h1>{title}</h1>
        {lead && <p className="auth-lead">{lead}</p>}
        {children}
      </div>
    </AuthScene>
  );
}

function ForgotPassword({ initialEmail, onBack }: { initialEmail: string; onBack: () => void }) {
  const [email, setEmail] = useState(initialEmail);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.requestPasswordReset(email.trim());
      setSent(email.trim());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthFrame title={t('auth.resetYourPassword')} lead={t('auth.weLlEmailYou')}>
      {sent ? (
        <div className="stack">
          <p role="status">{t('auth.ifThereSAn')} <strong>{sent}</strong>{t('auth.aResetLinkIs')}</p>
          <p className="muted small">{t('auth.nothingArrivedThisServer')}</p>
          <button type="button" className="btn btn-l" onClick={onBack}>{t('auth.backToSignIn')}</button>
        </div>
      ) : (
        <form className="stack" onSubmit={submit}>
          <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></label>
          {error && <p className="field-error" role="alert">{error}</p>}
          <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.sending') : t('auth.sendResetLink')}</button>
          <button type="button" className="btn btn-ghost" onClick={onBack}>{t('auth.backToSignIn')}</button>
        </form>
      )}
    </AuthFrame>
  );
}

type SetupStatus = { needsSetup: boolean; setupCodeRequired?: boolean; signupAllowed?: boolean; signInProviders?: string[] };

function useSetupStatus() {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  useEffect(() => {
    request<SetupStatus>('GET', '/setup-status').then(setStatus, () => setStatus(null));
  }, []);
  return status;
}

// The Google and Apple sign-in the server has turned on; none until the status has loaded.
const providersOf = (status: SetupStatus | null): Provider[] => (status?.signInProviders ?? []).filter(isProvider);

export function LoginPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const status = useSetupStatus();
  const [forgot, setForgot] = useState(() => opensForgotPassword(location.search, location.state));
  const [email, setEmail] = useState((location.state as { email?: string } | null)?.email ?? '');
  const deleted = (location.state as { deleted?: string } | null)?.deleted;
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await login(email.trim(), password);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const backToSignIn = () => {
    setForgot(false);
    // Drops the forgot flag from the address and the history entry, so a reload stays on the sign-in form.
    const params = new URLSearchParams(location.search);
    params.delete('forgot');
    const search = params.toString();
    const { forgot: _, ...state } = (location.state ?? {}) as Record<string, unknown>;
    navigate({ pathname: location.pathname, search: search ? '?' + search : '' }, { replace: true, state });
  };
  if (forgot) return <ForgotPassword initialEmail={email} onBack={backToSignIn} />;
  return (
    <AuthFrame title={t('auth.signIn')} lead={t('auth.pickUpWhereYour')}>
      {deleted && <p className="banner banner-info" role="status">{t('auth.theAccountAt', { name: BRAND.name })} <strong>{deleted}</strong> {t('auth.hasBeenDeleted')}</p>}
      <SignInButtons providers={providersOf(status)} start={{ next: (location.state as { next?: string } | null)?.next, from: '/login' }} />
      <form className="stack" onSubmit={submit}>
        <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></label>
        <div className="field">
          <span className="field-label field-label-row"><label htmlFor="signin-password">{t('auth.password')}</label><button type="button" className="link-btn" onClick={() => setForgot(true)}>{t('auth.forgotPassword')}</button></span>
          <PasswordInput id="signin-password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.signingIn') : t('auth.signIn')}</button>
      </form>
      {status?.signupAllowed && <p className="muted small center-text">{t('auth.newHere')} <Link to="/signup">{t('auth.createAnAccount')}</Link></p>}
      {/* Absolute, so a self-hosted server links to the product site too. */}
      <p className="muted small center-text">{t('auth.newTo', { name: BRAND.name })} <a href="https://hidoki.app">{t('auth.seeWhatItIs')}</a></p>
    </AuthFrame>
  );
}

export function SetupPage() {
  const status = useSetupStatus();
  const [form, setForm] = useState({ name: '', email: '', password: '', workspaceName: '', setupCode: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [codeError, setCodeError] = useState('');
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setCodeError('');
    try {
      const { setupCode, ...rest } = form;
      await request('POST', '/setup', { ...rest, name: form.name.trim(), email: form.email.trim(), workspaceName: form.workspaceName.trim(), ...(status?.setupCodeRequired !== false ? { setupCode: setupCode.trim() } : {}) });
      await boot();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_setup_code') setCodeError(err.message);
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthFrame title={t('auth.setUp', { name: BRAND.name })} lead={t('auth.createTheFirstAdmin')}>
      <form className="stack" onSubmit={submit}>
        {status?.setupCodeRequired !== false && (
          <label className="field">
            <span className="field-label">{t('auth.setupCode')}</span>
            <input className="input mono" value={form.setupCode} onChange={set('setupCode')} required autoFocus autoComplete="off" spellCheck={false} placeholder={t('auth.xxxxXxxxXxxx')} aria-invalid={!!codeError} aria-describedby="code-hint" />
            {codeError ? <span className="field-error" role="alert">{codeError}</span> : <span className="field-hint" id="code-hint">{t('auth.findTheSetupCode')}</span>}
          </label>
        )}
        <label className="field"><span className="field-label">{t('auth.workspaceName')}</span><input className="input" value={form.workspaceName} onChange={set('workspaceName')} required placeholder={t('auth.eGAcme')} maxLength={80} /></label>
        <label className="field"><span className="field-label">{t('auth.yourName')}</span><input className="input" autoComplete="name" value={form.name} onChange={set('name')} required maxLength={80} /></label>
        <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" autoComplete="email" value={form.email} onChange={set('email')} required /></label>
        <label className="field">
          <span className="field-label">{t('auth.password')}</span>
          <PasswordInput autoComplete="new-password" value={form.password} onChange={set('password')} required minLength={8} aria-describedby="pw-hint" />
          <span className="field-hint" id="pw-hint">{t('auth.atLeast8Characters')}</span>
        </label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.creating') : t('auth.createWorkspace')}</button>
      </form>
    </AuthFrame>
  );
}

function LinkProblem({ title, children, again }: { title: string; children: ReactNode; again?: { to: string; label: string } }) {
  return (
    <AuthFrame title={title} lead="">
      <p>{children}</p>
      {again && <Link className="btn btn-primary btn-l" to={again.to}>{again.label}</Link>}
      <Link className="btn btn-l" to="/login">{t('auth.goToSignIn')}</Link>
    </AuthFrame>
  );
}

export function ResetPage() {
  const { token = '' } = useParams();
  const authed = useStore((s) => s.auth === 'authed');
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [done, setDone] = useState<PasswordResetResult | null>(null);
  const mismatch = confirm.length > 0 && confirm !== password;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setError('');
    try {
      setDone((await api.confirmPasswordReset(token, password)) ?? { ok: true });
      if (authed) signedOut();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_token') setInvalid(true);
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (invalid) return <LinkProblem title={t('auth.thisLinkHasExpired')}>{t('auth.resetLinksWorkOnce')}</LinkProblem>;
  if (done) {
    return (
      <AuthFrame title={t('auth.passwordSet')} lead={passwordResetLead(done)}>
        <button type="button" className="btn btn-primary btn-l" onClick={() => navigate('/login', { replace: true })}>{t('auth.signIn')}</button>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={t('auth.chooseANewPassword')} lead={t('auth.afterThisYouLl')}>
      <form className="stack" onSubmit={submit}>
        <label className="field"><span className="field-label">{t('auth.newPassword')}</span><PasswordInput autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus aria-describedby="reset-hint" /><span className="field-hint" id="reset-hint">{t('auth.atLeast8Characters')}</span></label>
        <label className="field"><span className="field-label">{t('auth.repeatIt')}</span><PasswordInput autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required aria-invalid={mismatch} />{mismatch && <span className="field-error">{t('auth.theTwoPasswordsDon')}</span>}</label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-l" disabled={busy || mismatch}>{busy ? t('auth.saving') : t('auth.setPassword')}</button>
      </form>
    </AuthFrame>
  );
}

const ROLE_TEXT = { get ADMIN() { return t('auth.roleAdmin'); }, get USER() { return t('auth.roleMember'); }, get GUEST() { return t('auth.roleGuest'); } } as const;

export function InvitePage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const me = useStore((s) => s.me);
  const authed = useStore((s) => s.auth === 'authed');
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [problem, setProblem] = useState<{ title: string; text: string } | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needsLogin, setNeedsLogin] = useState(false);
  const status = useSetupStatus();
  const invitePath = '/invite/' + token;
  // Your confirmed extra addresses, which an invite may be sent to as well as your primary email.
  const [extras, setExtras] = useState<string[] | null>(null);

  useEffect(() => {
    setExtras(null);
    if (!authed) return;
    let live = true;
    api.listEmails().then((r) => live && setExtras(r.emails.map((x) => x.email.toLowerCase())), () => live && setExtras([]));
    return () => {
      live = false;
    };
  }, [authed, me?.id]);

  useEffect(() => {
    api.invitePreview(token).then(setPreview, (e) => {
      if (e instanceof ApiError && e.code === 'invite_used') setProblem({ title: t('auth.thisInviteWasAlready'), text: t('auth.signInWithThe') });
      else if (e instanceof ApiError && e.code === 'invite_expired') setProblem({ title: t('auth.thisInviteHasExpired'), text: t('auth.invitesLast7Days') });
      else if (e instanceof ApiError && e.status === 404) setProblem({ title: t('auth.thisInviteLinkIsn'), text: t('auth.checkThatYouCopied') });
      else setProblem({ title: t('auth.couldnTOpenThis'), text: errorMessage(e) });
    });
  }, [token]);

  const accept = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await api.acceptInvite(token, authed ? undefined : { name: name.trim(), password });
      await boot();
      navigate(`/w/${res.workspace.id}/inbox`, { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'login_required') setNeedsLogin(true);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (problem) return <LinkProblem title={problem.title}>{problem.text}</LinkProblem>;
  if (!preview) return <AuthLoading />;

  const lead = preview.invitedBy
    ? t('auth.inviteLeadBy', { who: preview.invitedBy.name, workspace: preview.workspace.name, role: ROLE_TEXT[preview.role] })
    : t('auth.inviteLeadAnon', { workspace: preview.workspace.name, role: ROLE_TEXT[preview.role] });

  if (authed && me) {
    const invited = preview.email.toLowerCase();
    if ((me.email ?? '').toLowerCase() !== invited && extras === null) return <AuthLoading />;
    const mismatch = (me.email ?? '').toLowerCase() !== invited && !extras!.includes(invited);
    return (
      <AuthFrame title={t('auth.join', { name: preview.workspace.name })} lead={lead}>
        {mismatch ? (
          <div className="stack">
            <p>{t('auth.thisInviteIsFor')} <strong>{preview.email}</strong>{t('auth.butYouReSigned')} <strong>{me.email}</strong>.</p>
            <button type="button" className="btn btn-primary btn-l" onClick={() => void logout().then(() => navigate('/invite/' + token, { replace: true }))}>{t('auth.signOutAndContinue')}</button>
          </div>
        ) : (
          <div className="stack">
            {error && <p className="field-error" role="alert">{error}</p>}
            <button type="button" className="btn btn-primary btn-l" onClick={() => void accept()} disabled={busy}>{busy ? t('auth.joining') : t('auth.join', { name: preview.workspace.name })}</button>
          </div>
        )}
      </AuthFrame>
    );
  }

  if (preview.accountExists || needsLogin) {
    return (
      <AuthFrame title={t('auth.join', { name: preview.workspace.name })} lead={lead}>
        <p>{needsLogin && error ? error : <>{t('auth.thereSAlreadyAn')} <strong>{preview.email}</strong>{t('auth.signInAndYou')}</>}</p>
        <SignInButtons providers={providersOf(status)} start={{ invite: token, next: invitePath, from: invitePath }} />
        <Link className="btn btn-primary btn-l" to="/login" state={{ next: '/invite/' + token, email: preview.email }}>{t('auth.signInToAccept')}</Link>
        <p className="muted small">{t('auth.neverSetAPassword')} <Link to="/login" state={{ next: '/invite/' + token, email: preview.email, forgot: true }}>{t('auth.getAResetLink')}</Link>{t('auth.thenOpenThisInvite')}</p>
      </AuthFrame>
    );
  }


  return (
    <AuthFrame title={t('auth.join', { name: preview.workspace.name })} lead={lead}>
      {preview.importUnconfirmed && <p className="auth-note">{t('auth.importUnconfirmed')}</p>}
      {/* Claiming imported messages goes through the form, which proves the email by the invite itself. */}
      {!preview.claimsImportedAccount && <SignInButtons providers={providersOf(status)} start={{ invite: token, next: invitePath, from: invitePath }} />}
      <form className="stack" onSubmit={accept}>
        {preview.claimsImportedAccount && <p className="auth-note">{t('auth.yourTeamSImport')}</p>}
        <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" value={preview.email} readOnly autoComplete="username" /></label>
        <label className="field"><span className="field-label">{t('auth.yourName')}</span><input className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} autoFocus /></label>
        <label className="field"><span className="field-label">{t('auth.chooseAPassword')}</span><PasswordInput autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required aria-describedby="inv-hint" /><span className="field-hint" id="inv-hint">{t('auth.atLeast8Characters')}</span></label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.joining') : t('auth.createAccountAndJoin')}</button>
      </form>
    </AuthFrame>
  );
}

export function SignupPage() {
  const status = useSetupStatus();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState('');
  const [again, setAgain] = useState(false);
  const submit = async (e: { preventDefault(): void }, resend = false) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request('POST', '/signup', { email: (resend ? sent : email).trim() });
      setSent((resend ? sent : email).trim());
      setAgain(resend);
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'signup_disabled' ? t('auth.thisServerDoesnT') : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthFrame title={t('auth.createAnAccount')} lead={t('auth.startWithYourEmail')}>
      {!sent && <SignInButtons providers={providersOf(status)} start={{ from: '/signup' }} />}
      {sent ? (
        <div className="stack">
          <p role="status">{t('auth.check')} <strong>{sent}</strong> {t('auth.forALinkTo')}</p>
          <a className="btn btn-primary btn-l" href={inboxLink(sent)} target="_blank" rel="noreferrer">{CONFIRMATION_TEXT.open}</a>
          <button type="button" className="btn btn-l" disabled={busy} onClick={(e) => submit(e, true)}>{busy ? t('auth.sending') : again ? CONFIRMATION_TEXT.resent : CONFIRMATION_TEXT.resend}</button>
          {error && <p className="field-error" role="alert">{error}</p>}
          <Link className="btn btn-ghost btn-l" to="/login">{t('auth.backToSignIn')}</Link>
        </div>
      ) : (
        <form className="stack" onSubmit={submit}>
          <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></label>
          {error && <p className="field-error" role="alert">{error}</p>}
          <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.sending') : t('auth.sendLink')}</button>
          <p className="muted small center-text">{t('auth.alreadyHaveAnAccount')} <Link to="/login">{t('auth.signIn')}</Link></p>
        </form>
      )}
    </AuthFrame>
  );
}

// After signing up with Google or Apple: the account exists, and its first workspace gets a name here.
export function NewWorkspacePage() {
  const navigate = useNavigate();
  const me = useStore((s) => s.me);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const ws = await api.createWorkspace(name.trim());
      await boot();
      navigate(`/w/${ws.id}/inbox`, { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <AuthFrame title={t('auth.nameYourWorkspace')} lead={t('auth.youReSignedIn')}>
      <form className="stack" onSubmit={submit}>
        {me?.email && <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" value={me.email} readOnly autoComplete="username" /></label>}
        <label className="field"><span className="field-label">{t('auth.workspaceName')}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} placeholder={t('auth.eGAcme')} autoFocus /></label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.creating') : t('auth.createWorkspace')}</button>
      </form>
      <p className="muted small center-text">{t('auth.invitedToATeam')}</p>
    </AuthFrame>
  );
}

export function VerifySignupPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const [info, setInfo] = useState<{ email: string } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [form, setForm] = useState({ name: '', password: '', workspaceName: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    request<{ email: string; expiresAt: number }>('GET', '/signup/' + encodeURIComponent(token)).then(setInfo, () => setInvalid(true));
  }, [token]);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await request<{ user: User; workspace: Workspace }>('POST', '/signup/complete', { token, name: form.name.trim(), password: form.password, workspaceName: form.workspaceName.trim() });
      await boot();
      navigate(`/w/${res.workspace.id}/inbox`, { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_token') setInvalid(true);
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (invalid) return <LinkProblem title={t('auth.thisLinkHasExpired')} again={{ to: '/signup', label: CONFIRMATION_TEXT.resend }}>{t('auth.signUpLinksWork')}</LinkProblem>;
  if (!info) return <AuthLoading />;
  return (
    <AuthFrame title={t('auth.finishSigningUp')} lead={t('auth.nameYourWorkspaceAnd')}>
      <form className="stack" onSubmit={submit}>
        <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" value={info.email} readOnly autoComplete="username" /></label>
        <label className="field"><span className="field-label">{t('auth.yourName')}</span><input className="input" autoComplete="name" value={form.name} onChange={set('name')} required maxLength={100} autoFocus /></label>
        <label className="field"><span className="field-label">{t('auth.chooseAPassword')}</span><PasswordInput autoComplete="new-password" minLength={8} value={form.password} onChange={set('password')} required aria-describedby="su-hint" /><span className="field-hint" id="su-hint">{t('auth.atLeast8Characters')}</span></label>
        <label className="field"><span className="field-label">{t('auth.workspaceName')}</span><input className="input" value={form.workspaceName} onChange={set('workspaceName')} required maxLength={100} placeholder={t('auth.eGAcme')} /></label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.creating') : t('auth.createWorkspace')}</button>
      </form>
    </AuthFrame>
  );
}

export function ConfirmEmailPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const authed = useStore((s) => s.auth === 'authed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [done, setDone] = useState<{ email: string; signedIn: boolean } | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await request<{ user: User }>('POST', '/me/email/confirm', { token });
      let signedIn = false;
      if (authed) {
        try {
          const me = await api.me();
          setMe(me.user);
          signedIn = true;
        } catch {
          signedOut();
        }
      }
      setDone({ email: res.user.email ?? '', signedIn });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_token') setInvalid(true);
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (invalid) return <LinkProblem title={t('auth.thisLinkNoLonger')}>{t('auth.theChangeWasAlready')}</LinkProblem>;
  if (done) {
    return (
      <AuthFrame title={t('auth.emailChanged')} lead={t('auth.yourAccountNowUses', { email: done.email })}>
        {done.signedIn
          ? <button type="button" className="btn btn-primary btn-l" onClick={() => navigate('/settings', { replace: true })}>{t('auth.backToYourAccount')}</button>
          : <>
              <p className="muted">{t('auth.otherDevicesWereSigned')}</p>
              <button type="button" className="btn btn-primary btn-l" onClick={() => navigate('/login', { replace: true, state: { email: done.email } })}>{t('auth.signIn')}</button>
            </>}
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={t('auth.confirmYourNewEmail')} lead={t('auth.confirmingSwitchesYourSign')}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <button type="button" className="btn btn-primary btn-l" onClick={() => void confirm()} disabled={busy}>{busy ? t('auth.confirming') : t('auth.confirmNewEmail')}</button>
    </AuthFrame>
  );
}

// A team's shareable invite link. Signed in, it adds you; otherwise you ask for an email invite, which
// proves the address before an account exists.
export function JoinPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const authed = useStore((s) => s.auth === 'authed');
  const [team, setTeam] = useState<{ id: number; name: string } | null>(null);
  const [problem, setProblem] = useState('');
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    api.joinPreview(token).then((p) => setTeam(p.workspace), (e) => setProblem(e instanceof ApiError && e.status === 404 ? t('auth.thisInviteLinkIsn2') : errorMessage(e)));
  }, [token]);
  const join = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api.joinByLink(token);
      await boot();
      navigate('/w/' + res.workspace.id + '/inbox', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const ask = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.requestJoin(token, email.trim());
      setSent(email.trim());
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'invite_unavailable' ? t('auth.thisServerCanT') : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (problem) return <LinkProblem title={t('auth.thisLinkDoesnT')}>{problem}</LinkProblem>;
  if (!team) return <AuthLoading />;
  if (authed) {
    return (
      <AuthFrame title={t('auth.join', { name: team.name })} lead={t('auth.openAsAMember', { name: team.name })}>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="button" className="btn btn-primary btn-l" onClick={() => void join()} disabled={busy}>{busy ? t('auth.joining') : t('auth.join', { name: team.name })}</button>
      </AuthFrame>
    );
  }
  if (sent) return <AuthFrame title={t('auth.checkYourEmail')} lead={t('auth.ifCanJoinYour', { sent, name: team.name })}><Link className="btn btn-l" to="/login">{t('auth.goToSignIn')}</Link></AuthFrame>;
  return (
    <AuthFrame title={t('auth.join', { name: team.name })} lead={t('auth.enterYourEmailAnd')}>
      <form className="stack" onSubmit={ask}>
        <label className="field"><span className="field-label">{t('auth.email')}</span><input className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary btn-l" disabled={busy}>{busy ? t('auth.sending') : t('auth.sendMeAnInvite')}</button>
      </form>
      <p className="muted small">{t('auth.alreadyHaveAnAccount')} <Link to="/login" state={{ next: '/join/' + token }}>{t('auth.signInToJoin')}</Link></p>
    </AuthFrame>
  );
}

export function ConfirmAddedEmailPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const authed = useStore((s) => s.auth === 'authed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [added, setAdded] = useState('');
  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await request<{ email: string }>('POST', '/me/emails/confirm', { token });
      setAdded(res.email);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_token') setInvalid(true);
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (invalid) return <LinkProblem title={t('auth.thisLinkNoLonger')}>{t('auth.itWasAlreadyUsed')}</LinkProblem>;
  if (added) {
    return (
      <AuthFrame title={t('auth.emailAdded')} lead={t('auth.emailLinked', { email: added })}>
        <button type="button" className="btn btn-primary btn-l" onClick={() => navigate(authed ? '/settings' : '/login', { replace: true })}>{authed ? t('auth.backToYourAccount') : t('auth.signIn')}</button>
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={t('auth.addThisEmail')} lead={t('auth.confirmingLinksThisAddress')}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <button type="button" className="btn btn-primary btn-l" onClick={() => void confirm()} disabled={busy}>{busy ? t('auth.confirming') : t('auth.addEmail')}</button>
    </AuthFrame>
  );
}

export function CancelEmailPage() {
  const { token = '' } = useParams();
  const authed = useStore((s) => s.auth === 'authed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [done, setDone] = useState(false);
  const cancel = async () => {
    setBusy(true);
    setError('');
    try {
      await request('POST', '/me/email/cancel', { token });
      setDone(true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_token') setInvalid(true);
      else setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (invalid) return <LinkProblem title={t('auth.nothingToCancel')}>{t('auth.theChangeWasAlready2')}</LinkProblem>;
  if (done) {
    return (
      <AuthFrame title={t('auth.emailChangeCancelled')} lead={t('auth.yourAccountKeepsIts')}>
        <p className="muted">{t('auth.ifYouDidnT')}</p>
        {authed
          ? <Link className="btn btn-primary btn-l" to="/settings/password">{t('auth.changePassword')}</Link>
          : <Link className="btn btn-primary btn-l" to="/login" state={{ forgot: true }}>{t('auth.resetPassword')}</Link>}
      </AuthFrame>
    );
  }
  return (
    <AuthFrame title={t('auth.cancelTheEmailChange')} lead={t('auth.someoneAskedToMove')}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <button type="button" className="btn btn-primary btn-l" onClick={() => void cancel()} disabled={busy}>{busy ? t('auth.cancelling') : t('auth.cancelTheChange')}</button>
    </AuthFrame>
  );
}
