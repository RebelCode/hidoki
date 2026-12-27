import { Component, type ReactNode } from 'react';
import { t } from '../i18n/index.ts';

// Keeps a lazy chunk that failed to load inside the pane or dialog that asked for it, so the rest of the app stays up.
export class ChunkBoundary extends Component<{ children?: ReactNode; quiet?: boolean }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.quiet) return null;
    return (
      <div className="state state-error" role="alert">
        <h3>{t('ui.errorBoundary.somethingBrokeOnThis')}</h3>
        <p>{t('ui.errorBoundary.reloadingUsuallyFixesIt')}</p>
        <button type="button" className="btn" onClick={() => location.reload()}>{t('ui.errorBoundary.reload')}</button>
      </div>
    );
  }
}
