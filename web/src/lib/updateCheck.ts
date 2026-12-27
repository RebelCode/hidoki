import { useEffect, useState } from 'react';
import { t } from '../i18n/index.ts';

// The build writes its hash into the service worker: CACHE = 'shell-' + "<hash>".
export function swVersion(source: string): string | null {
  const m = /'shell-'\s*\+\s*"([^"]+)"/.exec(source);
  return m ? m[1] : null;
}

export function isNewVersion(running: string | null, latest: string | null): boolean {
  return !!running && !!latest && running !== latest;
}

export const UPDATE_TEXT = { get title() { return t('lib.updateCheck.newVersionAvailable'); }, get action() { return t('lib.updateCheck.refresh'); } };

const EVERY_MS = 30 * 60 * 1000;

async function latestVersion(): Promise<string | null> {
  try {
    const res = await fetch('/sw.js', { cache: 'no-store' });
    return res.ok ? swVersion(await res.text()) : null;
  } catch {
    return null;
  }
}

export function useNewVersion(): boolean {
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    let running: string | null = null;
    let live = true;
    let started = 0;
    const check = async () => {
      const mine = ++started;
      const latest = await latestVersion();
      // A newer check was started while this one was in flight; its answer wins.
      if (!live || mine !== started) return;
      if (running === null) running = latest;
      else if (isNewVersion(running, latest)) setFresh(true);
    };
    void check();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => void check(), EVERY_MS);
    return () => {
      live = false;
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, []);
  return fresh;
}
