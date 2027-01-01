import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Channel, Id } from '../../api/types.ts';
import { joinList, t } from '../../i18n/index.ts';
import { toast } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { Icon } from '../../ui/Icon.tsx';
import { ConfirmDialog, CopyField, ResourceView, Section, useResource } from '../settings/common.tsx';
import {
  DEFAULT_EVENTS, EVENT_GROUPS, alertsChannel, editChannel, eventLabel, githubEventsApi, githubEventsError, githubNames, needsNewSecret, newSecretError, repoStatus, savedMessage, showOnce,
  type EventGroup, type GithubRepo, type Picked, type Reveal,
} from './githubEvents.ts';
import { keepReveals, keptReveals } from '../../store/shownOnce.ts';

const hooksUrl = (url: string) => url + '/settings/hooks';

function ChannelField({ channels, value, onChange }: { channels: Channel[]; value: Id | null; onChange: (id: Id) => void }) {
  const id = useId();
  const picked = channels.find((c) => c.id === value);
  const alerts = alertsChannel(channels);
  const option = (c: Channel) => <option key={c.id} value={c.id}>{c.name}</option>;
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>{t('admin.githubEvents.postsTo')}</label>
      <select id={id} className="input" value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))} required aria-describedby={id + '-hint'}>
        <option value="" disabled>{t('admin.githubEvents.chooseChannel')}</option>
        {alerts ? (
          <>
            <optgroup label={t('sidebar.alerts')}>{channels.filter((c) => c.alerts).map(option)}</optgroup>
            <optgroup label={t('admin.integrations.channels')}>{channels.filter((c) => !c.alerts).map(option)}</optgroup>
          </>
        ) : channels.map(option)}
      </select>
      <div id={id + '-hint'} className="field-hint" aria-live="polite">
        {picked && !picked.alerts && (
          <p>
            {alerts ? t('admin.githubEvents.suggestAlerts') : t('admin.githubEvents.noAlerts')}
            {alerts && <> <button type="button" className="link-btn" onClick={() => onChange(alerts.id)}>{t('admin.githubEvents.useChannel', { channel: '#' + alerts.name })}</button></>}
          </p>
        )}
      </div>
    </div>
  );
}

function EventsField({ events, onChange }: { events: EventGroup[]; onChange: (events: EventGroup[]) => void }) {
  return (
    <fieldset className="choice-row">
      <legend className="field-label">{t('admin.githubEvents.whatToPost')}</legend>
      {EVENT_GROUPS.map((g) => (
        <label key={g} className="choice">
          <input type="checkbox" checked={events.includes(g)} onChange={(e) => onChange(EVENT_GROUPS.filter((x) => (x === g ? e.target.checked : events.includes(x))))} />
          {eventLabel(g)}
        </label>
      ))}
    </fieldset>
  );
}

