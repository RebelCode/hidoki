type Observe = (el: Element, onResize: () => void) => () => void;

const observeResize: Observe = (el, onResize) => {
  const ro = new ResizeObserver(onResize);
  ro.observe(el);
  return () => ro.disconnect();
};

const USER_INPUT = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

// Late layout (images, embeds, the unread divider) grows the content after the first scroll to the
// bottom and would leave the reader part way up the history. Follow the bottom until the reader
// scrolls or the content has settled.
export function pinToBottom(scroller: HTMLElement, content: Element, opts: { settleMs?: number; observe?: Observe } = {}): () => void {
  const observe = opts.observe ?? observeResize;
  let pinned = true;
  const stopObserving = observe(content, () => {
    if (pinned) scroller.scrollTop = scroller.scrollHeight;
  });
  const release = () => {
    if (!pinned) return;
    pinned = false;
    stopObserving();
    clearTimeout(timer);
    USER_INPUT.forEach((e) => scroller.removeEventListener(e, release));
  };
  const timer = setTimeout(release, opts.settleMs ?? 1500);
  USER_INPUT.forEach((e) => scroller.addEventListener(e, release, { passive: true }));
  return release;
}
