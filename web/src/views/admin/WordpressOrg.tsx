import { useId, useMemo, useState, type FormEvent } from 'react';
import type { Channel, Id } from '../../api/types.ts';
import { t } from '../../i18n/index.ts';
import { toast } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { Icon } from '../../ui/Icon.tsx';
import { ConfirmDialog, ResourceView, Section, useResource } from '../settings/common.tsx';
import { canResume, kindsText, pluginStatus, wordpressOrgApi, wordpressOrgError, type Picked, type WordpressOrgPlugin } from './wordpressOrg.ts';

function ChannelField({ channels, value, onChange }: { channels: Channel[]; value: Id | null; onChange: (id: Id) => void }) {
  return (
    <label className="field"><span className="field-label">{t('admin.wordpressOrg.postsTo')}</span>
      <select className="input" value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))} required>
        <option value="" disabled>{t('admin.wordpressOrg.chooseChannel')}</option>
        {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
    </label>
  );
}

function KindsField({ topics, reviews, onChange }: { topics: boolean; reviews: boolean; onChange: (kinds: { topics: boolean; reviews: boolean }) => void }) {
  return (
    <fieldset className="choice-row">
      <legend className="field-label">{t('admin.wordpressOrg.whatToPost')}</legend>
      <label className="choice"><input type="checkbox" checked={topics} onChange={(e) => onChange({ topics: e.target.checked, reviews })} />{t('admin.wordpressOrg.topics')}</label>
      <label className="choice"><input type="checkbox" checked={reviews} onChange={(e) => onChange({ topics, reviews: e.target.checked })} />{t('admin.wordpressOrg.reviews')}</label>
    </fieldset>
  );
}

function Edit({ plugin, channels, onSave, onClose }: { plugin: WordpressOrgPlugin; channels: Channel[]; onSave: (picked: Picked) => Promise<void>; onClose: () => void }) {
  const [picked, setPicked] = useState<Picked>({ channelId: plugin.channelId, topics: plugin.topics, reviews: plugin.reviews });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSave(picked);
    } catch (err) {
      setError(wordpressOrgError(err));
      setBusy(false);
    }
  };
  return (
    <form className="stack wporg-edit" aria-label={plugin.name} onSubmit={submit} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <span className="item-title">{plugin.name}</span>
      <div className="form-grid">
        <ChannelField channels={channels} value={picked.channelId} onChange={(channelId) => setPicked({ ...picked, channelId })} />
        <KindsField topics={picked.topics} reviews={picked.reviews} onChange={(kinds) => setPicked({ ...picked, ...kinds })} />
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={busy || (!picked.topics && !picked.reviews)}>{t('admin.wordpressOrg.save')}</button>
        <button type="button" className="btn" onClick={onClose}>{t('admin.wordpressOrg.cancel')}</button>
      </div>
    </form>
  );
}