function Setup({ reveal, repo, onNewSecret, onDone }: { reveal: Reveal; repo: GithubRepo | undefined; onNewSecret: () => void; onDone: () => void }) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // A confirm dialog hands focus back as it closes, so this waits for that.
    const timer = setTimeout(() => {
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => clearTimeout(timer);
  }, [reveal.secret]);
  const connected = reveal.added && repo?.lastDeliveryAt != null;
  return (
    <div className="reveal" role="group" aria-labelledby={id}>
      <h3 id={id} ref={heading} tabIndex={-1} className="gh-setup-title">
        {t(reveal.added ? 'admin.githubEvents.setupTitle' : 'admin.githubEvents.secretTitle', { repo: reveal.repo })}
      </h3>
      {reveal.added && reveal.payloadUrl && <CopyField label={t('admin.githubEvents.payloadUrl')} value={reveal.payloadUrl} />}
      {reveal.secret
        ? <CopyField label={t('admin.githubEvents.secret')} value={reveal.secret} hint={t('admin.githubEvents.shownOnce')} />
        : (
          <div className="stack-s">
            <p className="item-warning" role="alert">{t('admin.githubEvents.secretGone')}</p>
            <button type="button" className="btn" onClick={onNewSecret}>{t('admin.githubEvents.newSecret')}</button>
          </div>
        )}
      {reveal.added && !reveal.payloadUrl && <p className="item-warning">{t('admin.githubEvents.payloadGone')}</p>}
      <ol className="gh-steps">
        <li>
          {t(reveal.added ? 'admin.githubEvents.step.open' : 'admin.githubEvents.step.openExisting')}{' '}
          <a href={hooksUrl(reveal.url) + (reveal.added ? '/new' : '')} target="_blank" rel="noreferrer">{t('admin.githubEvents.openGithub')}</a>
        </li>
        {reveal.added ? (
          <>
            <li>{t('admin.githubEvents.step.payload')}</li>
            <li>{t('admin.githubEvents.step.contentType')} <code>application/json</code></li>
            <li>{t('admin.githubEvents.step.secret')}</li>
            <li>{t('admin.githubEvents.step.events')} <strong>{joinList(githubNames(repo?.events ?? reveal.events))}</strong></li>
            <li>{t('admin.githubEvents.step.add')}</li>
          </>
        ) : <li>{t('admin.githubEvents.step.update')}</li>}
      </ol>
      <div className="gh-setup-end">
        {reveal.added && (
          <p className="small row" role="status"><Icon name={connected ? 'check' : 'clock'} />{t(connected ? 'admin.githubEvents.connected' : 'admin.githubEvents.waiting')}</p>
        )}
        <button type="button" className="btn" onClick={onDone}>{t('admin.githubEvents.done')}</button>
      </div>
    </div>
  );
}

function Edit({ repo, channels, onSave, onClose }: { repo: GithubRepo; channels: Channel[]; onSave: (picked: Picked) => Promise<void>; onClose: () => void }) {
  const [channelId, setChannelId] = useState(() => editChannel(repo, channels));
  const [events, setEvents] = useState(repo.events);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector('select')?.focus(), []);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!channelId) return;
    setBusy(true);
    setError('');
    try {
      await onSave({ channelId, events });
    } catch (err) {
      setError(githubEventsError(err));
      setBusy(false);
    }
  };
  return (
    <form ref={form} className="stack gh-edit" aria-label={repo.repo} onSubmit={submit} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
      <span className="item-title">{repo.repo}</span>
      {editChannel(repo, channels) === null && <p className="small item-warning">{t(repo.onHold === 'archived' ? 'admin.githubEvents.held.archived' : 'admin.githubEvents.channelHidden')}</p>}
      <div className="form-grid">
        <ChannelField channels={channels} value={channelId} onChange={setChannelId} />
      </div>
      <EventsField events={events} onChange={setEvents} />
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={busy || !channelId || !events.length}>{t('admin.githubEvents.save')}</button>
        <button type="button" className="btn" onClick={onClose}>{t('admin.githubEvents.cancel')}</button>
      </div>
    </form>
  );
}

