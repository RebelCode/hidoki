import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import type { Id } from '../api/types.ts';
import { BRAND } from '../brand.ts';
import { BrandLockup } from '../ui/BrandMark.tsx';
import { errorMessage } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { decide, itCanText, decisionFor, fetchConsent, hostOf, scopeGroups, type ConsentDetails } from './oauthConsent.ts';
import { t } from '../i18n/index.ts';

const toggle = <T,>(list: T[], item: T, on: boolean) => (on ? [...list, item] : list.filter((x) => x !== item));

function Frame({ title, lead, children }: { title: string; lead?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <main className="auth">
      <div className="auth-card auth-card-wide">
        <div className="auth-brand"><BrandLockup /></div>
        <h1>{title}</h1>
        {lead && <p className="muted">{lead}</p>}
        {children}
      </div>
    </main>
  );
}

export function OAuthConsent() {
  const { search } = useLocation();
  const me = useStore((s) => s.me);
  const [details, setDetails] = useState<ConsentDetails | null>(null);
  const [problem, setProblem] = useState('');
  const [picked, setPicked] = useState<Id | 'all' | null>(null);
  const [channelIds, setChannelIds] = useState<Id[]>([]);
  const [limitChannels, setLimitChannels] = useState(false);
  const [scopes, setScopes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetchConsent(search).then((d) => {
      setDetails(d);
      setScopes(d.scopes);
      if (d.workspaces.length === 1) setPicked(d.workspaces[0]!.id);
    }, (e) => setProblem(errorMessage(e)));
  }, [search]);

  if (problem) {
    return (
      <Frame title={t('oAuthConsent.thisSignInRequest')} lead={problem}>
        <p className="small muted">{t('oAuthConsent.goBackToThe')}</p>
      </Frame>
    );
  }
  if (!details) return <main className="auth" aria-busy="true"><div className="splash-dot" aria-label={t('oAuthConsent.loading')} /></main>;

  const { client } = details;
  const workspace = details.workspaces.find((w) => w.id === picked) ?? null;
  const groups = scopeGroups(details.scopes);
  const asAgent = details.actor === 'app';
  const isAi = details.ai !== false;
  const blocked = asAgent && workspace !== null && !workspace.canInstallAgent;

  const pick = (value: string) => {
    setPicked(value === 'all' ? 'all' : value ? Number(value) : null);
    setChannelIds([]);
    // Channels are picked within one workspace.
    if (value === 'all') setLimitChannels(false);
  };

  const send = async (approve: boolean) => {
    setBusy(true);
    setError('');
    try {
      const res = await decide(search, approve && picked !== null
        ? decisionFor({ workspaceId: picked === 'all' ? null : picked, channelIds: limitChannels || asAgent ? channelIds : [], scopes, requested: details.scopes })
        : { approve: false });
      window.location.assign(res.redirectTo);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  if (!details.workspaces.length) {
    return (
      <Frame title={t('oAuthConsent.connect', { name: client.name })} lead={client.verified ? undefined : t('oAuthConsent.identifiedBy', { value: client.host ?? client.clientId })}>
        <p>{client.verified ? t('oAuthConsent.thisAppIsRegistered') : t('oAuthConsent.youArenTIn')}</p>
        <button type="button" className="btn btn-l" onClick={() => void send(false)} disabled={busy}>{t('oAuthConsent.backToTheApp')}</button>
      </Frame>
    );
  }

  return (
    <Frame
      title={asAgent ? t(isAi ? 'oAuthConsent.addAsAnAgent' : 'oAuthConsent.addAsAnApp', { name: client.name }) : t('oAuthConsent.allowToActAs', { name: client.name })}
      lead={<>{t('oAuthConsent.signedInAs')} <strong>{me?.name ?? t('oAuthConsent.you')}</strong>{me?.email ? ` (${me.email})` : ''}</>}
    >
      <div className="stack">
        <p className="small">
          {client.verified
            ? <>{t('oAuthConsent.aWorkspaceAdminRegistered')}</>
            : <>{t('oAuthConsent.knowsThisAppOnly', { name: BRAND.name })} <strong>{client.host ?? client.clientId}</strong>{t('oAuthConsent.allowItOnlyIf')}</>}
          {' '}{t('oAuthConsent.youLlGoBack')} <strong>{hostOf(details.redirectUri)}</strong>.
        </p>

        {details.workspaces.length > 1 && (
          <label className="field"><span className="field-label">{t('oAuthConsent.workspace')}</span>
            <select className="input" value={picked ?? ''} onChange={(e) => pick(e.target.value)}>
              <option value="">{t('oAuthConsent.pickAWorkspace')}</option>
              {details.allWorkspaces && <option value="all">{t('settings.account.allYourWorkspaces')}</option>}
              {details.workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </label>
        )}

        <fieldset className="choice-grid">
          <legend className="field-label">{itCanText(details.resource, workspace?.name)}</legend>
          {groups.flatMap((g) => g.scopes).map((s) => (
            <label key={s.scope} className="choice">
              <input type="checkbox" checked={scopes.includes(s.scope)} onChange={(e) => setScopes(toggle(scopes, s.scope, e.target.checked))} />{s.label}
            </label>
          ))}
        </fieldset>

        {workspace && asAgent && !blocked && (
          <fieldset className="choice-grid">
            <legend className="field-label">{t('oAuthConsent.channelsItJoins')}</legend>
            {workspace.channels.map((ch) => (
              <label key={ch.id} className="choice">
                <input type="checkbox" checked={ch.joined || channelIds.includes(ch.id)} disabled={ch.joined} onChange={(e) => setChannelIds(toggle(channelIds, ch.id, e.target.checked))} />
                <span>#{ch.name}{ch.joined && <span className="muted small"> · {t('oAuthConsent.alreadyIn')}</span>}</span>
              </label>
            ))}
          </fieldset>
        )}
        {workspace && !asAgent && (
          <fieldset className="choice-grid">
            <legend className="field-label">{t('oAuthConsent.channels')}</legend>
            <label className="choice"><input type="radio" name="channels" checked={!limitChannels} onChange={() => setLimitChannels(false)} />{t('oAuthConsent.everyChannelYouCan')}</label>
            <label className="choice"><input type="radio" name="channels" checked={limitChannels} onChange={() => setLimitChannels(true)} />{t('oAuthConsent.onlyTheChannelsI')}</label>
          </fieldset>
        )}
        {workspace && limitChannels && (
          <fieldset className="choice-grid">
            <legend className="field-label">{t('oAuthConsent.pickChannels')}</legend>
            {workspace.channels.map((ch) => (
              <label key={ch.id} className="choice">
                <input type="checkbox" checked={channelIds.includes(ch.id)} onChange={(e) => setChannelIds(toggle(channelIds, ch.id, e.target.checked))} />#{ch.name}
              </label>
            ))}
          </fieldset>
        )}

        {blocked && <p className="field-error" role="alert">{t(isAi ? 'oAuthConsent.onlyAdminsCanAdd' : 'oAuthConsent.onlyAdminsCanAddApps', { name: workspace.name })}</p>}
        {asAgent
          ? !blocked && <p className="muted small">{t(isAi ? 'oAuthConsent.itGetsItsOwn' : 'oAuthConsent.itGetsItsOwnApp')}</p>
          : <p className="muted small">{t(isAi ? 'oAuthConsent.whatItPostsShows' : 'oAuthConsent.whatAnAppPosts', { name: client.name })}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row">
          <button
            type="button"
            className="btn btn-primary btn-l"
            onClick={() => void send(true)}
            disabled={busy || picked === null || blocked || !scopes.length || (!asAgent && limitChannels && !channelIds.length)}
          >{asAgent ? (busy ? t('oAuthConsent.adding') : t(isAi ? 'oAuthConsent.addAgent' : 'oAuthConsent.addApp')) : busy ? t('oAuthConsent.connecting') : t('oAuthConsent.allow')}</button>
          <button type="button" className="btn btn-l" onClick={() => void send(false)} disabled={busy}>{t('oAuthConsent.cancel')}</button>
        </div>
      </div>
    </Frame>
  );
}
