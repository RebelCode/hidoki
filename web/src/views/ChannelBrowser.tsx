import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../api/client.ts';
import type { Channel, Id } from '../api/types.ts';
import { channelAction } from '../store/actions.ts';
import { setState, useStore } from '../store/store.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { ChannelIcon, Icon } from '../ui/Icon.tsx';
import { browserText } from './channelText.ts';
import { t as tr } from '../i18n/index.ts';
import { t } from '../i18n/index.ts';

type Tab = 'toJoin' | 'joined' | 'archived';
const TABS: Tab[] = ['toJoin', 'joined', 'archived'];

export function ChannelBrowser({ open, onClose, ws, onCreate }: { open: boolean; onClose: () => void; ws: Id; onCreate: (name: string) => void }) {
  const channels = useStore((s) => s.channels);
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>('toJoin');
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState<Channel[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab('toJoin');
    setQ('');
    setArchived(null);
    setFailed(false);
  }, [open]);

  useEffect(() => {
    if (!open || tab !== 'archived' || archived) return;
    let live = true;
    api.channels(ws, '1').then(
      (list) => {
        if (!live) return;
        setArchived(list);
        setState((s) => ({ ...s, channels: { ...s.channels, ...Object.fromEntries(list.map((c) => [c.id, { ...s.channels[c.id], ...c }])) } }));
      },
      () => live && setFailed(true),
    );
    return () => { live = false; };
  }, [open, tab, archived, ws]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const all = Object.values(channels);
    const base = tab === 'toJoin' ? all.filter((c) => !c.archived && !c.isMember && c.public) : tab === 'joined' ? all.filter((c) => !c.archived && c.isMember) : (archived ?? []).map((c) => channels[c.id] ?? c);
    return base.filter((c) => !needle || (c.name + ' ' + (c.description ?? '')).toLowerCase().includes(needle)).sort((a, b) => a.name.localeCompare(b.name));
  }, [channels, tab, q, archived]);

  const go = (id: Id) => {
    onClose();
    navigate('/w/' + ws + '/ch/' + id);
  };
  const label = (t: Tab) => (t === 'toJoin' ? browserText.toJoin : t === 'joined' ? browserText.joined : browserText.archived);
  const loading = tab === 'archived' && !archived && !failed;

  return (
    <Dialog open={open} onClose={onClose} title={browserText.title} className="dialog-channel dialog-browser">
      <div className="stack cd-form">
        <div className="row">
          <label className="search-field grow">
            <Icon name="search" />
            <input className="input" type="search" placeholder={browserText.searchPlaceholder} aria-label={browserText.searchPlaceholder} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
          </label>
          <button type="button" className="btn btn-primary btn-s" onClick={() => { onClose(); onCreate(q.trim()); }}><Icon name="plus" /> <span>{browserText.newChannelAction}</span></button>
        </div>
        <div className="seg cd-tabs" role="tablist" aria-label={browserText.label}>
          {TABS.map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} className={'seg-item' + (tab === t ? ' is-active' : '')} onClick={() => setTab(t)}>{label(t)}</button>
          ))}
        </div>
        <ul className="channel-browse" role="tabpanel">
          {loading && <li className="state"><p>{browserText.loading}</p></li>}
          {failed && <li className="state"><p>{tr('channelBrowser.couldnTLoadArchived')}</p></li>}
          {list.map((c) => (
            <li key={c.id}>
              <button type="button" className="channel-browse-main" onClick={() => go(c.id)}>
                <ChannelIcon channel={c} />
                <span className="channel-browse-text">
                  <span className="channel-browse-name">{c.name}</span>
                  {c.description && <span className="muted small truncate">{c.description}</span>}
                </span>
                {c.memberIds && <span className="muted small channel-browse-count">{t('members.count', { count: c.memberIds.length })}</span>}
              </button>
              {tab === 'toJoin' ? (
                <>
                  <button type="button" className="btn btn-s" onClick={() => go(c.id)}>{browserText.preview}</button>
                  <button type="button" className="btn btn-s btn-primary" onClick={() => void channelAction(c.id, 'join')}>{tr('channelBrowser.join')}</button>
                </>
              ) : (
                <button type="button" className="btn btn-s" onClick={() => go(c.id)}>{browserText.view}</button>
              )}
            </li>
          ))}
          {!list.length && !loading && !failed && (
            <li className="state">
              <p>{q.trim() ? tr('channelBrowser.noChannelMatches', { trim: q.trim() }) : tab === 'toJoin' ? tr('channelBrowser.youHaveJoinedEvery') : tab === 'joined' ? tr('channelBrowser.youHaveNotJoined') : tr('channelBrowser.noArchivedChannels')}</p>
              {q.trim() && tab !== 'archived' && <button type="button" className="btn" onClick={() => { onClose(); onCreate(q.trim()); }}>{tr('channelBrowser.create', { trim: q.trim() })}</button>}
            </li>
          )}
        </ul>
      </div>
    </Dialog>
  );
}
