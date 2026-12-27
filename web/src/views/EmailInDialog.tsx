import { useEffect, useState } from 'react';
import { request } from '../api/client.ts';
import type { Id } from '../api/types.ts';
import { copyText } from '../lib/links.ts';
import { toast } from '../store/actions.ts';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { t } from '../i18n/index.ts';

export type EmailInKind = 'thread' | 'channel' | 'conversation';

// Twist's wording (general.modals.emailLoopIn.*).
export const emailInText = {
  thread: { get title() { return t('emailInDialog.emailToThisThread'); }, get description() { return t('emailInDialog.sendOrForwardAn'); } },
  channel: { get title() { return t('emailInDialog.emailToThisChannel'); }, get description() { return t('emailInDialog.sendOrForwardAn2'); } },
  privateMessage: { get title() { return t('emailInDialog.emailToThisPrivate'); }, get description() { return t('emailInDialog.sendOrForwardAn3'); } },
  groupMessage: { get title() { return t('emailInDialog.emailToThisGroup'); }, get description() { return t('emailInDialog.sendOrForwardAn3'); } },
  get copy() { return t('emailInDialog.copy'); },
  get copyDone() { return t('emailInDialog.copyDone'); },
  get trigger() { return t('emailInDialog.disableCurrentEmail'); },
  get confirmTitle() { return t('emailInDialog.areYouSureYou'); },
  get confirmDescription() { return t('emailInDialog.thisActionCannotBe'); },
  get confirmAction() { return t('emailInDialog.disableCurrent'); },
  get menuThread() { return t('emailInDialog.emailToThread'); },
  get menuChannel() { return t('emailInDialog.emailToChannel'); },
  get menuMessage() { return t('emailInDialog.emailToMessage'); },
} as const;

const PLURAL = { thread: 'threads', channel: 'channels', conversation: 'conversations' } as const;
const fetchAddress = (kind: EmailInKind, id: Id, reset: boolean) =>
  request<{ address: string }>('POST', `/${PLURAL[kind]}/${id}/email-address${reset ? '/reset' : ''}`, {}).then((r) => r.address);

export function EmailInDialog({ open, onClose, kind, id, group = false }: { open: boolean; onClose: () => void; kind: EmailInKind; id: Id; group?: boolean }) {
  const [address, setAddress] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!open) return;
    setCopied(false);
    setAddress(null);
    let live = true;
    fetchAddress(kind, id, false).then(
      (a) => live && setAddress(a),
      () => {
        if (live) toast({ message: t('emailInDialog.couldnTGetThe'), tone: 'error' });
      },
    );
    return () => {
      live = false;
    };
  }, [open, kind, id]);
  const text = kind === 'conversation' ? (group ? emailInText.groupMessage : emailInText.privateMessage) : emailInText[kind];
  return (
    <>
      <Dialog open={open} onClose={onClose} title={text.title} className="dialog-confirm">
        <div className="stack">
          <p className="email-in-text">{text.description}</p>
          <div className="email-in-row">
            <code className="input email-in-address" aria-label={text.title}>{address ?? '\xa0'}</code>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!address}
              onClick={() => {
                if (!address) return;
                void copyText(address);
                setCopied(true);
              }}
            >
              {copied ? emailInText.copyDone : emailInText.copy}
            </button>
          </div>
          <div className="row-end">
            <button type="button" className="btn btn-s" disabled={!address} onClick={() => setConfirm(true)}>{emailInText.trigger}</button>
          </div>
        </div>
      </Dialog>
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={emailInText.confirmTitle}
        description={emailInText.confirmDescription}
        confirmLabel={emailInText.confirmAction}
        destructive
        onConfirm={async () => {
          setAddress(await fetchAddress(kind, id, true));
          setCopied(false);
        }}
      />
    </>
  );
}
