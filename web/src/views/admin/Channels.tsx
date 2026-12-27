import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api } from '../../api/client.ts';
import type { Channel, Id } from '../../api/types.ts';
import { readOnlyMessage } from '../../lib/billing.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useReadOnly } from '../../store/billing.ts';
import { applyEvent } from '../../store/state.ts';
import { setState, useStore } from '../../store/store.ts';
import { Dialog } from '../../ui/Dialog.tsx';
import { ChannelIcon } from '../../ui/Icon.tsx';
import { EmptyState } from '../ListStates.tsx';
import { PeoplePicker, ResourceView, Section, useResource } from '../settings/common.tsx';
import { t } from '../../i18n/index.ts';

const putChannel = (ch: Channel) => setState((s) => applyEvent(s, { type: 'channel.updated', data: ch }));

function EditChannel({ channel, onClose, onSaved }: { channel: Channel | null; onClose: () => void; onSaved: (c: Channel) => void }) {
  const readOnly = useReadOnly();
  const users = useStore((s) => s.users);
  const people = useMemo(() => Object.values(users).filter((u) => !u.removed && !u.bot).sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isPublic, setPublic] = useState(true);
  const [members, setMembers] = useState<Id[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!channel) return;
    setName(channel.name);
    setDescription(channel.description ?? '');
    setPublic(channel.public);
    setMembers(channel.memberIds ?? []);
    setError('');
  }, [channel]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!channel) return;
    setBusy(true);
    setError('');
    try {
      const before = channel.memberIds ?? [];
      if (before.length !== members.length || members.some((m) => !before.includes(m))) onSaved(await api.setChannelMembers(channel.id, members));
      onSaved(await api.updateChannel(channel.id, { name: name.trim(), description, public: isPublic }));
      toast({ message: t('admin.channels.channelSaved') });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!channel} onClose={onClose} title={t('admin.channels.editChannel')} className="dialog-wide">
      <form className="stack" onSubmit={save}>
        <label className="field"><span className="field-label">{t('admin.channels.name')}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} /></label>
        <label className="field"><span className="field-label">{t('admin.channels.description')}</span><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} placeholder={t('admin.channels.whatSThisChannel')} /></label>
        <label className="check"><input type="checkbox" checked={!isPublic} onChange={(e) => setPublic(!e.target.checked)} />{t('admin.channels.privateOnlyMembersCan')}</label>
        <PeoplePicker users={people} selected={members} onChange={setMembers} label={t('admin.channels.members')} />
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('admin.channels.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || readOnly || (!isPublic && !members.length)} title={readOnly ? readOnlyMessage() : undefined}>{busy ? t('admin.channels.saving') : t('admin.channels.save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function ChannelsAdmin({ ws }: { ws: Id }) {
  const r = useResource(() => api.channels(ws, 'all'), [ws]);
  const [params, setParams] = useSearchParams();
  const archived = params.get('show') === 'archived';
  const q = params.get('q') ?? '';
  const [editing, setEditing] = useState<Channel | null>(null);
  const setParam = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const replace = (c: Channel) => {
    r.set((cur) => cur.map((x) => (x.id === c.id ? { ...x, ...c } : x)));
    putChannel(c);
  };
  const setArchived = async (c: Channel, value: boolean, undo = true) => {
    replace({ ...c, archived: value });
    try {
      replace(await api.channelAction(c.id, value ? 'archive' : 'unarchive'));
      if (undo) toast({ message: value ? t('admin.channels.archivedToast', { name: c.name }) : t('admin.channels.restoredToast', { name: c.name }), actionLabel: t('admin.channels.undo'), timeoutMs: 6000, action: () => void setArchived({ ...c, archived: value }, !value, false) });
    } catch (e) {
      replace(c);
      toast({ tone: 'error', message: t('admin.channels.couldnTUpdateThe', { errorMessage: errorMessage(e) }) });
    }
  };
  return (
    <Section title={t('admin.channels.channels')} description={t('admin.channels.archivedChannelsAreHidden')}>
      <ResourceView r={r} skeleton={6}>
        {(channels) => {
          const counts = { active: channels.filter((c) => !c.archived).length, archived: channels.filter((c) => c.archived).length };
          const needle = q.trim().toLowerCase();
          const list = channels.filter((c) => c.archived === archived && (!needle || (c.name + ' ' + (c.description ?? '')).toLowerCase().includes(needle)));
          return (
            <>
              <div className="list-tools">
                <div className="tabs tabs-inline" role="tablist" aria-label={t('admin.channels.channelFilter')}>
                  <button type="button" role="tab" aria-selected={!archived} className={'tab' + (!archived ? ' is-active' : '')} onClick={() => setParam('show', '')}>{t('admin.channels.active')}<span className="count">{counts.active}</span></button>
                  <button type="button" role="tab" aria-selected={archived} className={'tab' + (archived ? ' is-active' : '')} onClick={() => setParam('show', 'archived')}>{t('admin.channels.archived')}<span className="count">{counts.archived}</span></button>
                </div>
                <input className="input input-s" type="search" placeholder={t('admin.channels.filterChannels')} value={q} onChange={(e) => setParam('q', e.target.value)} aria-label={t('admin.channels.filterChannels')} />
              </div>
              {list.length ? (
                <ul className="rows">
                  {list.map((c) => (
                    <li key={c.id} className="item-row">
                      <ChannelIcon channel={c} />
                      <div className="item-main">
                        {c.archived ? <span className="item-title">{c.name}</span> : <Link className="item-title" to={`/w/${ws}/ch/${c.id}`}>{c.name}</Link>}
                        <span className="muted small truncate">{c.public ? t('admin.channels.public') : t('admin.channels.private')} · {t('admin.channels.memberCount', { count: c.memberIds?.length ?? 0 })}{c.description ? ' · ' + c.description : ''}</span>
                      </div>
                      <div className="item-actions">
                        {!c.archived && <button type="button" className="btn btn-s" onClick={() => setEditing(c)}>{t('admin.channels.edit')}</button>}
                        <button type="button" className="btn btn-s" onClick={() => setArchived(c, !c.archived)}>{c.archived ? t('admin.channels.restore') : t('admin.channels.archive')}</button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : needle ? (
                <EmptyState title={t('admin.channels.noChannelsMatch', { q })} action={<button type="button" className="btn" onClick={() => setParam('q', '')}>{t('admin.channels.clearFilter')}</button>} />
              ) : (
                <EmptyState title={archived ? t('admin.channels.noArchivedChannels') : t('admin.channels.noChannelsYet')}>{archived ? t('admin.channels.channelsYouArchiveShow') : t('admin.channels.createOneFromThe')}</EmptyState>
              )}
              {list.length > 0 && <p className="list-end">{t('admin.channels.showingOf', { shown: list.length, total: archived ? counts.archived : counts.active })}</p>}
            </>
          );
        }}
      </ResourceView>
      <EditChannel channel={editing} onClose={() => setEditing(null)} onSaved={replace} />
    </Section>
  );
}
