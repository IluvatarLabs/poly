import { poly, shell } from '../core.js';

export const native = Boolean(window.webkit?.messageHandlers?.mac);
export function mac(action, fields = {}) {
  if (!native) return Promise.reject(new Error('This action requires the Mac app.'));
  return window.webkit.messageHandlers.mac.postMessage({ action, ...fields });
}
poly.commands.register('mac.usage', { title: 'Usage', run: async () => { await shell.ready; poly.commands.run('usage.open'); } });
poly.commands.register('mac.search', { run: async () => { await shell.ready; poly.commands.run('palette.open'); } });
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
    await poly.openChat(id, { reveal: true });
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
    project = await poly.post('/api/projects', { path });
    await shell.readProjects();
  }
  if (project) await poly.newChat(project.id, { reveal: true });
  else await (await import('../projects.js')).newStandaloneChat();
  if (url.searchParams.has('prompt')) poly.composer.fill(url.searchParams.get('prompt'));
} });
