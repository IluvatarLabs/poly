import { plural, poly, rememberHostSettings, shell } from './core.js';
import { actLabel, connectionLabel, machineState } from './final-sidebar/shared.js';
import { askAbout, forceRestartHost, machineAddItems } from './projects.js';

const { el } = poly.ui;

export async function discoverConnections(saved) {
  const found = await poly.get('/api/ssh-hosts');
  const search = el('input', { class: 'input', type: 'search', placeholder: 'Search SSH hosts', 'aria-label': 'Search SSH hosts' });
  const list = el('div');
  let close;
  const draw = () => {
    const names = found.hosts.filter(name => name.toLowerCase().includes(search.value.toLowerCase()));
    list.replaceChildren(...names.map(name => el('button', { type: 'button', class: 'side-row',
      disabled: (poly.state.connections || []).some(item => item.host === name),
      onclick: () => { close(true); connectionDialog(saved, name); },
    }, name)));
    if (!names.length) list.append(el('p', null, 'No matching configured hosts.'));
  };
  search.addEventListener('input', draw); draw();
  return shell.dialog({ title: 'Add from SSH configuration', submit: 'Done', onOpen: (_, done) => { close = done; },
    body: el('div', null, search, list, ...found.warnings.map(message => el('p', { role: 'status' }, message))),
  });
}

export async function showHostAgents(connection) {
  const agents = await poly.get(`/api/host-agents?connection=${encodeURIComponent(connection.id)}`);
  return shell.dialog({ title: connectionLabel(connection.id, `Agents on ${connection.name}`), submit: 'Done', cancel: null,
    body: el('div', null, ...agents.filter(agent => agent.kind === 'native' || agent.installed).map(agent =>
      el('div', { class: 'field' }, el('strong', null, agent.name),
        el('code', null, agent.command || 'Not found'),
        el('span', null, agent.version || `Version unavailable: ${agent.versionError}`)))),
  });
}

// Shared dialog for adding and editing an SSH host (modeled on Orca's `SshTargetForm.tsx`: Label, Host or alias, Port,
// Identity file). The username goes in the host (`user@host`) or comes from SSH config for an alias; nothing under
// `~/.ssh` is read directly here.
export function connectionDialog(saved, initialHost = '', existing = null) {
  const field = (label, attrs) => {
    const input = el('input', { class: 'input', autocomplete: 'off', 'aria-label': label, ...attrs });
    input.spellcheck = false;
    return { input, node: el('label', { class: 'field' }, label, input) };
  };
  const name = field('Label', { placeholder: 'My server', value: existing?.name && existing.name !== existing.host ? existing.name : '' });
  const host = field('Host or alias', { value: existing?.host || initialHost, placeholder: 'user@host.com or an SSH alias', required: true });
  const port = field('Port', { type: 'number', min: '1', max: '65535', step: '1', placeholder: '22', value: existing?.port ? String(existing.port) : '' });
  const identity = field('Identity file', { placeholder: '~/.ssh/id_ed25519', value: existing?.identityFile || '' });
  return shell.dialog({ title: existing ? 'Edit SSH host' : 'Add SSH host', className: 'settings-dialog', submit: existing ? 'Save changes' : 'Add host',
    body: el('div', null, name.node, host.node, port.node, identity.node),
    onSubmit: async () => {
      const fields = { name: name.input.value.trim(), host: host.input.value.trim() };
      const portValue = port.input.value ? Number(port.input.value) : null;
      const identityValue = identity.input.value.trim() || null;
      const status = existing
        ? await poly.post(`/api/connections/${encodeURIComponent(existing.id)}/update`, { ...fields, name: fields.name || fields.host, port: portValue, identityFile: identityValue })
        : await poly.post('/api/connections', { ...fields, ...(portValue ? { port: portValue } : {}), ...(identityValue ? { identityFile: identityValue } : {}) });
      saved(status);
      return true;
    },
  });
}

