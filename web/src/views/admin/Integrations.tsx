import { useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client.ts';
import { Link } from 'react-router';
import { WEBHOOK_EVENTS, type Id, type IncomingWebhook, type WebhookEndpoint, type WebhookEvent } from '../../api/types.ts';
import { EVENT_LABEL, grantSummary, typeLabel } from './webhooks.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { Icon } from '../../ui/Icon.tsx';
import { conversationTitle } from '../ConversationDialogs.tsx';
import { ConfirmDialog, CopyField, ResourceView, Section, formatDate, useResource } from '../settings/common.tsx';
import { joinList, t } from '../../i18n/index.ts';
import { Connections } from './Connections.tsx';
import { WordpressOrg } from './WordpressOrg.tsx';
import { PrivateSites } from './PrivateSites.tsx';
import { GithubEvents } from './GithubEvents.tsx';


function Incoming({ ws }: { ws: Id }) {
  const r = useResource(() => api.incomingWebhooks(ws), [ws]);
  const channels = useStore((s) => s.channels);
  const conversations = useStore((s) => s.conversations);
  const convIds = useStore((s) => s.conversationList.ids);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const targets = useMemo(() => Object.values(channels).filter((c) => !c.archived && c.isMember).sort((a, b) => a.name.localeCompare(b.name)), [channels]);
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<{ name: string; url: string; channel: boolean } | null>(null);
  const [removing, setRemoving] = useState<IncomingWebhook | null>(null);

  const label = (h: IncomingWebhook) => h.channelId
    ? '#' + (channels[h.channelId]?.name ?? t('admin.integrations.channelFallback'))
    : h.conversationId && conversations[h.conversationId] ? conversationTitle(conversations[h.conversationId], users, meId) : t('admin.integrations.aConversation');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const [kind, raw] = target.split(':');
      const res = await api.createIncomingWebhook(ws, {
        name: name.trim(),
        channelId: kind === 'ch' ? Number(raw) : undefined,
        conversationId: kind === 'cv' ? Number(raw) : undefined,
        avatarUrl: avatarUrl.trim() || null,
      });
      r.set((cur) => [...cur, res.webhook]);
      setCreated({ name: res.webhook.name, url: res.url, channel: kind === 'ch' });
      setName('');
      setAvatarUrl('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (h: IncomingWebhook) => {
    await api.deleteIncomingWebhook(ws, h.id);
    r.set((cur) => cur.filter((x) => x.id !== h.id));
    toast({ message: t('admin.integrations.webhookDeleted', { name: h.name }) });
  };
  const example = created ? `curl -X POST ${created.url} \\\n  -H 'Content-Type: application/json' \\\n  -d '${created.channel ? '{"title":"Build passed","content":"All checks are green."}' : '{"content":"All checks are green."}'}'` : '';
  return (
    <Section title={t('admin.integrations.incomingWebhooks')} description={<>{t('admin.integrations.letOtherToolsPost')}<br />{t('admin.integrations.toolsMadeForSlack')}</>}>
      <form className="stack" onSubmit={submit}>
        <div className="form-grid">
          <label className="field"><span className="field-label">{t('admin.integrations.nameShownOnPosts')}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} placeholder={t('admin.integrations.eGCi')} /></label>
          <label className="field"><span className="field-label">{t('admin.integrations.avatarUrl')}</span><input className="input" type="url" value={avatarUrl} onChange={(e) => setAvatarUrl(e.target.value)} placeholder={t('admin.integrations.optionalHttps')} /></label>
          <label className="field field-wide"><span className="field-label">{t('admin.integrations.postsTo')}</span>
            <select className="input" value={target} onChange={(e) => setTarget(e.target.value)} required>
              <option value="" disabled>{t('admin.integrations.chooseAChannelOr')}</option>
              <optgroup label={t('admin.integrations.channels')}>{targets.map((c) => <option key={c.id} value={'ch:' + c.id}>{c.name}</option>)}</optgroup>
              {convIds.length > 0 && <optgroup label={t('admin.integrations.messages')}>{convIds.map((id) => conversations[id] && <option key={id} value={'cv:' + id}>{conversationTitle(conversations[id], users, meId)}</option>)}</optgroup>}
            </select>
          </label>
        </div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('admin.integrations.creating') : t('admin.integrations.createWebhook')}</button></div>
      </form>
      {created && (
        <div className="reveal" role="status">
          <CopyField label={t('admin.integrations.urlFor', { name: created.name })} value={created.url} hint={t('admin.integrations.anyoneWithThisUrl')} />
          <pre className="code-sample"><code>{example}</code></pre>
          <div className="row-end"><button type="button" className="btn" onClick={() => setCreated(null)}>{t('admin.integrations.done')}</button></div>
        </div>
      )}
      <ResourceView r={r} skeleton={2}>
        {(hooks) => {
          return hooks.length ? (
            <ul className="rows">
              {hooks.map((h) => (
                <li key={h.id} className="item-row">
                  <Icon name="plug" />
                  <div className="item-main">
                    <span className="item-title">{h.name}</span>
                    <span className="muted small truncate">{t('admin.integrations.postsToCreated', { label: label(h), date: formatDate(h.createdAt) })}</span>
                  </div>
                  <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(h)}>{t('admin.integrations.delete')}</button>
                </li>
              ))}
            </ul>
          ) : <p className="muted small">{t('admin.integrations.noIncomingWebhooksYet')}</p>;
        }}
      </ResourceView>
      <ConfirmDialog open={!!removing} title={t('admin.integrations.delete2', { value: removing?.name ?? '' })} confirmLabel={t('admin.integrations.delete')} danger onClose={() => setRemoving(null)} onConfirm={() => remove(removing!)}>
        {t('admin.integrations.itsUrlStopsWorking')}
      </ConfirmDialog>
    </Section>
  );
}

