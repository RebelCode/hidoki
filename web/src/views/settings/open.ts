// Settings open as Twist's dialog over the page you're on: that page rides along as router state and stays behind it.
export function settingsState(): { background: { pathname: string; search: string; hash: string } } {
  const { pathname, search, hash } = window.location;
  return { background: { pathname, search, hash } };
}
