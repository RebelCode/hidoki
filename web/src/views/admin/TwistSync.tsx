import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { syncApi, type Candidate, type HeldSend, type SyncHold, type TwistSyncLogEntry, type TwistSyncView } from '../../api/sync.ts';
import type { Id } from '../../api/types.ts';
import { BRAND } from '../../brand.ts';
import { errorMessage } from '../../store/actions.ts';
import { CopyField, formatDate, ResourceView, Section, useResource } from '../settings/common.tsx';
import { historyText } from '../settings/twistHistory.ts';
import { formatNumber, t } from '../../i18n/index.ts';

const PLAIN_LIST = { listStyle: 'none', padding: 0, margin: 0 } as const;

export const CONNECT_ERRORS: Record<string, string> = {
  get denied() { return t('admin.twistSync.twistSignInWas'); },
  get exchange() { return t('admin.twistSync.twistDidNotAccept'); },
  get not_configured() { return t('admin.twistSync.anAdminNeedsTo'); },
  get account_mismatch() { return t('admin.twistSync.thatTwistAccountBelongs'); },
};

const ago = (at: number | null) => {
  if (!at) return t('admin.twistSync.never');
  const s = Math.max(0, Math.round(Date.now() / 1000 - at));
  if (s < 90) return t('admin.twistSync.secondsAgo', { count: s });
  if (s < 5400) return t('admin.twistSync.minutesAgo', { count: Math.round(s / 60) });
  return formatDate(at);
};

function Health({ view }: { view: TwistSyncView }) {
  const { settings: s, status: st } = view;
  const attention = st.lastError || st.pausedMappings.length || st.holds.length || st.quarantined || st.stuckOutbox || st.reauthUsers;
  const state = !s.enabled ? t('admin.twistSync.off') : attention ? t('admin.twistSync.needsAttention') : t('admin.twistSync.running');
  return (
    <dl className="counts" aria-label={t('admin.twistSync.syncHealth')}>
      <div><dt>{t('admin.twistSync.status')}</dt><dd>{state}</dd></div>
      <div><dt>{t('admin.twistSync.lastRun')}</dt><dd>{ago(st.lastRunAt)}</dd></div>
      <div><dt>{t('admin.twistSync.worstLagLastRun')}</dt><dd>{st.lagSeconds === null ? t('admin.twistSync.noneSeen') : formatNumber(st.lagSeconds, { style: 'unit', unit: 'second', unitDisplay: 'narrow' })}</dd></div>
      <div><dt>{t('admin.twistSync.waitingToSend')}</dt><dd>{st.pendingOutbox}</dd></div>
      <div><dt>{t('admin.twistSync.failedToSend')}</dt><dd>{st.failedOutbox}</dd></div>
      <div><dt>{t('admin.twistSync.heldForReview')}</dt><dd>{st.quarantined}</dd></div>
      <div><dt>{t('admin.twistSync.stuckSending')}</dt><dd>{st.stuckOutbox}</dd></div>
      <div><dt>{t('admin.twistSync.paused')}</dt><dd>{st.pausedOutbox}</dd></div>
      <div><dt>{t('admin.twistSync.needToReconnect')}</dt><dd>{st.reauthUsers}</dd></div>
      <div><dt>{t('admin.twistSync.peopleConnected')}</dt><dd>{st.connectedUsers}</dd></div>
      <div><dt>{t('admin.twistSync.updates')}</dt><dd>{s.hooksSubscribed ? t('admin.twistSync.webhooksEveryMinute') : t('admin.twistSync.everyMinute')}</dd></div>
    </dl>
  );
}

