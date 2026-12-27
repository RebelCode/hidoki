import type { Location } from 'react-router';

export type Where = Pick<Location, 'pathname' | 'search' | 'hash'> & { state?: unknown; key?: string };

export const SETTINGS_PATH = /^(?:\/settings(?:\/|$)|\/w\/(\d+)\/settings(?:\/|$))/;

const WS_PATH = /^\/w\/(\d+)\//;

export interface SettingsLayer {
  // The page shown behind the dialog; null when there is none to show.
  background: Where | null;
  // The page to remember while the dialog stays open, so switching panes keeps it.
  keep: Where | null;
  // The team whose panes the dialog lists.
  ws: number | undefined;
}

// Settings open as a dialog over the page they were opened from (`passed`, router state on the
// first settings URL; `kept` after that). Opened directly, the page behind is a team's inbox, and
// only a team you're in: the shell redirects any other, and that redirect would replace the
// settings URL and close the dialog.
export function settingsLayer(pathname: string, passed: Where | undefined, kept: Where | null, isMember: (ws: number) => boolean, fallbacks: (number | undefined)[]): SettingsLayer | null {
  const settings = SETTINGS_PATH.exec(pathname);
  if (!settings) return null;
  const keep = passed && !SETTINGS_PATH.test(passed.pathname) ? passed : kept;
  const urlWs = settings[1] ? Number(settings[1]) : undefined;
  const behindWs = Number(WS_PATH.exec(keep?.pathname ?? '')?.[1]) || undefined;
  const ws = urlWs ?? behindWs ?? fallbacks.find((id) => id !== undefined);
  if (keep) return { background: keep, keep, ws };
  const inboxWs = [urlWs, ...fallbacks].find((id): id is number => id !== undefined && isMember(id));
  return { background: inboxWs === undefined ? null : { pathname: `/w/${inboxWs}/inbox`, search: '', hash: '' }, keep: null, ws };
}
