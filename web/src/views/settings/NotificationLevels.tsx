import { useState, type ReactNode } from 'react';
import { api } from '../../api/client.ts';
import type { Id, NotificationLevel, NotificationSettings } from '../../api/types.ts';
import { delayLabel, LEVEL_LABEL, LEVELS, MOBILE_DELAYS, NOTIFICATION_TEXT } from '../../lib/notificationSettings.ts';
import { useStore } from '../../store/store.ts';
import { ResourceView, SaveStatus, useResource, useSaver } from './common.tsx';
import { t } from '../../i18n/index.ts';

// Notification levels per surface, and the mobile delay, for one team (Twist keeps them per team).
export function NotificationLevels({ desktopNote }: { desktopNote?: ReactNode }) {
  const workspaces = useStore((s) => s.workspaces);
  const current = useStore((s) => s.wsId) ?? workspaces[0]?.id;
  const [picked, setPicked] = useState<Id | null>(null);
  const ws = picked ?? current;
  const team = workspaces.find((w) => w.id === ws);
  if (!ws || !team) return desktopNote ? <div className="stack form-narrow">{desktopNote}</div> : null;
  const description = NOTIFICATION_TEXT.help(team.name);
  return (
    <section className="sd-block" aria-label={NOTIFICATION_TEXT.title}>
      <p className="sd-intro">{description}</p>
      {workspaces.length > 1 && (
        <label className="field">
          <span className="field-label">{t('settings.notificationLevels.team')}</span>
          <select className="input" value={ws} onChange={(e) => setPicked(Number(e.target.value))}>
            {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>
      )}
      <Levels key={ws} ws={ws} desktopNote={desktopNote} />
    </section>
  );
}

function Levels({ ws, desktopNote }: { ws: Id; desktopNote?: ReactNode }) {
  const r = useResource(() => api.notificationSettings(ws), [ws]);
  return (
    <>
      <ResourceView r={r}>{(initial) => <LevelsForm ws={ws} initial={initial} desktopNote={desktopNote} />}</ResourceView>
      {r.status === 'error' && r.data === undefined && desktopNote && <div className="stack form-narrow">{desktopNote}</div>}
    </>
  );
}

function LevelsForm({ ws, initial, desktopNote }: { ws: Id; initial: NotificationSettings; desktopNote?: ReactNode }) {
  const [settings, setSettings] = useState(initial);
  const address = useStore((s) => s.me?.email ?? '');
  const saver = useSaver((patch: Partial<NotificationSettings>) => api.updateNotificationSettings(ws, patch));
  const change = (patch: Partial<NotificationSettings>) => {
    const before = settings;
    setSettings({ ...settings, ...patch });
    void saver.run(patch).then((ok) => { if (!ok) setSettings(before); });
  };
  const level = (key: 'desktop' | 'mobile', label: string) => (
    <label className="field">
      <span className="field-label">{label}</span>
      <select className="input" value={settings[key]} onChange={(e) => change({ [key]: e.target.value as NotificationLevel })}>
        {LEVELS.map((l) => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}
      </select>
    </label>
  );
  return (
    <div className="stack form-narrow">
      {level('desktop', NOTIFICATION_TEXT.desktop)}
      {desktopNote}
      {level('mobile', NOTIFICATION_TEXT.mobile)}
      <label className="field">
        <span className="field-label">{NOTIFICATION_TEXT.mobileDelay}</span>
        <select className="input" value={settings.mobileDelay} onChange={(e) => change({ mobileDelay: Number(e.target.value) })}>
          {MOBILE_DELAYS.map((m) => <option key={m} value={m}>{delayLabel(m)}</option>)}
        </select>
      </label>
      <label className="field">
        <span className="field-label">{NOTIFICATION_TEXT.email}</span>
        <select className="input" value={settings.email} onChange={(e) => change({ email: e.target.value as NotificationLevel })}>
          {LEVELS.map((l) => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}
        </select>
        <span className="field-hint">{NOTIFICATION_TEXT.emailHint(address)}</span>
      </label>
      <SaveStatus state={saver.state} error={saver.error} />
    </div>
  );
}
