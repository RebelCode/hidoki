import { Component, type ReactNode } from 'react';
import { t } from '../i18n/index.ts';
import { BrandLockup } from './BrandMark.tsx';

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main className="auth">
        <div className="state state-error" role="alert">
          <BrandLockup />
          <h3>{t('ui.errorBoundary.somethingBrokeOnThis')}</h3>
          <p>{t('ui.errorBoundary.reloadingUsuallyFixesIt')}</p>
          {import.meta.env.DEV && <pre className="small">{this.state.error.message}</pre>}
          <button type="button" className="btn" onClick={() => location.reload()}>{t('ui.errorBoundary.reload')}</button>
        </div>
      </main>
    );
  }
}
