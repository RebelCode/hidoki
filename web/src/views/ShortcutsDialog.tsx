import { Link } from 'react-router';
import { butlerOn } from '../lib/ai.ts';
import { HOTKEY_GROUPS, keysOf, keyLabel, sequenceSeparator, chordLabels } from '../lib/hotkeys.ts';
import { describeShortcut, useShortcuts } from '../lib/shortcuts.ts';
import { useStore } from '../store/store.ts';
import { conversationTitle } from './ConversationDialogs.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { t } from '../i18n/index.ts';

export function Keys({ keys }: { keys: string }) {
  const seq = keys.split(' ');
  return (
    <span className="hk-keys" aria-label={keyLabel(keys)}>
      {seq.map((chord, i) => (
        <span key={i} className="hk-seq">
          {i > 0 && <span className="hk-then">{sequenceSeparator()}</span>}
          <span className="hk-chord">
            {chordLabels(chord).map((k, j) => <kbd key={j}>{k}</kbd>)}
          </span>
        </span>
      ))}
    </span>
  );
}

export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { items } = useShortcuts();
  const channels = useStore((s) => s.channels);
  const conversations = useStore((s) => s.conversations);
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const butler = useStore(butlerOn);
  const names = {
    channel: (id: number) => channels[id]?.name,
    conversation: (id: number) => (conversations[id] ? conversationTitle(conversations[id], users, meId) : undefined),
  };
  return (
    <Dialog open={open} onClose={onClose} title={t('shortcutsDialog.keyboardShortcuts')} className="dialog-shortcuts">
      <div className="hk-grid">
        <section className="hk-group" aria-labelledby="hk-yours">
          <h3 id="hk-yours">{t('shortcutsDialog.yourShortcuts')}</h3>
          {items.length ? (
            <dl>
              {items.map((s) => (
                <div key={s.id} className="hk-row">
                  <dt>{s.label || describeShortcut(s, names)}</dt>
                  <dd><Keys keys={s.keys} /></dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted small">{t('shortcutsDialog.noneYet')}</p>
          )}
          <p className="small"><Link to="/settings/shortcuts" onClick={onClose}>{t('shortcutsDialog.editYourShortcuts')}</Link></p>
        </section>
        {HOTKEY_GROUPS.map((g) => (
          <section key={g.id} className="hk-group" aria-labelledby={'hk-' + g.id}>
            <h3 id={'hk-' + g.id}>{g.title}</h3>
            <dl>
              {g.items.filter((h) => h.id !== 'butler' || butler).map((h) => (
                <div key={h.id} className="hk-row">
                  <dt>{h.label}</dt>
                  <dd>
                    {keysOf(h).map((k, i) => (
                      <span key={k} className="hk-alt">{i > 0 && <span className="hk-or" aria-hidden="true">/</span>}<Keys keys={k} /></span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
