import { poly, shell } from '../core.js';

export const native = Boolean(window.webkit?.messageHandlers?.mac);
export function mac(action, fields = {}) {
  if (!native) return Promise.reject(new Error('This action requires the Mac app.'));
  return window.webkit.messageHandlers.mac.postMessage({ action, ...fields });
}

const normPath = value => (value.length > 1 ? value.replace(/\/+$/, '') : value);

function parsePayload(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function focusApprovalCard(requestId) {
  let attempts = 0;
  const tryFocus = () => {
    const visible = node => Boolean(node && !node.closest('[hidden]'));
    const pickVisible = sel => [...document.querySelectorAll(sel)].find(visible) || null;
    const selector = requestId ? `.approval-card[data-request-id="${CSS.escape(requestId)}"]` : '.approval-card';
    const card = requestId
      ? (pickVisible(selector) || (attempts >= 40 ? pickVisible('.approval-card') : null))
      : pickVisible('.approval-card');
    if (card) {
      card.scrollIntoView({ block: 'center' });
      const target = card.dataset.defaultDeny === '1'
        ? (card.querySelector('.card-deny:not(:disabled)') || card)
        : (card.querySelector('.card-allow:not(:disabled)') || card);
      target.focus({ preventScroll: true });
      return;
    }
    if (attempts < 40) {
      attempts += 1;
      setTimeout(tryFocus, 50);
    }
  };
  requestAnimationFrame(tryFocus);
}

// Handles macOS notification category actions (`poly.approval`): Allow opens and focuses the approval card (never
// auto-approves); Deny denies the still-live approval in the background without stealing focus, or focuses the chat if
// the request is already stale.
export async function handleNotificationAction(raw) {
  const payload = parsePayload(raw);
  const chat = typeof payload?.chat === 'string' ? payload.chat : '';
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
  const action = typeof payload?.action === 'string' ? payload.action : '';
  if (!chat) return false;
  await shell.ready;

  if (action === 'deny') {
    const state = await poly.get(`/api/chats/${encodeURIComponent(chat)}?limit=1`).catch(() => null);
    const chatState = state?.chat || state;
    const pending = [...(chatState?.turn?.requests || []), ...(chatState?.pending || [])];
    const req = requestId ? pending.find(item => item.id === requestId) : pending.find(item => item.kind !== 'question');
    if (req) {
      const ask = req.ask && typeof req.ask === 'object' ? req.ask : {};
      const acpKind = id => (Array.isArray(ask.options) ? ask.options.find(option => option?.optionId === id)?.kind : undefined);
      const denyChoice = (req.choices || []).find(choice => choice.kind === 'deny' && acpKind(choice.id) !== 'reject_always');
      try {
        await poly.post(`/api/chats/${encodeURIComponent(chat)}/answer`, {
          requestId: req.id,
          answer: { allow: false, ...(denyChoice ? { choice: denyChoice.id } : {}) },
        });
        window.webkit?.messageHandlers?.notify?.postMessage({
          action: 'withdraw',
          id: `chat:${chat}:${req.id}`,
        }).catch(() => {});
        return true;
      } catch { /* fall through to focus chat if already stale */ }
    }
    if (native) await mac('show').catch(() => {});
    await poly.openThread(chat, { reveal: true });
    return true;
  }

  await poly.openThread(chat, { reveal: true, focus: true, requestId: requestId || null });
  if (action === 'allow') focusApprovalCard(requestId);
  return true;
}

let shownWhatsNewVersion = null;
// Quiet, dismissible lower-right notice shown once after updating to a new version (never on first install).
export async function showWhatsNew(raw) {
  const payload = parsePayload(raw);
  const version = typeof payload?.version === 'string' ? payload.version.trim() : '';
  if (!version || shownWhatsNewVersion === version) return false;
  shownWhatsNewVersion = version;
  await shell.ready;
  const releaseUrl = typeof payload?.url === 'string' && payload.url.startsWith('https://')
    ? payload.url
    : `https://github.com/IluvatarLabs/poly/releases/tag/v${encodeURIComponent(version)}`;
  poly.ui.toast(`Updated to v${version}`, {
    action: 'What’s new',
    run: () => poly.browser.external({ url: releaseUrl }).catch(shell.fail),
  });
  return true;
}

poly.commands.register('mac.usage', { title: 'Usage', run: async () => { await shell.ready; poly.commands.run('usage.open'); } });
poly.commands.register('mac.search', { run: async () => { await shell.ready; poly.commands.run('palette.open'); } });
poly.commands.register('mac.notificationAction', { run: handleNotificationAction });
poly.commands.register('mac.whatsNew', { run: showWhatsNew });
poly.commands.register('mac.deeplink', { run: async value => {
  await shell.ready;
  const url = new URL(value);
  if (url.protocol !== 'poly:') throw new Error('Not a Poly link.');
  if (url.hostname === 'settings') {
    if (url.pathname === '/connections/ssh/add') {
      const host = url.searchParams.get('name');
      if (!host) throw new Error('This connection link needs a host name.');
      poly.settings.open('connections');
      const { connectionDialog } = await import('../machines.js');
      return connectionDialog(() => poly.settings.open('connections'), host);
    }
    poly.settings.open(url.pathname.startsWith('/connections') ? 'connections' : url.pathname.slice(1) || 'general');
    return;
  }
  if (url.hostname === 'threads' && url.pathname !== '/new') {
    const id = decodeURIComponent(url.pathname.slice(1));
    if (!id || id.includes('/')) throw new Error('This link needs a chat ID.');
    await poly.openThread(id, { reveal: true, focus: true });
    return;
  }
  if (!['threads', 'new'].includes(url.hostname)) throw new Error('Unsupported Poly link.');
  // `poly://new` requires at least one of `prompt`, `path`, or `originUrl`, and is a no-op without them.
  // A project named only by its Git remote (`originUrl` without `path`) is rejected explicitly rather than guessed.
  if (url.hostname === 'new' && !['prompt', 'path', 'originUrl'].some(key => url.searchParams.has(key))) return;
  if (url.searchParams.has('originUrl') && !url.searchParams.has('path')) throw new Error('Poly links name a project by its path; this one gives only originUrl.');
  const path = url.searchParams.get('path');
  let project = poly.state.project;
  if (path) {
    if (!path.startsWith('/')) throw new Error('The chat path must be an absolute local directory.');
    const clean = normPath(path);
    const known = (poly.state.projects || []).find(item => !item.connection && !item.standalone
      && (normPath(String(item.path || '')) === clean
        || (item.folders || []).some(folder => normPath(String(folder.path || '')) === clean)));
    if (known) {
      project = known;
    } else {
      const ok = await shell.dialog({
        title: 'Add folder as a project?',
        body: [
          poly.ui.el('p', { class: 'dialog-body' }, 'This link wants to open a chat in a folder that isn’t in Poly yet:'),
          poly.ui.el('p', { class: 'dialog-body' }, poly.ui.el('code', null, path)),
        ],
        submit: 'Add project',
        focusCancel: true,
      });
      if (!ok) return;
      project = await poly.post('/api/projects', { path });
      await shell.readProjects();
    }
  }
  if (project) await poly.newChat(project.id, { reveal: true });
  else await (await import('../projects.js')).newStandaloneChat();
  if (url.searchParams.has('prompt')) poly.composer.fill(url.searchParams.get('prompt'));
} });
