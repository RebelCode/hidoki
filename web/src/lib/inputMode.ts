const NAV_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', ' ']);

export const isNavigationKey = (key: string): boolean => NAV_KEYS.has(key);

// Focus rings on buttons and links show only once someone navigates by keyboard, never on a programmatic focus when a view opens.
export function trackInputMode(root: HTMLElement = document.documentElement): void {
  addEventListener('keydown', (e) => { if (isNavigationKey(e.key) && !e.metaKey && !e.ctrlKey) root.dataset.kbd = ''; }, true);
  addEventListener('pointerdown', () => { delete root.dataset.kbd; }, true);
}
