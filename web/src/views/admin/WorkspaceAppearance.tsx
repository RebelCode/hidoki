import { useEffect, useState } from 'react';
import { api } from '../../api/client.ts';
import type { Id } from '../../api/types.ts';
import { BRAND } from '../../brand.ts';
import { ACCENTS, accentOf, type AccentKey } from '../../lib/accent.ts';
import { LOGO_ACCEPT, LOGO_MAX, LOGO_TYPES } from '../../lib/logos.ts';
import { errorMessage, workspaceSaved } from '../../store/actions.ts';
import { useStore } from '../../store/store.ts';
import { Dialog } from '../../ui/Dialog.tsx';
import { WorkspaceMark } from '../../ui/WorkspaceMark.tsx';
import { SaveStatus, useSaver } from '../settings/common.tsx';
import { t, type MessageKey } from '../../i18n/index.ts';

const ACCENT_LABEL: Record<AccentKey, MessageKey> = {
  blue: 'admin.workspaceAppearance.blue',
  green: 'admin.workspaceAppearance.green',
  teal: 'admin.workspaceAppearance.teal',
  rust: 'admin.workspaceAppearance.rust',
  crimson: 'admin.workspaceAppearance.crimson',
  graphite: 'admin.workspaceAppearance.graphite',
};

const useWorkspace = (ws: Id) => useStore((s) => s.workspaces.find((w) => w.id === ws));

// Twist's Logo setting: upload or replace the team's logo, and take it off again.
export function Logo({ ws }: { ws: Id }) {
  const workspace = useWorkspace(ws);
  const [busy, setBusy] = useState<null | 'upload' | 'remove'>(null);
  const [error, setError] = useState('');
  const apply = async (avatarFileId: string | null, kind: 'upload' | 'remove') => {
    setBusy(kind);
    setError('');
    try {
      workspaceSaved(await api.updateWorkspace(ws, { avatarFileId }));
    } catch (e) {
      setError(kind === 'upload' ? t('admin.workspaceSettings.couldNotChangeThe') : errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    if (!LOGO_TYPES.test(file.type)) return setError(t('admin.workspaceSettings.pickAPngJpeg'));
    if (file.size > LOGO_MAX) return setError(t('admin.workspaceSettings.thatImageIsOver'));
    setBusy('upload');
    try {
      const uploaded = await api.upload(ws, file);
      if (!uploaded.fileId) throw new Error(t('admin.workspaceSettings.uploadNoFileId'));
      await apply(uploaded.fileId, 'upload');
    } catch {
      setError(t('admin.workspaceSettings.couldNotChangeThe'));
      setBusy(null);
    }
  };
  return (
    <div className="field">
      <span className="field-label">{t('admin.workspaceSettings.logo')}</span>
      <div className="avatar-edit">
        <WorkspaceMark workspace={workspace} xl />
        <div className="stack-s">
          <label className="btn file-btn" aria-disabled={busy !== null}>
            <input type="file" accept={LOGO_ACCEPT} disabled={busy !== null} onChange={(e) => { void onFile(e.target.files?.[0]); e.target.value = ''; }} />
            {busy === 'upload' ? t('admin.workspaceSettings.uploading') : workspace?.avatarUrl ? t('admin.workspaceSettings.updateLogo') : t('admin.workspaceSettings.uploadLogo')}
          </label>
          {workspace?.avatarUrl && <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => void apply(null, 'remove')}>{busy === 'remove' ? t('admin.workspaceSettings.removing') : t('admin.workspaceSettings.removeLogo')}</button>}
          <span className="field-hint">{t('admin.workspaceSettings.pickAnImageUp')}</span>
          {error && <span className="field-error" role="alert">{error}</span>}
        </div>
      </div>
    </div>
  );
}

// The team name, saved when the field loses focus or on Enter.
export function WorkspaceNameField({ ws }: { ws: Id }) {
  const workspace = useWorkspace(ws);
  const [name, setName] = useState(workspace?.name ?? '');
  useEffect(() => setName(workspace?.name ?? ''), [workspace?.name]);
  const saver = useSaver(async (value: string) => workspaceSaved(await api.updateWorkspace(ws, { name: value })));
  const commit = () => {
    const v = name.trim();
    if (v && v !== workspace?.name) void saver.run(v);
    else setName(workspace?.name ?? '');
  };
  return (
    <label className="field form-narrow">
      <span className="field-label">{t('settings.dialog.teamName')} <SaveStatus state={saver.state} error={saver.error} /></span>
      <input className="input" value={name} onChange={(e) => setName(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} maxLength={100} required />
      <span className="field-hint">{t('settings.dialog.teamNameHint')}</span>
    </label>
  );
}

// Six contrast-checked swatches. Picking one recolours the app at once and saves straight away;
// if the save fails the old accent comes back.
export function AccentField({ ws, brandNote = true }: { ws: Id; brandNote?: boolean }) {
  const workspace = useWorkspace(ws);
  const current = accentOf(workspace?.accent);
  const saver = useSaver(async (accent: AccentKey) => workspaceSaved(await api.updateWorkspace(ws, { accent })));
  const pick = async (accent: AccentKey) => {
    if (accent === current) return;
    workspaceSaved({ id: ws, accent });
    if (!(await saver.run(accent))) workspaceSaved({ id: ws, accent: current });
  };
  const name = workspace?.name ?? BRAND.name;
  return (
    <div className="field">
      <span className="field-label" id={'accent-label-' + ws}>{t('admin.workspaceAppearance.accentColour')} <SaveStatus state={saver.state} error={saver.error} /></span>
      <div className="accent-swatches" role="radiogroup" aria-labelledby={'accent-label-' + ws} aria-describedby={'accent-hint-' + ws}>
        {ACCENTS.map((key) => (
          <label key={key} className="accent-swatch" data-accent={key}>
            <input type="radio" className="visually-hidden" name={'accent-' + ws} value={key} checked={key === current} onChange={() => void pick(key)} />
            <span className="accent-dot" aria-hidden="true" />
            <span className="accent-name">{t(ACCENT_LABEL[key])}</span>
          </label>
        ))}
      </div>
      <span className="field-hint" id={'accent-hint-' + ws}>{t(brandNote ? 'admin.workspaceAppearance.accentHint' : 'admin.workspaceAppearance.accentHintShort', { name, app: BRAND.name })}</span>
    </div>
  );
}

// The shortcut from the workspace menu: logo, name and accent in one small dialog, for admins.
export function WorkspaceAppearanceDialog({ ws, open, onClose }: { ws: Id; open: boolean; onClose: () => void }) {
  const workspace = useWorkspace(ws);
  const name = workspace?.name ?? BRAND.name;
  return (
    <Dialog open={open} onClose={onClose} title={t('admin.workspaceAppearance.title')} className="ws-appearance-dialog">
      <div className="stack">
        <p className="muted small ws-appearance-sub">{t('admin.workspaceAppearance.adminsOnly', { name })}</p>
        <Logo ws={ws} />
        <WorkspaceNameField ws={ws} />
        <AccentField ws={ws} brandNote={false} />
        <p className="muted small">{t('admin.workspaceAppearance.brandNote', { app: BRAND.name })}</p>
        <div className="row-end">
          <button type="button" className="btn btn-primary" onClick={onClose}>{t('admin.workspaceAppearance.done')}</button>
        </div>
      </div>
    </Dialog>
  );
}
