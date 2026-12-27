import './legacy.ts';
// Apply the stored appearance and side menu width before anything renders.
import './lib/theme.ts';
import './lib/sidebarWidth.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { setLocale, startingLocale } from './i18n/index.ts';
import { registerServiceWorker } from './lib/push.ts';
import { trackInputMode } from './lib/inputMode.ts';
import './styles.css';

async function start() {
  trackInputMode();
  if (import.meta.env.VITE_MOCK === '1') {
    const { installMock } = await import('./mock/install.ts');
    installMock();
  } else {
    registerServiceWorker();
  }
  await setLocale(startingLocale());
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
