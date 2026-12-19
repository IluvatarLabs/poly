// Poly service worker: handles content-free Web Push notifications and deep-linking into chats.
// Deliberately installs no network interceptor so assets always load straight from the Mac engine.

const PUSH_COPY = {
  approval: {
    title: 'Poly · Approval needed',
    body: 'An agent is waiting for your approval.',
  },
  question: {
    title: 'Poly · Question waiting',
    body: 'An agent asked a question.',
  },
  limit: {
    title: 'Poly · Usage limit',
    body: 'An agent reached a usage limit.',
  },
  setup: {
    title: 'Poly · Setup waiting',
    body: 'A worktree setup needs attention.',
  },
  done: {
    title: 'Poly · Turn finished',
    body: 'Your agent finished responding.',
  },
  test: {
    title: 'Poly',
    body: 'Phone notifications are working.',
  },
};

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', event => {
  let payload = {};
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') payload = parsed;
    } catch {
      payload = {};
    }
  }
  const kind = typeof payload.kind === 'string' ? payload.kind : '';
  const chat = typeof payload.chat === 'string' && payload.chat ? payload.chat : null;
  const copy = PUSH_COPY[kind] || {
    title: 'Poly',
    body: 'An agent needs your attention.',
  };
  event.waitUntil(
    self.registration.showNotification(copy.title, {
      body: copy.body,
      icon: '/icon-192.png',
      badge: '/icon-180.png',
      tag: chat ? `poly:${chat}` : 'poly:test',
      renotify: true,
      data: { chat },
    }),
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const chat = typeof event.notification?.data?.chat === 'string' && event.notification.data.chat
    ? event.notification.data.chat
    : null;
  const targetUrl = chat ? `/?chat=${encodeURIComponent(chat)}` : '/';

  event.waitUntil((async () => {
    const windowClients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    const sameOrigin = windowClients.filter(client => {
      try {
        return new URL(client.url).origin === self.location.origin;
      } catch {
        return false;
      }
    });
    const appClients = sameOrigin.filter(client => {
      try {
        return !new URL(client.url).pathname.startsWith('/pair');
      } catch {
        return true;
      }
    });
    const chosen = appClients.find(client => client.focused)
      || appClients.find(client => client.visibilityState === 'visible')
      || appClients[0]
      || null;

    if (chosen) {
      if (typeof chosen.focus === 'function') await chosen.focus();
      if (chat) chosen.postMessage({ type: 'poly:open-chat', chatId: chat });
      return;
    }
    if (typeof self.clients.openWindow === 'function') {
      await self.clients.openWindow(targetUrl);
    }
  })());
});
