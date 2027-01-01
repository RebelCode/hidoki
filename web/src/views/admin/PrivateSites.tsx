import { useId, useState, type FormEvent } from 'react';
import type { Id } from '../../api/types.ts';
import { t } from '../../i18n/index.ts';
import { toast } from '../../store/actions.ts';
import { Icon } from '../../ui/Icon.tsx';
import { ConfirmDialog, ResourceView, Section, formatDate, useResource } from '../settings/common.tsx';
import { privateSiteError, privateSitesApi, type PrivateSite } from './privateSites.ts';

// Sites that need a sign-in, whose links get a preview. The server keeps each token sealed and never
// sends it back.
export function PrivateSites({ ws }: { ws: Id }) {
  const r = useResource(() => privateSitesApi.list(ws), [ws]);
  const [name, setName] = useState('');
  const [origin, setOrigin] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<PrivateSite | null>(null);
  const id = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const added = await privateSitesApi.add(ws, { name: name.trim(), origin: origin.trim(), token: token.trim() });
      r.set((cur) => [...cur, added]);
      setName('');
      setOrigin('');
      setToken('');
      toast({ message: t('admin.privateSites.added', { name: added.name }) });
    } catch (err) {
      setError(privateSiteError(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (site: PrivateSite) => {
    await privateSitesApi.remove(ws, site.id);
    r.set((cur) => cur.filter((x) => x.id !== site.id));
  };

  return (
    <Section title={t('admin.privateSites.title')} description={t('admin.privateSites.description')}>
      <form className="stack" onSubmit={submit}>
        <div className="form-grid">
          <label className="field"><span className="field-label">{t('admin.privateSites.name')}</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} autoComplete="off" />
          </label>
          <div className="field">
            <label className="field-label" htmlFor={id + '-origin'}>{t('admin.privateSites.address')}</label>
            <input id={id + '-origin'} className="input" type="url" value={origin} onChange={(e) => setOrigin(e.target.value)} required maxLength={300} autoComplete="off" spellCheck={false} aria-describedby={id + '-origin-hint'} />
            <span id={id + '-origin-hint'} className="field-hint">{t('admin.privateSites.addressHint')}</span>
          </div>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={id + '-token'}>{t('admin.privateSites.token')}</label>
          <input id={id + '-token'} className="input" type="password" autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} required minLength={20} maxLength={4000} aria-describedby={id + '-token-hint'} />
          <span id={id + '-token-hint'} className="field-hint">{t('admin.privateSites.tokenHint')}</span>
        </div>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row"><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('admin.privateSites.saving') : t('admin.privateSites.add')}</button></div>
      </form>
      <ResourceView r={r} skeleton={2}>
        {(list) => list.length ? (
          <ul className="rows">
            {[...list].sort((a, b) => a.name.localeCompare(b.name) || a.origin.localeCompare(b.origin)).map((site) => (
              <li key={site.id} className="item-row">
                <Icon name="globe" />
                <div className="item-main">
                  <span className="item-title">{site.name}</span>
                  <span className="small">{site.origin}</span>
                  <span className="muted small">{t('admin.privateSites.since', { date: formatDate(site.createdAt) })}</span>
                </div>
                <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(site)}>{t('admin.privateSites.remove')}</button>
              </li>
            ))}
          </ul>
        ) : <p className="muted small">{t('admin.privateSites.empty')}</p>}
      </ResourceView>
      <ConfirmDialog open={!!removing} title={t('admin.privateSites.removeTitle', { name: removing?.name ?? '' })} confirmLabel={t('admin.privateSites.remove')} danger onClose={() => setRemoving(null)} onConfirm={() => remove(removing!)}>
        {t('admin.privateSites.removeBody', { origin: removing?.origin ?? '' })}
      </ConfirmDialog>
    </Section>
  );
}
