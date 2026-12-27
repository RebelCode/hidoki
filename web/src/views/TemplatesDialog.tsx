import { useEffect, useState } from 'react';
import type { Id, ThreadTemplate } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { DATE_PLACEHOLDER } from '../lib/recurrence.ts';
import { errorMessage } from '../store/actions.ts';
import { deleteTemplate, loadTemplates, updateTemplate } from '../store/recurring.ts';
import { useStore } from '../store/store.ts';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Dialog } from '../ui/Dialog.tsx';

// "Save as template…" (a name) and "Manage templates…" (the channel's templates with Edit and
// Delete…) from the new-thread form's Template pill. Full screen at phone width.

export function SaveTemplateDialog({ open, onClose, onSave }: { open: boolean; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setName('');
      setError(null);
    }
  }, [open]);
  const submit = async () => {
    if (!name.trim()) return setError(tr('ui.templates.nameRequired'));
    setBusy(true);
    try {
      await onSave(name.trim());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={tr('ui.templates.saveTitle')} className="dialog-s template-dialog">
      <form className="template-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label className="field">
          <span className="field-label">{tr('ui.templates.name')}</span>
          <input className="input" value={name} maxLength={60} onChange={(e) => { setName(e.target.value); setError(null); }}
            aria-invalid={!!error} aria-describedby={error ? 'template-name-err' : undefined} />
        </label>
        {error && <p className="field-error" id="template-name-err" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{tr('ui.templates.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>{tr('ui.templates.save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function TemplatesDialog({ open, onClose, channelId }: { open: boolean; onClose: () => void; channelId: Id }) {
  const templates = useStore((s) => s.templates[channelId]);
  const users = useStore((s) => s.users);
  const me = useStore((s) => s.me);
  const admin = useStore((s) => (s.me ? s.users[s.me.id]?.role === 'ADMIN' : false));
  const [editing, setEditing] = useState<ThreadTemplate | null>(null);
  const [deleting, setDeleting] = useState<ThreadTemplate | null>(null);
  useEffect(() => {
    if (open) void loadTemplates(channelId, true).catch(() => undefined);
  }, [open, channelId]);
  const canChange = (tpl: ThreadTemplate) => admin || tpl.createdBy === me?.id;
  return (
    <Dialog open={open} onClose={onClose} title={tr('ui.templates.manageTitle')} className="dialog-m templates-dialog">
      {!templates ? (
        <p className="muted" role="status">{tr('ui.templates.loading')}</p>
      ) : templates.length === 0 ? (
        <div className="list-empty">
          <p className="list-empty-title">{tr('ui.templates.emptyTitle')}</p>
          <p className="muted">{tr('ui.templates.emptyBody')}</p>
        </div>
      ) : (
        <ul className="recurring-list">
          {templates.map((tpl) => (
            <li key={tpl.id} className="recurring-row">
              <div className="recurring-main">
                <strong className="recurring-title">{tpl.name}</strong>
                {tpl.createdBy != null && users[tpl.createdBy] && <span className="muted small">{tr('ui.templates.by', { name: users[tpl.createdBy]!.name })}</span>}
              </div>
              {canChange(tpl) && (
                <div className="recurring-actions">
                  <button type="button" className="btn btn-s" onClick={() => setEditing(tpl)}>{tr('ui.templates.edit')}</button>
                  <button type="button" className="btn btn-s" onClick={() => setDeleting(tpl)}>{tr('ui.templates.delete')}</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {editing && <EditTemplateDialog template={editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} destructive
        title={tr('ui.templates.deleteTitle', { name: deleting?.name ?? '' })} description={tr('ui.templates.deleteBody')} confirmLabel={tr('ui.templates.deleteConfirm')}
        onConfirm={async () => { if (deleting) await deleteTemplate(deleting); setDeleting(null); }} />
    </Dialog>
  );
}

function EditTemplateDialog({ template, onClose }: { template: ThreadTemplate; onClose: () => void }) {
  const [name, setName] = useState(template.name);
  const [title, setTitle] = useState(template.title);
  const [content, setContent] = useState(template.content);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!name.trim()) return setError(tr('ui.templates.nameRequired'));
    setBusy(true);
    try {
      await updateTemplate(template.id, { name: name.trim(), title, content });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title={tr('ui.templates.editTitle')} className="dialog-m template-dialog">
      <form className="template-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label className="field">
          <span className="field-label">{tr('ui.templates.name')}</span>
          <input className="input" value={name} maxLength={60} onChange={(e) => { setName(e.target.value); setError(null); }} />
        </label>
        <label className="field">
          <span className="field-label">{tr('ui.templates.titleField')}</span>
          <input className="input" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} aria-describedby="template-help" />
        </label>
        <label className="field">
          <span className="field-label">{tr('ui.templates.bodyField')}</span>
          <textarea className="input template-body" value={content} rows={8} onChange={(e) => setContent(e.target.value)} aria-describedby="template-help" />
        </label>
        <p className="muted small" id="template-help">{tr('ui.templates.help', { placeholder: DATE_PLACEHOLDER })}</p>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{tr('ui.templates.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>{tr('ui.templates.save')}</button>
        </div>
      </form>
    </Dialog>
  );
}