export function GithubEvents({ ws }: { ws: Id }) {
  const r = useResource(() => githubEventsApi.list(ws), [ws]);
  const channels = useStore((s) => s.channels);
  const meId = useStore((s) => s.me?.id);
  const targets = useMemo(() => Object.values(channels).filter((c) => c.workspaceId === ws && !c.archived && c.isMember).sort((a, b) => a.name.localeCompare(b.name)), [channels, ws]);
  const [repo, setRepo] = useState('');
  const [channelId, setChannelId] = useState<Id | null>(null);
  const [events, setEvents] = useState<EventGroup[]>(DEFAULT_EVENTS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Id | null>(null);
  const [working, setWorking] = useState<Id | null>(null);
  const [renewing, setRenewing] = useState<GithubRepo | null>(null);
  const [removing, setRemoving] = useState<GithubRepo | null>(null);
  const key = `${meId}:${ws}`;
  const [reveals, setReveals] = useState(() => keptReveals(key));
  const editButtons = useRef(new Map<Id, HTMLButtonElement>());
  const id = useId();
  const channelName = (c: Id) => '#' + (channels[c]?.name ?? t('admin.integrations.channelFallback'));
  const dismiss = (x: Id) => {
    const next = keptReveals(key).filter((y) => y.id !== x);
    keepReveals(key, next);
    setReveals(next);
  };
  // Counts the changes made here, so that a list asked for before one doesn't undo it.
  const changes = useRef(0);
  const change = (fn: (cur: GithubRepo[]) => GithubRepo[]) => {
    changes.current++;
    r.set(fn);
  };

  // While a webhook is being set up, the first delivery is what everyone is waiting for.
  // Not r.reload, which drops the answer still on its way: on a slow connection none would arrive.
  const asking = useRef(false);
  const refresh = useRef(async () => {});
  refresh.current = async () => {
    if (asking.current) return;
    asking.current = true;
    const before = changes.current;
    try {
      const list = await githubEventsApi.list(ws);
      if (before === changes.current) r.set(() => list);
    } catch {
      // The list on screen stays, and the next one tries again.
    } finally {
      asking.current = false;
    }
  };
  useEffect(() => {
    const onFocus = () => void refresh.current();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
  useEffect(() => {
    if (!reveals.length) return;
    const timer = setInterval(() => void refresh.current(), 5000);
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => {
      clearInterval(timer);
      window.removeEventListener('beforeunload', warn);
    };
  }, [reveals.length]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!channelId) return;
    setBusy(true);
    setError('');
    try {
      const shown = await showOnce(key, () => githubEventsApi.add(ws, { repo: repo.trim(), channelId, events }), true);
      if (!shown) return;
      setReveals(shown.reveals);
      change((cur) => [...cur.filter((x) => x.id !== shown.repo.id), shown.repo]);
      setRepo('');
    } catch (err) {
      setError(githubEventsError(err));
    } finally {
      setBusy(false);
    }
  };
  const closeEdit = (x: GithubRepo) => {
    setEditing(null);
    setTimeout(() => editButtons.current.get(x.id)?.focus());
  };
  const replace = (x: GithubRepo) => change((cur) => cur.map((y) => (y.id === x.id ? x : y)));
  const save = async (x: GithubRepo, picked: Picked) => {
    const saved = await githubEventsApi.update(ws, x.id, picked);
    replace(saved);
    closeEdit(x);
    const ticks = githubNames(saved.events.filter((g) => !x.events.includes(g)));
    const message = [savedMessage(saved), ticks.length ? t('admin.githubEvents.tickToo', { events: joinList(ticks) }) : ''].filter(Boolean).join(' ');
    toast({ message, timeoutMs: ticks.length || saved.status === 'on_hold' ? 12000 : undefined });
  };
  const pause = async (x: GithubRepo) => {
    setWorking(x.id);
    try {
      replace(await githubEventsApi.update(ws, x.id, { paused: !x.paused }));
    } catch (err) {
      toast({ message: githubEventsError(err) });
    } finally {
      setWorking(null);
    }
  };
  const renew = async (x: GithubRepo) => {
    const shown = await showOnce(key, () => githubEventsApi.newSecret(ws, x.id).catch((e: unknown) => { throw newSecretError(e); }), false);
    if (!shown) return;
    setReveals(shown.reveals);
    replace(shown.repo);
  };
  const remove = async (x: GithubRepo) => {
    await githubEventsApi.remove(ws, x.id);
    dismiss(x.id);
    change((cur) => cur.filter((y) => y.id !== x.id));
  };

  return (
    <Section title={t('admin.githubEvents.title')} description={t('admin.githubEvents.description')}>
      <form className="stack" onSubmit={submit}>
        <div className="form-grid">
          <div className="field">
            <label className="field-label" htmlFor={id}>{t('admin.githubEvents.repo')}</label>
            <input id={id} className="input" value={repo} onChange={(e) => setRepo(e.target.value)} required maxLength={500} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={id + '-hint'} />
            <span id={id + '-hint'} className="field-hint">{t('admin.githubEvents.repoHint')}</span>
          </div>
          <ChannelField channels={targets} value={channelId} onChange={setChannelId} />
        </div>
        <EventsField events={events} onChange={setEvents} />
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || !events.length}>{busy ? t('admin.githubEvents.adding') : t('admin.githubEvents.add')}</button></div>
      </form>
      {reveals.map((v) => (
        <Setup key={v.id} reveal={v} repo={r.data?.find((x) => x.id === v.id)}
          onNewSecret={() => setRenewing(r.data?.find((x) => x.id === v.id) ?? null)}
          onDone={() => dismiss(v.id)} />
      ))}
      <ResourceView r={r} skeleton={2}>
        {(list) => list.length ? (
          <ul className="rows">
            {[...list].sort((a, b) => a.repo.localeCompare(b.repo) || channelName(a.channelId).localeCompare(channelName(b.channelId))).map((x) => {
              const current = channels[x.channelId];
              if (editing === x.id) {
                return (
                  <li key={x.id} className="item-row">
                    <Edit repo={x} channels={current && !targets.includes(current) ? [...targets, current] : targets} onSave={(picked) => save(x, picked)} onClose={() => closeEdit(x)} />
                  </li>
                );
              }
              const status = repoStatus(x);
              return (
                <li key={x.id} className="item-row gh-row">
                  <Icon name={status.icon} />
                  <div className="item-main">
                    <a className="item-title" href={x.url} target="_blank" rel="noreferrer">{x.repo}</a>
                    <span className="small">{t('admin.githubEvents.goesTo', { what: joinList(x.events.map(eventLabel)), channel: channelName(x.channelId) })}</span>
                    <span className={'small ' + (status.tone === 'warning' ? 'item-warning' : 'muted')}>{status.text}</span>
                    {status.help && (
                      <span className="small muted">
                        {status.help}
                        {x.status === 'waiting' && <> <a href={hooksUrl(x.url)} target="_blank" rel="noreferrer">{t('admin.githubEvents.openGithub')}</a></>}
                      </span>
                    )}
                  </div>
                  <div className="item-actions">
                    <div className="gh-pair">
                      <button type="button" className="btn btn-s" ref={(el) => void (el && editButtons.current.set(x.id, el))} onClick={() => setEditing(x.id)}>{t('admin.githubEvents.edit')}</button>
                      <button type="button" className="btn btn-s" disabled={working === x.id} onClick={() => void pause(x)}>{t(x.paused ? 'admin.githubEvents.resume' : 'admin.githubEvents.pause')}</button>
                    </div>
                    <div className="gh-pair">
                      <button type="button" className={'btn btn-s' + (needsNewSecret(x) ? ' btn-primary' : '')} onClick={() => setRenewing(x)}>{t('admin.githubEvents.newSecret')}</button>
                      <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(x)}>{t('admin.githubEvents.remove')}</button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : <p className="muted small">{t('admin.githubEvents.empty')}</p>}
      </ResourceView>
      <ConfirmDialog open={!!renewing} title={t('admin.githubEvents.renewTitle', { repo: renewing?.repo ?? '' })} confirmLabel={t('admin.githubEvents.newSecret')} onClose={() => setRenewing(null)} onConfirm={() => renew(renewing!)}>
        {t('admin.githubEvents.renewBody')}
      </ConfirmDialog>
      <ConfirmDialog open={!!removing} title={t('admin.githubEvents.removeTitle', { repo: removing?.repo ?? '' })} confirmLabel={t('admin.githubEvents.remove')} danger onClose={() => setRemoving(null)} onConfirm={() => remove(removing!)}>
        {t('admin.githubEvents.removeBody', { channel: removing ? channelName(removing.channelId) : '' })}
      </ConfirmDialog>
    </Section>
  );
}
