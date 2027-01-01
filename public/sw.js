// Poly service worker: handles content-free Web Push notifications and deep-linking into chats.
// Deliberately installs no network interceptor so assets always load straight from the Mac engine.

const AGENT_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  kilo: 'Kilo',
  cursor: 'Cursor',
  kiro: 'Kiro',
  'pi-acp': 'Pi',
};

function formatAgent(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const clean = raw.trim();
  const key = clean.toLowerCase();
  return AGENT_NAMES[key] || (clean.length > 24 ? clean.slice(0, 24) : clean);
}

function formatProject(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const clean = raw.replace(/[\\/]+/g, '').trim();
  return clean ? clean.slice(0, 32) : null;
}

function copyFor(kind, agent, project) {
  const who = agent || 'An agent';
  switch (kind) {
    case 'approval':
      return {
        title: project ? `Approval · ${project}` : 'Poly · Approval needed',
        body: `${who} is waiting for your approval.`,
      };
    case 'question':
      return {
        title: project ? `Question · ${project}` : 'Poly · Question waiting',
        body: `${who} asked a question.`,
      };
    case 'limit':
      return {
        title: project ? `Usage limit · ${project}` : 'Poly · Usage limit',
        body: `${who} reached a usage limit.`,
      };
    case 'setup':
      return {
        title: project ? `Setup failed · ${project}` : 'Poly · Setup failed',
        body: 'Worktree setup needs attention.',
      };
    case 'done':
      return {
        title: project ? `Finished · ${project}` : 'Poly · Finished',
        body: `${agent || 'Your agent'} finished responding.`,
      };
    case 'failed':
      return {
        title: project ? `Failed · ${project}` : 'Poly · Failed',
        body: `${who} ended with an error.`,
      };
    case 'stuck':
      return {
        title: project ? `Stuck · ${project}` : 'Poly · Stuck',
        body: `${who} has stopped responding.`,
      };
    case 'terminal':
      return {
        title: project ? `Terminal · ${project}` : 'Poly · Terminal waiting',
        body: `${who} is waiting in its terminal.`,
      };
    case 'message':
      return {
        title: project ? `Message · ${project}` : 'Poly · Message',
        body: `${who} sent you a message.`,
      };
    case 'test':
      return {
        title: 'Poly',
        body: 'Phone notifications are working.',
      };
    default:
      return {
        title: project ? `Poly · ${project}` : 'Poly',
        body: `${who} needs your attention.`,
      };
  }
}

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
  const req = typeof payload.req === 'string' && payload.req ? payload.req : null;
  const id = typeof payload.id === 'string' && payload.id ? payload.id : null;
  const agent = formatAgent(payload.agent);
  const project = formatProject(payload.project);
  const copy = copyFor(kind, agent, project);
  const tag = req ? `poly:${chat || 'req'}:${req}` : chat ? `poly:${chat}` : 'poly:test';

  event.waitUntil(
    self.registration.showNotification(copy.title, {
      body: copy.body,
      icon: '/icon-192.png',
      badge: '/icon-180.png',
      tag,
      renotify: true,
      data: { chat, req, id },
    }),
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification?.data || {};
  const chat = typeof data.chat === 'string' && data.chat ? data.chat : null;
  const req = typeof data.req === 'string' && data.req ? data.req : null;
  let targetUrl = '/';
  if (chat) {
    const params = new URLSearchParams();
    params.set('chat', chat);
    if (req) params.set('focusApproval', req);
    targetUrl = `/?${params.toString()}`;
  }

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
      if (chat) {
        chosen.postMessage({
          type: 'poly:open-chat',
          chatId: chat,
          ...(req ? { requestId: req } : {}),
        });
      }
      return;
    }
    if (typeof self.clients.openWindow === 'function') {
      await self.clients.openWindow(targetUrl);
    }
  })());
});
