import { BlockedUsers } from './BlockedUsers.tsx';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Navigate, Route, Routes, useSearchParams } from 'react-router';
import { api, ApiError, request } from '../../api/client.ts';
import type { AwayType, Channel, Credential, CredentialResource, ExtraEmails as ExtraEmailList, Id, ImportJob, Session, User } from '../../api/types.ts';
import { BRAND } from '../../brand.ts';
import { AVATAR_ACCEPT, avatarActions, avatarFileError } from '../../lib/avatarActions.ts';
import { AWAY_TITLE, AWAY_VALUE, ownAwayMessage } from '../../lib/away.ts';
import { DATE_FORMAT_LABEL, DATE_FORMATS, getDateFormat, setDateFormat, type DateFormat, getDefaultTeam, getShowFormerMembers, getTimeFormat, getUnreadBadge, homeWorkspace, setDefaultTeam, setShowFormerMembers, setTimeFormat, setUnreadBadge, TIME_FORMAT_LABEL, usePref, type TimeFormat } from '../../lib/prefs.ts';
import { disablePush, enablePush, pushStatus, type PushStatus } from '../../lib/push.ts';
import { DND_TEXT, dndDraft, dndTimeOptions, dndFromDraft, dndSummary, fromLocalInput, isSnoozed, SNOOZE_HOURS, SNOOZE_TEXT, shortWeekday, snoozedUntil, snoozeUntilFor, toLocalInput, WEEK_ORDER } from '../../lib/snooze.ts';
import { clearDnd, clearSnooze, errorMessage, setDnd, setMe, setSnooze, toast } from '../../store/actions.ts';
import { getState, useStore } from '../../store/store.ts';
import { AppearanceControl } from '../../ui/AppearanceControl.tsx';
import { Avatar } from '../../ui/Avatar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { Icon } from '../../ui/Icon.tsx';
import { EmptyState } from '../ListStates.tsx';
import { syncApi, type TwistConnection } from '../../api/sync.ts';
import { JobView } from '../admin/Import.tsx';
import { CONNECT_ERRORS } from '../admin/TwistSync.tsx';
import { ConfirmDialog, CopyField, ResourceView, SaveStatus, Section, formatDate, useResource, useSaver } from './common.tsx';
import { ConnectedApps } from './ConnectedApps.tsx';
import { historyText } from './twistHistory.ts';
import { NotificationLevels } from './NotificationLevels.tsx';
import { ShortcutsSettings } from './Shortcuts.tsx';
import { audienceLabel, channelSummary, EXPIRY_DAYS, expiryText, SCOPE_GROUPS, scopeSummary } from './credentials.ts';
import { PasswordInput } from '../../ui/PasswordInput.tsx';
import { DeleteAccount } from './DeleteAccount.tsx';
import { ProviderLogo, useSignInError } from '../../ui/SignInButtons.tsx';
import { canDisconnect, loginRows, PROVIDER_NAMES, startSignIn, type Logins as LoginList, type Provider } from '../../lib/signIn.ts';
import { formatList, getLocale, isLocale, LOCALES, setLocale, t as tr, useLocale } from '../../i18n/index.ts';

type ProfileKey = 'name' | 'shortName' | 'profession' | 'about' | 'contact';

function useUnsavedGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const fn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', fn);
    return () => window.removeEventListener('beforeunload', fn);
  }, [dirty]);
}

function ProfileField({ me, k, label, type = 'text', required, autoComplete, hint, multiline, maxLength = 100, onDirty }: { me: User; k: ProfileKey; label: string; type?: string; required?: boolean; autoComplete?: string; hint?: string; multiline?: boolean; maxLength?: number; onDirty: (k: string, d: boolean) => void }) {
  const server = (me[k] ?? '') as string;
  const [value, setValue] = useState(server);
  const input = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const saver = useSaver(async (v: string) => setMe(await api.updateMe({ [k]: v })));
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(server);
  }, [server]);
  const dirty = value.trim() !== server;
  useEffect(() => onDirty(k, dirty), [dirty, k, onDirty]);
  const { reset } = saver;
  useEffect(() => {
    if (!dirty) reset();
  }, [dirty, reset]);
  const commit = (el: HTMLInputElement | HTMLTextAreaElement) => {
    if (!dirty) return;
    if (!el.checkValidity()) {
      el.reportValidity();
      return;
    }
    void saver.run(value.trim());
  };
  return (
    <label className="field">
      <span className="field-label">{label} <SaveStatus state={saver.state} error={saver.error} /></span>
      {multiline ? (
        <textarea ref={input} className="input" rows={3} value={value} maxLength={maxLength} onChange={(e) => setValue(e.target.value)} onBlur={(e) => commit(e.target)} />
      ) : (
        <input ref={input} className="input" type={type} value={value} required={required} autoComplete={autoComplete} maxLength={maxLength}
          onChange={(e) => setValue(e.target.value)} onBlur={(e) => commit(e.target)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(e.currentTarget); } }} />
      )}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

function EmailField({ me }: { me: User }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request('POST', '/me/email', { email: email.trim(), password });
      setSent(email.trim());
      setOpen(false);
      setEmail('');
      setPassword('');
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'email_change_unavailable'
        ? tr('settings.account.thisServerCanT')
        : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field">
      <span className="field-label">{tr('settings.account.email')}</span>
      <div className="email-row">
        <span>{me.email}</span>
        {!open && <button type="button" className="link-btn" onClick={() => { setOpen(true); setSent(''); }}>{tr('settings.account.change')}</button>}
      </div>
      {sent && <span className="field-ok" role="status">{tr('settings.account.checkForAConfirmation', { sent, email: me.email })}</span>}
      {open && (
        <form className="stack reveal" onSubmit={submit}>
          <label className="field"><span className="field-label">{tr('settings.account.newEmail')}</span><input className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></label>
          <label className="field"><span className="field-label">{tr('settings.account.currentPassword')}</span><PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? tr('settings.account.sending') : tr('settings.account.sendConfirmationLink')}</button>
            <button type="button" className="btn" onClick={() => { setOpen(false); setError(''); }}>{tr('settings.account.cancel')}</button>
          </div>
        </form>
      )}
    </div>
  );
}