export function WordpressOrg({ ws }: { ws: Id }) {
  const r = useResource(() => wordpressOrgApi.list(ws), [ws]);
  const channels = useStore((s) => s.channels);
  const targets = useMemo(() => Object.values(channels).filter((c) => c.workspaceId === ws && !c.archived && c.isMember).sort((a, b) => a.name.localeCompare(b.name)), [channels, ws]);
  const [plugin, setPlugin] = useState('');
  const [channelId, setChannelId] = useState<Id | null>(null);
  const [kinds, setKinds] = useState({ topics: true, reviews: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Id | null>(null);
  const [removing, setRemoving] = useState<WordpressOrgPlugin | null>(null);
  const id = useId();
  const channelName = (c: Id) => '#' + (channels[c]?.name ?? t('admin.integrations.channelFallback'));
  const replace = (p: WordpressOrgPlugin) => r.set((cur) => cur.map((x) => (x.id === p.id ? p : x)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!channelId) return;
    setBusy(true);
    setError('');
    try {
      const added = await wordpressOrgApi.add(ws, { plugin: plugin.trim(), channelId, ...kinds });
      r.set((cur) => [...cur, added]);
      setPlugin('');
      toast({ message: t('admin.wordpressOrg.added', { name: added.name, channel: channelName(added.channelId) }) });
    } catch (err) {
      setError(wordpressOrgError(err));
    } finally {
      setBusy(false);
    }
  };
  const save = async (p: WordpressOrgPlugin, picked: Picked) => {
    replace(await wordpressOrgApi.update(ws, p.id, picked));
    setEditing(null);
  };
  const pause = async (p: WordpressOrgPlugin, paused: boolean) => {
    try {
      replace(await wordpressOrgApi.update(ws, p.id, { paused }));
      if (!paused) toast({ message: t('admin.wordpressOrg.resumed', { name: p.name }) });
    } catch (err) {
      toast({ message: wordpressOrgError(err) });
    }
  };
  const remove = async (p: WordpressOrgPlugin) => {
    await wordpressOrgApi.remove(ws, p.id);
    r.set((cur) => cur.filter((x) => x.id !== p.id));
  };

  return (
    <Section title={t('admin.wordpressOrg.title')} description={t('admin.wordpressOrg.description')}>
      <form className="stack" onSubmit={submit}>
        <div className="form-grid">
          <div className="field">
            <label className="field-label" htmlFor={id}>{t('admin.wordpressOrg.plugin')}</label>
            <input id={id} className="input" value={plugin} onChange={(e) => setPlugin(e.target.value)} required maxLength={300} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={id + '-hint'} />
            <span id={id + '-hint'} className="field-hint">{t('admin.wordpressOrg.pluginHint')}</span>
          </div>
          <ChannelField channels={targets} value={channelId} onChange={setChannelId} />
        </div>
        <KindsField {...kinds} onChange={setKinds} />
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || (!kinds.topics && !kinds.reviews)}>{busy ? t('admin.wordpressOrg.checking') : t('admin.wordpressOrg.add')}</button></div>
      </form>
      <ResourceView r={r} skeleton={2}>
        {(list) => list.length ? (
          <ul className="rows">
            {[...list].sort((a, b) => a.name.localeCompare(b.name) || channelName(a.channelId).localeCompare(channelName(b.channelId))).map((p) => {
              const current = channels[p.channelId];
              if (editing === p.id) {
                return (
                  <li key={p.id} className="item-row">
                    <Edit plugin={p} channels={current && !targets.includes(current) ? [...targets, current] : targets} onSave={(picked) => save(p, picked)} onClose={() => setEditing(null)} />
                  </li>
                );
              }
              const { text, tone } = pluginStatus(p);
              return (
                <li key={p.id} className={'item-row' + (p.paused ? ' is-paused' : '')}>
                  <Icon name={tone === 'warning' ? 'alert' : p.paused ? 'mute' : p.status === 'retrying' ? 'sync' : 'check'} />
                  <div className="item-main">
                    <a className="item-title" href={p.url} target="_blank" rel="noreferrer">{p.name}</a>
                    <span className="small">{t('admin.wordpressOrg.goesTo', { what: kindsText(p), channel: channelName(p.channelId) })}</span>
                    <span className={'small ' + (tone === 'warning' ? 'item-warning' : 'muted')}>{text}</span>
                  </div>
                  <div className="item-actions">
                    <button type="button" className="btn btn-s" onClick={() => setEditing(p.id)}>{t('admin.wordpressOrg.edit')}</button>
                    <button type="button" className="btn btn-s" onClick={() => void pause(p, !canResume(p))}>{canResume(p) ? t('admin.wordpressOrg.resume') : t('admin.wordpressOrg.pause')}</button>
                    <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(p)}>{t('admin.wordpressOrg.remove')}</button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : <p className="muted small">{t('admin.wordpressOrg.empty')}</p>}
      </ResourceView>
      <ConfirmDialog open={!!removing} title={t('admin.wordpressOrg.removeTitle', { name: removing?.name ?? '' })} confirmLabel={t('admin.wordpressOrg.remove')} danger onClose={() => setRemoving(null)} onConfirm={() => remove(removing!)}>
        {t('admin.wordpressOrg.removeBody', { channel: removing ? channelName(removing.channelId) : '' })}
      </ConfirmDialog>
    </Section>
  );
}