function SetupForm({ ws, view, onSaved }: { ws: Id; view: TwistSyncView; onSaved: (v: TwistSyncView) => void }) {
  const s = view.settings;
  const [token, setToken] = useState('');
  const [twistWs, setTwistWs] = useState(s.twistWorkspaceId ? String(s.twistWorkspaceId) : '');
  const [clientId, setClientId] = useState(s.clientId ?? '');
  const [secret, setSecret] = useState('');
  const [prefix, setPrefix] = useState(s.fallbackPrefix);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const v = await syncApi.update(ws, {
        ...(token.trim() ? { syncToken: token.trim() } : {}),
        ...(twistWs.trim() ? { twistWorkspaceId: Number(twistWs) } : {}),
        clientId: clientId.trim() || null,
        ...(secret.trim() ? { clientSecret: secret.trim() } : {}),
        fallbackPrefix: prefix.trim() || s.fallbackPrefix,
      });
      setToken('');
      setSecret('');
      onSaved(v);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack form-narrow" onSubmit={save} autoComplete="off">
      <label className="field">
        <span className="field-label">{t('admin.twistSync.syncAccountToken')} {s.hasSyncToken && <span className="muted small">{t('admin.twistSync.saved')}</span>}</span>
        <input className="input mono" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false}
          placeholder={s.hasSyncToken ? t('admin.twistSync.leaveEmptyToKeep') : ''} required={!s.hasSyncToken} />
        <span className="field-hint">{t('admin.twistSync.aTwistTokenFor')}</span>
      </label>
      <label className="field">
        <span className="field-label">{t('admin.twistSync.twistWorkspaceId')}</span>
        <input className="input mono" inputMode="numeric" value={twistWs} onChange={(e) => setTwistWs(e.target.value.replace(/\D/g, ''))} />
        <span className="field-hint">{t('admin.twistSync.foundAutomaticallyWhenThe')}</span>
      </label>
      <label className="field">
        <span className="field-label">{t('admin.twistSync.labelForPostsFrom')}</span>
        <input className="input" value={prefix} onChange={(e) => setPrefix(e.target.value)} maxLength={100} />
        <span className="field-hint">{t('admin.twistSync.text')} {t('admin.twistSync.becomesTheAuthorS')} {t('admin.twistSync.text2')} {t('admin.twistSync.becomesShownAtThe', { name: BRAND.name })}</span>
      </label>
      <fieldset className="stack">
        <legend className="field-label">{t('admin.twistSync.twistAppSoPeople')}</legend>
        <label className="field">
          <span className="field-label">{t('admin.twistSync.clientId')}</span>
          <input className="input mono" value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
        <label className="field">
          <span className="field-label">{t('admin.twistSync.clientSecret')} {s.hasClientSecret && <span className="muted small">{t('admin.twistSync.saved')}</span>}</span>
          <input className="input mono" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" spellCheck={false}
            placeholder={s.hasClientSecret ? t('admin.twistSync.leaveEmptyToKeep2') : ''} />
        </label>
        <CopyField label={t('admin.twistSync.oauthRedirectUrl')} value={s.redirectUri} hint={t('admin.twistSync.pasteThisIntoThe')} />
      </fieldset>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="row"><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('admin.twistSync.checkingWithTwist') : t('admin.twistSync.save')}</button></div>
      <p className="muted small">{t('admin.twistSync.tokensAndSecretsAre')}</p>
    </form>
  );
}

function ScopeForm({ ws, view, onSaved }: { ws: Id; view: TwistSyncView; onSaved: (v: TwistSyncView) => void }) {
  const scope = view.settings.scope;
  const [picked, setPicked] = useState(() => new Set(scope.channelIds));
  const [dms, setDms] = useState(scope.dms);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toggle = (id: Id) => setPicked((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await syncApi.setScope(ws, [...picked], dms));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="stack form-narrow" onSubmit={save}>
      {scope.channels.length === 0 ? (
        <p className="muted">{t('admin.twistSync.noChannelsAreLinked')}</p>
      ) : (
        <fieldset className="stack">
          <legend className="field-label">{t('admin.twistSync.channels')}</legend>
          {scope.channels.map((ch) => (
            <label key={ch.id} className="row">
              <input type="checkbox" checked={picked.has(ch.id)} onChange={() => toggle(ch.id)} />
              <span>{ch.name ?? t('admin.twistSync.privateChannel', { id: ch.id })}</span>
            </label>
          ))}
        </fieldset>
      )}
      <label className="row">
        <input type="checkbox" checked={dms} onChange={(e) => setDms(e.target.checked)} />
        <span>{t('admin.twistSync.directMessages')}</span>
      </label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="row"><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('admin.twistSync.saving') : t('admin.twistSync.save')}</button></div>
    </form>
  );
}

