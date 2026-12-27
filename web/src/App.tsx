import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react';
import { lazyView } from './lib/lazy.ts';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { interceptExternalLinks, listenForNavigate, nativeHas, registerNativePush } from './lib/native.ts';
import { listenForBack } from './lib/backStack.ts';
import { billingReturnPath } from './lib/billing.ts';
import { getDefaultTeam, homeWorkspace } from './lib/prefs.ts';
import { resyncPush } from './lib/push.ts';
import { api } from './api/client.ts';
import { boot, setMyLanguage } from './store/actions.ts';
import { useStore } from './store/store.ts';
import { ErrorBoundary } from './ui/ErrorBoundary.tsx';
import { Toasts } from './ui/Toasts.tsx';
import { UpdateBanner } from './ui/UpdateBanner.tsx';
import { AuthLoading } from './views/AuthLoading.tsx';
import { Shell } from './views/Shell.tsx';
import { settingsLayer, type Where } from './views/settings/background.ts';
import { syncLanguage } from './i18n/account.ts';
import { getLocale, setLocale, t, useLocale } from './i18n/index.ts';

function Splash({ error }: { error?: string }) {
  return (
    <main className="auth" aria-busy={!error}>
      {error ? (
        <div className="state state-error" role="alert">
          <h3>{t('app.couldnTConnect')}</h3>
          <p>{error}</p>
          <button type="button" className="btn" onClick={() => void boot()}>{t('app.tryAgain')}</button>
        </div>
      ) : (
        <div className="splash-dot" aria-label={t('app.loading')} />
      )}
    </main>
  );
}

const authPage = <K extends string>(name: K, load: () => Promise<Record<K, ComponentType>>) => lazyView(() => load().then((m) => ({ default: m[name] })), <AuthLoading />);
const LoginPage = authPage('LoginPage', () => import('./views/Auth.tsx'));
const SetupPage = authPage('SetupPage', () => import('./views/Auth.tsx'));
const ResetPage = authPage('ResetPage', () => import('./views/Auth.tsx'));
const InvitePage = authPage('InvitePage', () => import('./views/Auth.tsx'));
const SignupPage = authPage('SignupPage', () => import('./views/Auth.tsx'));
const NewWorkspacePage = authPage('NewWorkspacePage', () => import('./views/Auth.tsx'));
const VerifySignupPage = authPage('VerifySignupPage', () => import('./views/Auth.tsx'));
const ConfirmEmailPage = authPage('ConfirmEmailPage', () => import('./views/Auth.tsx'));
const JoinPage = authPage('JoinPage', () => import('./views/Auth.tsx'));
const ConfirmAddedEmailPage = authPage('ConfirmAddedEmailPage', () => import('./views/Auth.tsx'));
const CancelEmailPage = authPage('CancelEmailPage', () => import('./views/Auth.tsx'));

const SettingsDialog = lazy(() => import('./views/settings/SettingsDialog.tsx').then((m) => ({ default: m.SettingsDialog })));
const OAuthConsent = lazy(() => import('./views/OAuthConsent.tsx').then((m) => ({ default: m.OAuthConsent })));

function PushSync() {
  const meId = useStore((s) => s.me?.id);
  useEffect(() => {
    if (meId === undefined) return;
    void resyncPush(meId).catch(() => {});
    void registerNativePush().catch(() => {});
  }, [meId]);
  return null;
}

// Applies the signed-in person's language, or their browser's until they pick one.
function LanguageSync() {
  const meId = useStore((s) => s.me?.id);
  const lang = useStore((s) => s.me?.lang);
  const langSet = useStore((s) => s.me?.langSet);
  useEffect(() => {
    if (meId === undefined) return;
    return syncLanguage({ lang, langSet }, { locale: getLocale, setLocale, save: (l) => api.updateMe({ lang: l }), apply: setMyLanguage });
  }, [meId, lang, langSet]);
  return null;
}

function NotificationClicks() {
  const navigate = useNavigate();
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; path?: string } | null;
      if (data?.type === 'navigate' && typeof data.path === 'string' && data.path.startsWith('/') && !data.path.startsWith('//')) navigate(data.path);
    };
    sw.addEventListener('message', onMessage);
    return () => sw.removeEventListener('message', onMessage);
  }, [navigate]);
  useEffect(() => listenForNavigate(window, navigate), [navigate]);
  useEffect(() => listenForBack(window), []);
  return null;
}

function ExternalLinks() {
  useEffect(() => (nativeHas('openExternal') ? interceptExternalLinks(document) : undefined), []);
  return null;
}

