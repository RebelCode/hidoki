import { useId, useMemo, useState, type FormEvent } from 'react';
import type { Id } from '../../api/types.ts';
import { forgetAvailable, integrationsApi, type ChannelDestination, type Connection, type NotionDestination, type Provider } from '../../lib/integrations.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { Icon } from '../../ui/Icon.tsx';
import { ConfirmDialog, ResourceView, Section, formatDate, useResource } from '../settings/common.tsx';
import { t } from '../../i18n/index.ts';

// GitHub and Notion for the whole workspace. An admin pastes a token once; the server checks it,
// keeps it sealed and never sends it back. Members then file issues and save notes from threads.

const COPY: Record<Provider, { title: () => string; description: () => string; tokenLabel: () => string; hint: () => string }> = {
  github: {
    title: () => t('admin.connections.github'),
    description: () => t('admin.connections.githubDescription'),
    tokenLabel: () => t('admin.connections.githubToken'),
    hint: () => t('admin.connections.githubHint'),
  },
  notion: {
    title: () => t('admin.connections.notion'),
    description: () => t('admin.connections.notionDescription'),
    tokenLabel: () => t('admin.connections.notionToken'),
    hint: () => t('admin.connections.notionHint'),
  },
};

function Connect({ ws, provider, current, onChange }: { ws: Id; provider: Provider; current: Connection | undefined; onChange: (c: Connection) => void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  const id = useId();
  const copy = COPY[provider];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const c = await integrationsApi.connect(ws, provider, token.trim());
      setToken('');
      onChange(c);
      forgetAvailable(ws);
      toast({ message: t('admin.connections.connectedToast', { name: copy.title() }) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async () => {
    onChange(await integrationsApi.disconnect(ws, provider));
    forgetAvailable(ws);
  };
  return (
    <>
      {current?.connected ? (
        <ul className="rows">
          <li className="item-row">
            <Icon name="check" />
            <div className="item-main">
              <span className="item-title">{t('admin.connections.connectedAs', { account: current.account ?? '' })}</span>
              {current.connectedAt && <span className="muted small truncate">{t('admin.connections.since', { date: formatDate(current.connectedAt) })}</span>}
            </div>
            <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(true)}>{t('admin.connections.disconnect')}</button>
          </li>
        </ul>
      ) : (
        <form className="stack" onSubmit={submit}>
          <div className="field">
            <label className="field-label" htmlFor={id}>{copy.tokenLabel()}</label>
            <input id={id} className="input" type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} required minLength={20} maxLength={400} aria-describedby={id + '-hint'} />
            <span id={id + '-hint'} className="field-hint">{copy.hint()}</span>
          </div>
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || token.trim().length < 20}>{busy ? t('admin.connections.checking') : t('admin.connections.connect')}</button></div>
        </form>
      )}
      <ConfirmDialog open={removing} title={t('admin.connections.disconnectTitle', { name: copy.title() })} confirmLabel={t('admin.connections.disconnect')} danger onClose={() => setRemoving(false)} onConfirm={disconnect}>
        {provider === 'github' ? t('admin.connections.disconnectGithubBody') : t('admin.connections.disconnectNotionBody')}
      </ConfirmDialog>
    </>
  );
}

