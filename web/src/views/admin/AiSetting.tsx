import { useState } from 'react';
import { api } from '../../api/client.ts';
import type { AiProvider, Id } from '../../api/types.ts';
import { t } from '../../i18n/index.ts';
import { errorMessage, toast, workspaceSaved } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { Dialog } from '../../ui/Dialog.tsx';
import { useResource } from '../settings/common.tsx';

export const providerName = (p: AiProvider) =>
  p.kind === 'anthropic' ? t('admin.ai.providerAnthropic', { host: p.host }) : t('admin.ai.providerServer', { host: p.host });

// What leaves the server for the AI provider, feature by feature, and who it goes to.
export function AiDisclosure({ provider }: { provider: AiProvider }) {
  return (
    <>
      <p>{t('admin.ai.goesTo', { provider: providerName(provider), model: provider.model })}</p>
      <ul className="ai-sent">
        <li>{t('admin.ai.sentInbox')}</li>
        <li>{t('admin.ai.sentButler')}</li>
        <li>{t('admin.ai.sentThreads')}</li>
        <li>{t('admin.ai.sentFollowUps')}</li>
        <li>{t('admin.ai.sentPolish')}</li>
      </ul>
    </>
  );
}

// The workspace's AI switch. Turning it on asks first, with what is sent and to whom; turning it off
// happens at once.
export function AiSetting({ ws }: { ws: Id }) {
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === ws));
  const ai = useResource(() => api.workspaceAi(ws), [ws]);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const on = workspace?.aiEnabled === true;
  const provider = ai.data?.provider ?? null;
  const save = async (aiEnabled: boolean) => {
    setBusy(true);
    try {
      workspaceSaved(await api.updateWorkspace(ws, { aiEnabled }));
      setAsking(false);
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sd-setting">
      <span className="item-title" id="sec-ai">{t('admin.ai.title')}</span>
      <span className="sd-switch">
        <button type="button" role="switch" aria-checked={on} aria-labelledby="sec-ai" className="switch" disabled={busy || (!on && !provider)}
          onClick={() => (on ? void save(false) : setAsking(true))} />
        <span aria-hidden="true">{on ? t('settings.dialog.on') : t('settings.dialog.off')}</span>
      </span>
      {!on && <span className="muted">{t('admin.ai.offHint')}</span>}
      {ai.data && !provider && <span className="muted">{t('admin.ai.notSetUp')}</span>}
      {ai.status === 'error' && <p className="field-error" role="alert">{ai.error} <button type="button" className="btn btn-s" onClick={ai.reload}>{t('admin.audit.retry')}</button></p>}
      {on && provider && <div className="muted ai-disclosure"><AiDisclosure provider={provider} /></div>}
      {provider && (
        <Dialog open={asking} onClose={() => setAsking(false)} title={t('admin.ai.confirmTitle')} className="dialog-confirm">
          <div className="confirm-text ai-disclosure">
            <AiDisclosure provider={provider} />
            <p>{t('admin.ai.appliesTo')}</p>
          </div>
          <div className="confirm-actions">
            <button type="button" className="btn" onClick={() => setAsking(false)} disabled={busy}>{t('ui.confirmDialog.cancel')}</button>
            <button type="button" className="btn btn-primary" onClick={() => void save(true)} disabled={busy}>{t('admin.ai.turnOn')}</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
