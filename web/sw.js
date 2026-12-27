const PRECACHE = __PRECACHE__;
const CACHE = 'shell-' + __VERSION__;
const SHELL = '/index.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll([SHELL, ...PRECACHE]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function fromCacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const res = await fetch(request);
  if (res.ok && !(res.headers.get('content-type') || '').includes('text/html')) {
    const cache = await caches.open(CACHE);
    await cache.put(request, res.clone());
  }
  return res;
}

async function navigation(request) {
  try {
    return await fetch(request);
  } catch {
    const cached = await caches.match(SHELL);
    return cached || Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigation(request));
  } else if (url.pathname.startsWith('/assets/') || PRECACHE.includes(url.pathname)) {
    event.respondWith(fromCacheFirst(request));
  }
});

function appPath(raw) {
  try {
    const u = new URL(raw || '/', self.location.origin);
    const path = u.pathname + u.search + u.hash;
    return path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\') ? path : '/';
  } catch {
    return '/';
  }
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const path = appPath(data.url);
  const approval = approvalOf(data.approval);
  const actions = approval && Array.isArray(data.actions)
    ? data.actions.filter((a) => a && typeof a.id === 'string' && typeof a.title === 'string').map((a) => ({ action: a.id, title: a.title }))
    : [];
  event.waitUntil(
    self.registration.showNotification(data.title || 'New activity', {
      body: data.body || '',
      tag: data.tag || path,
      renotify: !!data.tag,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { path, approval },
      ...(actions.length ? { actions } : {}),
    }),
  );
});

function approvalOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isSafeInteger(id) || id <= 0 || typeof raw.commandHash !== 'string') return null;
  // The token the server minted for this person's notification; a decision from here needs it.
  const token = typeof raw.oneTapToken === 'string' ? raw.oneTapToken : typeof raw.token === 'string' ? raw.token : undefined;
  return { id, commandHash: raw.commandHash, token };
}

// Approve or Deny on an approval's notification: the decision goes from this browser's own
// session, naming the command hash the push carried and that a notification sent it. When the
// server refuses (the session wasn't confirmed in the last 10 minutes, the notification didn't show
// all of the request, someone else decided, the command changed), the card opens.
async function decideFromNotification(approval, decision) {
  try {
    const res = await fetch('/api/v1/approvals/' + approval.id + '/decision', {
      method: 'POST',
      credentials: 'include',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Requested-With': 'hidoki' },
      body: JSON.stringify({ decision, commandHash: approval.commandHash, source: 'notification', token: approval.token }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = appPath(event.notification.data && event.notification.data.path);
  const approval = approvalOf(event.notification.data && event.notification.data.approval);
  const decision = event.action === 'APPROVE' ? 'approve' : event.action === 'DENY' ? 'deny' : null;
  event.waitUntil((async () => {
    if (approval && decision && await decideFromNotification(approval, decision)) return;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find((c) => new URL(c.url).origin === self.location.origin);
    if (client) {
      await client.focus();
      client.postMessage({ type: 'navigate', path });
      return;
    }
    await self.clients.openWindow(path);
  })());
});