// The Connections row owns host actions; the editor still uses the existing Open route.
export async function openHostEditor(connection) {
  if (connection.port || connection.identityFile || /^ssh:\/\//.test(connection.host)) throw new Error('Use an SSH configuration alias for this host’s editor connection.');
  const projects = poly.state.projects.filter(project => project.connection === connection.id);
  if (!projects.length) throw new Error('Add a project on this host first.');
  const project = el('select', { class: 'input', 'aria-label': 'Project' },
    ...projects.map(item => el('option', { value: item.id }, item.name)));
  const relative = el('input', { class: 'input', 'aria-label': 'File', placeholder: 'Optional relative file path', autocomplete: 'off' });
  return shell.dialog({ title: connectionLabel(connection.id, `Open on ${connection.name}`), submit: 'Open in VS Code',
    body: el('div', null, el('label', { class: 'field' }, 'Project', project), el('label', { class: 'field' }, 'File', relative)),
    onSubmit: async () => {
      await poly.post(`/api/open?projectId=${encodeURIComponent(project.value)}`, { target: 'editor', app: 'Visual Studio Code', path: relative.value.trim() });
      return true;
    },
  });
}

// ---- Machine actions, shared across Settings › Connections, sidebar hosts/projects, and the status bar ----------------
// Each caller provides error reporting (`fail`), post-change refresh (`after`), and notifications (`tell`). The primary
// inline action matches Settings (`hostRow`): Connect while Off, Retry after failure, Disconnect while Connected (none
// inline while connecting, with Disconnect in the menu). The menu follows Orca's `HostSectionHeaderMenu.tsx`.
const enc = encodeURIComponent;
const toast = (text, options) => poly.ui.toast(text, options);
// Running work on the host, counted the same way Quit checks: "1 chat is running", "2 terminals are running commands".
export async function runningOn(status) {
  const running = await poly.get(`/api/running?connection=${enc(status.id)}`);
  const parts = [];
  const chats = Number(running?.chats) || 0;
  const terminals = Number(running?.terminals) || 0;
  if (chats) parts.push(chats === 1 ? '1 chat is running' : `${chats} chats are running`);
  if (terminals) parts.push(terminals === 1 ? '1 terminal is running a command' : `${terminals} terminals are running commands`);
  return { count: chats + terminals, words: parts.length ? `${parts.join(' and ')} there.` : '' };
}
// Update now, on a host that would take this Mac's Poly only once nothing runs there (`upgradePending`): what stops is said first.
export async function updateHost(status, { fail = shell.fail } = {}) {
  const { id, name } = status;
  let initialResume = poly.state.settings?.resumeOnRestart !== false;
  let chosenResume = null;
  const known = Promise.all([
    poly.raw(`/api/running?connection=${enc(id)}`, { signal: AbortSignal.timeout(3_000) }).then(answer => answer.json()),
    poly.raw(`/api/settings?connection=${enc(id)}`, { signal: AbortSignal.timeout(3_000) }).then(answer => (answer.ok ? answer.json() : null)).catch(() => null),
  ]).then(([running, hostSettings]) => {
    if (running.away) throw new Error('No answer.');
    // Every shell of a chat's there, busy or not, ends with the engine; one from before `liveTerminals` tells of its busy ones.
    const terminals = running.liveTerminals ?? running.terminals;
    const stops = [running.chats && plural(running.chats, 'running chat', 'running chats'), running.background && plural(running.background, 'chat with background work', 'chats with background work'),
      terminals && plural(terminals, 'terminal', 'terminals')].filter(Boolean);
    // Missing `resumable` means the remote runs an older build without restart-resume; show no checkbox there.
    const resumable = poly.prompts?.enabled?.('continue') === false ? 0 : (Number(running.resumable) || 0);
    initialResume = (hostSettings?.resumeOnRestart ?? poly.state.settings?.resumeOnRestart) !== false;
    return {
      words: stops.length ? `This stops ${stops.join(', ').replace(/, ([^,]*)$/, ' and $1')} on ${name}. Conversations stay.` : `Nothing is running on ${name}.`,
      ...(resumable > 0 ? { checkbox: { label: 'Resume chats when Poly restarts', checked: initialResume } } : {}),
    };
  }).catch(() => ({ words: `Poly isn't answering on ${name}. Updating it stops every agent and terminal there. Conversations stay.` }));
  if (!(await askAbout(null, { title: `Update Poly on ${name}?`, confirm: 'Update now', body: 'Checking what is running…', known, onCheck: checked => { chosenResume = checked; } }))) return;
  const resume = shell.holdReads(1_000);
  try {
    if (chosenResume !== null && chosenResume !== initialResume) {
      const shared = poly.state.settings?.resumeOnRestart !== false;
      const saved = await poly.post(`/api/settings?connection=${enc(id)}`, {
        resumeOnRestart: chosenResume,
        ...(chosenResume === shared ? { _clearOverride: 'resumeOnRestart' } : { _markOverride: true }),
      });
      rememberHostSettings(id, saved);
    }
    const { restarted } = await poly.post(`/api/connections/${enc(id)}/restart`, { update: true });
    if (!restarted) throw new Error(`Poly on ${name} did not update. Try again.`);
    toast(`Poly updated on ${name}`);
  } catch (error) { fail(error.message || String(error)); } finally { resume(); }
}
// `poly.state.connections` takes the engine's answer to a change made here when no newer state has arrived (core's
// `post`), so every view reflects the engine's latest state.
export async function updateMachine(status, patch, { fail = shell.fail, after = () => {} } = {}) {
  try { await poly.post(`/api/connections/${enc(status.id)}/update`, patch); } catch (error) { after(); fail(error.message || String(error)); return; }
  after();
}
export const connectMachine = (status, options) => updateMachine(status, { on: true }, options);
export async function retryMachine(status, { fail = shell.fail } = {}) {
  try { await poly.post(`/api/connections/${enc(status.id)}/connect`); } catch (error) { fail(error.message || String(error)); }
}
export async function disconnectMachine(status, options = {}) {
  // Detaches cleanly without stopping remote work; turns and terminals continue running on the remote host.
  await updateMachine(status, { on: false, stop: false }, options);
}
export function copySignIn(status, { tell = toast } = {}) {
  navigator.clipboard.writeText(status.signIn).then(() => tell('Copied'), error => tell(error.message));
}
export async function removeMachine(status, { fail = shell.fail, after = () => {}, tell = toast } = {}) {
  let running;
  try { running = await runningOn(status); } catch (error) { fail(error.message || String(error)); return; }
  const ok = await poly.ui.confirm({ title: connectionLabel(status.id, `Remove ${status.name}?`), body: `Its projects leave the sidebar. Files and chats on ${status.name} stay there.`,
    confirm: running.count ? 'Stop and remove' : 'Remove connection', danger: true });
  if (!ok) return;
  try {
    await poly.post(`/api/connections/${enc(status.id)}/remove`, { stop: running.count > 0 });
  } catch (error) { fail(error.message || String(error)); return; }
  const list = poly.state.connections;
  const at = list.findIndex(item => item.id === status.id);
  // Capture connection state before removal so Undo restores it On or Off as it was.
  const removed = at >= 0 ? list[at] : status;
  if (at >= 0) list.splice(at, 1);
  after();
  // Its projects leave the list before the notice is told, as `removeProject` does, whichever read of the list lands last
  // (`readProjects` answers every caller with the latest's outcome): where the open chat was one of them, the screen has
  // moved and Settings closed with it (`route`), and the notice stands at the top of the chat instead.
  await shell.readProjects().catch(shell.fail);
  // Undo restores the connection under its original id with its projects (`POST /api/connections`), keeping an Off
  // connection turned Off so Poly does not start an unexpected `ssh` session.
  tell(`Removed ${status.name}`, {
    action: 'Undo', run: () => poly.post('/api/connections', { host: removed.host, name: removed.name, id: removed.id, on: removed.on, port: removed.port, identityFile: removed.identityFile })
      .then(() => (removed.color ? poly.post(`/api/connections/${enc(removed.id)}/color`, { color: removed.color }) : null))
      .then(() => { after(); return shell.readProjects(); }).catch(error => tell(error.message)),
  });
}
// The one act the machine's state calls for, as a button stands for it beside the machine: { label, run } or null.
export function machineAct(status, options = {}) {
  const label = actLabel(status);
  const run = { Disconnect: disconnectMachine, Connect: connectMachine, Retry: retryMachine }[label];
  return run ? { label, run: () => run(status, options) } : null;
}
// The machine's menu. `place` 'settings' leaves out what that page's row already holds (its act in place, and Manage,
// which is the page itself).
export function machineItems(status, { place = 'sidebar', ...options } = {}) {
  const connected = status.state === 'connected';
  const { busy, problem } = machineState(status);
  const away = connected ? null : `${status.name} is not connected`;
  const act = place === 'settings' ? null : machineAct(status, options);
  const forceRestart = status.on && (connected || status.silent || ['connecting', 'reconnecting', 'cannot-connect'].includes(status.state))
    ? [{ label: 'Force restart…', run: () => forceRestartHost(status.id).catch(error => (options.fail || shell.fail)(error.message)) }] : [];
  const offWhile = status.on && !connected ? [{ label: 'Disconnect', run: () => disconnectMachine(status, options) }] : [];
  const editor = poly.offers('open') && !status.port && !status.identityFile && !/^ssh:\/\//.test(status.host)
    ? [{ label: 'Open in VS Code…', disabled: !connected, title: away, run: () => openHostEditor(status).catch(error => (options.fail || shell.fail)(error.message)) }] : [];
  const update = connected && status.upgradePending && place !== 'settings' ? [{ label: 'Update now…', run: () => updateHost(status, options) }] : [];
  const items = place === 'settings'
    ? [{ label: 'Edit…', run: () => connectionDialog(options.after || (() => {}), '', status).catch(error => (options.fail || shell.fail)(error.message)) }, ...offWhile, ...forceRestart, '-']
    : [...update, ...(act ? [act] : []), ...(problem || busy ? offWhile : []), ...forceRestart, ...(status.state === 'sign-in' ? [{ label: 'Copy sign-in command', run: () => copySignIn(status, options) }] : []), '-'];
  items.push(
    // Its three ways to add a project (`projects.js`), waiting while it is not connected.
    ...machineAddItems(status.id, { away }),
    ...(place === 'settings' ? [] : [{ label: 'Edit…', run: () => connectionDialog(options.after || (() => {}), '', status).catch(error => (options.fail || shell.fail)(error.message)) }]),
    ...editor,
    { label: 'CLI versions…', disabled: !connected, title: away, run: () => showHostAgents(status).catch(error => (options.fail || shell.fail)(error.message)) },
    ...(place === 'settings' || status.state !== 'sign-in' ? [{ label: 'Copy sign-in command', run: () => copySignIn(status, options) }] : []),
    ...(place === 'settings' ? [] : [{ label: 'Manage connections…', run: () => poly.settings.open('connections', `connection:${status.id}`) }]),
    '-',
    { label: 'Remove connection…', danger: true, run: () => removeMachine(status, options) },
  );
  return items;
}
