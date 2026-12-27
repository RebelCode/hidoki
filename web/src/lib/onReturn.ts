type Page = { doc: EventTarget & { visibilityState: string }; win: EventTarget };

// The reader came back to Hidoki: the tab is in view again or the window took focus from another app.
// What arrived while they were away was left unread, so an open view can mark it read now. `away` runs
// when the tab goes out of view, or at once if the view opened in a tab that is already out of view, so a view can
// note where the reader left it before new posts move it.
export function onReturn(back: () => void, away?: () => void, page: Page = { doc: document, win: window }): () => void {
  if (page.doc.visibilityState === 'hidden') away?.();
  const onVisibility = () => {
    if (page.doc.visibilityState === 'visible') back();
    else away?.();
  };
  page.doc.addEventListener('visibilitychange', onVisibility);
  page.win.addEventListener('focus', back);
  return () => {
    page.doc.removeEventListener('visibilitychange', onVisibility);
    page.win.removeEventListener('focus', back);
  };
}
