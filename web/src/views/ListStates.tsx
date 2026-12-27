import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { Id } from '../api/types.ts';
import { brokenBackPath, brokenText, type BrokenKind } from '../lib/brokenLinks.ts';
import { t as tr } from '../i18n/index.ts';

export function Loading({ label = tr('listStates.loading') }: { label?: string }) {
  return (
    <div className="skeleton-list" aria-busy="true" aria-label={label}>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="skeleton-row">
          <span className="skeleton skeleton-avatar" />
          <span className="skeleton-lines">
            <span className="skeleton skeleton-line" style={{ inlineSize: 60 + ((i * 17) % 30) + '%' }} />
            <span className="skeleton skeleton-line skeleton-line-s" />
          </span>
        </div>
      ))}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message?: string; onRetry: () => void }) {
  return (
    <div className="state state-error" role="alert">
      <h3>{tr('listStates.couldnTLoadThis')}</h3>
      <p>{message ?? tr('listStates.somethingWentWrong')}</p>
      <button type="button" className="btn" onClick={onRetry}>{tr('listStates.tryAgain')}</button>
    </div>
  );
}

export function EmptyState({ title, children, action, art }: { title: string; children?: ReactNode; action?: ReactNode; art?: ReactNode }) {
  return (
    <div className="state">
      {art}
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function BrokenLink({ kind, ws }: { kind: BrokenKind; ws: Id }) {
  const t = brokenText(kind);
  return (
    <div className="state" role="alert">
      <h3>{t.title}</h3>
      <p>{t.description}</p>
      <Link className="btn btn-primary" to={brokenBackPath(ws)}>{t.action}</Link>
    </div>
  );
}