function Outgoing({ ws }: { ws: Id }) {
  const r = useResource(() => api.webhookEndpoints(ws), [ws]);
  const channels = useStore((s) => s.channels);
  const conversations = useStore((s) => s.conversations);
  const convIds = useStore((s) => s.conversationList.ids);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const grantable = useMemo(() => Object.values(channels).filter((c) => c.workspaceId === ws && !c.archived && (c.isMember || c.public))
    .sort((a, b) => a.name.localeCompare(b.name)), [channels, ws]);
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<WebhookEvent[]>(['thread.created', 'comment.created']);
  const [channelIds, setChannelIds] = useState<Id[]>([]);
  const [conversationIds, setConversationIds] = useState<Id[]>([]);
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [secret, setSecret] = useState<{ url: string; secret: string } | null>(null);
  const [removing, setRemoving] = useState<WebhookEndpoint | null>(null);
  const toggle = (list: Id[], set: (ids: Id[]) => void, id: Id, on: boolean) => set(on ? [...list, id] : list.filter((x) => x !== id));
  const channelName = (id: Id) => channels[id]?.name ?? t('admin.integrations.channelFallback');
  const userName = (id: Id) => users[id]?.name ?? t('lists.someone');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await api.createWebhookEndpoint(ws, { url: url.trim(), types: events, channelIds, conversationIds, payload: full ? 'full' : 'thin' });
      const { secret: shown, ...endpoint } = res;
      r.set((cur) => [...cur, endpoint]);
      setSecret({ url: res.url, secret: shown });
      setUrl('');
      setChannelIds([]);
      setConversationIds([]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (h: WebhookEndpoint) => {
    await api.deleteWebhookEndpoint(h.id);
    r.set((cur) => cur.filter((x) => x.id !== h.id));
    toast({ message: t('admin.integrations.outgoingWebhookDeleted') });
  };
  return (
    <Section title={t('admin.integrations.outgoingWebhooks')} description={<>{t('admin.integrations.weSendASigned')} <code>webhook-signature</code> {t('admin.integrations.headerStandardWebhooksWith')} <code>webhook-timestamp</code> {t('admin.integrations.moreThanFiveMinutes')}</>}>
      <form className="stack" onSubmit={submit}>
        <label className="field"><span className="field-label">{t('admin.integrations.targetUrl')}</span><input className="input" type="url" value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://example.com/hooks/team" /></label>
        <fieldset className="choice-row">
          <legend className="field-label">{t('admin.integrations.send')}</legend>
          {WEBHOOK_EVENTS.map((ev) => (
            <label key={ev} className="choice"><input type="checkbox" checked={events.includes(ev)} onChange={(e) => setEvents(e.target.checked ? [...events, ev] : events.filter((x) => x !== ev))} />{EVENT_LABEL[ev]}</label>
          ))}
        </fieldset>
        <div className="form-grid">
          <fieldset className="grant-box">
            <legend className="field-label">{t('admin.integrations.fromChannels')}</legend>
            {grantable.length ? grantable.map((c) => (
              <label key={c.id} className="choice"><input type="checkbox" checked={channelIds.includes(c.id)} onChange={(e) => toggle(channelIds, setChannelIds, c.id, e.target.checked)} /><span className="truncate">#{c.name}</span></label>
            )) : <p className="muted small">{t('admin.integrations.noChannelsToPick')}</p>}
          </fieldset>
          <fieldset className="grant-box">
            <legend className="field-label">{t('admin.integrations.fromConversationsYouRe')}</legend>
            {convIds.filter((id) => conversations[id]?.workspaceId === ws).length ? convIds.filter((id) => conversations[id]?.workspaceId === ws).map((id) => (
              <label key={id} className="choice"><input type="checkbox" checked={conversationIds.includes(id)} onChange={(e) => toggle(conversationIds, setConversationIds, id, e.target.checked)} /><span className="truncate">{conversationTitle(conversations[id]!, users, meId)}</span></label>
            )) : <p className="muted small">{t('admin.integrations.noConversationsToPick')}</p>}
          </fieldset>
        </div>
        <label className="choice"><input type="checkbox" checked={full} onChange={(e) => setFull(e.target.checked)} />{t('admin.integrations.includeThePostItself')}</label>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={busy || !events.length || (!channelIds.length && !conversationIds.length)}>{busy ? t('admin.integrations.adding') : t('admin.integrations.addWebhook')}</button></div>
      </form>
      {secret && (
        <div className="reveal" role="status">
          <CopyField label={t('admin.integrations.signingSecretFor', { url: secret.url })} value={secret.secret} hint={t('admin.integrations.useItToVerify')} />
          <div className="row-end"><button type="button" className="btn" onClick={() => setSecret(null)}>{t('admin.integrations.done')}</button></div>
        </div>
      )}
      <ResourceView r={r} skeleton={2}>
        {(hooks) => {
          return hooks.length ? (
            <ul className="rows">
              {hooks.map((h) => (
                <li key={h.id} className="item-row">
                  <Icon name="send" />
                  <div className="item-main">
                    <Link className="item-title mono" to={String(h.id)}><span className="truncate">{h.url}</span></Link>
                    <span className="muted small">
                      {joinList(h.types.map(typeLabel))} · {grantSummary(h, channelName, userName)}
                      {h.payload === 'full' && h.kind !== 'legacy' ? t('admin.integrations.fullPosts') : ''}
                      {h.status === 'disabled' ? t('admin.integrations.turnedOff') : ''}
                    </span>
                  </div>
                  <div className="item-actions">
                    <Link className="btn btn-s" to={String(h.id)}>{t('admin.integrations.deliveries')}</Link>
                    <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(h)}>{t('admin.integrations.delete')}</button>
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="muted small">{t('admin.integrations.noOutgoingWebhooksYet')}</p>;
        }}
      </ResourceView>
      <ConfirmDialog open={!!removing} title={t('admin.integrations.deleteThisOutgoingWebhook')} confirmLabel={t('admin.integrations.delete')} danger onClose={() => setRemoving(null)} onConfirm={() => remove(removing!)}>
        {t('admin.integrations.stopsReceivingEventsRight', { url: removing?.url })}
      </ConfirmDialog>
    </Section>
  );
}

export function Integrations({ ws }: { ws: Id }) {
  return (
    <div className="stack-l">
      <Connections ws={ws} />
      <WordpressOrg ws={ws} />
      <PrivateSites ws={ws} />
      <GithubEvents key={ws} ws={ws} />
      <Incoming ws={ws} />
      <Outgoing ws={ws} />
    </div>
  );
}