function NotionChannels({ ws }: { ws: Id }) {
  const r = useResource(() => integrationsApi.channelDestinations(ws), [ws]);
  const found = useResource(() => integrationsApi.notionDestinations(ws), [ws]);
  const channels = useStore((s) => s.channels);
  const options = useMemo(() => Object.values(channels).filter((c) => c.workspaceId === ws && !c.archived).sort((a, b) => a.name.localeCompare(b.name)), [channels, ws]);
  const [channel, setChannel] = useState('');
  const [dest, setDest] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<ChannelDestination | null>(null);
  const name = (id: Id) => '#' + (channels[id]?.name ?? t('admin.integrations.channelFallback'));
  const kindLabel = (d: NotionDestination) => (d.kind === 'page' ? t('admin.connections.page') : t('admin.connections.database'));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const picked = found.data?.find((d) => d.kind + ':' + d.id === dest);
    if (!picked || !channel) return;
    setBusy(true);
    setError('');
    try {
      const saved = await integrationsApi.setDestination(Number(channel), picked);
      r.set((cur) => [...cur.filter((d) => d.channelId !== saved.channelId), saved]);
      forgetAvailable(ws);
      setChannel('');
      setDest('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (d: ChannelDestination) => {
    await integrationsApi.clearDestination(d.channelId);
    r.set((cur) => cur.filter((x) => x.channelId !== d.channelId));
    forgetAvailable(ws);
  };
  return (
    <div className="stack">
      <h3 className="item-title">{t('admin.connections.whereNotesGo')}</h3>
      <p className="muted small">{t('admin.connections.whereNotesGoHint')}</p>
      <form className="stack" onSubmit={submit}>
        <div className="form-grid">
          <label className="field"><span className="field-label">{t('admin.connections.channel')}</span>
            <select className="input" value={channel} onChange={(e) => setChannel(e.target.value)} required>
              <option value="" disabled>{t('admin.connections.chooseChannel')}</option>
              {options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <label className="field"><span className="field-label">{t('admin.connections.notionPageOrDatabase')}</span>
            <select className="input" value={dest} onChange={(e) => setDest(e.target.value)} required disabled={!found.data?.length}>
              <option value="" disabled>{found.data === undefined ? t('admin.connections.loadingNotion') : found.data.length ? t('admin.connections.choosePage') : t('admin.connections.nothingShared')}</option>
              {found.data?.map((d) => <option key={d.kind + d.id} value={d.kind + ':' + d.id}>{d.title} · {kindLabel(d)}</option>)}
            </select>
          </label>
        </div>
        {found.status === 'error' && <p className="field-error" role="alert">{found.error}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || !channel || !dest}>{busy ? t('admin.connections.saving') : t('admin.connections.save')}</button></div>
      </form>
      <ResourceView r={r} skeleton={2}>
        {(list) => list.length ? (
          <ul className="rows">
            {[...list].sort((a, b) => name(a.channelId).localeCompare(name(b.channelId))).map((d) => (
              <li key={d.channelId} className="item-row">
                <Icon name="hash" />
                <div className="item-main">
                  <span className="item-title">{name(d.channelId)}</span>
                  <span className="muted small truncate">{t('admin.connections.savesTo', { title: d.title, kind: kindLabel(d) })}</span>
                </div>
                <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(d)}>{t('admin.connections.remove')}</button>
              </li>
            ))}
          </ul>
        ) : <p className="muted small">{t('admin.connections.noChannelsYet')}</p>}
      </ResourceView>
      <ConfirmDialog open={!!removing} title={t('admin.connections.removeTitle', { channel: removing ? name(removing.channelId) : '' })} confirmLabel={t('admin.connections.remove')} danger onClose={() => setRemoving(null)} onConfirm={() => remove(removing!)}>
        {t('admin.connections.removeBody')}
      </ConfirmDialog>
    </div>
  );
}

export function Connections({ ws }: { ws: Id }) {
  const r = useResource(() => integrationsApi.list(ws), [ws]);
  const set = (c: Connection) => r.set((cur) => cur.map((x) => (x.provider === c.provider ? c : x)));
  return (
    <ResourceView r={r} skeleton={2}>
      {(list) => (
        <>
          {(['github', 'notion'] as const).map((p) => {
            const current = list.find((c) => c.provider === p);
            return (
              <Section key={p} title={COPY[p].title()} description={COPY[p].description()}>
                <Connect ws={ws} provider={p} current={current} onChange={set} />
                {p === 'notion' && current?.connected && <NotionChannels ws={ws} />}
              </Section>
            );
          })}
        </>
      )}
    </ResourceView>
  );
}
