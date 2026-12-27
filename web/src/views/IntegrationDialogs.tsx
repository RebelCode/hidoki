import { createContext, useContext, useEffect, useState, type FormEvent } from 'react';
import type { Id } from '../api/types.ts';
import { integrationsApi, type IssueLink, type Repo } from '../lib/integrations.ts';
import { errorMessage, toast } from '../store/actions.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { Icon } from '../ui/Icon.tsx';
import type { SystemMessageData } from '../ui/SystemMessage.tsx';
import { t } from '../i18n/index.ts';

const LAST_REPO = 'hidoki.lastGithubRepo';

const remembered = () => {
  try {
    return localStorage.getItem(LAST_REPO) ?? '';
  } catch {
    return '';
  }
};

// File a GitHub issue from a thread or one comment. The butler drafts the title and body when the
// server has a model; the person picks the repository and edits before anything is filed.
export function CreateIssueDialog({ ws, threadId, commentId, onClose }: { ws: Id; threadId: Id; commentId: Id | null; onClose: () => void }) {
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [repo, setRepo] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [drafting, setDrafting] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  const [byModel, setByModel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    integrationsApi.repos(ws).then((list) => {
      if (!live) return;
      setRepos(list);
      const last = remembered();
      setRepo(list.some((r) => r.fullName === last) ? last : list[0]?.fullName ?? '');
    }, (e) => live && (setRepos([]), setError(errorMessage(e))));
    integrationsApi.draftIssue(threadId, commentId).then((d) => {
      if (!live) return;
      setTitle(d.title);
      setBody(d.body);
      setNote(d.note);
      setByModel(d.drafted === 'model');
    }, (e) => live && setError(errorMessage(e))).finally(() => live && setDrafting(false));
    return () => {
      live = false;
    };
  }, [ws, threadId, commentId]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!repo || !title.trim()) return;
    setBusy(true);
    setError('');
    try {
      const made = await integrationsApi.createIssue(threadId, { repo, title: title.trim(), body, commentId });
      try {
        localStorage.setItem(LAST_REPO, repo);
      } catch {}
      toast({ message: t('integrations.issueCreated', { ref: `${made.repo}#${made.number}` }) });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={t('integrations.createGithubIssue')} className="dialog-issue">
      <form className="thread-dialog-body issue-form" onSubmit={submit} aria-busy={drafting}>
        <label className="field"><span className="field-label">{t('integrations.repository')}</span>
          <select className="input" value={repo} onChange={(e) => setRepo(e.target.value)} required disabled={!repos?.length}>
            {repos === null && <option value="">{t('integrations.loadingRepositories')}</option>}
            {repos?.length === 0 && <option value="">{t('integrations.noRepositories')}</option>}
            {repos?.map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">{t('integrations.issueTitle')}</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={256} placeholder={drafting ? t('integrations.drafting') : ''} />
        </label>
        <label className="field"><span className="field-label">{t('integrations.issueDescription')}</span>
          <textarea className="input issue-body" rows={9} value={body} onChange={(e) => setBody(e.target.value)} maxLength={60000} placeholder={drafting ? t('integrations.drafting') : ''} />
        </label>
        {drafting ? <p className="field-hint" role="status"><span className="butler-spinner" aria-hidden="true" /> {t('integrations.draftingFromThread')}</p>
          : <p className="field-hint">{note ?? (byModel ? t('integrations.draftedByButler') : t('integrations.draftFromText'))}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('integrations.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || drafting || !repo || !title.trim()}>{busy ? t('integrations.creating') : t('integrations.createIssue')}</button>
        </div>
      </form>
    </Dialog>
  );
}

// Save notes on a thread to the Notion page or database an admin chose for its channel.
export function SaveToNotionDialog({ threadId, destination, onClose }: { threadId: Id; destination: string; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{ url: string; note: string | null } | null>(null);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await integrationsApi.saveToNotion(threadId);
      setSaved({ url: r.url, note: r.note });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title={t('integrations.saveToNotion')} className="dialog-confirm">
      <div className="thread-dialog-body">
        {saved ? (
          <>
            <p className="notion-done" role="status"><Icon name="check" /> {t('integrations.savedTo', { destination })}</p>
            {saved.note && <p className="field-hint">{saved.note}</p>}
            <div className="row-end">
              <a className="btn" href={saved.url} target="_blank" rel="noopener noreferrer">{t('integrations.openInNotion')}</a>
              <button type="button" className="btn btn-primary" onClick={onClose}>{t('integrations.done')}</button>
            </div>
          </>
        ) : (
          <>
            <p>{t('integrations.notesGoTo', { destination })}</p>
            <p className="field-hint">{t('integrations.notionExplainer')}</p>
            {error && <p className="field-error" role="alert">{error}</p>}
            <div className="row-end">
              <button type="button" className="btn" onClick={onClose}>{t('integrations.cancel')}</button>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()} autoFocus>{busy ? t('integrations.saving') : t('integrations.saveToNotion')}</button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

// The thread's issues by link id, so each reference line shows the state GitHub last reported.
export const IssueStates = createContext<Map<Id, IssueLink>>(new Map());

const s = (v: unknown) => (typeof v === 'string' ? v : '');

// The line a thread shows for an issue filed from it or notes saved from it: who, what, a link,
// and for an issue its live state.
export function IntegrationNote({ data, id }: { data: SystemMessageData; id?: string }) {
  const states = useContext(IssueStates);
  const who = s(data.initiatorName) || t('ui.systemMessage.someone');
  const url = s(data.url);
  const safe = /^https:\/\//.test(url) ? url : undefined;
  if (data.type === 'GITHUB_ISSUE') {
    const live = typeof data.linkId === 'number' ? states.get(data.linkId) : undefined;
    const ref = `${s(data.repo)}#${typeof data.number === 'number' ? data.number : ''}`;
    const state = live?.state ?? null;
    return (
      <div id={id} className="system-message integration-note" role="note">
        <p>
          <strong>{who}</strong> {t('integrations.createdIssue')}{' '}
          <a href={safe} target="_blank" rel="noopener noreferrer" className="integration-link">{ref}</a>
          {(live?.title || s(data.title)) && <span className="integration-title"> · {live?.title || s(data.title)}</span>}
          {state && <span className={'issue-state is-' + state}>{state === 'open' ? t('integrations.open') : t('integrations.closed')}</span>}
        </p>
      </div>
    );
  }
  return (
    <div id={id} className="system-message integration-note" role="note">
      <p>
        <strong>{who}</strong> {t('integrations.savedNotesTo')}{' '}
        <a href={safe} target="_blank" rel="noopener noreferrer" className="integration-link">{s(data.destination) || t('integrations.notion')}</a>
      </p>
    </div>
  );
}

export const isIntegrationNote = (data: SystemMessageData | null | undefined) => data?.type === 'GITHUB_ISSUE' || data?.type === 'NOTION_SAVED';
