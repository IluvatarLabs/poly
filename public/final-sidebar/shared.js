import { poly, shell } from '../core.js';

// ---- Machine rendering (consistent across sidebar, status bar, and Settings) ------------------------------------------
// Connection state as Settings › Connections presents it: label, status dot tone (ok, busy, warn, bad, off), reason
// when failed or awaiting user action, and whether Poly is currently connecting. Shared by the sidebar, status bar,
// marks, and Settings (`final-settings/pages.js` `hostRow`).
export const STATE_WORDS = {
  connected: 'Connected', connecting: 'Connecting…', installing: 'Installing Poly…', reconnecting: 'Reconnecting…', off: 'Off',
  'sign-in': 'Needs you to sign in', 'cannot-connect': 'Can\'t connect', 'needs-node': 'Needs Node.js', 'install-failed': 'Install failed', 'in-use': 'In use',
};
const TONES = { connected: 'ok', connecting: 'busy', installing: 'busy', reconnecting: 'busy', off: 'off', 'sign-in': 'warn', 'in-use': 'warn',
  'cannot-connect': 'bad', 'needs-node': 'bad', 'install-failed': 'bad' };
export function machineState(status) {
  const state = status?.state || 'off';
  const name = status?.name || '';
  const silent = Boolean(status?.silent && (state === 'connected' || state === 'connecting' || state === 'reconnecting'));
  const why = silent ? null
    : state === 'sign-in' ? 'Sign in once in a terminal with the sign-in command.'
    : state === 'cannot-connect' || state === 'needs-node' ? status?.line || null
    : state === 'install-failed' ? `Poly could not install its engine on ${name}.`
    : state === 'in-use' ? `Poly on another computer, or one running on ${name}, is using ${name}. Poly connects by itself once it lets go.`
    : state === 'connected' ? [status.version && `Poly ${status.version}`, status.upgradePending && 'Updates when idle'].filter(Boolean).join(' · ') || null
    : null;
  const tone = silent ? 'warn' : TONES[state] || 'bad';
  return { word: silent ? 'Not responding' : STATE_WORDS[state] || state, tone, why, busy: TONES[state] === 'busy', problem: tone === 'bad' || tone === 'warn' };
}
// The one act a machine's state calls for, as Settings' row stands it beside the machine (`hostRow`): Connect while Off,
// Retry after a failure or while it waits on the person, Disconnect while Connected; none while Poly is on its way.
// `machines.js` `machineAct` runs it.
export function actLabel(status) {
  if (!status) return null;
  const { busy, problem } = machineState(status);
  return busy ? null : status.state === 'connected' ? 'Disconnect' : status.state === 'off' ? 'Connect' : problem ? 'Retry' : null;
}
// A machine's mark: a server glyph tinted with its configured colour (Settings › Connections), with a corner status dot
// indicating connection state (similar to Orca's `HostSectionHeader.tsx` `VmHostIcon`), plus name and state on hover.
// Kept up to date by `refreshConnectionColors` on each `connection` event.
export function connectionMark(id) {
  if (!id) return null;
  const mark = poly.ui.el('span', { class: 'connection-mark', role: 'img', dataset: { connectionColor: id } }, poly.ui.icon('server'), poly.ui.el('i', { class: 'connection-badge' }));
  paintConnection(mark);
  return mark;
}
function paintConnection(mark) {
  const connection = (poly.state.connections || []).find(item => item.id === mark.dataset.connectionColor);
  const color = connection?.color;
  mark.style.color = /^#[0-9a-f]{6}$/i.test(color || '') ? color : '';
  const { word, tone } = machineState(connection);
  mark.dataset.tone = connection ? tone : 'off';
  mark.title = connection ? `${connection.name} · ${word}` : '';
  mark.setAttribute('aria-label', mark.title);
}
export function refreshConnectionColors() {
  for (const mark of document.querySelectorAll('[data-connection-color]')) paintConnection(mark);
}
export const connectionLabel = (id, text) => poly.ui.el('span', null, connectionMark(id), text);
export function copyResult(words) {
  const blob = words.then(text => new Blob([text], { type: 'text/plain' }));
  return navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).then(() => poly.ui.toast('Copied'),
    async error => shell.fail(await words.then(() => error, failure => failure)));
}
export function copyChatLocation(chatId, kind) {
  return copyResult(poly.get(`/api/chats/${encodeURIComponent(chatId)}/locations`).then(answer => {
    if (typeof answer[kind] !== 'string' || !answer[kind]) throw new Error('The chat location is unavailable');
    return answer[kind];
  }));
}
// The items of a chat menu's Copy › (`projects.js` `chatMenu`), named without the submenu's word.
export const chatCopyItems = chatId => [['link', 'Deep link'], ['folder', 'Working folder'], ['conversation', 'Chat log path']]
  .map(([kind, label]) => ({ label, run: () => copyChatLocation(chatId, kind) }));