// Stripe sends people back to /settings/billing; this finds the workspace they were paying for.
function BillingReturn() {
  const workspaces = useStore((s) => s.workspaces);
  const { search } = useLocation();
  return <Navigate to={billingReturnPath(workspaces, search)} replace />;
}

const AUTH_PAGE = /^\/(login|setup|signup|verify|invite|reset|join|confirm-email|confirm-added-email|cancel-email|new-workspace)(\/|$)/;

function Gate() {
  const auth = useStore((s) => s.auth);
  const bootError = useStore((s) => s.bootError);
  const workspaces = useStore((s) => s.workspaces);
  const location = useLocation();

  useEffect(() => {
    void boot();
  }, []);

  const path = location.pathname;
  // A page that renders the signed-out look loads inside it too, so it doesn't flash the app's splash first.
  if (auth === 'unknown') return AUTH_PAGE.test(path) ? <AuthLoading /> : <Splash />;
  if (auth === 'error') return <Splash error={bootError} />;

  if (auth === 'needsSetup') return path === '/setup' ? <SetupPage /> : <Navigate to="/setup" replace />;
  if (auth === 'anon') {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route path="/join/:token" element={<JoinPage />} />
        <Route path="/reset/:token" element={<ResetPage />} />
        <Route path="/signup" element={<SignupPage />} />
        <Route path="/verify/:token" element={<VerifySignupPage />} />
        <Route path="/confirm-email/:token" element={<ConfirmEmailPage />} />
        <Route path="/confirm-added-email/:token" element={<ConfirmAddedEmailPage />} />
        <Route path="/cancel-email/:token" element={<CancelEmailPage />} />
        <Route path="*" element={<Navigate to="/login" replace state={{ next: path + location.search + location.hash }} />} />
      </Routes>
    );
  }

  const homeTeam = homeWorkspace(workspaces, getDefaultTeam());
  return <SignedIn home={homeTeam ? `/w/${homeTeam.id}/inbox` : '/settings'} homeWs={homeTeam?.id} />;
}

// Settings open as Twist's dialog over the app. The page behind stays the one you opened them from
// (passed as `state.background`), or the team's inbox when the settings link was opened directly.
function SignedIn({ home, homeWs }: { home: string; homeWs: number | undefined }) {
  const location = useLocation();
  const navigate = useNavigate();
  const lastWs = useStore((s) => s.wsId);
  const workspaces = useStore((s) => s.workspaces);
  // Remembered from an effect, not during render, so a render React throws away can't forget it.
  const [kept, setKept] = useState<Where | null>(null);
  const passed = (location.state as { background?: Where } | null)?.background;
  const layer = settingsLayer(location.pathname, passed, kept, (id) => workspaces.some((w) => w.id === id), [lastWs ?? undefined, homeWs]);
  const keep = layer?.keep ?? null;
  useEffect(() => setKept(keep), [keep]);
  const background = layer?.background ?? null;
  const closeSettings = () => navigate(background ? background.pathname + background.search + background.hash : home, { replace: true, state: background?.state });
  const next = (location.state as { next?: string } | null)?.next;
  return (
    <>
    <Routes location={background ?? location}>
      <Route path="/login" element={<Navigate to={next ?? home} replace />} />
      <Route path="/setup" element={<Navigate to={home} replace />} />
      <Route path="/invite/:token" element={<InvitePage />} />
      <Route path="/join/:token" element={<JoinPage />} />
      <Route path="/reset/:token" element={<ResetPage />} />
      <Route path="/confirm-email/:token" element={<ConfirmEmailPage />} />
      <Route path="/confirm-added-email/:token" element={<ConfirmAddedEmailPage />} />
      <Route path="/cancel-email/:token" element={<CancelEmailPage />} />
      <Route path="/new-workspace" element={<NewWorkspacePage />} />
      <Route path="/w/:ws/*" element={<Shell />} />
      <Route path="/settings/billing" element={<BillingReturn />} />
      <Route path="/settings/*" element={<div className="page-solo" />} />
      <Route path="/oauth/consent" element={<Suspense fallback={<Splash />}><OAuthConsent /></Suspense>} />
      <Route path="*" element={<Navigate to={home} replace />} />
    </Routes>
    {layer && <Suspense fallback={null}><SettingsDialog ws={layer.ws} onClose={closeSettings} /></Suspense>}
    </>
  );
}

export function App() {
  useLocale();
  return (
    <BrowserRouter>
      <LanguageSync />
      <NotificationClicks />
      <PushSync />
      <ExternalLinks />
      <ErrorBoundary>
        <Gate />
      </ErrorBoundary>
      <UpdateBanner />
      <Toasts />
    </BrowserRouter>
  );
}
