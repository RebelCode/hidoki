import type { ReactNode } from 'react';
import { BrandLockup } from '../ui/BrandMark.tsx';
import { t } from '../i18n/index.ts';

// The signed-out screens share the hidoki.app night sky: the mark and wordmark above, a striped sun on the horizon below.
export function AuthScene({ busy, children }: { busy?: boolean; children: ReactNode }) {
  return (
    <main className="auth auth-retro" aria-busy={busy || undefined}>
      <p className="auth-logo"><BrandLockup /> <span className="by">{t('auth.byRebelcode')}</span></p>
      {children}
      <div className="auth-horizon" aria-hidden="true"><div className="auth-sun" /><div className="auth-city" /></div>
    </main>
  );
}

export function AuthLoading() {
  return <AuthScene busy><div className="splash-dot" role="status" aria-label={t('auth.loading')} /></AuthScene>;
}