function ExtraEmails({ me }: { me: User }) {
  const [list, setList] = useState<ExtraEmailList | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState('');
  const [removing, setRemoving] = useState<{ id: Id; email: string } | null>(null);
  useEffect(() => {
    let live = true;
    api.listEmails().then((l) => live && setList(l), () => live && setLoadError(true));
    return () => {
      live = false;
    };
  }, []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = email.trim();
    if (!value) return setError(tr('settings.account.pleaseEnterAnEmail'));
    if (value.toLowerCase() === (me.email ?? '').toLowerCase() || list?.emails.some((x) => x.email.toLowerCase() === value.toLowerCase())) {
      return setError(tr('settings.account.theEmailAddressIs'));
    }
    setBusy(true);
    setError('');
    try {
      await api.addEmail(value, password);
      setSent(value);
      setOpen(false);
      setEmail('');
      setPassword('');
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'email_change_unavailable'
        ? tr('settings.account.thisServerCanT2')
        : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  if (loadError) return null;
  return (
    <div className="field">
      <span className="field-label">{tr('settings.account.yourEmails')}</span>
      <span className="field-hint">{tr('settings.account.addOrRemoveEmail')}</span>
      <ul className="email-list">
        <li className="email-row"><span>{me.email}</span><span className="muted small">{tr('settings.account.primaryEmail')}</span></li>
        {list?.emails.map((x) => (
          <li key={x.id} className="email-row">
            <span>{x.email}</span>
            <button type="button" className="link-btn" aria-label={tr('settings.account.deleteEmailAddress', { email: x.email })} onClick={() => setRemoving({ id: x.id, email: x.email })}>{tr('settings.account.delete')}</button>
          </li>
        ))}
      </ul>
      {sent && <span className="field-ok" role="status">{tr('settings.account.checkForAConfirmation2', { sent })}</span>}
      {!open && <div className="row"><button type="button" className="btn" onClick={() => { setOpen(true); setSent(''); }}>{tr('settings.account.addEmail')}</button></div>}
      {open && (
        <form className="stack reveal" onSubmit={submit}>
          <label className="field"><span className="field-label">{tr('settings.account.newEmailAddress')}</span><input className="input" type="email" autoComplete="off" placeholder={tr('settings.account.enterEmailAddress')} value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></label>
          <label className="field"><span className="field-label">{tr('settings.account.currentPassword')}</span><PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? tr('settings.account.sending') : tr('settings.account.addEmail')}</button>
            <button type="button" className="btn" onClick={() => { setOpen(false); setError(''); }}>{tr('settings.account.cancel')}</button>
          </div>
        </form>
      )}
      <ConfirmDialog open={!!removing} title={tr('settings.account.delete2', { value: (removing?.email ?? '') })} confirmLabel={tr('settings.account.delete')} danger onClose={() => setRemoving(null)}
        onConfirm={async () => { if (removing) setList(await api.deleteEmail(removing.id)); }}>
        {tr('settings.account.areYouSureYou')}
      </ConfirmDialog>
    </div>
  );
}

function AvatarUpload({ me }: { me: User }) {
  const [busy, setBusy] = useState<null | 'upload' | 'remove'>(null);
  const [error, setError] = useState('');
  const actions = avatarActions(me);
  const remove = async () => {
    setError('');
    setBusy('remove');
    try {
      setMe(await api.removeAvatar());
      toast({ message: tr('settings.account.photoRemoved') });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    const problem = avatarFileError(file);
    if (problem) return setError(problem);
    setBusy('upload');
    try {
      setMe(await api.uploadAvatar(file));
      toast({ message: tr('settings.account.photoUpdated') });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="avatar-edit">
      <Avatar user={me} size="xl" />
      <div className="stack-s">
        <label className="btn file-btn" aria-disabled={busy !== null}>
          <input type="file" accept={AVATAR_ACCEPT} disabled={busy !== null} onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
          {busy === 'upload' ? tr('settings.account.uploading') : actions.uploadLabel}
        </label>
        {actions.canRemove && <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => void remove()}>{busy === 'remove' ? tr('settings.account.removing') : tr('settings.account.removePhoto')}</button>}
        <span className="field-hint">{tr('settings.account.squareImagesWorkBest')}</span>
        {error && <span className="field-error" role="alert">{error}</span>}
      </div>
    </div>
  );
}

function DisplayEmailField({ me }: { me: User }) {
  const saver = useSaver(async (on: boolean) => setMe(await api.updateMe({ displayEmail: on })));
  return (
    <div className="toggle-row">
      <div>
        <span className="item-title" id="display-email-label">{tr('settings.account.displayEmailOnProfile')} <SaveStatus state={saver.state} error={saver.error} /></span>
        <span className="muted small">{tr('settings.account.showsToYourTeammates', { email: me.email })}</span>
      </div>
      <button type="button" role="switch" aria-checked={!!me.displayEmail} aria-labelledby="display-email-label" className="switch" disabled={saver.state === 'saving'} onClick={() => void saver.run(!me.displayEmail)} />
    </div>
  );
}

function TimezoneField({ me }: { me: User }) {
  const zones = useMemo(() => {
    const list = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
    return me.timezone && !list.includes(me.timezone) ? [me.timezone, ...list] : list;
  }, [me.timezone]);
  const saver = useSaver(async (tz: string) => setMe(await api.updateMe({ timezone: tz })));
  const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <label className="field">
      <span className="field-label">{tr('settings.account.timeZone')} <SaveStatus state={saver.state} error={saver.error} /></span>
      <select className="input" value={me.timezone ?? ''} onChange={(e) => void saver.run(e.target.value)}>
        {!me.timezone && <option value="">{tr('settings.account.notSet')}</option>}
        {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}
      </select>
      {detected && detected !== me.timezone && (
        <span className="field-hint">{tr('settings.account.thisDeviceIsOn', { replace: detected.replace(/_/g, ' ') })} <button type="button" className="link-btn" onClick={() => void saver.run(detected)}>{tr('settings.account.useIt')}</button></span>
      )}
    </label>
  );
}

function useDirtyFields() {
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const onDirty = useMemo(() => (k: string, d: boolean) => setDirty((cur) => (cur[k] === d ? cur : { ...cur, [k]: d })), []);
  useUnsavedGuard(Object.values(dirty).some(Boolean));
  return onDirty;
}

// Twist's Account pane opens with the photo, the name and the primary email.
function AccountDetails() {
  const me = useStore((s) => s.me)!;
  const onDirty = useDirtyFields();
  return (
    <section className="sd-block" aria-label={tr('settings.dialog.account')}>
      <div className="field">
        <span className="field-label">{tr('settings.dialog.photo')}</span>
        <AvatarUpload me={me} />
      </div>
      <div className="form-narrow">
        <ProfileField me={me} k="name" label={tr('settings.account.fullName')} required autoComplete="name" onDirty={onDirty} />
      </div>
      <EmailField me={me} />
      <ExtraEmails me={me} />
    </section>
  );
}

// Twist's Profile pane: what teammates see on your profile card.
function ProfileDetails() {
  const me = useStore((s) => s.me)!;
  const onDirty = useDirtyFields();
  return (
    <section className="sd-block" aria-label={tr('settings.account.profile')}>
      <p className="sd-intro">{tr('settings.account.howYourTeammatesSee')}</p>
      <DisplayEmailField me={me} />
      <div className="form-narrow stack">
        <ProfileField me={me} k="shortName" label={tr('settings.account.shortName')} hint={tr('settings.account.usedInCompactPlaces')} onDirty={onDirty} />
        <ProfileField me={me} k="profession" label={tr('settings.account.roleOrTitle')} hint={tr('settings.account.optionalEGDesigner')} onDirty={onDirty} />
        <ProfileField me={me} k="about" label={tr('settings.account.about')} multiline maxLength={1000} hint={tr('settings.account.letYourTeammatesGet')} onDirty={onDirty} />
        <ProfileField me={me} k="contact" label={tr('settings.account.contact')} multiline maxLength={1000} hint={tr('settings.account.phoneNumberSocialMedia')} onDirty={onDirty} />
      </div>
    </section>
  );
}


const toDay = (at?: number | null) => {
  if (!at) return '';
  const d = new Date(at * 1000);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
};
const fromDay = (s: string, end = false) => {
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  return Math.floor(new Date(y, m - 1, d + (end ? 1 : 0)).getTime() / 1000) - (end ? 1 : 0);
};

function Away() {
  const me = useStore((s) => s.me)!;
  const now = Date.now() / 1000;
  const saved = me.away ?? null;
  const away = saved && !(saved.to && saved.to < now) ? saved : null;
  const upcoming = !!away?.from && away.from > now;
  const [type, setType] = useState<AwayType>(away?.type ?? 'vacation');
  const [from, setFrom] = useState(toDay(away?.from));
  const [to, setTo] = useState(toDay(away?.to));
  const saver = useSaver(async (next: { type: AwayType; from: string; to: string } | null) => {
    setMe(next ? await api.setAway({ type: next.type, from: fromDay(next.from), to: fromDay(next.to, true) }) : await api.clearAway());
  });
  useEffect(() => {
    setType(away?.type ?? 'vacation');
    setFrom(toDay(away?.from));
    setTo(toDay(away?.to));
  }, [away?.type, away?.from, away?.to]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (from && to && to < from) return;
    void saver.run({ type, from, to }).then((ok) => ok && toast({ message: tr('settings.account.awayStatusOn') }));
  };
  return (
    <Section title={tr('settings.account.away')} description={tr('settings.account.letPeopleKnowYou')}
      action={<SaveStatus state={saver.state} error={saver.error} />}>
      {away && (
        <div className="banner banner-info">
          <span>{upcoming ? tr('settings.account.youLlBeShown') : tr('settings.account.youReShownAs')}<strong>{AWAY_TITLE[away.type]}</strong>{upcoming ? tr('settings.account.awayFrom', { date: formatDate(away.from) }) : ''}{away.to ? tr('settings.account.awayUntil', { date: formatDate(away.to) }) : ''}. {ownAwayMessage(away, now)}</span>
          <button type="button" className="btn btn-s" onClick={() => void saver.run(null).then((ok) => ok && toast({ message: tr('settings.account.awayStatusOff') }))}>{tr('settings.account.turnOff')}</button>
        </div>
      )}
      <form className="stack" onSubmit={submit}>
        <fieldset className="choice-row">
          <legend className="field-label">{tr('settings.account.reason')}</legend>
          {(Object.keys(AWAY_VALUE) as AwayType[]).map((t) => (
            <label key={t} className="choice"><input type="radio" name="away-type" checked={type === t} onChange={() => setType(t)} />{AWAY_VALUE[t]}</label>
          ))}
        </fieldset>
        <div className="form-grid">
          <label className="field"><span className="field-label">{tr('settings.account.from')}</span><input className="input" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="field"><span className="field-label">{tr('settings.account.until')}</span><input className="input" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /><span className="field-hint">{tr('settings.account.leaveEmptyIfYou')}</span></label>
        </div>
        {from && to && to < from && <p className="field-error" role="alert">{tr('settings.account.theEndDateIs')}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={saver.state === 'saving'}>{away ? tr('settings.account.updateAwayStatus') : tr('settings.account.turnOnAwayStatus')}</button></div>
      </form>
    </Section>
  );
}

function Password({ onChanged }: { onChanged: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const mismatch = confirm.length > 0 && confirm !== next;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setError('');
    setDone(false);
    try {
      await api.changePassword(current, next);
      setCurrent('');
      setNext('');
      setConfirm('');
      setDone(true);
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={tr('settings.account.password')} description={tr('settings.account.changingItSignsYou')}>
      <form className="stack form-narrow" onSubmit={submit}>
        <input type="email" autoComplete="username" value={getState().me?.email ?? ''} readOnly hidden />
        <label className="field"><span className="field-label">{tr('settings.account.currentPassword')}</span><PasswordInput autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required /></label>
        <label className="field"><span className="field-label">{tr('settings.account.newPassword')}</span><PasswordInput autoComplete="new-password" minLength={8} value={next} onChange={(e) => setNext(e.target.value)} required /><span className="field-hint">{tr('settings.account.atLeast8Characters')}</span></label>
        <label className="field"><span className="field-label">{tr('settings.account.repeatNewPassword')}</span><PasswordInput autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required aria-invalid={mismatch} />{mismatch && <span className="field-error">{tr('settings.account.theTwoPasswordsDon')}</span>}</label>
        {error && <p className="field-error" role="alert">{error}</p>}
        {done && <p className="field-ok" role="status">{tr('settings.account.passwordChangedOtherSessions')}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || mismatch}>{busy ? tr('settings.account.changing') : tr('settings.account.changePassword')}</button></div>
      </form>
    </Section>
  );
}

// Twist's account setting for logging in with Google, for each provider the server has on.
function Logins() {
  const r = useResource(() => api.listLogins(), []);
  const [error, setError] = useSignInError();
  const [busy, setBusy] = useState<Provider | null>(null);
  const [confirming, setConfirming] = useState<Provider | null>(null);
  if (r.data && !loginRows(r.data).length) return null;
  const names = formatList((r.data ? loginRows(r.data) : []).map((row) => PROVIDER_NAMES[row.provider]), 'disjunction');
  const connect = async (provider: Provider) => {
    setBusy(provider);
    setError('');
    try {
      await startSignIn(provider, { intent: 'connect', next: '/settings/password', from: '/settings/password' });
    } catch (err) {
      setBusy(null);
      // Adding a way in needs the password confirmed in the last 10 minutes.
      if (err instanceof ApiError && err.code === 'reauth_required') setConfirming(provider);
      else setError(errorMessage(err));
    }
  };
  const disconnect = async (provider: Provider) => {
    setBusy(provider);
    setError('');
    try {
      const next = await api.disconnectLogin(provider);
      r.set(() => next);
      toast({ message: tr('settings.account.providerDisconnected', { name: PROVIDER_NAMES[provider] }) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section title={names ? tr('settings.account.logInWith', { names }) : tr('settings.account.logInWithAnother')} description={names ? tr('settings.account.chooseToLogIn', { name: BRAND.name, names }) : undefined}>
      <ResourceView r={r} skeleton={1}>
        {(data: LoginList) => (
          <div className="stack">
            {loginRows(data).map(({ provider, login, canConnect }) => (
              <div key={provider} className="login-row">
                {login ? (
                  <>
                    <p className="login-row-text"><ProviderLogo provider={provider} /><span>{tr('settings.account.youCanLogIn', { value: PROVIDER_NAMES[provider] })} <strong>{login.email}</strong>.</span></p>
                    <button type="button" className="btn" disabled={busy !== null || !canDisconnect(data)} onClick={() => void disconnect(provider)}>
                      {busy === provider ? tr('settings.account.disconnecting') : tr('settings.account.disconnect2', { value: PROVIDER_NAMES[provider] })}
                    </button>
                  </>
                ) : canConnect ? (
                  <button type="button" className="btn btn-provider" disabled={busy !== null} onClick={() => void connect(provider)}>
                    <ProviderLogo provider={provider} />
                    <span>{tr('settings.account.logInWith2', { value: PROVIDER_NAMES[provider] })}</span>
                  </button>
                ) : null}
              </div>
            ))}
            {!canDisconnect(data) && <p className="muted small">{tr('settings.account.ifYouLogIn', { value: PROVIDER_NAMES[(data.logins[0]?.provider ?? 'google') as Provider] })}</p>}
            {error && <p className="field-error" role="alert">{error}</p>}
          </div>
        )}
      </ResourceView>
      <ReauthDialog open={!!confirming} onClose={() => setConfirming(null)} reason="Connecting a login needs your password if you signed in more than 10 minutes ago."
        onConfirmed={async () => {
          const provider = confirming;
          setConfirming(null);
          if (provider) await connect(provider);
        }} />
    </Section>
  );
}

function deviceName(userAgent: string | null): string {
  if (!userAgent) return tr('settings.account.unknownDevice');
  const browser = /Edg\//.test(userAgent) ? tr('settings.account.edge') : /Firefox\//.test(userAgent) ? tr('settings.account.firefox') : /Chrome\//.test(userAgent) ? tr('settings.account.chrome') : /Safari\//.test(userAgent) ? tr('settings.account.safari') : null;
  const os = /iPhone|iPad/.test(userAgent) ? 'iOS' : /Android/.test(userAgent) ? tr('settings.account.android') : /Mac OS X|Macintosh/.test(userAgent) ? 'macOS' : /Windows/.test(userAgent) ? tr('settings.account.windows') : /Linux/.test(userAgent) ? tr('settings.account.linux') : null;
  return browser && os ? tr('settings.account.browserOnOs', { browser, os }) : browser ?? os ?? userAgent.slice(0, 60);
}

function Sessions() {
  const r = useResource(() => api.sessions(), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const signOut = async () => {
    setBusy(true);
    setError('');
    try {
      const { ended } = await api.signOutOtherSessions();
      r.set((cur) => cur.filter((s) => s.current));
      toast({ message: tr('settings.account.signedOutOthers', { count: ended }) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const end = async (s: Session) => {
    setError('');
    try {
      await api.endSession(s.id);
      r.set((cur) => cur.filter((x) => x.id !== s.id));
      toast({ message: tr('settings.account.signedOut', { deviceName: deviceName(s.userAgent) }) });
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <Section title={tr('settings.account.sessions')} description={tr('settings.account.browsersAndAppsSigned')}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <ResourceView r={r}>
        {(sessions) => (
          <ul className="rows">
            {sessions.map((s) => (
              <li key={s.id} className="item-row">
                <Icon name="lock" />
                <div className="item-main">
                  <span className="item-title" title={s.userAgent ?? undefined}>{deviceName(s.userAgent)}{s.current && <span className="muted small"> {tr('settings.account.thisDevice')}</span>}</span>
                  <span className="muted small">{tr('settings.account.signedInLastActive', { date: formatDate(s.createdAt), date2: formatDate(s.lastSeenAt) })}</span>
                </div>
                {!s.current && <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => end(s)}>{tr('settings.account.signOut')}</button>}
              </li>
            ))}
          </ul>
        )}
      </ResourceView>
      <div className="row"><button type="button" className="btn" onClick={signOut} disabled={busy}>{busy ? tr('settings.account.signingOut') : tr('settings.account.signOutOtherSessions')}</button></div>
    </Section>
  );
}

type Reveal = { token: string; credential: Credential };

function Tokens({ version }: { version: number }) {
  const r = useResource(() => api.credentials(), [version]);
  const workspaces = useStore((s) => s.workspaces);
  const [channels, setChannels] = useState<Record<Id, Channel[]>>({});
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['threads:read']);
  const [resources, setResources] = useState<CredentialResource[]>(['api']);
  const [workspaceId, setWorkspaceId] = useState<Id | null>(null);
  const [channelIds, setChannelIds] = useState<Id[]>([]);
  const [days, setDays] = useState(90);
  const [replacing, setReplacing] = useState<Credential | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<Reveal | null>(null);
  const [revoking, setRevoking] = useState<Credential | null>(null);
  const [retry, setRetry] = useState<(() => Promise<void>) | null>(null);
  const form = useRef<HTMLFormElement>(null);

  const loadChannels = (ws: Id) => {
    if (channels[ws]) return;
    api.channels(ws).then((list) => setChannels((m) => ({ ...m, [ws]: list }))).catch(() => {});
  };
  const listed = r.data;
  useEffect(() => {
    for (const ws of new Set((listed ?? []).filter((c) => c.channelIds && c.workspaceId).map((c) => c.workspaceId!))) loadChannels(ws);
  }, [listed]);
  const names = useMemo(() => new Map(Object.values(channels).flat().map((ch) => [ch.id, ch.name] as const)), [channels]);
  const wsName = (id: Id | null) => workspaces.find((w) => w.id === id)?.name;

  // Creating and rotating need a session confirmed in the last 10 minutes; ask for the password, then carry on.
  const fresh = async (run: () => Promise<void>) => {
    try {
      await run();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'reauth_required') setRetry(() => run);
      else throw err;
    }
  };

  const reset = () => {
    setName('');
    setScopes(['threads:read']);
    setResources(['api']);
    setWorkspaceId(null);
    setChannelIds([]);
    setDays(90);
    setReplacing(null);
  };
  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await fresh(async () => {
        const res = await api.createCredential({
          name: name.trim(), scopes, resources, workspaceId, channelIds: channelIds.length ? channelIds : null, expiresInDays: days,
        });
        const old = replacing;
        if (old) await api.revokeCredential(old.id);
        setCreated(res);
        reset();
        r.set((cur) => [...cur.filter((x) => x.id !== old?.id), res.credential]);
        if (old) toast({ message: tr('settings.account.replaced', { name: old.name }) });
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const rotate = (c: Credential) => fresh(async () => {
    const res = await api.rotateCredential(c.id);
    setCreated(res);
    r.set((cur) => [...cur.filter((x) => x.id !== c.id), res.credential]);
    toast({ message: tr('settings.account.rotatedTheOldToken', { name: c.name }) });
  }).catch((err) => toast({ tone: 'error', message: errorMessage(err) }));
  const replace = (c: Credential) => {
    reset();
    setReplacing(c);
    setName(c.name);
    form.current?.scrollIntoView({ block: 'start' });
    form.current?.querySelector('input')?.focus();
  };
  const revoke = async (c: Credential) => {
    await api.revokeCredential(c.id);
    r.set((cur) => cur.filter((x) => x.id !== c.id));
    if (created?.credential.id === c.id) setCreated(null);
    toast({ message: tr('settings.account.revoked', { name: c.name }) });
  };
  const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...list, v] : list.filter((x) => x !== v));
  const pickWorkspace = (value: string) => {
    const ws = value ? Number(value) : null;
    setWorkspaceId(ws);
    setChannelIds([]);
    if (ws) loadChannels(ws);
  };
  const now = Date.now() / 1000;

  return (
    <Section title={tr('settings.account.apiTokens')} description={<>{tr('settings.account.tokensLetScriptsAnd', { name: BRAND.name })}</>}>
      <form ref={form} className="stack" onSubmit={create} aria-label={tr('settings.account.newApiToken')}>
        {replacing && <p className="muted small" role="status">{tr('settings.account.replacingItSRevoked', { name: replacing.name })}</p>}
        <div className="form-grid">
          <label className="field"><span className="field-label">{tr('settings.account.tokenName')}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={tr('settings.account.eGDeployBot')} maxLength={100} required /></label>
          <label className="field"><span className="field-label">{tr('settings.account.expiresAfter')}</span>
            <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>{EXPIRY_DAYS.map((d) => <option key={d} value={d}>{d === 365 ? tr('settings.account.n1Year') : tr('settings.account.days', { d })}</option>)}</select>
          </label>
          <label className="field"><span className="field-label">{tr('settings.account.workspace')}</span>
            <select className="input" value={workspaceId ?? ''} onChange={(e) => pickWorkspace(e.target.value)}>
              <option value="">{tr('settings.account.allYourWorkspaces')}</option>
              {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </label>
        </div>
        {SCOPE_GROUPS.map((g) => (
          <fieldset key={g.title} className="choice-row">
            <legend className="field-label">{g.title}{g.hint && <span className="muted small"> · {g.hint}</span>}</legend>
            {g.scopes.map((s) => (
              <label key={s.scope} className="choice"><input type="checkbox" checked={scopes.includes(s.scope)} onChange={(e) => setScopes(toggle(scopes, s.scope, e.target.checked))} />{s.label}</label>
            ))}
          </fieldset>
        ))}
        {workspaceId && (
          <fieldset className="choice-row">
            <legend className="field-label">{tr('settings.account.channels')} <span className="muted small">{tr('settings.account.noneTickedMeansEvery')}</span></legend>
            {(channels[workspaceId] ?? []).map((ch) => (
              <label key={ch.id} className="choice"><input type="checkbox" checked={channelIds.includes(ch.id)} onChange={(e) => setChannelIds(toggle(channelIds, ch.id, e.target.checked))} />#{ch.name}</label>
            ))}
          </fieldset>
        )}
        <fieldset className="choice-row">
          <legend className="field-label">{tr('settings.account.worksWith')}</legend>
          <label className="choice"><input type="checkbox" checked={resources.includes('api')} onChange={(e) => setResources(toggle(resources, 'api', e.target.checked))} />{tr('settings.account.restApi')}</label>
          <label className="choice"><input type="checkbox" checked={resources.includes('mcp')} onChange={(e) => setResources(toggle(resources, 'mcp', e.target.checked))} />{tr('settings.account.mcp')}</label>
        </fieldset>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row">
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim() || !scopes.length || !resources.length}>{busy ? tr('settings.account.creating') : replacing ? tr('settings.account.createAndReplace') : tr('settings.account.createToken')}</button>
          {replacing && <button type="button" className="btn" onClick={reset}>{tr('settings.account.cancel')}</button>}
        </div>
      </form>
      {created && (
        <div className="reveal" role="status">
          <CopyField label={tr('settings.account.newToken', { name: created.credential.name })} value={created.token} hint={tr('settings.account.copyItNowYou')} />
          <div className="row-end"><button type="button" className="btn" onClick={() => setCreated(null)}>{tr('settings.account.done')}</button></div>
        </div>
      )}
      <ResourceView r={r}>
        {(list) => {
          return list.length ? (
            <ul className="rows">
              {list.map((c) => (
                <li key={c.id} className="item-row">
                  <Icon name="lock" />
                  <div className="item-main">
                    <span className="item-title">{c.name}</span>
                    <span className="small">{scopeSummary(c)}</span>
                    <span className="muted small">
                      {c.legacy ? tr('settings.account.restApi') : audienceLabel(c.resources)}
                      {' · '}{c.workspaceId ? `${wsName(c.workspaceId) ?? tr('settings.account.oneWorkspace')}: ${channelSummary(c, names)}` : channelSummary(c, names)}
                    </span>
                    <span className="muted small">{tr('settings.account.lastUsed', { expiryText: expiryText(c, now, formatDate) })} {c.lastUsedAt ? formatDate(c.lastUsedAt) : tr('settings.account.never')}</span>
                  </div>
                  {c.legacy
                    ? <button type="button" className="btn btn-s" onClick={() => replace(c)}>{tr('settings.account.replace')}</button>
                    : <button type="button" className="btn btn-s" onClick={() => rotate(c)}>{tr('settings.account.rotate')}</button>}
                  <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRevoking(c)}>{tr('settings.account.revoke')}</button>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title={tr('settings.account.noApiTokens')}>{tr('settings.account.createOneAboveTo')}</EmptyState>
          );
        }}
      </ResourceView>
      <ConfirmDialog open={!!revoking} title={tr('settings.account.revoke2', { value: revoking?.name ?? '' })} confirmLabel={tr('settings.account.revoke')} danger onClose={() => setRevoking(null)} onConfirm={() => revoke(revoking!)}>
        {tr('settings.account.anythingUsingThisToken')}
      </ConfirmDialog>
      <ReauthDialog open={!!retry} onClose={() => setRetry(null)} onConfirmed={async () => {
        const run = retry;
        setRetry(null);
        await run?.().catch((err) => toast({ tone: 'error', message: errorMessage(err) }));
      }} />
    </Section>
  );
}

export function ReauthDialog({ open, onClose, onConfirmed, reason = tr('settings.account.creatingOrRotatingA') }: {
  open: boolean;
  onClose: () => void;
  onConfirmed: () => Promise<void>;
  reason?: string;
}) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) {
      setPassword('');
      setError('');
    }
  }, [open]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.reauthenticate(password);
      await onConfirmed();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={tr('settings.account.confirmYourPassword')}>
      <form className="stack" onSubmit={submit}>
        <p className="muted">{reason}</p>
        <input type="email" autoComplete="username" value={getState().me?.email ?? ''} readOnly hidden />
        <label className="field"><span className="field-label">{tr('settings.account.password')}</span><PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus /></label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{tr('settings.account.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !password}>{busy ? tr('settings.account.checking') : tr('settings.account.continue')}</button>
        </div>
      </form>
    </Dialog>
  );
}

const PUSH_TEXT: Record<PushStatus, string> = {
  get on() { return tr('settings.account.thisBrowserGetsA'); },
  get off() { return tr('settings.account.getANotificationIn'); },
  get denied() { return tr('settings.account.notificationsAreBlockedFor'); },
  get unsupported() { return tr('settings.account.thisBrowserDoesnT'); },
  get insecure() { return tr('settings.account.pushNotificationsNeedA'); },
};

function DoNotDisturb() {
  const until = useStore((s) => s.me?.snoozeUntil);
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);
  const nowSec = Math.floor(Date.now() / 1000);
  const on = isSnoozed(until, nowSec);
  const min = toLocalInput(nowSec + 60);
  const run = async (fn: () => Promise<boolean>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const customAt = fromLocalInput(custom);
  return (
    <Section title={SNOOZE_TEXT.title}>
      {on && (
        <div className="banner banner-info">
          <span>{snoozedUntil(until!)}.</span>
          <button type="button" className="btn btn-s" disabled={busy} onClick={() => void run(clearSnooze)}>{SNOOZE_TEXT.turnOff}</button>
        </div>
      )}
      <div className="stack">
        <div className="row row-wrap">
          {SNOOZE_HOURS.map((h) => (
            <button key={h} type="button" className="btn btn-s" disabled={busy} onClick={() => void run(() => setSnooze(snoozeUntilFor(h, Math.floor(Date.now() / 1000))))}>{SNOOZE_TEXT.hour(h)}</button>
          ))}
        </div>
        <form className="row row-wrap" onSubmit={(e) => { e.preventDefault(); if (customAt && customAt > nowSec) void run(() => setSnooze(customAt)).then(() => setCustom('')); }}>
          <label className="field">
            <span className="field-label">{tr('settings.account.until')}</span>
            <input className="input" type="datetime-local" min={min} value={custom} onChange={(e) => setCustom(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary" disabled={busy || !customAt || customAt <= nowSec}>{tr('settings.account.snooze')}</button>
        </form>
      </div>
    </Section>
  );
}

// Browser permission status and the push switch; shown under the Desktop level, as Twist does.
export function PushRow() {
  const meId = useStore((s) => s.me!.id);
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    void pushStatus(meId).then(setStatus, () => setStatus('unsupported'));
  }, [meId]);
  const toggle = async () => {
    setBusy(true);
    setError('');
    try {
      setStatus(status === 'on' ? await disablePush(meId) : await enablePush(meId));
    } catch (e) {
      setError(e instanceof Error && !(e as { status?: number }).status ? tr('settings.account.couldnTTurnOn', { message: e.message }) : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const can = status === 'on' || status === 'off';
  return (
    <div className="stack push-row">
      {status === null ? null : (
        <div className="toggle-row">
          <div className="item-main">
            <span className="item-title">{tr('settings.account.pushNotificationsInThis')}</span>
            <span className="muted small">{PUSH_TEXT[status]}</span>
          </div>
          <button type="button" role="switch" aria-checked={status === 'on'} className="switch" disabled={!can || busy} onClick={toggle} aria-label={tr('settings.account.pushNotificationsInThis')} />
        </div>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
    </div>
  );
}

function LanguageAndTime() {
  const me = useStore((s) => s.me)!;
  const timeFormat = usePref(getTimeFormat);
  const dateFormat = usePref(getDateFormat);
  const locale = useLocale();
  const [error, setError] = useState('');
  const change = async (code: string) => {
    if (!isLocale(code)) return;
    const before = getLocale();
    setError('');
    await setLocale(code);
    try {
      setMe(await api.updateMe({ lang: code }));
    } catch {
      await setLocale(before);
      setError(tr('settings.account.languageNotSaved'));
    }
  };
  return (
    <Section title={tr('settings.languageAndTime')}>
      <label className="field">
        <span className="field-label">{tr('settings.language')}</span>
        <select className="input" value={locale} onChange={(e) => void change(e.target.value)}>
          {LOCALES.map((l) => <option key={l.code} value={l.code} lang={l.code}>{l.name}</option>)}
        </select>
      </label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <TimezoneField me={me} />
      <label className="field">
        <span className="field-label">{tr('settings.account.timeFormat')}</span>
        <select className="input" value={timeFormat} onChange={(e) => setTimeFormat(e.target.value as TimeFormat)}>
          {(['system', '12h', '24h'] as const).map((k) => <option key={k} value={k}>{TIME_FORMAT_LABEL[k]}</option>)}
        </select>
      </label>
      <label className="field">
        <span className="field-label">{tr('settings.account.dateFormat')}</span>
        <select className="input" value={dateFormat} onChange={(e) => setDateFormat(e.target.value as DateFormat)}>
          {DATE_FORMATS.map((k) => <option key={k} value={k}>{DATE_FORMAT_LABEL[k]}</option>)}
        </select>
      </label>
    </Section>
  );
}

function Preferences() {
  const badge = usePref(getUnreadBadge);
  const showFormer = usePref(getShowFormerMembers);
  const workspaces = useStore((s) => s.workspaces);
  const team = usePref(getDefaultTeam);
  return (
    <>
    <Section title={tr('settings.dialog.appearance')} description={tr('settings.account.theseApplyToThis')}>
      <ThemeField />
      <label className="field">
        <span className="field-label">{tr('settings.account.defaultTeam')}</span>
        <select className="input" value={homeWorkspace(workspaces, team)?.id ?? ''} onChange={(e) => setDefaultTeam(Number(e.target.value))}>
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      </label>
      <div className="toggle-row">
        <div className="item-main">
          <span className="item-title">{tr('settings.account.unreadBadge')}</span>
          <span className="muted small">{tr('settings.account.showTheUnreadCount')}</span>
        </div>
        <button type="button" role="switch" aria-checked={badge} className="switch" onClick={() => setUnreadBadge(!badge)} aria-label={tr('settings.account.unreadBadge')} />
      </div>
      <div className="toggle-row">
        <div className="item-main">
          <span className="item-title">{tr('settings.account.showPeopleWhoLeft')}</span>
          <span className="muted small">{tr('settings.account.keepChatsWithPeople')}</span>
        </div>
        <button type="button" role="switch" aria-checked={showFormer} className="switch" onClick={() => setShowFormerMembers(!showFormer)} aria-label={tr('settings.account.showPeopleWhoLeft')} />
      </div>
    </Section>
    <LanguageAndTime />
    </>
  );
}

// System, Light or Dark for this browser: the same control as the workspace menu, so the two
// always agree.
function ThemeField() {
  const id = useId();
  return (
    <div className="field">
      <span className="field-label" id={id}>{tr('appearance.label')}</span>
      <AppearanceControl className="settings-appearance" labelledBy={id} />
    </div>
  );
}

function TwistDms() {
  const [params] = useSearchParams();
  const storeWs = useStore((s) => s.wsId ?? s.workspaces[0]?.id);
  const wsId = Number(params.get('ws')) || storeWs;
  const r = useResource(() => (wsId ? syncApi.me(wsId) : Promise.resolve(null)), [wsId]);
  return (
    <ResourceView r={r}>
      {(me) => (me?.available || me?.connected || me?.needsReconnect ? <TwistDmsConnect ws={wsId!} me={me} reload={r.reload} /> : <TwistDmsToken wsId={wsId} />)}
    </ResourceView>
  );
}

function TwistDmsConnect({ ws, me, reload }: { ws: Id; me: TwistConnection; reload: () => void }) {
  const [params] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const flash = params.get('connected') && me.connected ? tr('settings.account.yourTwistAccountIs') : '';
  const code = params.get('error') ?? '';
  const failed = Object.hasOwn(CONNECT_ERRORS, code) ? CONNECT_ERRORS[code] : '';
  const connect = async () => {
    setBusy(true);
    setError('');
    try {
      location.assign(await syncApi.connect(ws));
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  const disconnect = async () => {
    await syncApi.disconnect(ws);
    reload();
  };
  const status = !me.connected ? null
    : !me.dmsSync ? tr('settings.account.yourConversationsComeOver')
    : !me.dmsImportedAt ? tr('settings.account.copyingYourConversationsIn')
    : tr('settings.account.yourConversationsWereCopied', { date: formatDate(me.dmsImportedAt) });
  const history = historyText(me.history, formatDate);
  return (
    <Section title={tr('settings.account.importMyTwistDms')} description={tr('settings.account.connectingYourTwistAccount', { name: BRAND.name })}>
      <div className="stack">
        {flash && <p className="banner banner-info" role="status">{flash}</p>}
        {failed && <p className="field-error" role="alert">{failed}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        {me.needsReconnect && <p className="field-error" role="alert">{tr('settings.account.yourTwistConnectionStopped')}</p>}
        {me.connected ? (
          <>
            <p>{tr('settings.account.connected')} {me.connectedAt ? tr('settings.account.since', { date: formatDate(me.connectedAt) }) : ''}. {status}</p>
            {me.dmsSync && history && <p>{history}</p>}
            <div className="row"><button type="button" className="btn" disabled={busy} onClick={() => setConfirming(true)}>{tr('settings.account.disconnect')}</button></div>
          </>
        ) : (
          <div className="row"><button type="button" className="btn btn-primary" disabled={busy} onClick={connect}>{busy ? tr('settings.account.openingTwist') : tr('settings.account.connectTwist')}</button></div>
        )}
      </div>
      <ConfirmDialog open={confirming} title={tr('settings.account.disconnectTwist')} confirmLabel={tr('settings.account.disconnect')} onConfirm={disconnect} onClose={() => setConfirming(false)}>
        <p>{tr('settings.account.yourTwistConversationsStop')}</p>
      </ConfirmDialog>
    </Section>
  );
}

function TwistDmsToken({ wsId }: { wsId: Id | undefined }) {
  const [params, setParams] = useSearchParams();
  const jobId = Number(params.get('job')) || null;
  const [token, setToken] = useState('');
  const [twistWs, setTwistWs] = useState('');
  const [needsWs, setNeedsWs] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const start = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { token: token.trim(), ...(twistWs.trim() ? { twistWorkspaceId: Number(twistWs) } : {}) };
      const res = await request<{ job: ImportJob }>('POST', '/me/import/twist-conversations', body);
      setToken('');
      setParams({ job: String(res.job.id) });
    } catch (err) {
      const several = err instanceof ApiError && err.code === 'twist_token_rejected' && /several|twistWorkspaceId/i.test(err.message);
      if (several) setNeedsWs(true);
      setError(err instanceof ApiError && err.code === 'workspace_not_imported'
        ? tr('settings.account.yourTeamSTwist')
        : err instanceof ApiError && err.code === 'twist_token_rejected' && !several
          ? tr('settings.account.twistDidnTAccept')
          : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={tr('settings.account.importMyTwist')} description={tr('settings.account.bringsYourTwistDirect')}>
      {jobId && wsId ? (
        <JobView ws={wsId} jobId={jobId} onRestart={() => setParams({})} />
      ) : (
        <form className="stack form-narrow" onSubmit={start} autoComplete="off">
          <label className="field">
            <span className="field-label">{tr('settings.account.yourTwistApiToken')}</span>
            <input className="input mono" type="password" value={token} onChange={(e) => setToken(e.target.value)} required autoComplete="off" spellCheck={false} />
            <span className="field-hint">{tr('settings.account.useATwistApi')}</span>
          </label>
          {needsWs && (
            <label className="field">
              <span className="field-label">{tr('settings.account.twistWorkspaceId')}</span>
              <input className="input mono" inputMode="numeric" pattern="[0-9]+" value={twistWs} onChange={(e) => setTwistWs(e.target.value)} required />
              <span className="field-hint">{tr('settings.account.yourTokenCanSee')}</span>
            </label>
          )}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || !token.trim()}>{busy ? tr('settings.account.starting') : tr('settings.account.importMyDms')}</button></div>
        </form>
      )}
    </Section>
  );
}

function DoNotDisturbSchedule() {
  const saved = useStore((s) => s.me?.dnd);
  const [draft, setDraft] = useState(dndDraft(saved));
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(dndDraft(saved)), [saved]);
  const next = dndFromDraft(draft);
  const sameWindow = draft.start === draft.end;
  const run = async (fn: () => Promise<boolean>, message: string) => {
    setBusy(true);
    try {
      if (await fn()) toast({ message });
    } finally {
      setBusy(false);
    }
  };
  const toggleDay = (day: number) => setDraft((d) => ({ ...d, offDays: d.offDays.includes(day) ? d.offDays.filter((x) => x !== day) : [...d.offDays, day] }));
  return (
    <Section title={DND_TEXT.scheduleTitle} description={DND_TEXT.scheduleInfo}>
      {saved && <p className="muted" role="status">{dndSummary(saved)}</p>}
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (next) void run(() => setDnd(next), tr('settings.account.scheduleSaved')); }}>
        <div className="toggle-row">
          <span className="item-title" id="dnd-daily-label">{DND_TEXT.dailyWindow}</span>
          <button type="button" role="switch" aria-checked={draft.daily} aria-labelledby="dnd-daily-label" className="switch" onClick={() => setDraft((d) => ({ ...d, daily: !d.daily }))} />
        </div>
        <div className="stack">
          <label className="field field-full"><span className="field-label">{DND_TEXT.from}</span><select className="input" value={draft.start} disabled={!draft.daily} onChange={(e) => setDraft((d) => ({ ...d, start: e.target.value }))}>{dndTimeOptions(draft.start).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
          <label className="field field-full"><span className="field-label">{DND_TEXT.until}</span><select className="input" value={draft.end} disabled={!draft.daily} onChange={(e) => setDraft((d) => ({ ...d, end: e.target.value }))}>{dndTimeOptions(draft.end).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
        </div>
        {draft.daily && sameWindow && <p className="field-error" role="alert">{tr('settings.account.startAndEndMust')}</p>}
        <fieldset className="choice-row">
          <legend className="field-label">{DND_TEXT.daysOff}</legend>
          {WEEK_ORDER.map((day) => (
            <label key={day} className="choice"><input type="checkbox" checked={draft.offDays.includes(day)} onChange={() => toggleDay(day)} />{shortWeekday(day)}</label>
          ))}
        </fieldset>
        <div className="row row-wrap">
          <button type="submit" className="btn btn-primary" disabled={busy || !next}>{DND_TEXT.save}</button>
          {saved && <button type="button" className="btn" disabled={busy} onClick={() => void run(clearDnd, tr('settings.account.scheduleRemoved'))}>{DND_TEXT.clear}</button>}
        </div>
      </form>
    </Section>
  );
}

export function AccountPanes() {
  const [tokensVersion, setTokensVersion] = useState(0);
  const account = <><AccountDetails /><Password onChanged={() => setTokensVersion((n) => n + 1)} /><Logins /><Sessions /><DeleteAccount /></>;
  const dnd = <><p className="sd-intro">{DND_TEXT.info}</p><DoNotDisturbSchedule /><DoNotDisturb /><Away /></>;
  return (
    <Routes>
      <Route index element={account} />
      <Route path="password" element={account} />
      <Route path="preferences" element={<Preferences />} />
      <Route path="profile" element={<ProfileDetails />} />
      <Route path="notifications" element={<NotificationLevels desktopNote={<PushRow />} />} />
      <Route path="dnd" element={dnd} />
      <Route path="away" element={dnd} />
      <Route path="tokens" element={<Tokens version={tokensVersion} />} />
      <Route path="blocked" element={<BlockedUsers />} />
      <Route path="apps" element={<ConnectedApps />} />
      <Route path="shortcuts" element={<ShortcutsSettings />} />
      <Route path="import" element={<TwistDms />} />
      <Route path="*" element={<Navigate to="/settings" replace />} />
    </Routes>
  );
}