function Holds({ ws, view, onChange }: { ws: Id; view: TwistSyncView; onChange: (v: TwistSyncView) => void }) {
  const [error, setError] = useState('');
  if (!view.status.holds.length) return null;
  const resolve = async (hold: SyncHold, action: 'local_only' | 'retry') => {
    setError('');
    try {
      onChange(await syncApi.resolveHold(ws, hold, action));
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <Section title={t('admin.twistSync.waitingForADecision')} description={t('admin.twistSync.theseCanTGo')}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <ul className="stack" style={PLAIN_LIST} aria-label={t('admin.twistSync.heldItems')}>
        {view.status.holds.map((h) => (
          <li key={h.kind + h.localId} className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div>
              <div>{t('admin.twistSync.conversation', { localId: h.localId, reason: h.reason })}</div>
              <span className="muted small">{formatDate(h.at)}</span>
            </div>
            <div className="row">
              <button type="button" className="btn" onClick={() => resolve(h, 'local_only')}>{t('admin.twistSync.keepHereOnly')}</button>
              <button type="button" className="btn" onClick={() => resolve(h, 'retry')}>{t('admin.twistSync.tryAgain')}</button>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function PausedMappings({ ws, view, onChange }: { ws: Id; view: TwistSyncView; onChange: (v: TwistSyncView) => void }) {
  const [error, setError] = useState('');
  if (!view.status.pausedMappings.length) return null;
  const act = async (fn: () => Promise<TwistSyncView>) => {
    setError('');
    try {
      onChange(await fn());
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return (
    <Section title={t('admin.twistSync.paused')} description={t('admin.twistSync.nothingSyncsForThese')}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <ul className="stack" style={PLAIN_LIST} aria-label={t('admin.twistSync.pausedMappings')}>
        {view.status.pausedMappings.map((m) => (
          <li key={m.kind + m.localId} className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div>
              <div>{m.kind[0]!.toUpperCase() + m.kind.slice(1)} {m.localId}: {m.reason}</div>
              <span className="muted small">{formatDate(m.at)}</span>
            </div>
            <div className="row">
              {m.missing && <button type="button" className="btn" onClick={() => act(() => syncApi.removeHere(ws, m.localId))}>{t('admin.twistSync.removeHere')}</button>}
              <button type="button" className="btn" onClick={() => act(() => syncApi.resume(ws, m.kind, m.localId))}>{t('admin.twistSync.resume')}</button>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

export type Reviewed = { key: string; ids: number[] };

export const reviewOf = (candidates: Candidate[]): Reviewed => ({
  key: JSON.stringify(candidates.map((c) => [c.id, c.title, c.content, c.exact, c.postedAt])),
  ids: candidates.map((c) => c.id),
});

export const ruledOutFor = (reviewed: Reviewed | undefined, candidates: Candidate[]): number[] | null =>
  reviewed && reviewed.key === reviewOf(candidates).key ? reviewed.ids : null;

function HeldForReview({ ws, count, onDone }: { ws: Id; count: number; onDone: () => void }) {
  const r = useResource(() => syncApi.held(ws), [ws, count]);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState<Record<string, Reviewed | undefined>>({});
  useEffect(() => {
    const items = r.data ?? [];
    setConfirmed((c) => {
      const kept = Object.fromEntries(Object.entries(c).filter(([id, rev]) => {
        const item = items.find((i) => String(i.id) === id);
        return !!item && ruledOutFor(rev, item.candidates) !== null;
      }));
      return Object.keys(kept).length === Object.keys(c).length ? c : kept;
    });
  }, [r.data]);
  if (!count) return null;
  const act = async (item: HeldSend, action: 'bind' | 'resend' | 'drop', opts: { twistId?: number; ruledOut?: number[] } = {}) => {
    setError('');
    try {
      await syncApi.review(ws, item.id, action, opts);
      r.reload();
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      setConfirmed((c) => ({ ...c, [item.id]: undefined }));
      r.reload();
    }
  };
  return (
    <Section title={t('admin.twistSync.heldForReview')} description={t('admin.twistSync.twistDidnTConfirm')}>
      {error && <p className="field-error" role="alert">{error}</p>}
      <ResourceView r={r}>
        {(items: HeldSend[]) => (
          <ul className="stack" style={PLAIN_LIST} aria-label={t('admin.twistSync.heldSends')}>
            {items.map((item) => {
              const sameText = item.candidates.some((c) => c.exact);
              const ruledOut = ruledOutFor(confirmed[item.id], item.candidates);
              return (
                <li key={item.id} className="stack">
                  <div><span className="field-label">{item.kind}</span> <span className="muted small">{formatDate(item.createdAt)}</span></div>
                  {item.hidden ? (
                    <div className="muted">{t('admin.twistSync.textHiddenYouRe')} {item.kind === 'message' ? t('admin.twistSync.conversation2') : t('admin.twistSync.channel')} {t('admin.twistSync.itWasPostedIn')}</div>
                  ) : (
                    <>
                      {item.title && <div>{item.title}</div>}
                      <div className="muted">{(item.content ?? '').slice(0, 200)}</div>
                    </>
                  )}
                  <ul className="stack" style={PLAIN_LIST} aria-label={t('admin.twistSync.twistPostsThatCould')}>
                    {item.candidates.map((cand) => (
                      <li key={cand.id} className="stack">
                        <span className="muted small">
                          {cand.creatorName ?? (cand.creator ? t('admin.twistSync.twistAccount', { creator: cand.creator }) : t('admin.twistSync.unknownAuthor'))}
                          {cand.postedAt ? ', ' + formatDate(cand.postedAt) : ''}
                          {cand.exact === true ? t('admin.twistSync.sameTextAsSent') : cand.exact === false ? t('admin.twistSync.textDiffersFromWhat') : ''}
                        </span>
                        {cand.title && <span>{cand.title}</span>}
                        {cand.content && <span className="muted">{cand.content.slice(0, 200)}</span>}
                        <div className="row" style={{ flexWrap: 'wrap' }}>
                          {cand.url && <a href={cand.url} target="_blank" rel="noopener noreferrer">{t('admin.twistSync.openInTwist')}</a>}
                          {(item.confirmedId === null || item.confirmedId === cand.id) && (
                            <button type="button" className="btn btn-primary" onClick={() => act(item, 'bind', { twistId: cand.id })}>{t('admin.twistSync.thisIsThePost')}</button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    {item.confirmedId !== null ? (
                      <span className="muted small">{t('admin.twistSync.twistConfirmedPostSo', { confirmedId: item.confirmedId })}</span>
                    ) : sameText ? (
                      <span className="muted small">{t('admin.twistSync.aTwistPostListed')}</span>
                    ) : (
                      <>
                        <label className="row small">
                          <input type="checkbox" checked={ruledOut !== null} onChange={(e) => setConfirmed((c) => ({ ...c, [item.id]: e.target.checked ? reviewOf(item.candidates) : undefined }))} />
                          {item.candidates.length ? t('admin.twistSync.noneOfThesePosts') : t('admin.twistSync.iCheckedTwistAnd')}
                        </label>
                        <button type="button" className="btn" disabled={ruledOut === null} onClick={() => ruledOut && act(item, 'resend', { ruledOut })}>{t('admin.twistSync.sendAgain')}</button>
                      </>
                    )}
                    <button type="button" className="btn" onClick={() => act(item, 'drop')}>{t('admin.twistSync.drop')}</button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </ResourceView>
    </Section>
  );
}

function SyncLog({ ws }: { ws: Id }) {
  const r = useResource(() => syncApi.log(ws), [ws]);
  const [filter, setFilter] = useState<'all' | 'problems'>('problems');
  return (
    <ResourceView r={r}>
      {(entries: TwistSyncLogEntry[]) => {
        const shown = filter === 'all' ? entries : entries.filter((e) => e.level !== 'info');
        return (
          <div className="stack">
            <div className="row" role="group" aria-label={t('admin.twistSync.show')}>
              <button type="button" className={'btn' + (filter === 'problems' ? ' btn-primary' : '')} aria-pressed={filter === 'problems'} onClick={() => setFilter('problems')}>{t('admin.twistSync.conflictsAndErrors')}</button>
              <button type="button" className={'btn' + (filter === 'all' ? ' btn-primary' : '')} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>{t('admin.twistSync.everything')}</button>
              <button type="button" className="btn" onClick={r.reload}>{t('admin.twistSync.refresh')}</button>
            </div>
            {shown.length === 0 ? (
              <p className="muted">{filter === 'problems' ? t('admin.twistSync.noConflictsOrErrors') : t('admin.twistSync.nothingLoggedYet')}</p>
            ) : (
              <ul className="stack" style={PLAIN_LIST} aria-label={t('admin.twistSync.syncLog')}>
                {shown.map((e) => (
                  <li key={e.id}>
                    <span className={e.level === 'error' ? 'field-error' : e.level === 'conflict' ? 'field-label' : 'muted'}>{e.level === 'info' ? t('admin.twistSync.info') : e.level === 'conflict' ? t('admin.twistSync.conflict') : t('admin.twistSync.error')}</span>{' '}
                    <span className="muted small">{formatDate(e.at)}</span>
                    <div>{e.message}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      }}
    </ResourceView>
  );
}

function AdminSync({ ws }: { ws: Id }) {
  const r = useResource(() => syncApi.get(ws), [ws]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (fn: () => Promise<TwistSyncView>) => {
    setBusy(true);
    setError('');
    try {
      const v = await fn();
      r.set(() => v);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const history = r.data && historyText(r.data.status.history, formatDate);
  return (
    <ResourceView r={r}>
      {(view: TwistSyncView) => (
        <div className="stack-l">
          <Section title={t('admin.twistSync.twistSync')}
            description={t('admin.twistSync.keepsThisWorkspaceAnd')}
            action={view.settings.enabled
              ? <button type="button" className="btn" disabled={busy} onClick={() => act(() => syncApi.disable(ws))}>{t('admin.twistSync.turnOff')}</button>
              : <button type="button" className="btn btn-primary" disabled={busy || !view.settings.hasSyncToken} onClick={() => act(() => syncApi.enable(ws))}>{t('admin.twistSync.turnOn')}</button>}>
            <Health view={view} />
            {!view.settings.secretKeySet && <p className="field-error" role="alert">{t('admin.twistSync.setHidokiSecretKey')}</p>}
            {view.status.lastError && <p className="field-error" role="alert">{t('admin.twistSync.lastRun2', { lastError: view.status.lastError })}</p>}
            {history && <p>{history}</p>}
            {error && <p className="field-error" role="alert">{error}</p>}
            {view.settings.enabled && (
              <div className="row"><button type="button" className="btn" disabled={busy} onClick={() => act(() => syncApi.runNow(ws))}>{busy ? t('admin.twistSync.syncing') : t('admin.twistSync.syncNow')}</button></div>
            )}
          </Section>
          <Section title={t('admin.twistSync.whatSyncs')} description={t('admin.twistSync.onlyTheChannelsPicked')}>
            <ScopeForm key={view.settings.scope.channelIds.join(',') + view.settings.scope.dms} ws={ws} view={view} onSaved={(v) => r.set(() => v)} />
          </Section>
          <Holds ws={ws} view={view} onChange={(v) => r.set(() => v)} />
          <PausedMappings ws={ws} view={view} onChange={(v) => r.set(() => v)} />
          <HeldForReview ws={ws} count={view.status.quarantined} onDone={r.reload} />
          <Section title={t('admin.twistSync.setup')}>
            <SetupForm ws={ws} view={view} onSaved={(v) => r.set(() => v)} />
          </Section>
          {view.settings.hookUrl && (
            <Section title={t('admin.twistSync.webhooks')} description={t('admin.twistSync.withAPublicHttps')}>
              <CopyField label={t('admin.twistSync.webhookUrl')} value={view.settings.hookUrl} />
            </Section>
          )}
          <Section title={t('admin.twistSync.syncLog')} description={t('admin.twistSync.editsMadeOnBoth')}>
            <SyncLog ws={ws} />
          </Section>
        </div>
      )}
    </ResourceView>
  );
}

function MyConnection({ ws }: { ws: Id }) {
  const r = useResource(() => syncApi.me(ws), [ws]);
  const [params] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flash = params.get('connected') ? t('admin.twistSync.yourTwistAccountIs') : '';
  const failed = CONNECT_ERRORS[params.get('error') ?? ''] ?? '';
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
    setBusy(true);
    setError('');
    try {
      await syncApi.disconnect(ws);
      r.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title={t('admin.twistSync.yourTwistAccount')}
      description={t('admin.twistSync.connectItAndWhat', { name: BRAND.name })}>
      <ResourceView r={r}>
        {(me) => (
          <div className="stack">
            {flash && <p className="banner banner-info" role="status">{flash}</p>}
            {failed && <p className="field-error" role="alert">{failed}</p>}
            {error && <p className="field-error" role="alert">{error}</p>}
            {me.needsReconnect && <p className="field-error" role="alert">{t('admin.twistSync.yourTwistConnectionStopped')}</p>}
            {me.connected ? (
              <>
                <p>{t('admin.twistSync.connected')} {me.connectedAt ? t('admin.twistSync.since', { date: formatDate(me.connectedAt) }) : ''}.</p>
                <div className="row"><button type="button" className="btn" disabled={busy} onClick={disconnect}>{t('admin.twistSync.disconnect')}</button></div>
              </>
            ) : me.available ? (
              <div className="row"><button type="button" className="btn btn-primary" disabled={busy} onClick={connect}>{busy ? t('admin.twistSync.openingTwist') : t('admin.twistSync.connectTwist')}</button></div>
            ) : (
              <p className="muted">{t('admin.twistSync.twistSyncIsnT')}</p>
            )}
          </div>
        )}
      </ResourceView>
    </Section>
  );
}

export function TwistSync({ ws, admin }: { ws: Id; admin: boolean }) {
  return (
    <div className="stack-l">
      <MyConnection ws={ws} />
      {admin && <AdminSync ws={ws} />}
    </div>
  );
}
