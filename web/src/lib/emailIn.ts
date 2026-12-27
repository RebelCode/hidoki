import { useEffect, useState } from 'react';
import { request } from '../api/client.ts';

let enabled: Promise<boolean> | null = null;

// Whether this server has email-in turned on; the menus show their email items only if it does.
export function useEmailInEnabled(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    enabled ??= request<{ emailInEnabled?: boolean }>('GET', '/setup-status').then((s) => !!s.emailInEnabled, () => false);
    let live = true;
    void enabled.then((v) => live && setOn(v));
    return () => {
      live = false;
    };
  }, []);
  return on;
}
