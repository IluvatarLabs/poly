// Settings pages, loaded lazily on first use: 8 pages with aliases preserving legacy deep links.
import { HARNESS_KEYS, poly, readSettingsForHost, rememberHostSettings, settingsForHost, shell, withHarnessSettings } from '../core.js';
import { setMenuKeysCapturing, sendMenuKeys } from '../keys.js';
import { THEMES, resolveTheme, button, prefer, mac, macNative, splitChoices, splitOpens } from '../settings.js';
import { SOUNDS, notificationRefusal, notificationStatus, openNotificationSettings, sound as chosenSound, taskNative, test as testNotification } from '../notify.js';
import { agentMark } from '../projects.js';
import { autoSaveOn } from '../files.js';
import { connectionMark, connectionLabel, machineState } from '../final-sidebar/shared.js';
import { copySignIn as copyMachineSignIn, disconnectMachine, machineItems, retryMachine, updateMachine } from '../machines.js';
import { buildCustomizePanel } from './customize.js';
import { mountSchedules } from '../schedules.js';
import { agentMakers, gatewayGroup, keyGroup, keysField, makerFields, makerLabel, makersOf, makerWords, menuSelect, namedWords, planName, providerSaved, readCatalogue, readKeys, groupName, terminalDialog, terminalHere } from './provider-catalogue.js';
import { readItems as readStatusBarItems } from '../status-bar.js';
import { EFFORT_WORD, GATEWAY_ROWS, byMaker, byProviderRank, effortWord, modelEfforts, modelMaker, optionName, providerRank, rereadAfterConnect } from '../model-picker.js';
import { createRemoteAccess } from './remote-access.js';
import { createVoiceSettings } from './voice.js';

const { el, icon } = poly.ui;
// 11 settings pages grouped by area, with ALIASES preserving retired/merged page IDs.
const PAGES = [
  ['agents', 'Agents', 'AI Capabilities'],
  ['providers', 'Providers', 'AI Capabilities'],
  ['general', 'General', 'Set Up'],
  ['voice', 'Voice', 'Set Up'],
  ['extensions', 'Extensions', 'Set Up'],
  ['appearance', 'Appearance', 'Interface'],
  ['keys', 'Keyboard Shortcuts', 'Interface'],
  ['git', 'Git & Worktrees', 'Workflows'],
  ['terminal', 'Terminal', 'Workflows'],
  ['connections', 'SSH hosts', 'Remote Hosts'],
  ['remote-access', 'Remote Access', 'Remote Hosts'],
];
const ALIASES = {
  dictation: 'voice',
  speech: 'voice',
  worktrees: 'git',
  'code-review': 'git',
  mcp: 'extensions',
  plugins: 'extensions',
  customize: 'extensions',
  prompts: 'extensions',
  skills: 'extensions',
  notifications: 'appearance',
  shortcuts: 'keys',
  'keyboard-shortcuts': 'keys',
  keybindings: 'keys',
  sidebar: 'appearance',
  browser: 'general',
  archived: 'general',
  sitrep: 'general',
  scheduled: 'general',
  'file-viewers': 'general',
  configuration: 'agents',
  mobile: 'remote-access',
  'remote-access': 'remote-access',
  remote: 'remote-access',
};
const ROW_ALIASES = {
  'media-microphone': { page: 'voice', row: 'voice-microphone' },
  'dictation-noise': { page: 'voice', row: 'voice-noise-reduction' },
  'dictation-language': { page: 'voice', row: 'voice-language' },
  'dictation-mode': { page: 'voice', row: 'voice-shortcut-mode' },
  'voice-noise': { page: 'voice', row: 'voice-noise-reduction' },
  'voice-shortcut': { page: 'voice', row: 'voice-shortcut-mode' },
  'sidebar-agent-icon': { page: 'appearance', row: 'agent-marks' },
};
const EXTENSION_TABS = [
  ['mcp', 'MCP servers', 'mcp servers integrations tools claude codex antigravity stdio http'],
  ['plugins', 'Plugins', 'plugins marketplaces install enable disable share claude codex antigravity'],
  ['customize', 'Customize', 'customize skills commands sub-agents hooks instructions claude codex antigravity'],
  ['prompts', 'Prompts', 'prompts prompt skill command templates continue review repair scheduled'],
];
let extensionsTab = 'mcp';
let customizeSubTab = 'skills';
const REMOTE_CLIENT_PAGES = new Set(['remote-access', 'appearance']);
const isRemoteClient = () => poly.state.remoteSession?.remote === true;
const visiblePages = () => (isRemoteClient() ? PAGES.filter(([key]) => REMOTE_CLIENT_PAGES.has(key)) : PAGES);
const pageTitle = name => PAGES.find(([key]) => key === name)?.[1] || 'General';
// Category assignments for Keyboard Shortcuts: explicit overrides plus prefix rules so every command lands in a clear,
// scannable category rather than a single catch-all list. Fixed shortcuts and untitled commands are omitted.
const KEY_GROUP_ORDER = [
  'Chats',
  'Composer & Dictation',
  'Tabs & Panes',
  'Navigation & Panels',
  'Files & Editor',
  'Terminal',
  'Projects',
  'App & Workspace',
];
const KEY_GROUPS_EXACT = {
  'view.bottom': 'Terminal',
  'view.chat-tabs': 'Tabs & Panes',
  'unreads.clear': 'Chats',
  'tags.edit': 'Chats',
  focusMainChat: 'Chats',
  focusSideChat: 'Chats',
  openSideChat: 'Chats',
  copyConversationMarkdown: 'Chats',
  copyConversationTranscript: 'Chats',
  downloadConversationMarkdown: 'Chats',
  downloadConversationTranscript: 'Chats',
  copyLastCodeBlock: 'Chats',
  'chat.width-standard': 'Navigation & Panels',
  'chat.width-wide': 'Navigation & Panels',
  'chat.width-full': 'Navigation & Panels',
  'chat.width-cycle': 'Navigation & Panels',
  'chat.style-bubbles': 'Navigation & Panels',
  'chat.style-plain': 'Navigation & Panels',
  'chat.style-terminal': 'Navigation & Panels',
  'projects.open': 'Navigation & Panels',
};
const FIXED_COMMANDS = new Set(['tab.close', 'chat.find', 'chat.find-next', 'chat.find-prev', 'terminal.find', 'terminal.find-next', 'terminal.find-prev']);
function groupOf(id) {
  if (KEY_GROUPS_EXACT[id]) return KEY_GROUPS_EXACT[id];
  if (id.startsWith('chat.')) return 'Chats';
  if (id.startsWith('composer.') || id.startsWith('model.') || id.startsWith('media.')) return 'Composer & Dictation';
  if (id.startsWith('tab.') || id.startsWith('doc.')) return 'Tabs & Panes';
  if (id.startsWith('view.') || id.startsWith('nav.') || id.startsWith('sidebar.')) return 'Navigation & Panels';
  if (id.startsWith('file.') || id.startsWith('files.')) return 'Files & Editor';
  if (id.startsWith('terminal.')) return 'Terminal';
  if (id.startsWith('project.')) return 'Projects';
  return 'App & Workspace';
}
// Reserved shortcuts that cannot be bound to user commands: system/app defaults plus ⌘1 through ⌘9 (`keys.js` `bind`).
// ⌘= ⌘- ⌘0 are the commands Zoom In, Zoom Out and Actual Size (`workbench.js`); the window's zoom keeps the app's keys.
const TAKEN = [['⌘W', 'Close'], ['⌘F', 'Find'], ['⌘G', 'Find Next'], ['⇧⌘G', 'Find Previous'],
  ...(poly.app.native ? [['⌥⌘=', 'Zoom Window In'], ['⌥⌘-', 'Zoom Window Out'], ['⌥⌘0', 'Actual Size Window']] : []),
  ['⌃⌘F', 'Full Screen'], ['⌘Q', 'Quit'], ['⌘H', 'Hide'],
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => [`⌘${n}`, 'Chats 1 to 9'])];
const MOD = shell.isMac ? '⌘' : 'Ctrl';
const names = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const agentName = id => hostAgentsList().find(agent => agent.id === id)?.name || names[id] || id;
const enc = encodeURIComponent;

let page = null;
let pageOpen = false;
let viewingRemote = false;
let remoteSearchTimer = 0;
let viewingVoice = false;
let voiceSearchTimer = 0;
let pendingVoiceRow = null;
let pageName = 'general';
let focusBack = null;
let content;
let title;
let search;
let notice;
let navButtons = [];
let empty;
const sections = new Map();
// Cleanup callbacks for mounted page controls (such as the model picker) invoked on redraw or Settings close.
const disposers = new Map();

// ---- Rows ------------------------------------------------------------------------------------------------------------
// A row is `{ id, title, hint?, keywords, controls?(), body?() }`: `id` is used by `poly.settings.open(page, row)` and
// `poly.settings.rows()`; `hint` is an optional single line of state; `body` renders full-width below the row (such as
// theme cards or connection details). A page is a list of sections `{ heading?, rows, note? }`.
// An ACP agent's own effort values, from its settings list as the message box's effort control reads them
// (`model-picker.js` `acpEffort`): its effort selector's name and each value's own label, the values every model of its
// list offers, merged in their own order. None where its list names no effort selector or is not read yet.
function ownEfforts(agent) {
  const listed = models.get(agent.id);
  const effort = listed?.effort;
  if (!effort?.id) return [];
  const values = [];
  for (const row of listed.list || []) {
    let after = -1;
    for (const value of row.supportedEffortLevels || []) {
      const at = values.indexOf(value);
      if (at >= 0) { after = at; continue; }
      values.splice(after + 1, 0, value);
      after += 1;
    }
  }
  // As the effort control says them: a value its agent names "Default" (OpenCode's `default`) is "Model default".
  const named = value => optionName(effort.labels?.[value] || value, effort.name);
  return values.map(value => ({ key: `${agent.id}:${value}`, label: /^default$/i.test(named(value)) ? 'Model default' : named(value) }));
}
// Effort picker menu: each effort is checkable when shown in model controls. Poly's levels (Claude's, Codex's and
// Antigravity's) are kept hidden by their value, as before; each installed ACP agent's own, listed under its name, by
// `<agent>:<value>` in the same list, which the effort control reads (`model-picker.js` `levels`). The button says which
// of Poly's levels show, as before, until an agent's own are listed; then how many of all show.
function composeAgentRows(all = []) {
  const groups = all.filter(agent => ownSettings(agent) && agent.installed).map(agent => ({ agent, efforts: ownEfforts(agent) })).filter(group => group.efforts.length);
  const natives = all.filter(agent => hasModelCatalog(agent) && agent.installed).map(agent => agent.name);
  const levels = new Set([...Object.keys(EFFORT_WORD), ...(models.get('codex')?.list || []).flatMap(modelEfforts)]);
  const own = [...levels].map(key => ({ key, label: effortWord(key) }));
  const entries = [...own, ...groups.flatMap(group => group.efforts)];
  return { rows: [{ id: 'reasoning-efforts', title: 'Efforts in the effort menu', keywords: `reasoning effort model levels available thinking variant ${groups.map(group => group.agent.name).join(' ')}`,
    controls: () => {
      const words = el('span');
      const count = () => {
        const hidden = poly.store.get('hidden-efforts', []);
        const shown = entries.filter(entry => !hidden.includes(entry.key));
        words.textContent = shown.length === entries.length ? 'All' : !shown.length ? 'None'
          : groups.length ? `${shown.length} of ${entries.length}` : shown.map(entry => entry.label).join(', ');
      };
      const item = entry => {
        const shown = !poly.store.get('hidden-efforts', []).includes(entry.key);
        return { label: entry.label, checked: shown, run: () => {
          const hidden = poly.store.get('hidden-efforts', []).filter(key => key !== entry.key);
          prefer('hidden-efforts', shown ? [...hidden, entry.key] : hidden);
          count();
        } };
      };
      const control = el('button', { type: 'button', class: 'btn', 'aria-haspopup': 'menu', 'aria-label': 'Available reasoning efforts',
        onclick: () => poly.ui.menu(control, [
          ...(groups.length && natives.length ? [{ heading: natives.join(', ') }] : []), ...own.map(item),
          ...groups.flatMap(group => [{ heading: group.agent.name }, ...group.efforts.map(item)]),
        ]) }, words, icon('chevron-down'));
      count();
      return control;
    } }] };
}
// A row has a title, its control, and at most one line of live state underneath (`hint`: a path, count, or error). Any
// extra explanation goes in the title's hover tooltip (`tip`), which is also indexed by Settings search.
function sharedMetaNode(sharedKey) {
  if (!sharedKey || HARNESS_KEYS.has(sharedKey) || !hasRemoteMachines()) return null;
  if (settingsHost) {
    if (!isOverriddenOnSelected(sharedKey)) return null;
    const name = hostNameOf(settingsHost);
    return el('span', { class: 'setting-scope-meta' },
      el('span', { class: 'badge setting-override-badge' }, `Overridden on ${name}`),
      el('button', { type: 'button', class: 'settings-link', onclick: () => resetRemoteOverride(sharedKey, settingsHost).catch(error => tell(error.message)) }, 'Reset to shared'));
  }
  if (isAllMachinesScope()) {
    const over = remotesOverriding(sharedKey);
    if (!over.length) return null;
    const names = over.map(item => item.name).join(', ');
    return el('span', { class: 'setting-scope-meta' },
      el('span', { class: 'badge setting-override-badge' }, `Override on ${names}`),
      el('button', { type: 'button', class: 'settings-link', onclick: () => pushSharedKeyToAll(sharedKey, over).catch(error => tell(error.message)) }, 'Push to all'));
  }
  return null;
}
function rowNode(spec) {
  const error = el('span', { class: 'setting-error', role: 'alert', hidden: true });
  const body = spec.body ? spec.body() : null;
  const hint = typeof spec.hint === 'function' ? spec.hint() : spec.hint;
  const sharedMeta = sharedMetaNode(spec.sharedKey);
  const tip = spec.tip || null;
  const node = el('div', { class: `setting${body ? ' has-body' : ''}`, dataset: { keywords: [spec.keywords, tip].filter(Boolean).join(' '), row: spec.id } },
    el('div', { class: 'setting-text' }, el('span', { class: `setting-name${spec.untitled ? ' sr-only' : ''}`, title: tip }, spec.title),
      hint ? el('span', { class: 'setting-hint' }, hint) : null, sharedMeta, spec.warning ? el('span', { class: 'setting-error' }, spec.warning) : null, error),
    el('div', { class: 'setting-control' }, ...[spec.controls ? spec.controls() : null].flat().filter(Boolean)),
    body ? el('div', { class: 'setting-body' }, body) : null);
  node.showError = (text, ...extra) => { error.replaceChildren(text || '', ...extra); error.hidden = !text; };
  return node;
}
const rowOf = id => page?.querySelector(`.setting[data-row="${CSS.escape(id)}"]`) || null;
// Styled select control with the composer's chevron; clicking or keyboard activation still opens the native menu.
function select(options, value, onChange, label) {
  const node = el('select', { 'aria-label': label });
  for (const [optionValue, text] of options) node.append(el('option', { value: optionValue }, text));
  node.value = value;
  node.addEventListener('change', () => onChange(node.value, node));
  return el('span', { class: 'select-box' }, node, icon('chevron-down'));
}
function toggle(checked, label, onChange) {
  const node = el('input', { type: 'checkbox', class: 'toggle', role: 'switch', checked: Boolean(checked), 'aria-label': label });
  node.addEventListener('change', () => onChange(node.checked, node));
  return node;
}
// Numeric pixel input clamped between `min` and `max`, in steps of `step` pixels (a font size's are half), with a "px" unit suffix.
function pixels(value, min, max, label, onChange, step = 1) {
  const input = el('input', { type: 'number', class: 'input', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': label });
  input.addEventListener('change', () => {
    const next = Math.min(max, Math.max(min, Math.round((Number(input.value) || value) / step) * step));
    input.value = String(next);
    onChange(next);
  });
  return el('span', { class: 'settings-number' }, input, el('span', { class: 'settings-unit' }, 'px'));
}
// Middle-truncated path display keeping the final path segment intact and exposing the full path in its tooltip so long
// paths never collide with trailing controls.
const cutPath = path => {
  const at = path.lastIndexOf('/', path.length - 2);
  return el('span', { class: 'settings-midpath', title: path },
    el('span', null, at > 0 ? path.slice(0, at) : ''), el('span', null, at > 0 ? path.slice(at) : path));
};
function notificationSoundRow() {
  if (!poly.app.native) return null;
  return { id: 'notify-sound', title: 'Notification sound', keywords: 'notifications sound custom classic test', controls: () => {
    const chosen = chosenSound();
    const custom = poly.store.get('notify-custom-sound', '');
    const options = SOUNDS.map(value => [value, value === 'default' ? 'Default' : value === 'none' ? 'None' : value]);
    if (custom) options.push([custom, 'Custom sound']);
    return [select(options, chosen, value => prefer('notify-sound', value), 'Notification sound'),
      button('Choose custom sound…', async () => {
        try {
          const value = await taskNative('chooseSound');
          if (value) { poly.store.set('notify-custom-sound', value); prefer('notify-sound', value); draw('appearance'); }
        } catch (error) { rowOf('notify-sound')?.showError(error.message || String(error)); }
      }), button('Test', () => { rowOf('notify-sound')?.showError(''); testNotification().catch(error => rowOf('notify-sound')?.showError(error.message || String(error))); })];
  } };
}
function notificationPermissionRow() {
  return { id: 'notification-permission', title: 'System notifications', keywords: 'notifications off system settings permission', controls: () => {
    const state = el('span', { class: 'setting-hint' });
    const action = button(poly.app.native ? 'Open System Settings' : 'Allow…', async () => {
      try {
        if (poly.app.native) await openNotificationSettings();
        else await Notification.requestPermission();
        await read();
      } catch (error) { state.textContent = error.message || String(error); }
    });
    const read = async () => {
      try {
        const status = await notificationStatus();
        // A notification refused since (kept by `deliver`, never shown as a pop-up) is said here, in the system's words.
        const refused = notificationRefusal();
        state.textContent = status === 'denied' ? (poly.app.native ? 'Notifications are off. Turn them on in System Settings.' : 'Notifications are off. Allow this site in your browser’s notification settings.')
          : refused ? `The last notification was not shown: ${refused.words}`
          : status === 'granted' ? 'Allowed' : status === 'default' ? 'Not allowed yet' : 'Unknown';
        action.hidden = poly.app.native ? status === 'granted' && !refused : status !== 'default';
      } catch (error) { state.textContent = error.message || String(error); action.hidden = true; }
    };
    void read();
    // Read again when the window comes back, from System Settings or the browser's own, while the row is drawn: its
    // page drawn again, or Settings closing, ends the listening (`disposers`), which would otherwise hold the whole of
    // the Settings drawn until the window's next focus.
    const listening = new AbortController();
    addEventListener('focus', () => { if (state.isConnected) void read(); else listening.abort(); }, { signal: listening.signal });
    disposers.get('appearance')?.push(() => listening.abort());
    return [state, action];
  } };
}
function waitNotificationRows() {
  return [['permissions', 'Permission notifications'], ['questions', 'Question notifications']].map(([kind, title]) => ({
    id: `notify-${kind}`, title, keywords: 'notifications approval question permission waiting',
    controls: () => toggle(poly.store.get(`notify-${kind}`, poly.store.get('notify-waits', true)) !== false,
      title, checked => prefer(`notify-${kind}`, checked)),
  }));
}

// Saves a patch of the engine's settings. `saveEngine` does it from a row: on a refusal the row says why and its
// control is drawn again from what the engine holds. While a save is pending the page does not close, so that a
// refused save's error is seen.
// Harness choices always go to the primary engine. Other shared settings still allow per-machine overrides.
const SHARED_SETTINGS_KEYS = new Set([
  'tags', 'autoDeleteWorktrees', 'worktreesToKeep', 'upstreamRefresh', 'forcePush', 'deleteAgentHistory',
]);
const SHARED_BOOLEAN_DEFAULTS = new Set(['upstreamRefresh', 'forcePush', 'deleteAgentHistory']);
function sharedPayloadFor(key) {
  if (poly.state.settings && Object.hasOwn(poly.state.settings, key) && poly.state.settings[key] !== undefined) {
    return { [key]: poly.state.settings[key] };
  }
  if (SHARED_BOOLEAN_DEFAULTS.has(key)) return { [key]: false };
  return {};
}
let pending = 0;
const inFlightSaves = new Set();
let applyingToAll = false;
function trackSave(promise) {
  inFlightSaves.add(promise);
  const finished = () => inFlightSaves.delete(promise);
  promise.then(finished, finished);
  return promise;
}
async function waitInFlightSaves() {
  while (inFlightSaves.size) await Promise.allSettled([...inFlightSaves]);
}
async function saveSettings(patch, targetHost = settingsHost, targetScope = settingsScope, { markOverride = true } = {}) {
  const harness = Object.keys(patch).some(key => HARNESS_KEYS.has(key));
  const selected = harness ? '' : targetHost;
  const scope = harness ? 'all' : targetScope;
  if (selected && !connectedHosts().some(item => item.id === selected)) {
    throw new Error(`${hostNameOf(selected)} is no longer connected.`);
  }
  const run = (async () => {
    pending += 1;
    page?.setAttribute('aria-busy', 'true');
    try {
      const touchesShared = Object.keys(patch).some(key => SHARED_SETTINGS_KEYS.has(key));
      let body = patch;
      if (selected && markOverride && touchesShared && patch._markOverride === undefined && patch._clearOverride === undefined) {
        body = { ...patch, _markOverride: true };
      } else if (!selected && scope === 'local' && touchesShared && patch._localOnly === undefined) {
        body = { ...patch, _localOnly: true };
      }
      const saved = await poly.post(hostAddress('/api/settings', selected), body);
      if (selected) hostSettings.set(selected, saved);
      rememberHostSettings(selected, saved);
      if (saved.syncWarnings?.length) tell(`Saved on this Mac. Couldn’t sync to ${saved.syncWarnings.join(' · ')}`);
      if (patch.agents) {
        await Promise.all([shell.readAgents(), ...connectedHosts().map(item => refreshHostAgents(item.id))]
          .map(read => read.catch(shell.fail)));
      } else if (selected && patch.programs) await refreshHostAgents(selected);
      if (!selected && scope !== 'local' && touchesShared && connectedHosts().length) {
        // Refresh connected remotes' cached settings in the background so override state stays accurate.
        void Promise.all(connectedHosts().map(item => readSettingsForHost(item.id, true)
          .then(value => { if (value) hostSettings.set(item.id, value); })
          .catch(() => {}))).then(() => { if (page) draw(pageName); });
      }
      return saved;
    } finally {
      pending -= 1;
      if (!pending) {
        page?.removeAttribute('aria-busy');
        if (settingsHost && !connectedHosts().some(item => item.id === settingsHost)) void chooseScope('all');
      }
    }
  })();
  return trackSave(run);
}
async function resetRemoteOverride(key, hostId = settingsHost) {
  if (!hostId || pending) return;
  const run = (async () => {
    pending += 1;
    page?.setAttribute('aria-busy', 'true');
    try {
      const shared = sharedPayloadFor(key);
      const saved = await poly.post(hostAddress('/api/settings', hostId), { ...shared, _clearOverride: key });
      hostSettings.set(hostId, saved);
      rememberHostSettings(hostId, saved);
      if (page) for (const [name] of PAGES) draw(name);
      tell(`Reset to shared setting on ${hostNameOf(hostId)}`);
    } finally {
      pending -= 1;
      if (!pending) page?.removeAttribute('aria-busy');
    }
  })();
  return trackSave(run);
}
async function pushSharedKeyToAll(key, hosts) {
  if (!hosts?.length || pending) return;
  const run = (async () => {
    pending += 1;
    page?.setAttribute('aria-busy', 'true');
    try {
      const shared = sharedPayloadFor(key);
      const settled = await Promise.allSettled(hosts.map(async host => {
        const saved = await poly.post(hostAddress('/api/settings', host.id), { ...shared, _clearOverride: key });
        hostSettings.set(host.id, saved);
        rememberHostSettings(host.id, saved);
        return host.name;
      }));
      const ok = [];
      const failed = [];
      settled.forEach((result, idx) => {
        if (result.status === 'fulfilled') ok.push(result.value);
        else failed.push(`${hosts[idx].name} refused: ${result.reason?.message || String(result.reason)}`);
      });
      if (page) draw(pageName);
      if (failed.length) tell(`${ok.length ? `Pushed to ${ok.join(', ')} · ` : ''}${failed.join(' · ')}`);
      else if (ok.length) tell(`Pushed to ${ok.join(', ')}`);
    } finally {
      pending -= 1;
      if (!pending) page?.removeAttribute('aria-busy');
    }
  })();
  return trackSave(run);
}
async function applyPatchToAllMachines(patchOrFn, label = '') {
  if (applyingToAll) return false;
  applyingToAll = true;
  try {
    await waitInFlightSaves();
    const targets = [{ id: '', name: 'This Mac' }, ...connectedHosts().map(item => ({ id: item.id, name: item.name }))];
    pending += 1;
    page?.setAttribute('aria-busy', 'true');
    try {
      const settled = await Promise.allSettled(targets.map(async target => {
        const current = target.id ? (remoteSettingsOf(target.id) || await readSettingsForHost(target.id)) : poly.state.settings;
        const patch = typeof patchOrFn === 'function' ? await patchOrFn(target.id, current) : patchOrFn;
        const saved = await poly.post(hostAddress('/api/settings', target.id), patch);
        if (target.id) {
          hostSettings.set(target.id, saved);
          if ('programs' in patch) await refreshHostAgents(target.id);
        }
        rememberHostSettings(target.id, saved);
        if (!target.id && 'programs' in patch) await shell.readAgents().catch(() => {});
        return target.name;
      }));
      const ok = [];
      const failed = [];
      settled.forEach((result, idx) => {
        if (result.status === 'fulfilled') ok.push(result.value);
        else failed.push(`${targets[idx].name} refused: ${result.reason?.message || String(result.reason)}`);
      });
      if (page) for (const [name] of PAGES) draw(name);
      const prefix = label ? `${label} applied` : 'Applied';
      if (failed.length) tell(`${ok.length ? `${prefix} to ${ok.join(', ')} · ` : ''}${failed.join(' · ')}`);
      else if (ok.length) tell(`${prefix} to ${ok.join(', ')}`);
      return failed.length === 0;
    } finally {
      pending -= 1;
      if (!pending) page?.removeAttribute('aria-busy');
    }
  } finally {
    applyingToAll = false;
  }
}
async function saveEngine(line, patch) {
  const id = line?.dataset.row;
  const where = line?.closest('.settings-group')?.dataset.page || pageName;
  line?.showError('');
  try {
    await saveSettings(patch);
    return true;
  } catch (error) {
    draw(where);
    rowOf(id)?.showError(error.message);
    return false;
  }
}
const unreadable = name => (isHostLoading(settingsHost)
  ? el('p', { class: 'settings-empty' }, `Loading settings on ${hostNameOf(settingsHost)}…`)
  : el('p', { class: 'settings-empty' }, 'Settings could not be read. ',
    el('button', { type: 'button', class: 'btn', onclick: () => readHostSettings().then(() => draw(name), error => { draw(name); shell.fail(error); }) }, 'Retry')));

// Banner notice at the top of Settings (matching the chat toast bar): message, optional Undo action, and dismiss button,
// placed inside Settings' own container so only subsequent Settings notices replace it.
function projectlessFolderRow() {
  // The field's placeholder is the default, ~; the title's tooltip says it again for when the field holds a folder.
  return { id: 'projectless-folder', title: 'General chat folder', tip: 'Default: ~ (Home folder)', keywords: 'general standalone projectless folder home', controls: () => {
    const input = el('input', { class: 'input settings-font', value: selectedSettings()?.projectlessFolder || '', placeholder: '~ (Home folder)', 'aria-label': 'General chat folder' });
    input.addEventListener('change', () => saveEngine(rowOf('projectless-folder'), { projectlessFolder: input.value.trim() }));
    const applyAll = connectedHosts().length ? button('Apply to all', () => applyPatchToAllMachines({ projectlessFolder: input.value.trim() }, 'General chat folder'), {
      class: 'btn btn-small', title: 'Apply this folder path to This Mac and all connected remote machines',
    }) : null;
    return [input, applyAll].filter(Boolean);
  } };
}
function upstreamRefreshRow() {
  return { id: 'upstream-refresh', title: 'Always fetch upstream before creating worktrees', sharedKey: 'upstreamRefresh', keywords: 'worktrees upstream fetch',
    controls: () => toggle(Boolean(selectedSettings()?.upstreamRefresh), 'Always fetch upstream before creating worktrees',
      checked => saveEngine(rowOf('upstream-refresh'), { upstreamRefresh: checked })) };
}
function tell(text, { action = null, run = null } = {}) {
  if (!notice) { poly.ui.toast(text, { action, run }); return; }
  poly.ui.notice(notice, text, { actions: action && run ? [{ label: action, run }] : [] });
}

// ---- General ---------------------------------------------------------------------------------------------------------
// Editors detected on this Mac (`GET /api/editors`), loaded when General opens.
let editors = null;
let editorsError = null;
function readEditors() {
  poly.get('/api/editors').then(list => { editors = Array.isArray(list) ? list : []; editorsError = null; },
    error => { editorsError = error.message; }).then(() => {
    draw('general');
    if (editorsError) rowOf('open-files-in')?.showError(editorsError);
  });
}
function general() {
  const settings = selectedSettings();
  // "Send shortcut" choices (Enter vs. Cmd+Enter).
  const send = {
    id: 'send-shortcut', title: 'Send shortcut', keywords: 'send shortcut enter return new line multiline cmd command composer',
    controls: () => select([['enter', 'Enter'], ['cmd-multiline', `${MOD} + Enter for multiline prompts`], ['cmd', `${MOD} + Enter always`]],
      poly.store.get('send-shortcut', 'enter'), value => prefer('send-shortcut', value), 'Send shortcut'),
  };
  // "Follow-up behavior": Queue or Steer, stored in client prefs (`follow-up`) for the composer. Defaults to Steer;
  // pressing Tab toggles the opposite behavior for a single message.
  const followUp = {
    id: 'follow-up', title: 'Follow-up behavior', tip: 'Tab does the other for one message',
    keywords: 'follow up follow-up queue steer running turn message tab composer',
    controls: () => select([['queue', 'Queue'], ['steer', 'Steer']], poly.store.get('follow-up', 'steer') === 'queue' ? 'queue' : 'steer',
      value => prefer('follow-up', value), 'Follow-up behavior'),
  };
  // Boolean toggles render as switches.
  const output = {
    id: 'command-output', title: 'Expand command output in chats', keywords: 'command output steps expanded collapsed tool',
    controls: () => toggle(poly.store.get('commandOutput', 'collapsed') === 'expanded', 'Expand command output in chats',
      checked => poly.store.set('commandOutput', checked ? 'expanded' : 'collapsed')),
  };
  // Rich text composer is enabled by default, with a toggle to switch to plain text mode.
  const plain = {
    id: 'plain-text-composer', title: 'Plain text composer', keywords: 'composer message box rich text plain markdown code block',
    controls: () => toggle(poly.store.get('plain-text-composer', false) === true, 'Plain text composer', checked => prefer('plain-text-composer', checked)),
  };
  // "Open files in": a tab in Poly, a detected macOS editor, or any custom app chosen via Other…; preserves any
  // previously saved editor even if not currently detected.
  const current = String(poly.store.get('open-files-in', '') || '');
  const found = (editors || []).map(editor => [editor.app, editor.name]);
  const kept = current && !found.some(([app]) => app === current) ? [[current, current]] : [];
  const opener = {
    id: 'open-files-in', title: 'Open files in', keywords: 'open files editor application app path vs code cursor zed xcode',
    controls: () => select([['', 'A tab in Poly'], ...found, ...kept, ['\u0000other', 'Other…']], current, async (value, node) => {
      if (value !== '\u0000other') { poly.store.set('open-files-in', value); return; }
      const name = await poly.ui.prompt({ title: 'Open files in', placeholder: 'An application\'s name' });
      if (name) poly.store.set('open-files-in', name);
      draw('general');
      if (!name) node.value = current;
    }, 'Open files in'),
  };
  // Per-file-type viewer overrides (`file-viewers` store): compact inside General, right under Open files in.
  const FORBIDDEN_EXT = new Set(['__proto__', 'constructor', 'prototype']);
  const readViewers = () => {
    const raw = poly.store.get('file-viewers', {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const key of Object.keys(raw)) {
      if (!FORBIDDEN_EXT.has(key) && typeof raw[key] === 'string') out[key] = raw[key];
    }
    return out;
  };
  const viewerChoices = readViewers();
  const activeTypes = Object.keys(viewerChoices).sort();
  const commonTypes = ['html', 'md', 'svg', 'csv', 'json', 'pdf', 'png', 'txt', 'ts', 'js'];
  const externalApps = (editors || []).filter(app => app.kind !== 'terminal').map(app => [`external:${app.app}`, app.name]);
  const addViewer = ext => {
    const clean = String(ext || '').trim().replace(/^\.+/, '').toLowerCase();
    if (!clean) return;
    if (FORBIDDEN_EXT.has(clean) || !/^[a-z0-9_-]{1,32}$/.test(clean)) { tell('Enter a valid file extension.'); return; }
    const existing = readViewers();
    prefer('file-viewers', { ...existing, [clean]: Object.hasOwn(existing, clean) ? existing[clean] : '' });
    draw('general');
    rowOf('file-viewers')?.querySelector(`[data-ext="${CSS.escape(clean)}"] select`)?.focus();
  };
  const viewerOptionsFor = ext => {
    if (/^(?:html|htm)$/.test(ext)) {
      return [
        ['', 'Source (Text editor)'],
        ['browser', poly.browser?.available ? 'Browser tab (in Poly)' : 'HTML preview (in Poly)'],
        ['browser-external', 'Default browser'],
        ...externalApps,
      ];
    }
    if (/^(?:md|markdown|mdx)$/.test(ext)) {
      return [
        ['', 'Last used (in Poly)'],
        ['preview', 'Preview'],
        ['live', 'Live preview'],
        ['split', 'Side by side'],
        ['source', 'Source'],
        ['external:', 'System default app'],
        ...externalApps,
      ];
    }
    if (ext === 'svg') {
      return [
        ['', 'Preview'],
        ['source', 'Source'],
        ['external:', 'System default app'],
        ...externalApps,
      ];
    }
    if (/^(?:csv|tsv)$/.test(ext)) {
      return [
        ['', 'Table'],
        ['source', 'Source'],
        ['external:', 'System default app'],
        ...externalApps,
      ];
    }
    if (/^(?:json|jsonl|ndjson)$/.test(ext)) {
      return [
        ['', 'Source (Text editor)'],
        ['tree', 'Tree'],
        ['external:', 'System default app'],
        ...externalApps,
      ];
    }
    return [
      ['', 'In Poly'],
      ['external:', 'System default app'],
      ...externalApps,
    ];
  };
  const fallbackViewerLabel = value => ({
    browser: poly.browser?.available ? 'Browser tab (in Poly)' : 'HTML preview (in Poly)',
    'browser-external': 'Default browser',
    'external:': 'System default app',
    split: 'Side by side',
    preview: 'Preview',
    live: 'Live preview',
    tree: 'Tree',
    source: 'Source',
  }[value] || value.replace(/^external:/, '') || 'System default app');
  const fileViewers = {
    id: 'file-viewers', title: 'File viewers by type',
    tip: 'Default view when opening a file type; right-click any file to open in another view once.',
    keywords: 'file viewers viewer type extension md markdown html htm svg csv tsv json jsonl ndjson pdf png source preview split table tree browser render open external app',
    controls: () => {
      const addBtn = el('button', {
        type: 'button', class: 'btn', title: 'Override how specific file extensions open', 'aria-haspopup': 'menu',
        onclick: () => {
          const existing = readViewers();
          const quick = commonTypes.filter(ext => !Object.hasOwn(existing, ext)).map(ext => ({ label: `.${ext}`, run: () => addViewer(ext) }));
          poly.ui.menu(addBtn, [
            ...quick,
            ...(quick.length ? ['-'] : []),
            { label: 'Custom extension…', run: async () => {
              const typed = await poly.ui.prompt({ title: 'File extension', placeholder: 'csv' });
              if (typed) addViewer(typed);
            } },
          ]);
        },
      }, icon('plus'), 'Add override');
      return addBtn;
    },
    ...(activeTypes.length ? {
      body: () => el('div', { class: 'settings-viewers' }, ...activeTypes.map(ext => {
        const rawValue = Object.hasOwn(viewerChoices, ext) ? String(viewerChoices[ext] || '') : '';
        const isJsonExt = /^(?:json|jsonl|ndjson)$/.test(ext);
        const value = ((ext === 'svg' || /^(?:csv|tsv)$/.test(ext)) && rawValue === 'preview')
          || ((/^(?:html|htm)$/.test(ext) || isJsonExt) && rawValue === 'source')
          ? ''
          : (isJsonExt && rawValue === 'preview' ? 'tree' : rawValue);
        const options = viewerOptionsFor(ext);
        if (value && !options.some(([key]) => key === value)) options.push([value, fallbackViewerLabel(value)]);
        options.push(['\u0000other', 'Other…']);
        const picker = select(options, value, async (next, node) => {
          if (next === '\u0000other') {
            const name = await poly.ui.prompt({ title: `Viewer for .${ext}`, placeholder: "An application's name" });
            if (name) prefer('file-viewers', { ...readViewers(), [ext]: `external:${name}` });
            draw('general');
            if (!name) node.value = value;
            return;
          }
          prefer('file-viewers', { ...readViewers(), [ext]: next });
        }, `Viewer for .${ext}`);
        const removeBtn = el('button', {
          type: 'button', class: 'icon-btn settings-viewer-remove', title: 'Remove override', 'aria-label': `Remove .${ext} override`,
          onclick: () => {
            const next = { ...readViewers() };
            delete next[ext];
            prefer('file-viewers', next);
            draw('general');
          },
        }, icon('close'));
        return el('div', { class: 'settings-viewer-row', dataset: { ext } },
          el('span', { class: 'settings-viewer-ext' }, `.${ext}`),
          el('div', { class: 'settings-viewer-actions' }, picker, removeBtn));
      })),
    } : {}),
  };
  // Auto save (off by default, matching standard IDE conventions): when off, files save on ⌘S and closing prompts first.
  const autoSave = {
    id: 'files-auto-save', title: 'Auto save', tip: 'Save an edited file a second after typing stops',
    keywords: 'auto save autosave files editor save unsaved dirty',
    controls: () => toggle(autoSaveOn(poly), 'Auto save', checked => poly.commands.run('files.auto-save', checked)),
  };
  const largeFile = settings ? {
    id: 'large-file-mb', title: 'Large file threshold (MB)',
    tip: 'Remote files above this size ask before opening; editor files above it open without syntax highlighting or word wrap',
    keywords: 'large file threshold size mb megabytes remote editor syntax highlighting word wrap open anyway limit',
    controls: () => {
      const input = el('input', { type: 'number', class: 'input', min: '1', max: '1024', step: '1', value: String(settings.largeFileMb ?? 100), 'aria-label': 'Large file threshold (MB)' });
      input.addEventListener('change', () => saveEngine(rowOf('large-file-mb'), { largeFileMb: Number(input.value) }));
      return el('span', { class: 'settings-number' }, input);
    },
  } : null;
  // Default placement for side chats unless overridden on open (pane +, ⌥); legacy values map to Right of the chat or
  // In the chat's pane (`final-conversation/side.js` `sidePlace`).
  const SIDE_PLACES = [['right', 'Right of the chat'], ['left', 'Left of the chat'], ['down', 'Below the chat'], ['chat', 'In the chat’s pane'], ['other', 'In another pane'], ['last', 'Where the last one went']];
  const sidePlacement = {
    id: 'side-chat-open', title: 'Open side chats',
    keywords: 'side chat split beside below left right pane tab placement open last',
    controls: () => {
      const saved = poly.store.get('side-chat-open', 'right');
      const value = saved === 'split' ? 'right' : saved === 'tab' ? 'chat' : SIDE_PLACES.some(([id]) => id === saved) ? saved : 'right';
      return select(SIDE_PLACES, value, next => prefer('side-chat-open', next), 'Open side chats');
    },
  };
  // What a pane's Split opens on a click, ⌘\ and ⌥⌘\ where the pane would ask (`settings.js` `splitChoices`).
  const splitOpensRow = {
    id: 'split-opens', title: 'Split opens', tip: 'What Split opens in a new pane beside a lone tab; right-click Split for the others',
    keywords: 'split pane button default new terminal chat side browser file open menu right-click',
    controls: () => select(splitChoices(), splitOpens(), next => prefer('split-opens', next), 'Split opens'),
  };
  const awake = settings ? {
    id: 'keep-awake', title: 'Keep the Mac awake while an agent works', keywords: 'keep awake sleep caffeinate mac',
    controls: () => toggle(settings.keepAwake, 'Keep the Mac awake while an agent works', checked => saveEngine(rowOf('keep-awake'), { keepAwake: checked })),
  } : null;
  // Chat and window behaviour, then files & storage.
  if (settingsHost && !settings) return [{ rows: [], note: unreadable('general') }];
  return [{ rows: [send, followUp, sidePlacement, splitOpensRow, plain, output, fullViewRow(), awake].filter(Boolean), note: settings ? null : unreadable('general') },
    { rows: [opener, fileViewers, autoSave, largeFile, projectlessFolderRow(), storageRow()].filter(Boolean) }];
}

// ---- Agents ----------------------------------------------------------------------------------------------------------
// Agents eligible for automatic usage-limit failover: installed agents shown in menus, in priority order across both
// native and ACP agents (`settings.order`, traversed by the engine's `takeover`).
const canTakeOver = (agent, hidden) => agent.installed && !hidden.includes(agent.id);
// Claude's, Codex's and Antigravity's own catalogs (their usage, providers and configuration rows).
const hasModelCatalog = agent => agent.kind === 'native' || agent.id === 'antigravity';
// Any other ACP agent: its settings list (`src/acp-settings.ts`), its models, its effort and its mode, read without a session.
const ownSettings = agent => agent.kind === 'acp' && agent.id !== 'antigravity';
// Each agent's models, excluding "{agent} default", as the page's one store holds them (`poly.models`, `model-picker.js`):
// the list every model menu draws, read and refreshed there and here alike, so a refresh anywhere shows in both. An ACP
// agent's own list (`own`) is its machine's; Claude's, Codex's and Antigravity's the one read with no project. Settings
// draws again when a list changes (`models` event).
const whereOf = id => {
  const agent = hostAgentsList().find(item => item.id === id);
  return { connection: settingsHost || null, own: Boolean(agent && ownSettings(agent)) };
};
const models = {
  get(id) {
    const where = whereOf(id);
    const data = poly.models.list?.(id, where) ?? null;
    const failure = poly.models.failure?.(id, where) ?? null;
    const list = (Array.isArray(data?.models) ? data.models : []).filter(row => row.value !== 'default');
    if (failure && !list.length) return data?.signedIn === false ? { error: failure, detail: failure, signedIn: false } : { error: 'Couldn’t load models', detail: failure };
    if (!data) return { loading: true };
    return { list, effort: data.effort || null, selectors: Array.isArray(data.selectors) ? data.selectors : [], pending: data.pending === true && !list.length };
  },
};
// Asks the store for each installed agent's list: one not read yet or that failed; with `again`, an ACP agent's own list
// too (the engine reads it again once 5 minutes old). `fresh`: `agent` read again from the agent itself.
function readModels(again = false, fresh = null) {
  if (!poly.models.read) return;
  for (const agent of hostAgentsList()) {
    if (!agent.installed) continue;
    const where = whereOf(agent.id);
    const known = poly.models.list(agent.id, where) && !poly.models.failure(agent.id, where);
    if (agent.id !== fresh && known && !(again && where.own)) continue;
    poly.models.read(agent.id, { ...where, refresh: agent.id === fresh, ...(agent.id === fresh ? { force: true } : {}) }).catch(() => {});
  }
}
poly.on('models', () => { if (page && pageName === 'agents') draw('agents'); });
const idOf = row => row.id || row.model || row.value || '';
const nameOf = row => row.displayName || row.name || idOf(row);
// Active provider/account summary beside an agent's heading (`poly.usage.runsOn`), updated in place when refreshed.
const runsOnNodes = new Map();
function runsOn(agent) {
  const node = el('span', { class: 'settings-runs-on' });
  const words = (agent.kind === 'native' || agent.id === 'antigravity') ? poly.usage.runsOn(agent.id, settingsHost || null) : null;
  node.textContent = words || '';
  runsOnNodes.set(agent.id, node);
  return node;
}
// Agent name paired with its icon mark.
const named = agent => el('span', { class: 'settings-agent-name' }, agentMark(agent.id), agent.name);

function connectionColorControl(status) {
  const input = el('input', { type: 'color', class: 'settings-host-color', value: status.color || '#808080', 'aria-label': `Color for ${status.name}`, title: 'Color' });
  input.addEventListener('change', () => poly.post(`/api/connections/${enc(status.id)}/color`, { color: input.value })
    .catch(error => { input.value = status.color || '#808080'; shell.fail(error); }));
  return input;
}
function numberShortcuts() {
  return { id: 'number-target', title: 'Number shortcuts', keywords: 'keyboard chats tabs command numbers',
    controls: () => select([['chats', '⌘1–9 for Chats'], ['tabs', '⌘1–9 for Tabs']],
      poly.store.get('number-target', 'chats'), value => prefer('number-target', value), 'Number shortcuts') };
}

// Each CLI's own default permission mode, read and written natively in its own config (`~/.claude/settings.json`
// `permissions.defaultMode`; Codex's `config.toml` via `config/batchWrite`) through `/api/integrations?kind=permissions`.
// New chats start on "CLI settings" so they inherit the CLI's configured mode. Labels use each CLI's own wording;
// "Not set" omits the key.
const START_MODES = {
  claude: [['', 'Not set'], ['default', 'Default'], ['acceptEdits', 'Accept edits'], ['plan', 'Plan mode'], ['auto', 'Auto mode'],
    ['dontAsk', 'Don’t ask'], ['bypassPermissions', 'Bypass permissions']],
  codex: [['', 'Not set'], ['read-only', 'Read only'], ['ask', 'Ask for approval'], ['auto', 'Approve for me'], ['full', 'Full access']],
  antigravity: [['', 'Not set'], ['ask', 'Ask for approval'], ['auto', 'Auto (sandboxed)'], ['full', 'Full access (Always proceed)']],
};
const DANGEROUS = { claude: 'bypassPermissions', codex: 'full', antigravity: 'full' };
// Per-agent provider setup in Settings › Agents, reading and writing directly to each CLI's native configuration:
// Claude Code user settings `env` (`kind: 'provider'`, `writeClaudeProvider`, supporting clouds, named providers, and
// custom gateways with base URL, key, and Bearer/x-api-key auth); Codex `model_provider` and `model_providers` via its
// configuration API (`/api/native-config`). Poly performs no sign-in flows of its own.
const CLAUDE_PROVIDERS = [['account', 'Claude account'], ['bedrock', 'Amazon Bedrock'], ['vertex', 'Google Vertex AI'], ['gateway', 'LLM gateway']];
const SUBAGENT_CLAUDE_MODELS = [['', 'Inherit primary'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['opus', 'Opus']];
const SUBAGENT_CLAUDE_EFFORTS = [['', 'Default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']];
const SUBAGENT_CODEX_EFFORTS = [['', 'Default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'XHigh'], ['ultra', 'Ultra']];
const CONFIG_FALLBACKS = {
  claude: '~/.claude/settings.json',
  codex: '~/.codex/config.toml',
  antigravity: '~/.gemini/antigravity-cli/settings.json',
};
const starts = new Map();
const subagentDefaults = new Map();
let claudeProvider = null;
let codexConfig = null;
// Whether each CLI has the Poly chats MCP server on (`src/final-machines/chats.ts`); null until read.
let chatsState = null;
function readStarts() {
  const selected = settingsHost;
  for (const agent of ['claude', 'codex', 'antigravity']) {
    poly.get(hostAddress(`/api/integrations?kind=permissions&agent=${agent}`, selected)).then(
      answer => {
        if (selected === settingsHost) {
          starts.set(agent, {
            mode: answer?.mode ?? null,
            label: answer?.label ?? null,
            file: answer?.file ?? null,
            defaultModel: answer?.defaultModel ?? null,
            defaultEffort: answer?.defaultEffort ?? null,
            modelEfforts: answer?.modelEfforts && typeof answer.modelEfforts === 'object' ? answer.modelEfforts : null,
          });
        }
      },
      error => { if (selected === settingsHost) starts.set(agent, { error: error.message }); },
    ).then(() => { if (selected === settingsHost) draw('agents'); });
  }
  // Also read provider rows from the selected machine's engine.
  readClaudeProvider();
  readCodexConfig();
  if (!selected) readChats();
}
function readSubagentDefaults() {
  const selected = settingsHost;
  for (const agent of ['claude', 'codex']) {
    poly.get(hostAddress(`/api/integrations?kind=subagent-defaults&agent=${agent}`, selected)).then(
      answer => { if (selected === settingsHost) subagentDefaults.set(agent, { model: answer?.model ?? null, effort: answer?.effort ?? null, file: answer?.file ?? null }); },
      error => { if (selected === settingsHost) subagentDefaults.set(agent, { error: error.message }); },
    ).then(() => { if (selected === settingsHost) draw('agents'); });
  }
}
// Each the machine's Settings shows (`settingsHost`, '' for this Mac), or `host`'s for a provider dialog's own read, its
// answer kept for the page only while that machine is shown, and given back to the caller.
function readClaudeProvider(host = settingsHost) {
  return poly.get(hostAddress('/api/integrations?kind=provider&agent=claude', host)).then(answer => answer || { kind: 'account' }, error => ({ error: error.message }))
    .then(answer => { if (host === settingsHost) { claudeProvider = answer; draw('agents'); } return answer; });
}
// Codex's configuration with no project, its user layer the one written.
function readCodexConfig(host = settingsHost) {
  return poly.get(hostAddress('/api/native-config', host)).then(view => view, error => ({ error: error.message }))
    .then(view => { if (host === settingsHost) { codexConfig = view; draw('agents'); } return view; });
}
const readChats = () => poly.get('/api/integrations?kind=chats').then(answer => { chatsState = answer || {}; }, error => { chatsState = { error: error.message }; }).then(() => draw('agents'));
// Chat-to-chat messaging per agent: adds or removes the Poly chats MCP server in Claude Code's, Codex's and
// Antigravity's own MCP settings when toggled by the user; any other agent the engine answers for (a key of its
// `ChatsState`, `src/final-machines/chats.ts`) has it given in its session's `mcpServers`. Disabled agents receive nothing.
const CHATS_OWN = ['claude', 'codex', 'antigravity'];
const chatsWords = 'chat chats message messages a2a agent to agent talk side chat mcp poly-chats';
function chatsRow(agent) {
  if (settingsHost || !agent.installed) return null;
  const read = chatsState && !chatsState.error ? Object.keys(chatsState) : [];
  // Pi takes no MCP server from a client: pi-acp stores `mcpServers` and never passes them to pi (its `src/acp/agent.ts`
  // "Pi doesn't support mcpServers"; its README, "not wired through to pi"). Said once the engine offers other agents.
  if (agent.id === 'pi-acp' && read.some(id => !CHATS_OWN.includes(id))) {
    return { id: `chats:${agent.id}`, title: 'Message other chats', hint: `${agent.name} doesn’t use MCP servers from Poly`, keywords: `${chatsWords} ${agent.name}` };
  }
  if (!CHATS_OWN.includes(agent.id) && !read.includes(agent.id)) return null;
  const rowId = `chats:${agent.id}`;
  const on = chatsState?.[agent.id];
  // Turned on through the legacy Node bridge: the switch to PolyCUA's binary, here as on computer use's row.
  const legacy = on !== false && legacyOf(agent.id).includes('poly-chats') ? legacyOf(agent.id) : null;
  return {
    id: rowId, title: 'Message other chats',
    hint: chatsState?.error || (chatsState && on == null ? `${agent.name}’s MCP settings could not be read` : ''),
    keywords: `${chatsWords} ${agent.name}`,
    ...(legacy ? { body: () => legacyBanner(rowId, legacy, '', agent.id) } : {}),
    controls: () => {
      const node = toggle(on === true, `${agent.name} can message other chats`, checked => {
        node.disabled = true;
        rowOf(rowId)?.showError('');
        poly.post('/api/integrations', { kind: 'chats', action: 'set', agent: agent.id, enabled: checked })
          .then(answer => { chatsState = answer || chatsState; draw('agents'); }, error => { draw('agents'); rowOf(rowId)?.showError(error.message); });
      });
      node.disabled = on == null;
      return node;
    },
  };
}
function startRow(agent) {
  const name = agentName(agent);
  const known = starts.get(agent);
  return { id: `start-mode:${agent}`, title: `${name} permissions`, keywords: `new chat start permissions default mode bypass approve full access ${name}`,
    hint: known?.error || '',
    controls: () => {
      if (!known || known.error) return el('span', { class: 'setting-hint' }, known ? '' : 'Reading…');
      const host = settingsHost;
      // A setting the CLI's file holds beyond these (Codex's own mix of keys) is shown in its words, and stays until a mode is chosen.
      const modes = START_MODES[agent].some(([key]) => key === (known.mode || '')) ? START_MODES[agent] : [...START_MODES[agent], [known.mode, known.label || known.mode]];
      return menuSelect(modes, known.mode || '', async (value, node) => {
        if (!START_MODES[agent].some(([key]) => key === value)) { node.value = known.mode || ''; return; }
        if (value === DANGEROUS[agent]) {
          // Confirmation dialog for enabling Full access; Cancel is focused and leaves the setting unchanged.
          const ok = await shell.dialog({ title: `Start ${name} chats with ${START_MODES[agent].find(([key]) => key === value)[1]}?`, submit: 'Confirm', focusCancel: true,
            body: el('p', { class: 'dialog-body' }, 'When selected, the agent can access the internet and read and edit files without asking for approval — including potentially destructive commands.') });
          if (!ok) { node.value = known.mode || ''; return; }
        }
        try {
          const answer = await poly.post(hostAddress('/api/integrations', host), { kind: 'permissions', agent, action: 'write', mode: value || null });
          if (host === settingsHost) {
            starts.set(agent, { ...known, mode: answer?.mode ?? null, label: answer?.label ?? null, file: answer?.file ?? known.file ?? null });
            rowOf(`start-mode:${agent}`)?.showError('');
          }
          shell.emit('cli-permissions', { agent, mode: answer?.mode ?? null, label: answer?.label ?? null, connection: host || null });
        } catch (error) {
          node.value = known.mode || '';
          if (host === settingsHost && page) rowOf(`start-mode:${agent}`)?.showError(error.message);
          else tell(`${hostNameOf(host)} · ${error.message}`);
        }
      }, `${name} permissions`);
    } };
}
// Native sub-agent model & effort defaults (Claude `CLAUDE_CODE_SUBAGENT_MODEL`/`EFFORT`; Codex `[agents].default_subagent_*`).
function subagentDefaultsRow(agent) {
  const rowId = `subagent-default:${agent.id}`;
  const known = subagentDefaults.get(agent.id);
  return {
    id: rowId, title: 'Sub-agent default',
    hint: known?.error || '',
    keywords: `subagent sub-agent default model effort routing ${agent.name}`,
    controls: () => {
      if (!known) return el('span', { class: 'setting-hint' }, 'Reading…');
      if (known.error) return button('Retry', readSubagentDefaults);
      const host = settingsHost;
      let currentModel = known.model || '';
      let currentEffort = known.effort || '';
      // Codex validates a sub-agent's effort against the actual parent model when no child model is set.
      const codexList = agent.id === 'codex' ? (models.get('codex')?.list || (Array.isArray(agent.models) ? agent.models : [])).filter(row => !row.provider) : [];
      const codexEfforts = model => model ? modelEfforts(codexList.find(row => idOf(row) === model)) : [];
      const modelOptions = agent.id === 'claude'
        ? [...SUBAGENT_CLAUDE_MODELS]
        : [['', 'Inherit primary'], ...codexList.map(row => [idOf(row), nameOf(row)])];
      if (currentModel && !modelOptions.some(([id]) => id === currentModel)) modelOptions.push([currentModel, currentModel]);
      const effortOptions = agent.id === 'claude' ? [...SUBAGENT_CLAUDE_EFFORTS] : [...SUBAGENT_CODEX_EFFORTS];
      for (const value of codexEfforts(currentModel)) {
        if (!effortOptions.some(([id]) => id === value)) effortOptions.push([value, effortWord(value)]);
      }
      const retained = currentEffort && !effortOptions.some(([id]) => id === currentEffort);
      if (retained) {
        effortOptions.push([currentEffort, currentEffort[0].toUpperCase() + currentEffort.slice(1)]);
      }
      let modelSelect, effortSelect;
      const save = async (nextModel, nextEffort) => {
        const modelChanged = agent.id === 'codex' && nextModel !== currentModel;
        // Reset model-specific choices only on a deliberate switch, including back to Inherit primary.
        if (modelChanged && nextEffort) {
          const levels = nextModel ? codexEfforts(nextModel) : SUBAGENT_CODEX_EFFORTS.map(([id]) => id);
          if (levels.length && !levels.includes(nextEffort)) nextEffort = '';
        }
        rowOf(rowId)?.showError('');
        modelSelect.disabled = true;
        effortSelect.disabled = true;
        try {
          const answer = await poly.post(hostAddress('/api/integrations', host), {
            kind: 'subagent-defaults', agent: agent.id, action: 'write',
            model: nextModel || null, effort: nextEffort || null,
          });
          const savedModel = answer?.model !== undefined ? (answer.model || '') : (nextModel || '');
          const savedEffort = answer?.effort !== undefined ? (answer.effort || '') : (nextEffort || '');
          currentModel = savedModel;
          currentEffort = savedEffort;
          if (host === settingsHost) {
            subagentDefaults.set(agent.id, {
              model: savedModel || null,
              effort: savedEffort || null,
              file: answer?.file ?? known.file ?? null,
            });
            if (modelChanged || retained) draw('agents');
          }
          modelSelect.value = savedModel;
          effortSelect.value = savedEffort;
        } catch (error) {
          modelSelect.value = currentModel;
          effortSelect.value = currentEffort;
          if (host === settingsHost && page) rowOf(rowId)?.showError(error.message);
          else tell(`${hostNameOf(host)} · ${error.message}`);
        } finally {
          modelSelect.disabled = false;
          effortSelect.disabled = false;
        }
      };
      const modelBox = menuSelect(modelOptions, currentModel, value => save(value, effortSelect.value), `${agent.name} sub-agent default model`);
      const effortBox = menuSelect(effortOptions, currentEffort, value => save(modelSelect.value, value), `${agent.name} sub-agent default effort`);
      modelBox.classList.add('subagent-model');
      effortBox.classList.add('subagent-effort');
      modelSelect = modelBox.control;
      effortSelect = effortBox.control;
      return el('span', { class: 'settings-subagent-controls' }, modelBox, effortBox);
    },
  };
}
function configFileFor(agentId) {
  if (agentId === 'claude') return subagentDefaults.get('claude')?.file || claudeProvider?.file || starts.get('claude')?.file || CONFIG_FALLBACKS.claude;
  if (agentId === 'codex') return subagentDefaults.get('codex')?.file || (codexConfig?.layers || []).find(layer => layer.kind === 'user')?.file || starts.get('codex')?.file || CONFIG_FALLBACKS.codex;
  if (agentId === 'antigravity') return starts.get('antigravity')?.file || CONFIG_FALLBACKS.antigravity;
  return agentConfigs.get(agentId) || null;
}
// Every other agent's own configuration file, as the engine finds it (`integrations.ts`, kind `config`: OpenCode's
// `opencode.json(c)`, Kilo's `kilo.json(c)`, Pi's `settings.json`, Hermes Agent's `config.yaml`), read when the Agents
// page shows; none for an agent whose file is not known.
const agentConfigs = new Map();
function readAgentConfigs() {
  if (settingsHost) return;
  for (const agent of hostAgentsList().filter(item => item.kind === 'acp' && item.id !== 'antigravity' && item.installed && !item.custom)) {
    poly.get(`/api/integrations?kind=config&agent=${enc(agent.id)}`).then(answer => {
      const file = typeof answer?.file === 'string' ? answer.file : null;
      if (agentConfigs.get(agent.id) === file) return;
      agentConfigs.set(agent.id, file);
      draw('agents');
    }, () => {});
  }
}
// `onError`: where a failure is said other than a row's (the MCP servers and Plugins panels' own error line).
async function openConfigFile(filePath, rowId, onError = null) {
  const say = text => (onError ? onError(text) : rowOf(rowId)?.showError(text));
  say('');
  if (poly.state.project && !poly.state.project.connection && poly.workbench?.openFile) {
    close();
    Promise.resolve(poly.workbench.openFile(filePath)).catch(shell.fail);
    return;
  }
  try {
    const app = String(poly.store.get('open-files-in', '') || '');
    await poly.post('/api/open?folder=', { target: 'editor', path: filePath, ...(app ? { app } : {}) });
  } catch (error) { say(error.message); }
}
function configRow(agent) {
  const filePath = configFileFor(agent.id);
  if (!filePath || settingsHost) return null;
  const rowId = `config:${agent.id}`;
  const display = filePath.replace(/^\/Users\/[^/]+/, '~');
  return {
    id: rowId, title: 'Configuration',
    hint: () => cutPath(display),
    keywords: `config configuration settings json toml edit open file ${agent.name} ${display}`,
    controls: () => [
      button('Edit config', () => openConfigFile(filePath, rowId), { title: `Open ${display}` }),
      shell.isMac ? el('button', { type: 'button', class: 'icon-btn', title: 'Reveal in Finder', 'aria-label': `Reveal ${display} in Finder`,
        onclick: () => poly.post('/api/open?folder=', { target: 'finder', path: filePath }).catch(error => rowOf(rowId)?.showError(error.message)) }, icon('folder')) : null,
    ],
  };
}
// A provider an earlier build passed at launch (`Settings.provider`) is passed no more: said beside the row, and let go
// once a provider is saved here.
const LEGACY = { account: 'Claude account', bedrock: 'Amazon Bedrock', vertex: 'Google Vertex AI', gateway: 'a gateway' };
function legacyWords(agentId) {
  const old = selectedSettings()?.provider?.[agentId];
  if (!old) return '';
  const what = agentId === 'claude' ? LEGACY[old.kind] || old.kind : old.modelProvider;
  return what ? `Poly no longer passes ${what} when it starts ${agentName(agentId)}; set it here.` : '';
}
const forgetLegacy = agentId => {
  const { [agentId]: old, ...others } = selectedSettings()?.provider || {};
  return old ? saveSettings({ provider: others }).catch(() => {}) : Promise.resolve();
};
// What Claude Code runs on, in a few words, and a gateway that would receive the person's sign-in said plainly.
function claudeProviderWords(own) {
  const named = own.named ? namedWords('claude', own.named) : CLAUDE_PROVIDERS.find(([key]) => key === own.kind)?.[1] || own.kind;
  const parts = own.kind === 'bedrock' ? [named, own.region, own.profile && `profile ${own.profile}`]
    : own.kind === 'vertex' ? [named, own.project, own.region]
    : own.kind === 'gateway' && !own.named ? [named, own.baseUrl] : [named];
  const words = parts.filter(Boolean).join(' · ');
  return own.source === 'environment' ? `${words}, from your shell` : words;
}
function providerRow(agent) {
  if (agent.id === 'claude') {
    const own = claudeProvider;
    const warn = own && !own.error && own.kind === 'gateway' && !own.credential;
    return { id: 'provider:claude', title: 'Provider', keywords: `provider bedrock vertex gateway base url api key token claude account aws google ${makerWords('claude')}`,
      hint: () => (!own ? 'Reading…' : own.error ? own.error
        : el('span', null, claudeProviderWords(own), warn ? el('span', { class: 'setting-error' }, ' · No gateway key: Claude Code sends your Claude sign-in to it') : null,
          legacyWords('claude') ? ` · ${legacyWords('claude')}` : null)),
      controls: () => button('Change…', () => editClaudeProvider(), { disabled: !own || Boolean(own.error) }) };
  }
  const view = codexConfig;
  const list = view && !view.error ? view.providers || [] : [];
  const selected = view && !view.error ? view.selectedProvider || '' : '';
  return { id: 'provider:codex', title: 'Provider', keywords: `provider model_provider gateway codex openai azure base url api key ${makerWords('codex')}`,
    hint: view?.error || legacyWords('codex') || '',
    controls: () => {
      if (!view) return el('span', { class: 'setting-hint' }, 'Reading…');
      if (view.error) return null;
      // Codex's own catalogue: its built-in providers and those its configuration defines; "OpenAI" is Codex's own default.
      const shown = selected === 'openai' ? '' : selected;
      // One its configuration names and no longer defines still shows, so that the select says what Codex is set to.
      const gone = shown && !list.some(item => item.id === shown) ? [[shown, `${shown} (not found)`]] : [];
      // A table saved by its maker's name is left out unless it is the one selected: chosen here, `model_provider` alone
      // would be written and Default chats would send an OpenAI model to the maker; a maker's models are chosen in the model
      // menu.
      const options = [['', 'OpenAI'], ...list.filter(item => item.id !== 'openai' && (!byName(item) || item.id === shown)).map(item => [item.id, codexProviderName(item)]), ...gone];
      const host = settingsHost;
      return [menuSelect(options, shown, id => writeCodexProvider({ operation: 'select', id }, 'provider:codex', host, view), 'Codex provider'),
        button('Add…', () => editCodexProvider())];
    } };
}
// A Codex provider saved by its maker's name: at a maker's address, its key in its table and not in a shell variable. One
// made by hand or by its fields stays what it is, by its own name and fields, also at a maker's address.
const byName = item => Boolean(item?.named && item.hasToken && !item.envKey);
const codexProviderName = item => (byName(item) ? namedWords('codex', item.named) : item.name || item.id);
// Each provider Codex's user configuration defines, its address and where its key is, Edit and Remove.
function codexProviderRows() {
  const view = codexConfig;
  if (!view || view.error) return [];
  const user = (view.layers || []).find(layer => layer.kind === 'user');
  // Sort by display name since Codex's `config/read` does not guarantee table order.
  return (view.providers || []).filter(item => !item.builtIn && user?.providers?.some(row => row.id === item.id))
    .sort((a, b) => codexProviderName(a).localeCompare(codexProviderName(b), undefined, { sensitivity: 'base' })).map(item => ({
    id: `codex-provider:${item.id}`, title: codexProviderName(item), keywords: 'codex provider gateway base url environment key',
    // One line of state: a long address (Cloudflare's, with its account and gateway) cut in the middle as a path is.
    hint: () => {
      const key = item.envKey ? `key in ${item.envKey}` : item.hasToken ? 'key saved' : '';
      return item.baseUrl ? el('span', { class: 'settings-agent-line' }, cutPath(item.baseUrl), key ? el('span', { class: 'settings-runs-on' }, ` · ${key}`) : null)
        : ['Configured natively', key].filter(Boolean).join(' · ');
    },
    controls: () => [button('Edit…', () => editCodexProvider(item)),
      button('Remove…', async () => {
        // A maker's models leave the model menu with it: a chat on one shows it as unavailable and goes on with another
        // model (OpenCode's "{{model}} (unavailable)").
        const body = item.named?.provider === item.id ? `This removes it from Codex’s configuration. Chats on ${item.named.makerName}’s models will need another model.`
          : 'This removes it from Codex’s configuration. You can add it again later.';
        // Confirm and write against the exact machine and configuration snapshot opened with the dialog, naming any
        // remote machine in the confirmation title.
        const host = settingsHost;
        if (await poly.ui.confirm({ title: `Remove ${byName(item) ? item.named.makerName : item.name || item.id}${onHost(host)}?`, body, confirm: 'Remove', danger: true }))
          await writeCodexProvider({ operation: 'remove', id: item.id }, `codex-provider:${item.id}`, host, view);
      }, { disabled: item.id === view.selectedProvider, title: item.id === view.selectedProvider ? 'Choose another provider first' : null })],
  }));
}
async function writeCodexProvider(provider, row, host = settingsHost, view = codexConfig) {
  const user = (view?.layers || []).find(layer => layer.kind === 'user');
  if (!user) { rowOf(row)?.showError('Codex’s user configuration could not be read.'); return false; }
  try {
    const answer = await poly.post(hostAddress('/api/native-config', host), { operation: 'write', layer: user.id, version: user.version, provider });
    if (host === settingsHost) codexConfig = answer;
    if (provider.operation === 'select' && host === settingsHost) await forgetLegacy('codex');
    // Selecting or removing one changes Codex's models: its list read again here, and the model menus told, once each.
    if (host === settingsHost) readModels(false, 'codex');
    providerSaved('codex', host || null);
    draw('agents');
    return true;
  } catch (error) { if (host === settingsHost) { rowOf(row)?.showError(error.message); readCodexConfig(); } else tell(error.message); return false; }
}
// Add or edit a Codex provider, as Codex's configuration defines one: its id, name, base URL and the environment
// variable its API key is read from (`model_providers.<id>`: `name`, `base_url`, `env_key`, codex-rs
// `model-provider-info/src/lib.rs`, which keeps the key out of the file); or, by its name, a maker whose page documents
// Codex (`provider-catalogue.js`), its table saved beside the others as its page writes it, chosen by nothing: its models
// join the model menu under its name. "Custom" first and chosen, so that adding one by its fields takes no more steps than
// before; `maker` chosen instead where the limit row asks (`setUpProvider`). Edit changes the provider alone, as Codex's
// own provider write does ("without selecting a provider"): one saved by name its plan and key, any other its fields.
// The machine is the one Settings shows as the dialog opens, and its configuration as read then (`host`, `view`), or the
// machine `setUpProvider` was asked for and its configuration as read for it: every read and write of the dialog goes to
// that machine's engine, never to the machine Settings shows later (it turns back to this Mac when a machine drops,
// `chooseHost('')`), and one that has gone refuses in its engine's words, writing nothing.
async function editCodexProvider(provider = null, maker = '', host = settingsHost, view = codexConfig) {
  await readCatalogue(host || null).catch(() => {});
  // The keys that machine's engine keeps (`provider-catalogue.js` `keysField`); one that cannot be read says so where they
  // would be, and the key field stands as before.
  const keys = await readKeys(host || null).then(rows => ({ rows, error: null }), error => ({ rows: [], error: error.message }));
  let finish = null;
  const field = (label, value, placeholder) => {
    const input = el('input', { class: 'input', value: value || '', placeholder, 'aria-label': label, autocomplete: 'off', spellcheck: 'false' });
    return { input, row: el('label', { class: 'field' }, label, input) };
  };
  const id = field('Provider id', provider?.id, 'my-gateway'); id.input.disabled = Boolean(provider);
  const name = field('Name', provider?.name, '');
  const url = field('Base URL', provider?.baseUrl, 'https://example.com/v1');
  const env = field('API key environment variable', provider?.envKey, 'MY_GATEWAY_API_KEY');
  // A maker added already is this dialog's Edit of its table, chosen by Add… as by its row's Edit…: its plan chosen, its key
  // saved ("Saved · type to replace"), and Save writing that table, as Codex's own provider write does; another plan of the
  // maker under the same provider id is said to be replaced (`makerFields`).
  let titleNode = null;
  const savedTable = () => {
    if (provider) return provider;
    const chosen = kind?.value ? named.option() : null;
    return chosen ? (view?.providers || []).find(item => byName(item) && item.id === chosen.provider) || null : null;
  };
  const titled = () => { if (titleNode) titleNode.textContent = `${savedTable() ? `Edit ${codexProviderName(savedTable())}` : 'Add a Codex provider'}${onHost(host)}`; };
  let kind = null;
  // Removing the last key Codex uses removes its provider table after confirmation and closes the dialog (Codex's
  // currently active provider cannot be removed). The key leaves Poly's key store unless Claude Code also uses it
  // (`keys.ts` `act`).
  const last = (key, group) => {
    const table = savedTable();
    if (!table || table.id === view?.selectedProvider) return null;
    return async () => {
      const body = `This removes it from Codex’s configuration. Chats on ${table.named.makerName}’s models will need another model.`;
      if (!(await poly.ui.confirm({ title: `Remove ${table.named.makerName}${onHost(host)}?`, body, confirm: 'Remove', danger: true }))) return false;
      if (!(await writeCodexProvider({ operation: 'remove', id: table.id }, `codex-provider:${table.id}`, host, view))) throw new Error(`${table.named.makerName} could not be removed from Codex.`);
      if (!key.id.startsWith('held:') && !key.inUse.includes('claude')) await poly.post(hostAddress('/api/provider-keys', host), { action: 'remove', group, id: key.id }).catch(error => tell(error.message));
      finish?.(true);
      return true;
    };
  };
  const named = makerFields('codex', (provider ? [provider] : view?.providers || []).filter(byName).map(item => ({ id: item.id, named: item.named, saved: true })), titled,
    { connection: host || null, keys, last });
  const kindBox = menuSelect([['', 'Custom'], ...makersOf('codex').map(item => [item.id, makerLabel(item, keys.rows)])],
    provider ? (byName(provider) ? provider.named.maker : '') : makersOf('codex').some(item => item.id === maker) ? maker : '', show, 'Provider');
  kind = kindBox.control;
  const custom = el('div', { class: 'provider-fields' }, id.row, name.row, url.row, env.row);
  function show() { custom.hidden = Boolean(kind.value); named.show(kind.value); titled(); }
  show();
  return shell.dialog({ title: `${provider ? `Edit ${codexProviderName(provider)}` : 'Add a Codex provider'}${onHost(host)}`, submit: 'Save', className: 'settings-dialog',
    // Adding one opens on its id, as before the Provider select stood above it, and a maker's on its key, not its key page's
    // link (the dialog focuses its first field, `hand.js`, here a hidden one).
    onOpen: (node, done) => { finish = done; titleNode = node.querySelector('.dialog-title'); titled(); queueMicrotask(() => (kind.value ? named.focus() : provider ? null : id.input.focus())); },
    body: [provider ? null : el('label', { class: 'field' }, 'Provider', kindBox), custom, named.node].filter(Boolean), onSubmit: async () => {
      if (!kind.value && !provider && (view?.providers || []).some(item => item.id === id.input.value.trim())) throw new Error('That provider already exists. Use Edit to change it.');
      if (kind.value) {
        const choice = named.choice();
        await saveCodexNamed({ id: savedTable()?.id || '', ...(savedTable() ? { edit: true } : {}), ...choice }, host, view);
        return true;
      }
      const user = (view?.layers || []).find(layer => layer.kind === 'user');
      if (!user) throw new Error('Codex’s user configuration could not be read.');
      const answer = await poly.post(hostAddress('/api/native-config', host), { operation: 'write', layer: user.id, version: user.version,
        provider: { operation: 'save', id: id.input.value.trim(), name: name.input.value.trim(), baseUrl: url.input.value.trim(), envKey: env.input.value.trim() } });
      if (host === settingsHost) { codexConfig = answer; readModels(false, 'codex'); draw('agents'); }
      providerSaved('codex', host || null);
      return true;
    } });
}
// A maker saved by name in `host`'s Codex user configuration (its `view`, as read for the dialog), by Codex's own
// configuration requests (`importer.ts` `makerEdits`), then its models, read again, in the model menu. The Codex dialog's
// Save and the offer of the Claude Code dialog's.
async function saveCodexNamed(provider, host, view) {
  const user = (view?.layers || []).find(layer => layer.kind === 'user');
  if (!user) throw new Error('Codex’s user configuration could not be read.');
  const answer = await poly.post(hostAddress('/api/native-config', host), { operation: 'write', layer: user.id, version: user.version, provider: { operation: 'named', ...provider } });
  if (host === settingsHost) { codexConfig = answer; readModels(false, 'codex'); draw('agents'); }
  providerSaved('codex', host || null);
}
// The provider dialog for Claude Code: the provider, then what it asks. Saved in Claude Code's user settings. The makers
// whose page documents Claude Code stand by name between the clouds and a gateway by its address (`provider-catalogue.js`);
// `maker` chosen where the limit row asks (`setUpProvider`).
// Its machine, and what that machine's settings held, are those Settings shows as it opens, as for Codex's dialog, or
// those `setUpProvider` read for the machine it was asked for (`host`, `read`).
async function editClaudeProvider(maker = '', host = settingsHost, read = claudeProvider) {
  const own = read || { kind: 'account' };
  await readCatalogue(host || null).catch(() => {});
  const keys = await readKeys(host || null).then(rows => ({ rows, error: null }), error => ({ rows: [], error: error.message }));
  const field = (label, value, placeholder, type = 'text') => {
    const input = el('input', { class: 'input', type, value: value || '', placeholder, 'aria-label': label, autocomplete: 'off', spellcheck: 'false' });
    return { input, row: el('label', { class: 'field' }, label, input) };
  };
  const kinds = [...CLAUDE_PROVIDERS.slice(0, 3), ...makersOf('claude').map(maker => [`maker:${maker.id}`, makerLabel(maker, keys.rows)]), ...CLAUDE_PROVIDERS.slice(3)];
  const kindBox = menuSelect(kinds, makersOf('claude').some(item => item.id === maker) ? `maker:${maker}` : own.named ? `maker:${own.named.maker}` : own.kind || 'account', show, 'Provider');
  const kind = kindBox.control;
  // Claude Code runs on one provider at a time: the last key of the one it is on goes only by choosing another (`keysField`).
  const named = makerFields('claude', own.named ? { named: own.named, saved: own.source === 'settings' && Boolean(own.credential) } : null, () => {},
    { connection: host || null, keys });
  const region = field('AWS region', own.kind === 'bedrock' ? own.region : '', 'From your AWS profile');
  const profile = field('AWS profile', own.kind === 'bedrock' ? own.profile : '', 'default');
  const project = field('Google Cloud project ID', own.kind === 'vertex' ? own.project : '', 'my-project');
  const location = field('Region', own.kind === 'vertex' ? own.region : '', 'us-east5');
  // The person's own gateway, not a maker's address: its address and its saved key, which Save keeps when the field is left
  // empty (a maker's key never goes to another address, `permissions.ts` `planClaudeProvider`).
  const gateway = own.kind === 'gateway' && !own.named;
  const base = field('Base URL', gateway ? own.baseUrl : '', 'https://gateway.example.com');
  const saved = gateway && (own.credential === 'ANTHROPIC_AUTH_TOKEN' || own.credential === 'ANTHROPIC_API_KEY') && own.source === 'settings';
  const key = field('API key', '', '', 'password');
  key.input.id = 'provider-key-gateway';
  // Gateway keys stored by endpoint URL (`keysField`): editing the address loads keys for that address; typing a new
  // key uses it, while leaving it empty keeps the active key when that address has none stored yet.
  const gatewayKeys = keysField('claude', { connection: host || null, input: key.input, keys });
  const showGateway = () => {
    gatewayKeys.show(gatewayGroup(base.input.value));
    key.input.placeholder = saved && !gatewayKeys.listed() ? 'Saved · type to replace' : '';
  };
  base.input.addEventListener('input', showGateway);
  showGateway();
  const schemeBox = menuSelect([['bearer', 'Bearer'], ['x-api-key', 'x-api-key']], own.credential === 'ANTHROPIC_API_KEY' ? 'x-api-key' : 'bearer', () => {}, 'Auth scheme');
  const scheme = schemeBox.control;
  const groups = {
    bedrock: el('div', { class: 'provider-fields' }, region.row, profile.row),
    vertex: el('div', { class: 'provider-fields' }, project.row, location.row),
    gateway: el('div', { class: 'provider-fields' }, base.row, gatewayKeys.node, el('label', { class: 'field' }, 'Auth scheme', schemeBox)),
  };
  function show() { for (const [name, node] of Object.entries(groups)) node.hidden = kind.value !== name; named.show(kind.value.startsWith('maker:') ? kind.value.slice(6) : null); }
  show();
  // Claude Code's own setting, not a chat's: said once, plainly, as the person chooses.
  const where = el('p', { class: 'setting-hint' }, 'Applies to every Claude chat and to Claude Code in your terminal, since it is Claude Code’s own setting (',
    el('code', null, cutPath(own.file || '~/.claude/settings.json')), ').');
  return shell.dialog({ title: `Claude Code provider${onHost(host)}`, submit: 'Save', className: 'settings-dialog',
    onOpen: () => queueMicrotask(() => { if (maker && kind.value === `maker:${maker}`) named.focus(); }),
    body: [el('label', { class: 'field' }, 'Provider', kindBox), ...Object.values(groups), named.node, where], onSubmit: async () => {
      const choice = kind.value.startsWith('maker:') ? { kind: 'named', ...named.choice() } : { kind: kind.value };
      if (kind.value === 'bedrock') Object.assign(choice, { region: region.input.value.trim(), profile: profile.input.value.trim() });
      if (kind.value === 'vertex') Object.assign(choice, { project: project.input.value.trim(), region: location.input.value.trim() });
      if (kind.value === 'gateway') Object.assign(choice, { baseUrl: base.input.value.trim(), key: key.input.value, scheme: scheme.value });
      await saveClaude(choice, host);
      if (choice.kind === 'named') await offerCodex(choice, host);
      return true;
    } });
}
// Claude Code's provider saved in `host`'s user settings, the whole path of a Save: that engine's check, the confirm, the
// write to the same engine, then what the row, the model menu and the starting mode read anew.
async function saveClaude(choice, host) {
  // Every value of the person's own this Save replaces or takes out, as the engine reads the file for this choice
  // (`permissions.ts` `claudeProviderChanges`, names alone, and the outgoing provider's key in words), is named first,
  // what is replaced and what is taken out apart: Poly keeps no copy, so a Save cannot be undone. One thing alone is
  // asked by the title and answered by its own word ("Remove your DeepSeek key?", Remove), as a Mac alert is. Cancel
  // returns to the dialog with what was typed (`hand.js` `dialog`, `stay`), out of sight while the confirm is up.
  const { replaces = [], removes = [], key: lost = null } = await poly.post(hostAddress('/api/integrations', host), { kind: 'provider', agent: 'claude', action: 'check', choice }) || {};
  const count = replaces.length + removes.length + (lost ? 1 : 0);
  if (count) {
    const said = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
    // Include remote machine name in the confirmation title ("… on devbox?") since the parent dialog hides behind it.
    const where = onHost(host);
    const one = count > 1 ? null : replaces.length ? `Replace your ${replaces[0]}${where}?` : `Remove ${lost || `your ${removes[0]}`}${where}?`;
    const line = words => el('p', { class: 'dialog-body' }, words);
    const sure = await shell.dialog({
      title: one || `Change your own settings${where}?`, submit: !one ? 'Save' : replaces.length ? 'Replace' : 'Remove', danger: true, focusCancel: true, body: [
        ...(!one && replaces.length ? [line(`Replaces your ${said(replaces)}.`)] : []),
        ...(!one && lost ? [line(`Takes out ${lost}${removes.length ? `, and also your ${said(removes)}` : ''}.`)] : []),
        ...(!one && !lost && removes.length ? [line(`Takes out your ${said(removes)}.`)] : []),
        line('Poly keeps no copy, so this can’t be undone.')] });
    if (!sure) throw Object.assign(new Error(''), { stay: true });
  }
  const answer = await poly.post(hostAddress('/api/integrations', host), { kind: 'provider', agent: 'claude', action: 'write', choice });
  if (host === settingsHost) {
    claudeProvider = answer;
    await forgetLegacy('claude');
    readModels(false, 'claude');
    readStarts();
    // A maker's page sets the sub-agent model too: the row says what the file now holds, and its effort keeps it.
    readSubagentDefaults();
    draw('agents');
  }
  providerSaved('claude', host || null);
}
// Offer to reuse a newly saved Claude Code provider key in Codex (one-way only): if Codex is installed on the same
// machine, does not yet configure that provider, and has a matching plan needing no extra fields, prompt to add it via
// `saveCodexNamed`. Never offered in the reverse direction (Codex → Claude Code) because Claude Code runs on a single
// active provider at a time and would overwrite the user's Claude account in their terminal too. Other agents manage
// keys via their own connect flow (`connectAgent`). Plan matching prefers the unique Codex plan sharing the same key
// page (handling regional endpoints such as Kimi overseas vs. China), falling back to matching plan ID.
async function offerCodex(choice, host) {
  if (!choice.key || !hostAgentsList(host).find(agent => agent.id === 'codex')?.installed) return;
  // Fetch the saved key directly inside the engine (`keysFrom`, `keys.ts` `keyFor`) rather than passing it through the
  // page a second time, preferring the newly saved Claude Code key if usable or the first usable stored key.
  const maker = makersOf('codex').find(item => item.id === choice.maker);
  const keyPage = makersOf('claude').find(item => item.id === choice.maker)?.options.find(item => item.id === choice.option)?.keyPage;
  const atPage = keyPage ? maker?.options.filter(item => item.keyPage === keyPage) || [] : [];
  const option = atPage.length === 1 ? atPage[0] : !atPage.length ? maker?.options.find(item => item.id === choice.option) : null;
  if (!option || option.ask.some(field => !choice.fields?.[field.id])) return;
  const view = await readCodexConfig(host);
  if (!view || view.error || (view.providers || []).some(item => (byName(item) && item.named.maker === maker.id) || item.id === option.provider)) return;
  const fields = Object.fromEntries(option.ask.map(field => [field.id, choice.fields[field.id]]));
  const kept = (await readKeys(host || null).catch(() => [])).some(group => group.id === keyGroup(maker.id, option, fields) && group.keys.some(key => !key.id.startsWith('held:')));
  await shell.dialog({
    title: `Use ${maker.name} in Codex${onHost(host)} too?`, submit: 'Add to Codex', cancel: 'Not now',
    body: el('p', { class: 'dialog-body' }, kept ? `Saves ${maker.name} with the keys you keep for it, beside Codex’s other providers.`
      : `Saves ${maker.name} with the key you just typed, beside Codex’s other providers.`),
    onSubmit: async () => {
      await saveCodexNamed({ id: '', maker: maker.id, option: option.id, keysFrom: 'claude', fields }, host, view);
      return true;
    } });
}
/** The limit row's "Set up <maker>…" (`composer.js` `drawLimit`): `agent`'s provider dialog on the chat's machine
 *  (`connection`, null for this Mac), the maker chosen, read fresh first, as Settings reads it when it opens; true once
 *  saved, null where cancelled. */
export async function setUpProvider(agent, maker, connection = null) {
  // Pin the requested machine across all async reads instead of re-reading `settingsHost` (which resets to local if a
  // remote disconnects), so reads and Save fail cleanly against that machine's engine rather than writing locally.
  const host = connection || '';
  // Filter Settings to the target machine (or show all local pages for this Mac); bail out if a save is already pending.
  if (host !== settingsHost) {
    if (pending) throw new Error('Settings is saving; try again in a moment.');
    await chooseHost(host);
  }
  if (agent === 'claude') {
    const own = await readClaudeProvider(host);
    if (own?.error) throw new Error(own.error);
    return editClaudeProvider(maker, host, own);
  }
  if (agent === 'codex') {
    const view = await readCodexConfig(host);
    if (view?.error) throw new Error(view.error);
    return editCodexProvider(null, maker, host, view);
  }
  // Agents with a native connect command (`AgentInfo.connect`) open their connect dialog directly.
  const info = hostAgentsList(host).find(item => item.id === agent);
  if (info?.installed && KEY_AGENTS.has(info.id) && !info.custom) return addProviderDialog(info, host);
  if (!info?.connect || !info.installed) throw new Error(`${info?.name || agent} has no provider setup of its own.`);
  return connectAgent(info, host);
}
// "Delete agent history when a chat is deleted" (`settings.deleteAgentHistory`): off by default; enabling confirms
// first, and the engine deletes each session through its own CLI.
function historyRow(settings) {
  return { id: 'delete-history-with-chat', title: 'Delete agent history when a chat is deleted', sharedKey: 'deleteAgentHistory',
    hint: hasRemoteMachines() ? (settingsScope === 'all' ? 'All machines' : hostNameOf(settingsHost)) : '', keywords: 'delete chat history sessions transcripts disk space claude codex antigravity',
    tip: 'Its Claude Code, Codex, and Antigravity sessions are deleted with it. They can’t be recovered.',
    controls: () => toggle(settings.deleteAgentHistory === true, 'Delete agent history when a chat is deleted', async (checked, node) => {
      if (checked && !await shell.dialog({ title: 'Delete agent history with deleted chats?', submit: 'Turn on', focusCancel: true,
        body: el('p', { class: 'dialog-body' }, 'Poly will delete the Claude Code, Codex, and Antigravity sessions of each chat you delete, through each CLI. Chats you keep keep theirs. Deleted sessions can’t be recovered.') })) { node.checked = false; return; }
      await saveEngine(rowOf('delete-history-with-chat'), { deleteAgentHistory: checked });
    }) };
}
// Agents page layout: default new-chat agent first, then each detected/configured agent section with logo, status, and
// per-agent settings, followed by installable agents and "Add an agent".
function agents() {
  const settings = selectedSettings();
  if (!settings) return [{ rows: [], note: unreadable('agents') }];
  const hidden = settings.hidden || [];
  const order = [...(settings.order || ['claude', 'codex'])];
  const all = hostAgentsList();
  const takers = all.filter(agent => canTakeOver(agent, hidden));
  // Default agent, model, and effort picker using the shared composer model control (`poly.models.control`).
  const start = {
    id: 'start', title: 'Agent, model and effort', sharedKey: 'start', keywords: 'new chat start default agent model effort harness',
    controls: () => {
      const host = el('span', { class: 'settings-models' });
      const control = hostModelControl(host, { value: settings.start, heading: 'New chats start with', acpOptions: true, onChange: value => saveEngine(rowOf('start'), { start: value }) });
      disposers.get('agents').push(() => control.dispose());
      return host;
    },
  };
  // Show starting permissions uniformly for every installed first-class agent (local & SSH hosts); each other installed
  // ACP agent's starting mode is its section's "Starts in" (`modeRow`).
  const natives = all.filter(agent => hasModelCatalog(agent) && agent.installed).map(agent => startRow(agent.id));
  // Usage-limit handling and automatic failover priority order.
  const pair = takers.length === 2 && takers.every(agent => agent.id === 'claude' || agent.id === 'codex');
  // The agents in the order that can take over, as the person put them, beside the default's.
  const enrolled = order.filter(id => takers.some(agent => agent.id === id));
  const usual = ['claude', 'codex'].filter(id => takers.some(agent => agent.id === id));
  // The order is drawn wherever an agent beyond Claude and Codex could take over, and wherever the order is not the
  // default's (Codex unticked while a third agent was installed is still Claude alone once that agent is gone); with
  // Claude and Codex alone and both in the order, the hint says it.
  const ordering = takers.length >= 3 || takers.some(agent => agent.kind !== 'native') || enrolled.join() !== usual.join();
  const switchDefaults = {
    id: 'switch-defaults', title: 'When switching agents',
    tip: 'Applies each agent’s Default model & effort when switching to it in a chat',
    keywords: 'switch switching agents model effort default settings cli',
    controls: () => menuSelect([['settings', 'Use Settings defaults'], ['cli', 'Use CLI default']],
      poly.store.get('switch-defaults', 'settings') === 'cli' ? 'cli' : 'settings',
      value => prefer('switch-defaults', value), 'When switching agents'),
  };
  const limit = {
    id: 'at-limit', title: 'At a usage limit', sharedKey: 'atLimit', tip: pair && !ordering ? 'Claude and Codex take over from each other' : '', keywords: 'limit rate quota switch automatic ask stop takeover',
    controls: () => menuSelect([['ask', 'Offer to switch'], ['switch', 'Switch automatically'], ['stop', 'Stop']], settings.atLimit,
      value => saveEngine(rowOf('at-limit'), { atLimit: value }), 'At a usage limit'),
  };
  const switching = [switchDefaults, limit];
  if (ordering) {
    // The agents in the order, as the person put them, each with its place and its arrows; then the others that could take
    // over, unticked: none joins by being added, and the last one in the order stays (the engine takes no empty order).
    const others = takers.filter(agent => !order.includes(agent.id));
    const save = next => saveEngine(rowOf('agent-order'), { order: next });
    // Moving one agent past another keeps every other entry of the order where it is.
    const move = (at, delta) => {
      const next = [...order];
      const a = next.indexOf(enrolled[at]);
      const b = next.indexOf(enrolled[at + delta]);
      [next[a], next[b]] = [next[b], next[a]];
      save(next);
    };
    const item = (id, at) => {
      const included = at !== null;
      const last = included && order.length === 1;
      const box = el('input', { type: 'checkbox', checked: included, disabled: last, title: last ? 'One agent stays in the order' : null,
        'aria-label': `${agentName(id)} takes over at a limit` });
      box.addEventListener('change', () => save(box.checked ? [...order, id] : order.filter(other => other !== id)));
      return el('div', { class: `order-item${included ? '' : ' excluded'}` }, box, el('span', { class: 'order-place' }, included ? `${at + 1}.` : ''),
        agentMark(id), el('span', { class: 'spacer' }, agentName(id)),
        included ? el('button', { type: 'button', class: 'icon-btn', title: 'Move up', 'aria-label': `Move ${agentName(id)} up`, disabled: at === 0, onclick: () => move(at, -1) }, icon('chevron-up')) : null,
        included ? el('button', { type: 'button', class: 'icon-btn', title: 'Move down', 'aria-label': `Move ${agentName(id)} down`, disabled: at === enrolled.length - 1, onclick: () => move(at, 1) }, icon('chevron-down')) : null);
    };
    // Agents without direct usage probes report no usage proactively; Poly detects their limits from turn errors.
    const unreported = takers.some(agent => !hasModelCatalog(agent));
    switching.push({
      id: 'agent-order', title: 'Takeover order', sharedKey: 'order', keywords: 'order agent priority switch takeover limit acp fallback',
      tip: unreported ? 'Agents other than Claude, Codex and Antigravity report no usage: Poly switches from one when its error says it hit a limit.' : '',
      controls: () => el('div', { class: 'order-list' }, ...enrolled.map((id, at) => item(id, at)), ...others.map(agent => item(agent.id, null))),
    });
  }
  // One section per configured agent: Claude and Codex (installed or not), each detected built-in agent, and each
  // user-added custom agent, headed by its logo, name, and active provider summary.
  const groups = all.filter(agent => agent.kind === 'native' || agent.installed || agent.custom).map(agent => {
    // Custom agents display their configured command and arguments verbatim. Either kind's version follows, where its last
    // `initialize` on this machine said one (`AgentInfo.version`).
    const added = (settings.agents || []).find(item => item.id === agent.id);
    const version = agent.installed && agent.version ? agent.version : '';
    const program = agent.custom ? {
      id: `agent:${agent.id}`, title: 'Command', label: agent.name, sharedKey: 'agents',
      hint: [[added?.command || agent.command || '', ...(added?.args || agent.args || [])].join(' ').trim(), version].filter(Boolean).join(' · '),
      warning: oldServerWords(agent),
      keywords: `agent acp custom ${agent.name} ${added?.command || ''} ${version}`,
      controls: () => button('Remove', () => saveEngine(rowOf(`agent:${agent.id}`), { agents: (settings.agents || []).filter(item => item.id !== agent.id) })),
    } : {
      // Resolved executable path or "not found" state with one-click install button.
      id: `agent:${agent.id}`, title: 'Program', label: agent.name,
      hint: () => (!agent.installed || !agent.command ? 'Not found on this host' : version
        ? el('span', { class: 'settings-agent-line' }, cutPath(agent.command), el('span', { class: 'settings-runs-on' }, ` · ${version}`)) : cutPath(agent.command)),
      warning: oldServerWords(agent) || archivedWords(agent),
      keywords: `agent program executable path binary install ${agent.id} ${agent.name} ${agent.command || ''} ${version}`,
      controls: () => [!agent.installed || agent.archived ? installButton(agent) : null, button('Change…', () => changeProgram(agent))],
    };
    const listed = agent.installed ? models.get(agent.id) : null;
    const unticked = new Set(settings.hiddenModels?.[agent.id] || []);
    const shownCount = listed?.list ? listed.list.filter(row => !unticked.has(idOf(row))).length : 0;
    // Off: hidden in Poly's menu, and, for OpenCode, turned off in OpenCode itself (no longer in its list).
    const ownOffView = ownOff.get(`${settingsHost}:${agent.id}`);
    const listedIds = new Set((listed?.list || []).map(idOf));
    const offCount = (listed?.list?.length || 0) - shownCount + (ownOffView?.disabled || []).filter(id => !listedIds.has(id)).length;
    // Models: only where Manage models… opens its sheet (`manageModels`: a list names a model, or OpenCode's own switch),
    // or a read failed, said; while it is read, as it was. An agent that reports no model yet has none (its sign-in, above).
    const manageable = !agent.installed || !listed || listed.loading || listed.pending || listed.list?.length || listed.error || OWN_SWITCH.has(agent.id);
    const menu = !manageable ? null : {
      id: `menu:${agent.id}`, title: 'Models', sharedKey: 'hiddenModels',
      hint: listed?.list?.length ? `${shownCount} on · ${offCount} off` : listed?.error ? el('span', { title: listed.detail || listed.error }, listed.error) : listed?.pending ? 'Still loading…' : '',
      keywords: `agent model models menu picker hidden shown on off manage edit turn off ${agent.name}`,
      controls: () => agent.installed ? button('Manage models…', () => editModels(agent), { disabled: !listed?.list?.length && !OWN_SWITCH.has(agent.id) }) : null,
    };
    const shown = {
      id: `shown:${agent.id}`, title: 'Show in the model menu', sharedKey: 'hidden', keywords: `agent model menu picker hidden shown ${agent.name}`,
      controls: () => toggle(!hidden.includes(agent.id), `Show ${agent.name} in the model menu`, checked => saveEngine(rowOf(`shown:${agent.id}`),
        { hidden: checked ? hidden.filter(id => id !== agent.id) : [...hidden, agent.id] })),
    };
    // Each agent's default model and effort, for a new chat on it, a switch to it and a takeover (the shared model picker
    // control, defaulting to "{agent} default"); another ACP agent's effort is its own, kept with its other defaults
    // (`options`). Shown for such an agent once its settings list names a model, or one is picked.
    const saved = settings.agentDefaults?.[agent.id];
    const named = !ownSettings(agent) || !listed || listed.loading || listed.pending || listed.list?.length || saved?.model || saved?.options;
    const fallback = named ? {
      id: `default-model:${agent.id}`, title: 'Default model & effort', sharedKey: 'agentDefaults', hint: 'For a new chat, a switch and a takeover',
      keywords: `agent default model effort takeover limit switch ${agent.name}`,
      controls: () => {
        const host = el('span', { class: 'settings-models' });
        const control = hostModelControl(host, {
          value: { agent: agent.id, model: saved?.model ?? null, effort: saved?.effort ?? null, ...(saved?.options ? { options: saved.options } : {}) },
          heading: `${agent.name} default model & effort`, agent: agent.id, acpOptions: true,
          // The field is every agent's at once: the others' entries go back as the engine holds them.
          onChange: value => saveEngine(rowOf(`default-model:${agent.id}`),
            { agentDefaults: { ...(selectedSettings()?.agentDefaults || {}), [agent.id]: { model: value.model, effort: value.effort, ...(value.options ? { options: value.options } : {}) } } }),
        });
        disposers.get('agents').push(() => control.dispose());
        return host;
      },
    } : null;
    const provider = agent.kind === 'native' && agent.installed ? providerRow(agent) : null;
    const defined = agent.id === 'codex' && agent.installed ? codexProviderRows() : [];
    const subagentDefault = (agent.id === 'claude' || agent.id === 'codex') && agent.installed ? subagentDefaultsRow(agent) : null;
    const config = !settingsHost ? configRow(agent) : null;
    const keyRow = providersRow(agent);
    const connect = keyRow ? null : connectRow(agent);
    const signIn = keyRow || connect ? null : signInRow(agent);
    // Another ACP agent's section (OpenCode's, Kilo's, Pi's): its version beside its name, then what a person sets most,
    // its default model, where it starts, its providers and its models; Claude Code's, Codex's and Antigravity's say what
    // they run on beside their names, their rows as before.
    if (ownSettings(agent)) {
      const mode = agent.installed ? modeRow(agent, listed, saved) : null;
      return { heading: el('span', { class: 'settings-agent-heading' }, agentMark(agent.id), agent.name, el('span', { class: 'settings-runs-on' }, version)),
        rows: [fallback, mode, keyRow, connect, signIn, menu, shown, program, chatsRow(agent), config].filter(Boolean) };
    }
    return { heading: el('span', { class: 'settings-agent-heading' }, agentMark(agent.id), agent.name, runsOn(agent)), rows: [program, provider, ...defined, keyRow, connect, signIn, menu, shown, fallback, subagentDefault, chatsRow(agent), config].filter(Boolean) };
  });
  // Built-in agents not currently detected: each row offers Install (running the agent's installer in a terminal tab)
  // and Choose program… (entering a custom executable path outside PATH, using its launch recipe from
  // `src/providers.ts` `HARNESSES`); agents installed on PATH are detected automatically when Settings opens (`ON_SHOW`).
  const missing = all.filter(agent => agent.kind === 'acp' && !agent.custom && !agent.installed);
  const offered = missing.length ? [{
    heading: 'Available to install',
    rows: missing.map(agent => ({
      id: `agent:${agent.id}`, title: named(agent), label: agent.name,
      keywords: `agent acp offered not installed install set up program path ${agent.freeAllowance ? 'free allowance ' : ''}${agent.id} ${agent.name}`,
      controls: () => [installButton(agent), button('Choose program…', () => changeProgram(agent))],
    })),
  }] : [];
  const add = {
    id: 'add-agent', title: 'Add an agent…', sharedKey: 'agents', tip: 'Another Agent Client Protocol agent, by its command', keywords: 'agent acp add custom harness command install',
    controls: () => button('Add…', () => addAgent()),
  };
  return [{ heading: 'New chats start with', rows: [start, ...natives] }, { rows: [...switching, ...composeAgentRows(all).rows, historyRow(settings)] },
    ...groups, ...offered, { rows: [add] }];
}

// An OpenCode or Kilo whose last process said a version too old for Poly to give its local server a password, or a MiMo
// Code, which no version yet lets have one (`AgentInfo.oldServer`, `src/agent-server.ts`): while a chat runs, any program
// on the computer can read the provider keys stored with it. Nothing is said until a process of the agent has said its version.
function oldServerWords(agent) {
  const old = agent.oldServer;
  if (!old) return '';
  const fix = old.minimum ? `Update to ${old.minimum} or later to protect them.` : 'No version of it protects them yet.';
  return `${old.name} ${old.version} lets any program on this computer read its stored provider keys while a chat runs. ${fix}`;
}
// The agent's command is an archived program's, as its last `initialize`'s version says (`AgentInfo.archived`: the Kimi
// CLI's 1.x `kimi` where Kimi Code's is 2.x), which its maker no longer supports: its own installer replaces it.
function archivedWords(agent) {
  const old = agent.archived;
  return old ? `This is ${old.name} ${old.version}, which its maker has archived and no longer supports. Install ${agent.name} to replace it.` : '';
}

// Run an agent's official installer (`AgentInfo.install`) in a terminal sheet (`terminalDialog`) on the target host
// (this Mac or a connected remote SSH host) after showing the exact command, then refresh agents automatically on Done.
const installing = new Set();
function installButton(agent) {
  if (!agent.install) return null;
  const host = settingsHost;
  const key = `${host}:${agent.id}`;
  if (installing.has(key)) {
    const check = button('Check again', async () => {
      check.disabled = true;
      try {
        if (host) await refreshHostAgents(host);
        else await shell.readAgents();
        const fresh = hostAgentsList(host).find(item => item.id === agent.id);
        if (fresh?.installed) {
          await poly.post(hostAddress('/api/agents/refresh', host), { agent: agent.id }).catch(() => {});
          if (host) await refreshHostAgents(host).catch(() => {});
          else await shell.readAgents().catch(() => {});
        }
        const latest = hostAgentsList(host).find(item => item.id === agent.id);
        if (latest?.installed && !latest.archived) installing.delete(key);
        draw('agents');
      } catch (error) {
        shell.fail(error);
      } finally {
        check.disabled = false;
      }
    });
    return check;
  }
  const here = terminalHere(host);
  return button('Install', () => installAgent(agent, host), { disabled: !here, title: here ? `Runs ${agent.install}` : 'Host is not connected' });
}
/** Install's click: previews the command and runs it in a host-scoped terminal sheet on `host`, then refreshes agents. */
export async function installAgent(agent, host = '') {
  const ok = await shell.dialog({ title: `Install ${agent.name}${onHost(host)}?`, submit: 'Install', className: 'settings-dialog',
    body: [el('pre', { class: 'settings-command' }, el('code', null, agent.install)),
      el('p', { class: 'setting-hint' }, `Runs in a terminal window${onHost(host)}, where you can follow it.${agent.needs ? ` ${agent.name} needs ${agent.needs}.` : ''}`)] });
  if (!ok) return false;
  const key = `${host}:${agent.id}`;
  installing.add(key);
  draw('agents');
  try {
    await terminalDialog({ title: `Install ${agent.name}${onHost(host)}`, command: agent.install, host, under: 'Done checks for the installed CLI.' });
    if (host) await refreshHostAgents(host).catch(() => {});
    else await shell.readAgents().catch(() => {});
    const fresh = hostAgentsList(host).find(item => item.id === agent.id);
    if (fresh?.installed) {
      await poly.post(hostAddress('/api/agents/refresh', host), { agent: agent.id }).catch(() => {});
      if (host) await refreshHostAgents(host).catch(() => {});
      else await shell.readAgents().catch(() => {});
    }
    const latest = hostAgentsList(host).find(item => item.id === agent.id);
    if (latest?.installed && !latest.archived) installing.delete(key);
    draw('agents');
    return true;
  } catch (error) {
    installing.delete(key);
    tell(error.message);
    draw('agents');
    return false;
  }
}

// Provider setup for agents that manage their own providers via a CLI connect command (`AgentInfo.connect`): previews
// the command and runs it in a host-scoped terminal sheet (this Mac or any connected SSH host).
// Lists documented providers (`agentMakers`) with links to their key pages so the user can paste a key directly into
// the agent's prompt; Poly writes no config and stores no key for these agents.
// The command a multi-provider agent's Set up… runs: its reported ACP terminal sign-in (e.g. OMP's `omp acp
// --acp-terminal-auth`) where distinct from `connect.line`, else `connect`.
function connectCommand(agent) {
  const own = agent.signIn?.command && !sameLine(agent.connect.line, agent.signIn.command) ? agent.signIn : null;
  return own ? { line: own.command, then: own.then || null } : agent.connect;
}
function connectRow(agent) {
  if (!agent.connect || !agent.installed || agent.custom) return null;
  const host = settingsHost;
  const here = terminalHere(host);
  const { line } = connectCommand(agent);
  return {
    id: `connect:${agent.id}`, title: 'Provider',
    keywords: `provider connect key api login ${agent.name} ${line} ${agentMakers(agent.id).map(maker => maker.name).join(' ')}`,
    controls: () => [refreshButton(agent), button('Set up…', () => connectAgent(agent, host), { disabled: !here, title: here ? `Runs ${line}` : 'Host is not connected' })],
  };
}
async function connectAgent(agent, host = settingsHost) {
  await readCatalogue(host || null).catch(() => {});
  const { line, then } = connectCommand(agent);
  const makers = agentMakers(agent.id);
  const key = makers.length ? `paste your key when ${then ? 'it' : agent.name} asks for it.` : '';
  const hint = then ? ['Runs in a terminal window', onHost(host), ', where you type ', el('code', null, then), ` in ${agent.name}${key ? ` and ${key}` : '.'}`]
    : [`Runs in a terminal window${onHost(host)}, where you ${key || 'can follow it.'}`];
  const list = makers.length ? el('div', { class: 'field' }, el('span', null, 'Providers'), el('ul', { class: 'connect-makers' },
    ...makers.map(maker => el('li', null, el('span', null, maker.name), el('a', { class: 'settings-link', href: maker.keyPage }, 'Get a key'))))) : null;
  const ok = await shell.dialog({ title: `${agent.name} provider${onHost(host)}`, submit: 'Run', className: 'settings-dialog',
    body: [el('pre', { class: 'settings-command' }, el('code', null, line)), el('p', { class: 'setting-hint' }, ...hint), list].filter(Boolean) });
  if (ok) await runSignIn(agent, line, host, `${agent.name} provider`);
}
// The agent's own command in a terminal window over Settings (`terminalDialog`) on `host`, so that Settings stays where
// it was; its providers, models, and account/usage summary read again once the window closes.
async function runSignIn(agent, line, host = '', title = `${agent.name} sign-in`) {
  try {
    await terminalDialog({ title: `${title}${onHost(host)}`, command: line, host });
    await poly.post(hostAddress('/api/agents/refresh', host), { agent: agent.id, auth: true }).catch(() => {});
    await refreshAgent(agent, host, true, { watch: agent.kind === 'acp' || agent.id === 'antigravity', force: true });
    if (agent.kind === 'native' || agent.id === 'antigravity') {
      poly.usage.refresh?.(agent.id, host || null);
      if (host === settingsHost) {
        if (agent.id === 'claude') readClaudeProvider(host);
        if (agent.id === 'codex') readCodexConfig(host);
      }
    }
  } catch (error) { tell(error.message); }
}
// An agent's own sign-in (`AgentInfo.signIn`: native auth commands for Claude/Codex, ACP `authMethods` terminal sign-in,
// or verified `HARNESSES` login/connect commands). Where both `connectRow` and `signInRow` run the same line with no
// separate logout, `connectRow` alone stays. The button says the agent's own short label, else "Sign in…".
const BUTTON_WORDS = /^[\p{L}\p{N}][\p{L}\p{N} ’'&+-]{0,23}$/u;
const quoted = text => (/^[A-Za-z0-9@%_+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);
function signInOf(agent) {
  if (agent.signIn?.command) return agent.signIn;
  // Fallback for remote engines still running an older build before `AgentInfo.signIn` carried native/Antigravity auth.
  if (!agent.installed || !agent.command) return null;
  const bin = quoted(agent.command);
  if (agent.id === 'antigravity') return { command: `${bin} login`, remoteCommand: `${bin} login --no-browser`, logout: `${bin} logout`, label: 'Sign in' };
  if (agent.id === 'claude') return { command: `${bin} auth login`, logout: `${bin} auth logout`, label: 'Sign in' };
  if (agent.id === 'codex') return { command: `${bin} login`, remoteCommand: `${bin} login --device-auth`, logout: `${bin} logout`, label: 'Sign in' };
  return null;
}
const signInCommand = (signIn, host) => (host && signIn.remoteCommand ? signIn.remoteCommand : signIn.command);
// The model menu's "Sign in…" (`poly.settings.signIn`): runs the agent's own sign-in directly on the chat's machine
// (local or remote SSH); falls back to Settings › Agents only when the agent has no sign-in command.
export async function signInAgent(id, connection = null) {
  const host = connection || '';
  if (host && !hostAgentsList(host).length) await refreshHostAgents(host).catch(() => {});
  const agent = hostAgentsList(host).find(item => item.id === id);
  const signIn = agent && terminalHere(host) ? signInOf(agent) : null;
  if (!signIn) return manageModels(id, connection, false);
  const cmd = signInCommand(signIn, host);
  if (await signInDialog(agent, signIn, host)) await runSignIn(agent, cmd, host);
}
export async function signOutAgentById(id, connection = null) {
  const host = connection || '';
  if (host && !hostAgentsList(host).length) await refreshHostAgents(host).catch(() => {});
  const agent = hostAgentsList(host).find(item => item.id === id);
  const signIn = agent && terminalHere(host) ? signInOf(agent) : null;
  if (!signIn?.logout) return openAgentSettings(id, connection);
  await signOutAgent(agent, signIn.logout, host);
}
export async function openAgentSettings(id, connection = null) {
  const host = connection || '';
  if (host !== settingsHost && (!host || connectedHosts().some(item => item.id === host))) await chooseHost(host);
  open('agents', `sign-in:${id}`);
  if (!rowOf(`sign-in:${id}`)) open('agents', `agent:${id}`);
}
const signInDialog = (agent, signIn, host = '') => {
  const cmd = signInCommand(signIn, host);
  const headless = Boolean(host && signIn.remoteCommand);
  return shell.dialog({ title: `Sign in to ${agent.name}${onHost(host)}`, submit: 'Run', className: 'settings-dialog',
    body: [el('pre', { class: 'settings-command' }, el('code', null, cmd)), el('p', { class: 'setting-hint' },
      ...(signIn.then ? ['Runs in a terminal window', onHost(host), ', where you type ', el('code', null, signIn.then), ` in ${agent.name}.`]
        : headless ? [`Runs in a terminal window${onHost(host)} using headless sign-in: open the link it prints in your browser and paste the code back.`]
          : [`Runs in a terminal window${onHost(host)}, where you can follow it.`]))] });
};
async function signOutAgent(agent, logoutCmd, host = settingsHost) {
  const ok = await shell.dialog({
    title: `Sign out of ${agent.name}${onHost(host)}?`, submit: 'Sign out', danger: true, focusCancel: true, className: 'settings-dialog',
    body: [el('pre', { class: 'settings-command' }, el('code', null, logoutCmd)),
      el('p', { class: 'setting-hint' }, `Runs in a terminal window${onHost(host)} so ${agent.name} clears its own credentials. Use Sign in… afterwards to switch accounts.`)],
  });
  if (ok) await runSignIn(agent, logoutCmd, host, `Sign out of ${agent.name}`);
}
// Unquotes POSIX shell words (single/double quotes and backslash escapes) so paths with spaces compare cleanly.
function shellWords(line) {
  const out = [];
  const text = String(line || '').trim();
  for (let i = 0; i < text.length;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    let word = '';
    while (i < text.length && !/\s/.test(text[i])) {
      const ch = text[i];
      if (ch === "'") {
        i += 1;
        while (i < text.length && text[i] !== "'") word += text[i++];
        if (text[i] === "'") i += 1;
      } else if (ch === '"') {
        i += 1;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\' && i + 1 < text.length) i += 1;
          word += text[i++];
        }
        if (text[i] === '"') i += 1;
      } else if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        word += text[i++];
      } else {
        word += text[i++];
      }
    }
    out.push(word);
  }
  return out;
}
// One line twice: the same unquoted words, the program's path aside (Kimi Code's `terminal-auth` names `/…/bin/kimi login`
// for its `kimi login`).
const sameLine = (a, b) => {
  const norm = line => shellWords(line).map((word, at) => (at ? word : word.split('/').pop()));
  const x = norm(a);
  const y = norm(b);
  return x.length === y.length && x.every((word, at) => word === y[at]);
};
function signInRow(agent) {
  const signIn = signInOf(agent);
  if (!signIn?.command || !agent.installed) return null;
  const host = settingsHost;
  const cmd = signInCommand(signIn, host);
  if (agent.connect && !agent.custom && sameLine(agent.connect.line, cmd) && !signIn.logout) return null;
  const here = terminalHere(host);
  const label = BUTTON_WORDS.test(String(signIn.label || '').trim()) ? `${signIn.label.trim()}…` : 'Sign in…';
  const signedOut = models.get(agent.id)?.signedIn === false;
  return {
    id: `sign-in:${agent.id}`, title: 'Account',
    hint: signedOut ? 'Not signed in' : '',
    keywords: `account sign in signin sign out signout switch swap log in login logout auth authenticate ${agent.name} ${cmd} ${signIn.logout || ''} ${signIn.label || ''}`,
    controls: () => [
      refreshButton(agent),
      signIn.logout ? button('Sign out', () => signOutAgent(agent, signIn.logout, host), { disabled: !here, title: here ? `Runs ${signIn.logout}` : 'Host is not connected' }) : null,
      button(label, async () => {
        if (await signInDialog(agent, signIn, host)) await runSignIn(agent, cmd, host);
      }, { disabled: !here, title: here ? `Runs ${cmd}` : 'Host is not connected' }),
    ],
  };
}

// ---- An agent's providers: its own list of what it has connected, Refresh, and Add a provider… ----------------------
// One connect flow per agent, through its own login every time, never a second mechanism of Poly's: a provider it takes
// an API key for gets its key in the key window (`editAgentKeys`), given through the agent's own login; a provider it
// connects by an account (`login`, OpenCode 2.x's OAuth, device code or command) runs its own `auth login <provider>` in a
// terminal window over Settings (`terminalDialog`), as "Another provider…" runs its whole own login. What it has
// connected is its own list (OpenCode's and Kilo's `auth list`, Pi's providers), each removable by its own logout, and
// read again when Settings opens, after each change, and at Refresh, for changes made outside Poly.
const KIND_WORDS = { api: 'API key', key: 'API key', oauth: 'Account', wellknown: 'Account', external: 'Account', command: 'Account', env: 'From your shell' };
// OpenCode 2.x says each way a provider is connected ("key, oauth"); 1.x and Kilo one word.
const kindsOf = kind => [...new Set(String(kind || '').split(/,\s*/).filter(Boolean))];
const kindWords = kind => [...new Set(kindsOf(kind).map(one => KIND_WORDS[one] || one[0].toUpperCase() + one.slice(1)))].join(' · ');
const keyKind = kind => !kind || kindsOf(kind).some(one => one === 'api' || one === 'key');
// How a provider the agent offers connects, in the Add a provider list: its key, its account, either, or neither.
const offerWords = item => (item.login ? (item.key === false ? 'Account' : 'API key or account') : item.key === false ? 'No key' : 'API key');
// A provider's one name: the agent's offered list's, where it names that provider (plan and pay-as-you-go variants
// named apart there), else the name the agent's own list gives it.
const providerNameOf = (view, item) => (item.id && (view?.offered || []).find(one => one.id === item.id)?.name) || item.name || item.id;
// A plan and its maker's pay-as-you-go side by side, each told apart in one line (Z.AI Coding Plan / Z.AI pay-as-you-go,
// MiniMax M Plan / MiniMax, Kimi For Coding / Moonshot AI): a plan by its id (`acp-settings.ts` `isPlan`) or its one name;
// its pay-as-you-go the same id less the plan's suffix, Kimi's plans Moonshot's.
const PLAN_ID = /-(?:coding|token|step)-plan$|^kimi-code-plan-|^kimi-coding$|^kimi-for-coding$/;
const PLAN_NAME = /\b(?:coding|token|step|m) plan\b|\bfor coding\b/i;
const payOf = id => (/^kimi-/.test(id) ? 'moonshotai' : id.replace(/-(?:coding|token|step)-plan$/, ''));
function pairLines(items) {
  const ids = new Set(items.map(item => item.id));
  const lines = new Map();
  for (const item of items) {
    if (!PLAN_ID.test(item.id) && !PLAN_NAME.test(item.name)) continue;
    const pay = payOf(item.id);
    if (pay === item.id || !ids.has(pay)) continue;
    lines.set(item.id, 'Monthly coding subscription');
    lines.set(pay, 'Billed per token from your balance');
  }
  return lines;
}
// Where to get a provider's key: the catalogue's key page for the maker (and plan) an agent's provider id is
// (`provider-catalogue.json`; `agents` keyPage where the maker's page for that agent links one); none for a provider the
// catalogue does not document. Pi's own `zai` and `minimax` are the plans (`agent-keys.ts` `NAMES`).
const KEY_MAKER = { openrouter: 'openrouter', 'opencode-go': 'opencode-go', deepseek: 'deepseek', synthetic: 'synthetic',
  'zai-coding-plan': 'zai', zai: 'zai', 'minimax-coding-plan': 'minimax', 'kimi-code-plan-global': 'kimi', 'kimi-for-coding': 'kimi',
  'kimi-coding': 'kimi', moonshotai: 'kimi:platform', 'alibaba-coding-plan': 'alibaba:coding-plan', alibaba: 'alibaba:pay-as-you-go' };
const KEY_MAKER_OF = { 'pi-acp': { minimax: 'minimax' } };
function keyPageOf(agentId, providerId) {
  const [makerId, optionId] = String(KEY_MAKER_OF[agentId]?.[providerId] || KEY_MAKER[providerId] || '').split(':');
  if (!makerId) return null;
  const options = [...makersOf('claude'), ...makersOf('codex')].filter(item => item.id === makerId).flatMap(item => item.options);
  if (optionId) return options.find(option => option.id === optionId)?.keyPage || null;
  return agentMakers(agentId).find(item => item.id === makerId)?.keyPage || options[0]?.keyPage || null;
}
// The providers whose every model the agent lists is free and that it lists as connected by no key (OpenCode Zen):
// "Free · no key" beside its connected ones, from its model list (`free`: no price and no plan).
function freeProviders(agent, view) {
  const byProvider = new Map();
  for (const row of models.get(agent.id)?.list || []) {
    const given = row.provider;
    const id = given && typeof given === 'object' ? given.id : typeof given === 'string' ? given : null;
    if (!id) continue;
    const one = byProvider.get(id) || { id, name: (typeof given === 'object' && given.name) || row.providerName || id, free: true };
    one.free &&= row.free === true;
    byProvider.set(id, one);
  }
  const connected = view?.connected || [];
  return [...byProvider.values()].filter(one => one.free && !connected.some(item => item.id === one.id || item.name === one.name));
}
// Reads an agent's providers and models again through its own lists. After a provider is connected or removed
// (`changed`), the model menus are told (`provider`; the store reads its lists again, `model-picker.js`) and each ask of
// its list reads it again (`refresh=1`) until it changes; at Refresh, the one refresh the model menu and the usage popup
// run (`poly.models.refresh`), for this agent. Its providers list with either.
async function refreshAgent(agent, host = settingsHost, changed = true, { force = false, skipKeys = false, watch = false } = {}) {
  const connection = host || null;
  if (force) keyViewFreshAt.delete(`${host}:${agent.id}`);
  if (changed) {
    rereadAfterConnect(agent.id, connection, watch ? { watch: true } : { immediate: true });
    shell.emit('provider', { agent: agent.id, connection });
  }
  await Promise.all([
    changed ? null : Promise.resolve(poly.models.refresh?.({ agent: agent.id, connection, ...(force ? { force: true } : {}) })).catch(() => {}),
    !skipKeys && KEY_AGENTS.has(agent.id) ? readAgentKeys(agent, host, true) : null,
  ]);
}
/** "Manage models…" from the model menu (`poly.settings.manageModels`): Settings › Agents at the agent's Models row, on
 *  the machine the menu's chat runs on, and its Manage models sheet over it (`sheet`; not where "Sign in…" lands here). */
export async function manageModels(agent, connection = null, sheet = true) {
  const host = connection || '';
  if (host !== settingsHost && (!host || connectedHosts().some(item => item.id === host))) await chooseHost(host);
  open('agents', `menu:${agent}`);
  if (!rowOf(`menu:${agent}`)) open('agents', `agent:${agent}`);
  const info = hostAgentsList().find(item => item.id === agent);
  if (!sheet || host !== settingsHost || !info?.installed) return;
  if (!models.get(agent).list?.length) await Promise.resolve(poly.models.read?.(agent, whereOf(agent))).catch(() => {});
  if (models.get(agent).list?.length || OWN_SWITCH.has(agent)) await editModels(info);
}
/**
 * A failed turn's "Change key…" (`poly.settings.editKey`): Settings › Agents on the chat's machine (`connection`, null for
 * this Mac), and over it the agent's key window on `provider`: OpenCode's, Kilo's and Pi's by their provider id (without
 * one, Add a provider…); Codex's by its provider id or maker; Claude Code's provider dialog on a maker, else as saved.
 */
export async function editKey(agent, provider = '', connection = null) {
  const host = connection || '';
  if (host !== settingsHost) {
    if (pending) throw new Error('Settings is saving; try again in a moment.');
    await chooseHost(host);
  }
  const info = hostAgentsList(host).find(item => item.id === agent);
  if (KEY_AGENTS.has(agent)) {
    if (!info?.installed) throw new Error(`${info?.name || agent} is not installed${onHost(host)}.`);
    open('agents', `providers:${agent}`);
    return provider ? editAgentKeys(info, host, provider) : addProviderDialog(info, host);
  }
  if (agent !== 'claude' && agent !== 'codex') throw new Error(`${info?.name || agent} takes no key from Poly.`);
  open('agents', `provider:${agent}`);
  const maker = makersOf(agent).find(item => item.id === provider || item.options.some(option => option.provider === provider))?.id || '';
  return setUpProvider(agent, maker, connection);
}
function refreshButton(agent) {
  const node = el('button', { type: 'button', class: 'icon-btn', title: `Refresh ${agent.name}’s account, providers and models`, 'aria-label': `Refresh ${agent.name}’s account, providers and models`,
    onclick: () => {
      node.disabled = true;
      node.setAttribute('aria-busy', 'true');
      const host = settingsHost;
      Promise.all([
        refreshAgent(agent, host, false, { force: true }),
        agent.kind === 'native' || agent.id === 'antigravity' ? Promise.resolve(poly.usage.refresh?.(agent.id, host || null)).catch(() => {}) : null,
      ]).catch(error => tell(error.message)).finally(() => { node.disabled = false; node.setAttribute('aria-busy', 'false'); });
    } }, icon('refresh'));
  return node;
}
// The agent's providers: its connected ones listed under the row, each with Change key… (an API key's) and Remove (its own
// logout), and any it runs free with no key; Refresh and Add a provider… beside.
function providersRow(agent) {
  if (!KEY_AGENTS.has(agent.id) || !agent.installed || agent.custom) return null;
  readAgentKeys(agent);
  const view = keyViews.get(`${settingsHost}:${agent.id}`);
  const connected = view?.connected || [];
  const free = view && !view.loading ? freeProviders(agent, view) : [];
  const host = settingsHost;
  const here = Boolean(host || terminalHere());
  // A shared default may name a provider that only another machine has connected. Offer this CLI's own
  // setup on the machine we are viewing, without changing the default or copying the other machine's key.
  const start = poly.state.settings?.start;
  const model = (start?.agent === agent.id && start.model) || poly.state.settings?.agentDefaults?.[agent.id]?.model;
  const provider = model?.includes('/') ? model.split('/')[0] : null;
  const missing = provider && ![...connected, ...free].some(item => item.id === provider)
    && view?.offered?.find(item => item.id === provider && (item.login || item.key !== false));
  return {
    id: `providers:${agent.id}`, title: `Providers${onHost(settingsHost)}`,
    hint: !view || view.loading ? 'Reading…' : view.error || (connected.length || free.length ? '' : 'None connected yet'),
    keywords: `provider providers connected add connect key keys api login sign in oauth refresh openrouter ${agent.name} ${connected.map(item => providerNameOf(view, item)).join(' ')} ${(view?.offered || []).map(item => item.name).join(' ')}`,
    controls: () => [refreshButton(agent), missing ? button(`Set up ${missing.name}…`, () => connectProvider(agent, missing, host).catch(shell.fail)) : null,
      button('Add a provider…', () => addProviderDialog(agent, host))],
    body: connected.length || free.length ? () => el('ul', { class: 'settings-providers', 'aria-label': `${agent.name}’s providers` }, ...connected.map(item => {
      const name = providerNameOf(view, item);
      const line = el('li', null, el('span', { class: 'settings-provider-name' }, name), item.kind ? el('span', { class: 'setting-hint' }, kindWords(item.kind)) : null);
      if (keyKind(item.kind)) line.append(button('Change key…', () => editAgentKeys(agent, settingsHost, item.id || item.name), { class: 'btn btn-small' }));
      line.append(button('Remove', () => removeProvider(agent, item, name), { class: 'btn btn-small', title: here ? `Signs ${agent.name} out of ${name}` : null }));
      return line;
    }), ...free.map(item => el('li', null, el('span', { class: 'settings-provider-name' }, item.name), el('span', { class: 'setting-hint' }, 'Free · no key')))) : undefined,
  };
}
async function removeProvider(agent, item, name, host = settingsHost) {
  if (!await poly.ui.confirm({ title: `Remove ${name} from ${agent.name}${onHost(host)}?`, body: `${agent.name} signs out of ${name} with its own logout. Keys Poly keeps for ${name} stay in Settings › Providers.`, confirm: 'Remove', danger: true })) return;
  let removed = false;
  try {
    const answer = await poly.post(hostAddress('/api/agent-keys', host), { agent: agent.id, action: 'remove', provider: item.id || item.name });
    keyViews.set(`${host}:${agent.id}`, answer);
    keyViewFreshAt.set(`${host}:${agent.id}`, Date.now());
    if (host === settingsHost && Array.isArray(answer?.groups)) providerGroups = answer.groups;
    removed = true;
    draw('agents');
    draw('providers');
  } catch (error) { tell(error.message); }
  if (removed) await refreshAgent(agent, host, true, { skipKeys: true });
}
// A provider set up for an agent, as Add a provider… and Settings › Providers' Set up… do it: an account's through the
// agent's own login in a terminal window (OpenCode 2.x's `auth login [<target>]` names it: `opencode auth login --help`),
// a key's in the key window.
async function connectProvider(agent, item, host = settingsHost) {
  const line = agent.connect?.line;
  if (item.login && line) {
    try {
      await terminalDialog({ title: `${item.name} for ${agent.name}${onHost(host)}`, command: `${line} ${quoted(item.id)}`, host, under: `${agent.name}’s own sign-in. Done reads its providers again.` });
    } catch (error) { tell(error.message); }
    await refreshAgent(agent, host, true, { watch: true });
    return;
  }
  // `editAgentKeys` already reads the agent's keys again and tells the model menus once its key is saved.
  await editAgentKeys(agent, host, item.id);
}
// "Add a provider…": the agent's providers, searchable, those it has connected first with a check, then the rest,
// OpenRouter first, a plan and its pay-as-you-go told apart; "Another provider…" last, its own whole login. A provider id
// it does not list is taken as typed ("Use … as a provider id"), its own login saying where it is not one of its own.
async function addProviderDialog(agent, host = settingsHost) {
  const at = `${host}:${agent.id}`;
  let view = keyViews.get(at);
  if (!view?.offered) { await readAgentKeys(agent, host, true); view = keyViews.get(at) || {}; }
  const offered = view.offered || [];
  const connected = (view.connected || []).map(item => ({ ...offered.find(one => one.id && one.id === item.id), id: item.id || item.name, name: providerNameOf(view, item), kind: item.kind }));
  const free = freeProviders(agent, view);
  const has = new Set(connected.map(item => item.id));
  const more = offered.filter(item => !has.has(item.id)).sort((a, b) => (b.id === 'openrouter') - (a.id === 'openrouter'));
  const lines = pairLines(offered);
  const search = el('input', { class: 'input settings-provider-search', type: 'search', placeholder: `Search ${agent.name}’s providers`, autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Search providers' });
  const body = el('div', { class: 'settings-provider-groups' });
  let chosen = null;
  let finish = null;
  const pick = item => { chosen = item; finish?.(); };
  const nameNode = (item, tick = false) => el('span', { class: 'settings-provider-label' },
    el('span', { class: 'settings-provider-title' }, tick ? el('span', { class: 'settings-provider-tick' }, icon('check')) : null, item.name),
    lines.has(item.id) ? el('span', { class: 'settings-provider-line' }, lines.get(item.id)) : null);
  const choice = (item, hint, tick = false) => el('li', null, el('button', { type: 'button', onclick: () => pick(item) }, nameNode(item, tick), el('span', { class: 'setting-hint' }, hint)));
  const paint = () => {
    const words = search.value.trim().toLowerCase();
    const found = item => !words || item.name.toLowerCase().includes(words) || String(item.id).toLowerCase().includes(words);
    const mine = [...connected.filter(found).map(item => choice(item, kindWords(item.kind) || 'Connected', true)),
      ...free.filter(found).map(item => el('li', { class: 'settings-provider-static' }, nameNode(item, true), el('span', { class: 'setting-hint' }, 'Free')))];
    const typed = search.value.trim();
    const asId = typed && /^[A-Za-z0-9._-]+$/.test(typed) && ![...connected, ...offered].some(item => item.id === typed) ? typed : '';
    const rest = [...more.filter(found).map(item => choice(item, offerWords(item))),
      ...(asId ? [el('li', null, el('button', { type: 'button', onclick: () => pick({ id: asId, name: asId }) }, el('span', null, `Use “${asId}” as a provider id`), el('span', { class: 'setting-hint' }, 'API key')))] : []),
      ...(agent.connect?.line ? [el('li', null, el('button', { type: 'button', onclick: () => pick({ id: '', name: '' }) },
        el('span', null, 'Another provider…'), el('span', { class: 'setting-hint' }, `${agent.name}’s own list: an account or a key`)))] : [])];
    body.replaceChildren(
      ...(mine.length ? [el('div', { class: 'settings-provider-sub' }, 'Connected'), el('ul', { class: 'settings-provider-list', role: 'list' }, ...mine)] : []),
      ...(rest.length ? [mine.length ? el('div', { class: 'settings-provider-sub' }, 'More providers') : null, el('ul', { class: 'settings-provider-list', role: 'list' }, ...rest)].filter(Boolean) : []));
  };
  search.addEventListener('input', paint);
  search.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); body.querySelector('button')?.click(); } });
  paint();
  // A row is the choice, as a command palette's is: Cancel alone below (`.settings-provider-dialog`).
  await shell.dialog({ title: `Add a provider to ${agent.name}${onHost(host)}`, submit: 'Choose', className: 'settings-dialog dialog-wide settings-provider-dialog',
    body: [search, body, view.error ? el('p', { class: 'setting-error' }, view.error) : null].filter(Boolean),
    onOpen: node => { finish = () => node.querySelector('form')?.requestSubmit(); requestAnimationFrame(() => search.focus()); } });
  if (!chosen) return;
  if (chosen.id) {
    // A connected provider's key changed in the key window; one connected by an account signs in again by its own login.
    const login = has.has(chosen.id) ? !keyKind(chosen.kind) : chosen.login;
    await connectProvider(agent, { ...chosen, login }, host);
    return;
  }
  const line = agent.connect?.line;
  await runSignIn(agent, line, host, `Add a provider to ${agent.name}`);
}

// ---- Provider keys of the agents that carry providers of their own: OpenCode, Kilo, Pi ---------------------------------
// One provider's key, typed in a window, as T3 Code's and Codex's provider settings take a pasted key: "<Provider> for
// <Agent>", the masked key (or the provider's kept keys), its key page, Save; given through the agent's own login
// (`src/final-machines/agent-keys.ts`), so it lands in the agent's own store, and kept in Poly's list of that provider's
// keys, where a refused or spent key gives way to the next. Which providers it holds a key for comes
// from its own list, read again after each act; each is removed from its Providers row.
const KEY_AGENTS = new Set(['opencode', 'kilo', 'pi-acp']);
const keyViews = new Map();
const keyReads = new Map();
const keyViewFreshAt = new Map();
const keyGroupOf = provider => (provider === 'openrouter' ? 'openrouter https://openrouter.ai/keys' : `provider:${provider}`);
function readAgentKeys(agent, host = settingsHost, again = false) {
  const at = `${host}:${agent.id}`;
  if (!again && keyViews.has(at)) return Promise.resolve();
  if (keyReads.has(at)) return keyReads.get(at);
  if (!keyViews.has(at)) keyViews.set(at, { loading: true });
  const done = view => { keyViews.set(at, view); if (host === settingsHost) { draw('agents'); draw('providers'); } };
  const read = poly.get(hostAddress(`/api/agent-keys/${enc(agent.id)}`, host))
    .then(done, error => done({ error: error.message }))
    .finally(() => { if (keyReads.get(at) === read) keyReads.delete(at); });
  keyReads.set(at, read);
  return read;
}
async function editAgentKeys(agent, host = settingsHost, provider = 'openrouter') {
  const at = `${host}:${agent.id}`;
  let view = keyViews.get(at);
  if (!view?.offered) {
    view = await poly.get(hostAddress(`/api/agent-keys/${enc(agent.id)}`, host)).catch(error => ({ error: error.message }));
    keyViews.set(at, view);
  }
  const id = String(provider || '').trim();
  const listed = providerNameOf(view, { id, name: (view.connected || []).find(item => item.id === id || item.name === id)?.name });
  // A provider its own list names alone (OpenCode 1.x's and Kilo's by name) is that name.
  const known = listed && (listed !== id || (view.connected || []).some(item => !item.id && item.name === id));
  const name = known ? listed : `“${id}”`;
  const key = el('input', { class: 'input', id: `agent-key-${agent.id}`, type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: known ? `Paste your ${name} API key` : 'Paste your API key' });
  const page = keyPageOf(agent.id, id);
  const under = el('p', { class: 'setting-hint' }, ...(page ? [el('a', { class: 'settings-link', href: page }, 'Get a key ↗'), ' · '] : []), `Saved with ${agent.name}’s own login.`);
  // The provider's kept keys, with their order, Use now and Remove (`keysField`), where Poly keeps any; else the key field.
  const field = keysField(agent.id, { connection: host || null, input: key, under, keys: { rows: view.groups || [], error: null } });
  field.show(keyGroupOf(id));
  let savedNewKey = false;
  let updatedGroups = false;
  const ok = await shell.dialog({
    title: `${name} for ${agent.name}${onHost(host)}`, submit: 'Save', className: 'settings-dialog',
    body: [field.node, view.error ? el('p', { class: 'setting-error' }, view.error) : null].filter(Boolean),
    onSubmit: async () => {
      if (!key.value.trim()) return true;
      const answer = await poly.post(hostAddress('/api/agent-keys', host), { agent: agent.id, action: 'add', provider: id, key: key.value });
      keyViews.set(at, answer);
      keyViewFreshAt.set(at, Date.now());
      if (host === settingsHost && Array.isArray(answer?.groups)) {
        providerGroups = answer.groups;
        updatedGroups = true;
      }
      savedNewKey = true;
      draw('agents');
      draw('providers');
      return true;
    },
  });
  // Keep Settings › Providers' key groups fresh (reusing `answer.groups` when returned, else re-reading).
  if (!savedNewKey || !updatedGroups) readProviderGroups(host);
  if (ok) { rereadAfterConnect(agent.id, host || null, { immediate: true }); shell.emit('provider', { agent: agent.id, connection: host || null }); }
}

// ---- Settings › Providers --------------------------------------------------------------------------------------------
// Provider-first, as OpenCode's and cc-switch's settings put providers first: each provider once, by its one name, with
// every agent that can use it, ✓ where it is set up and Set up… where it could be (that agent's own setup at that
// provider), and Change key… where a key holds it; then Add a provider…. A provider's agents: OpenCode's, Kilo's and Pi's
// own lists (connected, offered), Claude Code's and Codex's makers of the catalogue (saved by name, documented); Poly's
// kept keys of a provider no agent uses now keep it listed. Each agent's own Providers row stays where it is.
let providerGroups = null;
// Providers chosen by Add a provider… here, listed with each agent's Set up… until Settings closes.
const pickedProviders = new Map();
function readProviderGroups(host = settingsHost) {
  readKeys(host || null).then(
    rows => { if (host === settingsHost) { providerGroups = rows; draw('providers'); } },
    error => { if (host === settingsHost) { providerGroups = { error: error.message }; draw('providers'); } },
  );
}
const sameName = name => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// A catalogue maker of Claude Code's or Codex's by a provider's one name: its own name, or one of its plans' names.
const makerNamed = (cli, name) => makersOf(cli).find(maker => sameName(maker.name) === sameName(name)
  || maker.options.some(option => sameName(planName(maker.name, option.label)) === sameName(name))) || null;
// Every provider any agent on the machine could use, by one name: each its agents and how each sets it up.
function providerChoices() {
  const all = hostAgentsList();
  const has = id => all.find(agent => agent.id === id && agent.installed) || null;
  const host = settingsHost;
  const choices = new Map();
  const add = (name, agentId, setUp, id = null) => {
    const key = sameName(name);
    const one = choices.get(key) || { key, name, id, takers: new Map() };
    one.id ||= id;
    if (!one.takers.has(agentId)) one.takers.set(agentId, setUp);
    choices.set(key, one);
  };
  for (const agent of [...KEY_AGENTS].map(has).filter(Boolean)) {
    for (const item of keyViews.get(`${settingsHost}:${agent.id}`)?.offered || []) add(item.name, agent.id, () => connectProvider(agent, item, host), item.id);
  }
  if (has('claude')) for (const maker of makersOf('claude')) add(maker.name, 'claude', () => editClaudeProvider(maker.id, host));
  if (has('codex')) for (const maker of makersOf('codex')) add(maker.name, 'codex', () => editCodexProvider(null, maker.id, host));
  return choices;
}
function providersPage() {
  const all = hostAgentsList();
  const has = id => all.find(agent => agent.id === id && agent.installed) || null;
  const keyAgents = [...KEY_AGENTS].map(has).filter(Boolean);
  const cliName = id => ({ claude: 'Claude Code' })[id] || all.find(agent => agent.id === id)?.name || id;
  const choices = providerChoices();
  const entries = new Map();
  // `on`: the agents set up on it, each with its Change key… where a key holds it (null where none does).
  const entry = (name, extra = {}) => {
    const key = sameName(name);
    const one = entries.get(key) || { key, name, on: new Map(), free: false, change: null };
    entries.set(key, Object.assign(one, extra));
    return one;
  };
  for (const agent of keyAgents) {
    const view = keyViews.get(`${settingsHost}:${agent.id}`);
    for (const item of view?.connected || []) entry(providerNameOf(view, item)).on.set(agent.id, keyKind(item.kind) && (item.id || item.name) ? () => editAgentKeys(agent, settingsHost, item.id || item.name) : null);
    for (const item of view && !view.loading ? freeProviders(agent, view) : []) { const one = entry(item.name); if (!one.on.size) one.free = true; one.on.set(agent.id, null); }
  }
  const claude = has('claude') && claudeProvider && !claudeProvider.error ? claudeProvider.named : null;
  if (claude) entry(namedWords('claude', claude)).on.set('claude', () => editClaudeProvider(claude.maker));
  for (const item of has('codex') && codexConfig && !codexConfig.error ? (codexConfig.providers || []).filter(byName) : []) entry(codexProviderName(item)).on.set('codex', () => editCodexProvider(item));
  // Poly's kept keys of a provider: Change key… opens the dialog that lists them.
  for (const group of Array.isArray(providerGroups) ? providerGroups : []) {
    if (!group.keys.length) continue;
    const maker = group.maker ? [...makersOf('claude'), ...makersOf('codex')].find(item => item.id === group.maker) : null;
    const gateway = group.id.startsWith('claude-gateway ') ? group.id.slice('claude-gateway '.length) : '';
    const title = (maker && groupName(maker.id, group.id)) || (group.provider ? keyAgents.flatMap(agent => keyViews.get(`${settingsHost}:${agent.id}`)?.offered || []).find(item => item.id === group.provider)?.name || group.provider
      : gateway ? `Claude Code gateway ${gateway}` : group.id);
    const holder = group.provider ? keyAgents.find(agent => (keyViews.get(`${settingsHost}:${agent.id}`)?.offered || []).some(item => item.id === group.provider)) : null;
    const change = gateway && has('claude') ? () => editClaudeProvider()
      : holder ? () => editAgentKeys(holder, settingsHost, group.provider)
      : maker && has('codex') && makersOf('codex').some(item => item.id === maker.id) ? () => editCodexProvider(null, maker.id)
      : maker && has('claude') ? () => editClaudeProvider(maker.id) : null;
    const one = entry(title);
    one.change ||= change;
  }
  for (const name of pickedProviders.keys()) entry(name);
  const rows = [...entries.values()].sort((a, b) => a.free - b.free).map(one => {
    const could = choices.get(one.key);
    const agentsOf = [...one.on.keys()].map(id => ({ id, on: true }))
      .concat([...(could?.takers.keys() || [])].filter(id => !one.on.has(id)).map(id => ({ id, on: false, run: could.takers.get(id) })));
    const change = [...one.on.values()].find(Boolean) || one.change;
    return {
      id: `provider-entry:${one.name}`, title: one.name,
      keywords: `provider key keys api set up ${one.name} ${agentsOf.map(item => cliName(item.id)).join(' ')}`,
      hint: () => el('span', { class: 'settings-provider-agents' },
        ...agentsOf.map(item => el('span', { class: 'settings-provider-agent' }, agentMark(item.id), cliName(item.id),
          item.on ? el('span', { class: 'settings-provider-on', title: `Set up in ${cliName(item.id)}`, 'aria-label': `Set up in ${cliName(item.id)}` }, icon('check'))
            : el('button', { type: 'button', class: 'settings-link', onclick: () => Promise.resolve(item.run()).catch(error => tell(error.message)) }, 'Set up…'))),
        one.free ? el('span', null, 'Free · no key') : null),
      controls: () => (change ? button('Change key…', () => Promise.resolve(change()).catch(error => tell(error.message))) : null),
    };
  });
  const add = {
    id: 'providers-add', title: 'Add a provider', hint: hasRemoteMachines() ? `Credentials on ${hostNameOf(settingsHost)}` : '',
    keywords: `provider providers add key api keys openrouter gateway ${makerWords('claude')} ${makerWords('codex')} ${keyAgents.map(agent => agent.name).join(' ')}`,
    controls: () => button('Add a provider…', () => addAnyProvider().catch(error => tell(error.message))),
  };
  const note = providerGroups?.error ? el('p', { class: 'setting-error' }, providerGroups.error) : null;
  return [...(rows.length || note ? [{ rows, note }] : []), { rows: [add] }];
}
// Settings › Providers' Add a provider…: every provider an agent here takes, searchable, those set up somewhere first,
// then OpenRouter, then the rest by name, each with the agents that take it. One agent takes it: its setup at that
// provider; more: the provider's row here, each agent's Set up… beside it.
async function addAnyProvider() {
  const host = settingsHost;
  const keyAgents = [...KEY_AGENTS].map(id => hostAgentsList().find(agent => agent.id === id && agent.installed)).filter(Boolean);
  await Promise.all([readCatalogue(settingsHost || null).catch(() => {}), ...keyAgents.map(agent => (keyViews.get(`${settingsHost}:${agent.id}`)?.offered ? null : readAgentKeys(agent, settingsHost, true)))]);
  if (host !== settingsHost || !page) return;
  const names = new Map(hostAgentsList().map(agent => [agent.id, agent.id === 'claude' ? 'Claude Code' : agent.name]));
  const choices = [...providerChoices().values()];
  const set = new Set(sections.get('providers') ? [...sections.get('providers').querySelectorAll('.setting[data-row^="provider-entry:"]')].map(node => sameName(node.dataset.row.slice('provider-entry:'.length))) : []);
  const mine = choices.filter(one => set.has(one.key));
  const rest = choices.filter(one => !set.has(one.key)).sort((a, b) => (b.key === 'openrouter') - (a.key === 'openrouter') || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const lines = pairLines(choices.map(one => ({ id: one.id || one.key, name: one.name })));
  const search = el('input', { class: 'input settings-provider-search', type: 'search', placeholder: 'Search providers', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Search providers' });
  const body = el('div', { class: 'settings-provider-groups' });
  let chosen = null;
  let finish = null;
  const choice = (one, tick) => el('li', null, el('button', { type: 'button', onclick: () => { chosen = one; finish?.(); } },
    el('span', { class: 'settings-provider-label' }, el('span', { class: 'settings-provider-title' }, tick ? el('span', { class: 'settings-provider-tick' }, icon('check')) : null, one.name),
      lines.has(one.id || one.key) ? el('span', { class: 'settings-provider-line' }, lines.get(one.id || one.key)) : null),
    el('span', { class: 'setting-hint' }, [...one.takers.keys()].map(id => names.get(id) || id).join(', '))));
  const paint = () => {
    const words = search.value.trim().toLowerCase();
    const found = one => !words || one.name.toLowerCase().includes(words) || String(one.id || '').toLowerCase().includes(words);
    const a = mine.filter(found).map(one => choice(one, true));
    const b = rest.filter(found).map(one => choice(one, false));
    body.replaceChildren(...(a.length ? [el('div', { class: 'settings-provider-sub' }, 'Connected'), el('ul', { class: 'settings-provider-list', role: 'list' }, ...a)] : []),
      ...(b.length ? [a.length ? el('div', { class: 'settings-provider-sub' }, 'More providers') : null, el('ul', { class: 'settings-provider-list', role: 'list' }, ...b)].filter(Boolean) : []),
      ...(!a.length && !b.length ? [el('p', { class: 'setting-hint' }, 'No provider matches')] : []));
  };
  search.addEventListener('input', paint);
  search.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); body.querySelector('button')?.click(); } });
  paint();
  await shell.dialog({ title: `Add a provider${onHost(settingsHost)}`, submit: 'Choose', className: 'settings-dialog dialog-wide settings-provider-dialog',
    body: [search, body], onOpen: node => { finish = () => node.querySelector('form')?.requestSubmit(); requestAnimationFrame(() => search.focus()); } });
  if (!chosen) return;
  if (host !== settingsHost) { tell(`Machine changed. Reopen Add a provider${onHost(host)}.`); return; }
  if (chosen.takers.size === 1) { await [...chosen.takers.values()][0](); return; }
  pickedProviders.set(chosen.name, true);
  draw('providers');
  focusIn(show('providers', `provider-entry:${chosen.name}`));
}

// "Executable path for {agent}": custom binary override checked before `POLY_<AGENT>_BIN` and PATH lookup.
function changeProgram(agent) {
  const host = settingsHost;
  const scope = settingsScope;
  const programs = (host ? remoteSettingsOf(host) : poly.state.settings)?.programs || {};
  const input = el('input', { class: 'input', value: programs[agent.id] || '', placeholder: agent.found || 'Full path to its program', autocomplete: 'off', 'aria-label': `Executable path for ${agent.name}` });
  input.spellcheck = false;
  const withoutOf = map => Object.fromEntries(Object.entries(map || {}).filter(([id]) => id !== agent.id));
  const done = () => (host ? (host === settingsHost ? readHostSettings(host) : Promise.resolve()) : shell.readAgents()).then(() => draw('agents')).catch(shell.fail);
  const remotes = connectedHosts();
  const applyAllBox = remotes.length ? el('input', { type: 'checkbox', checked: isAllMachinesScope() }) : null;
  const applyAllLabel = applyAllBox ? el('label', { class: 'settings-apply-all-check' }, applyAllBox,
    `Apply to all connected machines (This Mac + ${remotes.length} remote${remotes.length === 1 ? '' : 's'})`) : null;
  // "Use the one found" clears the custom binary override and closes the dialog via `finish`.
  let finish = null;
  const found = button('Use the one found', async () => {
    try {
      if (applyAllBox?.checked) {
        await applyPatchToAllMachines((_hostId, current) => ({ programs: withoutOf(current?.programs) }), `${agent.name} executable path`);
      } else {
        await saveSettings({ programs: withoutOf(programs) }, host, scope);
        done();
      }
      finish?.(true);
    } catch (error) {
      // The engine's refusal, where the dialog shows its own (`shell.dialog`'s error line).
      const line = input.closest('form')?.querySelector('.dialog-error');
      if (line) { line.textContent = error.message; line.hidden = false; }
    }
  });
  // An ACP agent's arguments, its recipe's (`src/providers.ts` `HARNESSES`), which Poly fills: the program is all asked.
  const recipe = agent.kind === 'acp' && !agent.custom && agent.args?.length
    ? el('p', { class: 'setting-hint' }, 'Poly starts it with ', el('code', null, agent.args.join(' '))) : null;
  return shell.dialog({
    title: `Executable path for ${agent.name}${onHost(host)}`, body: [input, recipe, applyAllLabel].filter(Boolean), submit: 'Save', className: 'settings-dialog', extra: programs[agent.id] ? found : null,
    onOpen: (node, close) => { finish = close; },
    onSubmit: async () => {
      const path = input.value.trim();
      if (applyAllBox?.checked) {
        await applyPatchToAllMachines((_hostId, current) => ({ programs: path ? { ...withoutOf(current?.programs), [agent.id]: path } : withoutOf(current?.programs) }), `${agent.name} executable path`);
        return true;
      }
      await saveSettings({ programs: path ? { ...withoutOf(programs), [agent.id]: path } : withoutOf(programs) }, host, scope);
      done();
      return true;
    },
  });
}

let managedWorktrees = null;
let readingWorktrees = false;
let cleaningWorktrees = false;
const safeReviewWorktrees = () => (managedWorktrees || []).flatMap(group => (group.rows || [])
  .filter(row => row.safeToDelete === true)
  .map(row => ({ machine: group.machine, row })));
async function readReviewWorktrees() {
  if (readingWorktrees) return;
  readingWorktrees = true; draw('git');
  const machines = [{ id: null, name: 'This Mac' }, ...connections().filter(item => item.state === 'connected')];
  managedWorktrees = await Promise.all(machines.map(async machine => {
    try { return { machine, rows: await poly.get(`/api/review/worktrees${machine.id ? `?connection=${enc(machine.id)}` : ''}`) }; }
    catch (error) { return { machine, error: error.message }; }
  }));
  readingWorktrees = false; draw('git');
}
async function cleanUpMergedWorktrees() {
  if (cleaningWorktrees || readingWorktrees) return;
  const targets = safeReviewWorktrees();
  if (!targets.length) return;
  if (poly.store.get('ask-delete-worktrees', true) !== false) {
    const again = el('input', { type: 'checkbox' });
    const count = targets.length;
    const noun = count === 1 ? 'merged worktree' : 'merged worktrees';
    const ok = await shell.dialog({
      title: `Clean up ${count} ${noun}?`,
      submit: `Clean up ${count} merged`,
      danger: true,
      focusCancel: true,
      body: el('div', null,
        el('p', null, `This moves ${count} clean, merged ${noun} to the Trash and archives chats using ${count === 1 ? 'it' : 'them'}. A recovery snapshot is saved for each first.`),
        el('label', null, again, ' Don’t ask again')),
    });
    if (!ok) return;
    if (again.checked) prefer('ask-delete-worktrees', false);
  }
  cleaningWorktrees = true; draw('git');
  const errors = [];
  try {
    for (const { machine, row } of targets) {
      const suffix = machine.id ? `?connection=${enc(machine.id)}` : '';
      try { await poly.post(`/api/review/worktrees/delete${suffix}`, { id: row.id, safeOnly: true }); }
      catch (error) { errors.push(`${row.name || row.branch || row.id}: ${error.message}`); }
    }
  } finally {
    cleaningWorktrees = false;
  }
  await readReviewWorktrees();
  if (errors.length) tell(errors.length === 1 ? errors[0] : `Couldn’t delete ${errors.length} worktrees: ${errors.join('; ')}`);
}
// Worktree deletion settings: "Ask before deleting" governs manual user deletions (from Managed worktrees or the
// sidebar), while automatic cleanup silently trims older worktrees beyond the retention limit.
const askRow = () => ({
  id: 'ask-delete-worktrees', title: 'Ask before deleting worktrees', tip: 'When you delete one yourself', keywords: 'worktrees delete confirmation ask',
  controls: () => toggle(poly.store.get('ask-delete-worktrees', true) !== false, 'Ask before deleting worktrees', value => prefer('ask-delete-worktrees', value)),
});
function managedWorktreeRows() {
  return [{
    id: 'managed-worktrees', title: 'Managed worktrees', keywords: 'worktree repository linked chats refresh delete new chat merged cleanup conflicts uncommitted',
    // Refresh is an icon, as Configuration's and MCP servers' are; Clean up appears beside it when safe merged worktrees exist.
    controls: () => {
      const safe = safeReviewWorktrees();
      const refresh = el('button', { type: 'button', class: 'icon-btn', title: 'Refresh', 'aria-label': 'Read the worktrees again',
        'aria-busy': String(readingWorktrees), disabled: readingWorktrees || cleaningWorktrees, onclick: readReviewWorktrees }, icon('refresh'));
      if (!safe.length) return refresh;
      const clean = button(cleaningWorktrees ? 'Cleaning up…' : `Clean up ${safe.length} merged`, cleanUpMergedWorktrees, {
        disabled: readingWorktrees || cleaningWorktrees,
        title: 'Move clean, merged worktrees to the Trash (recovery snapshots saved first)',
      });
      return [clean, refresh];
    },
    body: () => {
      const body = el('div');
      if (!managedWorktrees) { body.append(el('p', null, readingWorktrees ? 'Fetching worktree details…' : 'Refresh to list managed worktrees.')); return body; }
      for (const group of managedWorktrees) {
        // Show machine headings when managing worktrees across multiple hosts.
        if (managedWorktrees.length > 1) body.append(el('h3', null, connectionLabel(group.machine.id, group.machine.name)));
        if (group.error) { body.append(el('p', { role: 'alert' }, group.error)); continue; }
        if (!group.rows.length) { body.append(el('p', null, 'No worktrees yet')); continue; }
        const repositories = [...new Set(group.rows.map(row => row.repository))];
        for (const repository of repositories) {
          // Repository heading using its project name (or folder name), with full path on hover.
          const rows = group.rows.filter(row => row.repository === repository);
          const named = poly.state.projects.find(project => rows.some(row => row.project === project.id))?.name || repository.split('/').filter(Boolean).pop() || repository;
          body.append(el('h4', { title: repository }, named));
          for (const row of rows) {
            const suffix = group.machine.id ? `?connection=${enc(group.machine.id)}` : '';
            // Managed worktree row: primary chat title (click opens, extras under "N more chats"), branch,
            // left-truncated path (full path on hover), status/conflict pills, plus New chat and Delete controls.
            const title = chat => `${chat.title || 'New chat'}${chat.pinned ? ' · Pinned' : ''}${chat.archived ? ' · Archived' : ''}`;
            const open = chat => () => { close(); poly.openChat(chat.id, { reveal: true }); };
            const [first, ...others] = row.chats;
            const where = cutPath(row.path);
            const badges = [];
            if (row.merged) {
              badges.push(el('span', { class: 'badge worktree-badge-merged', title: row.safeToDelete
                ? 'Merged into the repository’s base branch; safe to clean up' : 'Merged into the repository’s base branch' }, 'Merged'));
            }
            if (row.uncommitted > 0) {
              badges.push(el('span', { class: 'badge worktree-badge-dirty', title: `${row.uncommitted} uncommitted or untracked ${row.uncommitted === 1 ? 'file' : 'files'}` },
                `${row.uncommitted} uncommitted`));
            }
            if (row.conflicts?.length) {
              const firstConflict = row.conflicts[0];
              const extra = row.conflicts.length > 1 ? ` +${row.conflicts.length - 1}` : '';
              const conflictTip = row.conflicts.map(item => `${item.withName}: ${item.files.join(', ')}`).join('\n');
              badges.push(el('span', { class: 'badge worktree-badge-conflict', title: conflictTip }, `Conflicts with ${firstConflict.withName}${extra}`));
            }
            const name = el('span', { class: 'setting-name' }, first ? el('button', { type: 'button', class: 'settings-link', title: 'Open chat', onclick: open(first) }, title(first))
              : row.path.split('/').filter(Boolean).pop(),
              others.length ? el('button', { type: 'button', class: 'settings-link settings-more-chats', 'aria-haspopup': 'menu',
                onclick: event => poly.ui.menu(event.currentTarget, others.map(chat => ({ label: title(chat), run: open(chat) }))) }, `${others.length} more chat${others.length === 1 ? '' : 's'}`) : null);
            const controls = el('div', { class: 'setting-control' });
            const metaLine = el('span', { class: 'setting-hint settings-worktree-line' },
              el('span', { class: 'settings-worktree-where' }, el('span', { class: 'settings-runs-on' }, `${row.branch || 'Detached HEAD'} · `), where),
              badges.length ? el('span', { class: 'settings-worktree-badges' }, ...badges) : null);
            const node = el('div', { class: 'setting' }, el('div', { class: 'setting-text' }, name, metaLine), controls);
            if (row.error) { node.querySelector('.setting-text').append(el('p', { role: 'alert' }, row.error)); body.append(node); continue; }
            controls.append(el('button', { type: 'button', class: 'icon-btn', title: 'New chat in this worktree', 'aria-label': 'New chat in this worktree', onclick: async () => {
              try { const chat = await poly.post(`/api/review/worktrees/chat${suffix}`, { id: row.id }); close(); await poly.openChat(chat.id, { reveal: true }); }
              catch (error) { tell(error.message); }
            } }, icon('plus')));
            controls.append(button('Delete', async () => {
              if (poly.store.get('ask-delete-worktrees', true) !== false) {
                const again = el('input', { type: 'checkbox' });
                const ok = await shell.dialog({ title: 'Delete this worktree?', submit: 'Delete worktree', danger: true, focusCancel: true,
                  body: el('div', null, el('p', null, 'This moves the worktree’s folder to the Trash and archives chats using it; their open terminals close. A recovery snapshot of its changes is saved first.'), el('label', null, again, ' Don’t ask again')) });
                if (!ok) return;
                if (again.checked) prefer('ask-delete-worktrees', false);
              }
              try { await poly.post(`/api/review/worktrees/delete${suffix}`, { id: row.id }); await readReviewWorktrees(); }
              catch (error) { tell(error.message); }
            }, { disabled: cleaningWorktrees || row.chats.some(chat => chat.pinned), title: row.chats.some(chat => chat.pinned) ? 'Unpin its chats to delete this worktree' : 'Delete worktree' }));
            body.append(node);
          }
        }
      }
      return body;
    },
  }];
}
function diffMarkerPreference() {
  return {
    id: 'diff-markers', title: 'Diff markers', keywords: 'diff markers color symbols plus minus',
    controls: () => select([['color', 'Color'], ['symbols', '+/−']], poly.store.get('diff-markers', 'color'), value => prefer('diff-markers', value), 'Diff markers'),
  };
}
function reviewPreferences() {
  return [{
    id: 'review-disabled', title: 'Turn off Git diffs', tip: 'Changes reads no Git in the background',
    keywords: 'git review diff disable background',
    controls: () => toggle(poly.store.get('review-disabled', false), 'Turn off Git diffs', value => prefer('review-disabled', value)),
  }, {
    id: 'force-push', title: 'Always force push', sharedKey: 'forcePush', tip: 'With --force-with-lease', keywords: 'git push force lease',
    controls: () => toggle(selectedSettings()?.forcePush === true, 'Always force push', value => saveEngine(rowOf('force-push'), { forcePush: value })),
  }];
}
// An ACP agent's starting mode (OpenCode's and Kilo's agents), its settings list's, as "Starts in" in its own section,
// kept with its other defaults by the selector's id, as a chat's pick (`options`): "Default (<the one it starts with>)",
// then each mode it offers. A mode that runs without asking (`AgentInfo.fullModes`) is confirmed first, as Claude Code's
// and Codex's Full access is (`startRow`).
function modeRow(agent, listed, saved) {
  const selector = (listed?.selectors || []).find(item => item.category === 'mode');
  if (!selector?.options.length) return null;
  const id = `default-mode:${agent.id}`;
  const word = value => optionName(selector.options.find(option => option.value === value)?.name || value, selector.name);
  const what = String(selector.name || 'mode').trim().toLowerCase();
  return {
    id, title: 'Starts in', sharedKey: 'agentDefaults', hint: `${agent.name}’s own ${what} for a new chat`, keywords: `new chat start starts in default mode permissions agent build plan ${agent.name} mode`,
    controls: () => {
      const picked = saved?.options?.[selector.id] || '';
      const choices = [['', selector.current ? `Default (${word(selector.current)})` : 'Default'], ...selector.options.map(option => [option.value, word(option.value)])];
      if (picked && !choices.some(([value]) => value === picked)) choices.push([picked, `${word(picked)} (unavailable)`]);
      return menuSelect(choices, picked, async (value, node) => {
        if (value && agent.fullModes?.includes(value)) {
          // Cancel is focused and leaves the setting unchanged.
          const ok = await shell.dialog({ title: `Start ${agent.name} chats with ${word(value)}?`, submit: 'Confirm', focusCancel: true,
            body: el('p', { class: 'dialog-body' }, 'When selected, the agent can access the internet and read and edit files without asking for approval — including potentially destructive commands.') });
          if (!ok) { node.value = picked; return false; }
        }
        const all = selectedSettings()?.agentDefaults || {};
        const own = all[agent.id] || {};
        const options = { ...own.options };
        if (value) options[selector.id] = value; else delete options[selector.id];
        return saveEngine(rowOf(id), { agentDefaults: { ...all, [agent.id]: {
          model: own.model ?? null, effort: own.effort ?? null, ...(Object.keys(options).length ? { options } : {}) } } });
      }, `${agent.name} mode`);
    },
  };
}
// ---- Manage models -----------------------------------------------------------------------------------------------------
// "<Agent> models", as Cursor's Settings › Models: search, All / On / Off, a switch per model and per provider (and per
// maker of a gateway's, OpenRouter's), grouped and named as the model menu groups and names them (`modelMaker`,
// `byMaker`). OpenCode's (2.x) switch is the model on or off in OpenCode itself (its `"disabled": true`,
// `POST /api/agent-models`), the models it has turned off named as the engine read them while listed (`names`; its list
// names them no more), else by their ids, every change sent in one request; a model only Poly hid is shown again in Poly.
// Any other agent's, and OpenCode 1.x's, hide a model in Poly's menu alone (`hiddenModels`).
const OWN_SWITCH = new Set(['opencode']);
// OpenCode's models turned off in its own configuration (`{ disabled, file }`, or `{ error }`), per machine; read as
// Settings › Agents shows and with the sheet, kept from each save's answer.
const ownOff = new Map();
function readOwnOff(agent, host = settingsHost) {
  if (!OWN_SWITCH.has(agent.id) || !agent.installed) return Promise.resolve(null);
  return poly.get(hostAddress(`/api/agent-models/${enc(agent.id)}`, host)).then(view => view, error => ({ error: error.message }))
    .then(view => { ownOff.set(`${host}:${agent.id}`, view); if (host === settingsHost) draw('agents'); return view; });
}
// Every change in one request (`{ agent, changes: [{ model, on }] }`); an engine that does not take the batch form (its
// answer does not hold the changes) is sent them one at a time. Its answer is what OpenCode now turns off.
async function saveOwnModels(agent, changes, host) {
  const address = hostAddress('/api/agent-models', host);
  const holds = (view, change) => Array.isArray(view?.disabled) && view.disabled.includes(change.model) !== change.on;
  let answer = await poly.post(address, { agent: agent.id, changes }).catch(() => null);
  for (const change of changes.filter(one => !holds(answer, one))) {
    answer = await poly.post(address, { agent: agent.id, action: change.on ? 'on' : 'off', model: change.model });
  }
  ownOff.set(`${host}:${agent.id}`, answer);
}
async function editModels(agent) {
  const host = settingsHost;
  const scope = settingsScope;
  const list = models.get(agent.id)?.list || [];
  const unticked = new Set(poly.state.settings?.hiddenModels?.[agent.id] || []);
  const own = OWN_SWITCH.has(agent.id) ? await readOwnOff(agent, host) : null;
  const switched = own && !own.error ? own : null;
  const listed = new Set(list.map(idOf));
  // Each model's provider: its list's (`provider`, `providerName`), or, for an OpenCode model turned off (`!row`), its `<provider>/<model>`, else the agent.
  const providerNames = new Map();
  const providerOf = (row, id) => {
    const given = row?.provider;
    const pid = given && typeof given === 'object' ? given.id : typeof given === 'string' ? given : null;
    const pname = (given && typeof given === 'object' ? given.name : null) || row?.providerName || null;
    if (pid || pname) { if (pid && pname) providerNames.set(pid, pname); return pid || pname; }
    const cut = !row ? id.indexOf('/') : -1;
    return ownSettings(agent) && cut > 0 ? id.slice(0, cut) : '';
  };
  // A model OpenCode turned off: by the name and provider the engine read for it while it was listed (`names`), else its id.
  const offNames = (switched && typeof switched.names === 'object' && switched.names) || {};
  const items = [...list.map(row => ({ id: idOf(row), row, on: !unticked.has(idOf(row)), wasOn: true })),
    ...(switched ? switched.disabled.filter(id => !listed.has(id)).map(id => ({ id, row: null, title: offNames[id]?.name || null, on: false, wasOn: false })) : [])];
  for (const item of items) {
    item.provider = providerOf(item.row, item.id);
    const pname = !item.row && offNames[item.id]?.providerName;
    if (pname && item.provider && !providerNames.has(item.provider)) providerNames.set(item.provider, pname);
  }
  const view = keyViews.get(`${host}:${agent.id}`);
  const providerName = pid => (!pid ? agent.name : providerNames.get(pid) || providerNameOf(view, { id: pid }) || pid);
  // A model's name under its heading: its own, without its provider or its maker before it; an id named nowhere, after its
  // provider (and, under its maker's heading, its maker's slug).
  const bare = (item, provider, maker = null) => {
    let name = item.row ? nameOf(item.row) : item.title || item.id;
    const pname = providerName(provider);
    for (const prefix of [`${provider}/`, `${pname}/`, `${pname} · `, `${pname} / `]) if (provider && name.startsWith(prefix)) name = name.slice(prefix.length);
    if (maker) {
      const parts = item.id.split('/');
      if (name.toLowerCase().startsWith(`${maker.toLowerCase()}: `)) name = name.slice(maker.length + 2);
      else if (!item.row && !item.title && parts.length >= 3 && parts[0] === provider) name = parts.slice(2).join('/');
    }
    return name;
  };
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.provider)) groups.set(item.provider, []);
    groups.get(item.provider).push(item);
  }
  // A gateway's model's maker, by the model menu's own rule (`modelMaker`: its "Maker: model" word, else its slug through
  // `MAKERS`), so that a maker turned off here is the one the menu names.
  const makerOf = (item, provider) => modelMaker({ id: item.id, family: item.row?.family, name: bare(item, provider) }, provider);
  const box = (checked, label) => el('input', { type: 'checkbox', class: 'toggle', role: 'switch', checked, 'aria-label': label });
  const heads = [];
  const scroll = el('div', { class: 'dialog-scroll settings-models-list' });
  const modelRow = (item, name, indent) => {
    item.box = box(item.on, name);
    item.name = name;
    item.node = el('label', { class: `pick-row settings-model-row${indent ? ' indent' : ''}` }, el('span', { class: 'pick-text' }, el('span', { class: 'pick-name', title: item.id }, name)), item.box);
    return item.node;
  };
  // A heading for a provider or a maker: its name, "N of M on", and one switch for all it holds (those shown, where a
  // search or On / Off narrows them). A maker folds until opened or searched, as in the model menu.
  const head = (name, members, maker = false) => {
    const count = el('span', { class: 'setting-hint' });
    const all = box(false, name);
    const one = { members, count, all, maker, open: false, node: null, rows: null };
    const label = maker ? el('button', { type: 'button', class: 'settings-models-maker', 'aria-expanded': 'false', onclick: () => { one.open = !one.open; apply(); } }, icon('chevron-right'), name) : el('span', null, name);
    one.node = el('div', { class: `settings-models-head${maker ? ' maker' : ''}` }, label, count, all);
    one.label = label;
    all.addEventListener('change', () => {
      for (const item of members.filter(member => !member.hidden)) item.box.checked = all.checked;
      tally();
    });
    heads.push(one);
    return one;
  };
  // The providers in the model menu's one order (`providerRank`, `byProviderRank`): plans, free, pay per token, gateways,
  // each by name, the same at every opening whatever order the agent's list gives.
  const ranked = [...groups].map(([provider, members]) => {
    const makers = byMaker(members, item => makerOf(item, provider));
    const plan = members.some(item => item.row && (item.row.plan || (item.row.provider && typeof item.row.provider === 'object' && item.row.provider.plan)));
    const free = members.some(item => item.row?.free === true);
    return { provider, members, makers, name: providerName(provider), rank: providerRank({ plan, free, gateway: [...makers.keys()].filter(Boolean).length > 1 }) };
  }).sort(byProviderRank);
  for (const { provider, members, makers } of ranked) {
    const top = head(providerName(provider), members);
    scroll.append(top.node);
    // As the model menu folds a gateway's (`agentRows`): past `GATEWAY_ROWS` models of more than one maker, by maker.
    for (const [name, made] of makers) for (const item of made) item.maker = name;
    const folding = members.length > GATEWAY_ROWS && [...makers.keys()].filter(Boolean).length > 1;
    if (!folding) { for (const item of members) scroll.append(modelRow(item, bare(item, provider), false)); continue; }
    for (const item of makers.get(null) || []) scroll.append(modelRow(item, bare(item, provider), false));
    for (const [name, made] of [...makers].filter(([name]) => name).sort(([a], [b]) => a.localeCompare(b))) {
      const sub = head(name, made, true);
      sub.rows = el('div', { class: 'settings-models-maker-rows' }, ...made.map(item => modelRow(item, bare(item, provider, name), true)));
      scroll.append(sub.node, sub.rows);
    }
  }
  let mode = 'all';
  const search = items.length > 20 ? el('input', { class: 'input', type: 'search', placeholder: 'Search models', 'aria-label': 'Search models', autocomplete: 'off', spellcheck: 'false' }) : null;
  const modes = items.length > 20 ? el('div', { class: 'segmented', role: 'group', 'aria-label': 'Show' }, ...[['all', 'All'], ['on', 'On'], ['off', 'Off']].map(([value, label]) =>
    el('button', { type: 'button', 'aria-pressed': String(value === mode), onclick: event => {
      mode = value;
      for (const node of event.currentTarget.parentElement.children) node.setAttribute('aria-pressed', String(node === event.currentTarget));
      apply();
    } }, label))) : null;
  // Counts and heading switches follow every switch; what shows follows the search and All / On / Off.
  function tally() {
    for (const one of heads) {
      const on = one.members.filter(item => item.box.checked).length;
      one.count.textContent = `${on} of ${one.members.length} on`;
      one.all.checked = on > 0;
    }
  }
  function apply() {
    const words = search?.value.trim().toLowerCase() || '';
    for (const item of items) {
      item.hidden = Boolean(words && !`${item.name} ${item.id} ${item.maker || ''}`.toLowerCase().includes(words)) || (mode === 'on' && !item.box.checked) || (mode === 'off' && item.box.checked);
      item.node.hidden = item.hidden;
    }
    for (const one of heads) {
      const any = one.members.some(item => !item.hidden);
      one.node.hidden = !any;
      if (one.rows) {
        const open = one.open || Boolean(words) || mode !== 'all';
        one.rows.hidden = !any || !open;
        one.label.setAttribute('aria-expanded', String(open));
        one.label.querySelector('.icon')?.classList.toggle('open', open);
      }
    }
  }
  scroll.addEventListener('change', event => { if (items.some(item => item.box === event.target)) tally(); });
  search?.addEventListener('input', apply);
  tally();
  apply();
  const said = switched ? `Changes apply to Poly on all machines and to OpenCode on ${hostNameOf(host)}.`
    : 'Changes apply to Poly’s model menu on all machines.';
  return shell.dialog({
    title: `${agent.name} models${onHost(host)}`, className: 'dialog-wide settings-dialog settings-models-dialog', submit: 'Save',
    body: [el('p', { class: 'setting-hint' }, said), own?.error ? el('p', { class: 'setting-hint' }, own.error) : null,
      search ? el('div', { class: 'settings-models-tools' }, search, modes) : null, scroll].filter(Boolean),
    onSubmit: async () => {
      if (host && !connectedHosts().some(item => item.id === host)) {
        throw new Error(`${hostNameOf(host)} is no longer connected.`);
      }
      const changed = items.filter(item => item.box.checked !== item.on);
      if (switched) {
        // Keep OpenCode's native switch on the selected machine. Menu visibility is global even for this CLI.
        const changes = changed.filter(item => !item.box.checked || !item.wasOn).map(item => ({ model: item.id, on: item.box.checked }));
        if (changes.length) await saveOwnModels(agent, changes, host);
      }
      if (changed.length) {
        // Providers available on only one machine must survive a save from a smaller catalogue.
        const all = poly.state.settings.hiddenModels || {};
        const hidden = new Set(all[agent.id] || []);
        for (const item of changed) {
          if (item.box.checked) hidden.delete(item.id);
          else hidden.add(item.id);
        }
        await saveSettings({ hiddenModels: { ...all, [agent.id]: [...hidden] } }, host, scope);
      }
      draw('agents');
      return true;
    },
  });
}

// "Add an agent" dialog: Name, Command, and shell-split Arguments (preserving quoted segments).
const splitArgs = text => [...String(text).matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2] ?? match[3]);
function addAgent() {
  const field = (label, placeholder) => {
    const input = el('input', { class: 'input', placeholder, autocomplete: 'off', 'aria-label': label });
    input.spellcheck = false;
    return { input, node: el('label', { class: 'field' }, el('span', null, label), input) };
  };
  const name = field('Name', 'OpenCode');
  const command = field('Command', 'opencode');
  const args = field('Arguments', 'acp');
  return shell.dialog({
    title: 'Add an agent', className: 'dialog-wide settings-dialog', body: [name.node, command.node, args.node], submit: 'Add',
    onSubmit: async () => {
      const label = name.input.value.trim();
      const run = command.input.value.trim();
      if (!label || !run) throw new Error('An agent needs a name and a command.');
      const currentSettings = poly.state.settings;
      const taken = new Set([...poly.state.agents.map(agent => agent.id), ...(currentSettings?.agents || []).map(agent => agent.id)]);
      const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'agent';
      let id = base;
      for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
      await saveSettings({ agents: [...(currentSettings?.agents || []), { id, name: label, command: run, args: splitArgs(args.input.value) }] });
      return true;
    },
  });
}

// ---- Appearance ------------------------------------------------------------------------------------------------------
// Per-mode theme picker: each theme displays a round "Aa" preview swatch (accent on background) beside its name in both
// the trigger button and dropdown menu. Selecting a theme applies immediately via `theme.js` when that mode is active.
const themeMark = id => el('span', { class: 'theme-card theme-glyph', dataset: { palette: id }, 'aria-hidden': 'true' }, 'Aa');
function cards(mode) {
  themeCardSheet();
  const label = mode === 'light' ? 'Light theme' : 'Dark theme';
  let current = resolveTheme(mode, poly.store.get(`theme-${mode}`, THEMES[mode][0][0]));
  const trigger = el('button', { type: 'button', class: 'btn theme-pick', 'aria-haspopup': 'menu', 'aria-label': label });
  const show = () => trigger.replaceChildren(themeMark(current), el('span', null, THEMES[mode].find(([id]) => id === current)[1]), icon('chevron-down'));
  trigger.addEventListener('click', () => poly.ui.menu(trigger, THEMES[mode].map(([id, name]) => ({ label: name, mark: themeMark(id), checked: id === current,
    run: () => { current = id; document.dispatchEvent(new CustomEvent('poly-theme', { detail: { [mode]: id } })); show(); } }))));
  show();
  return trigger;
}
function appearance() {
  const choice = document.documentElement.dataset.themeChoice || 'system';
  const theme = {
    id: 'theme', title: 'Theme', keywords: 'theme appearance dark light system mode colour color',
    controls: () => {
      const group = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Theme' });
      for (const [value, label] of [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]) {
        group.append(el('button', {
          type: 'button', 'aria-pressed': String(choice === value), dataset: { value },
          onclick: () => {
            document.dispatchEvent(new CustomEvent('poly-theme', { detail: value }));
            for (const node of group.children) node.setAttribute('aria-pressed', String(node.dataset.value === value));
          },
        }, label));
      }
      return group;
    },
  };
  const themeWords = mode => `theme palette colour color ${mode} ${THEMES[mode].map(([, name]) => name).join(' ')}`;
  const light = { id: 'theme-light', title: 'Light theme', keywords: themeWords('light'), controls: () => cards('light') };
  const dark = { id: 'theme-dark', title: 'Dark theme', keywords: themeWords('dark'), controls: () => cards('dark') };
  // Increase contrast: on as `theme.js` has it in force (the person's choice, else the system's Increase contrast), kept
  // in step while the page is open; a flip is the person's choice from then on.
  const contrast = {
    id: 'increase-contrast', title: 'Increase contrast', keywords: 'contrast accessibility lines borders dividers edges high',
    controls: () => {
      const more = () => document.documentElement.dataset.contrast === 'more';
      const node = toggle(more(), 'Increase contrast', value => appearancePreference('increase-contrast', value));
      const watch = new MutationObserver(() => { node.checked = more(); });
      watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-contrast'] });
      disposers.get('appearance')?.push(() => watch.disconnect());
      return node;
    },
  };
  const font = {
    id: 'code-font', title: 'Code font', keywords: 'code font family monospace mono typeface editor diff',
    controls: () => fontControl({
      value: poly.store.get('code-font', '') || '', placeholder: 'System', label: 'Code font', mono: true,
      onChange: value => {
        document.dispatchEvent(new CustomEvent('poly-theme', { detail: { codeFont: value } }));
        shell.emit('prefs', { key: 'code-font' });
      },
    }),
  };
  const size = {
    id: 'code-font-size', title: 'Code font size', keywords: 'code font size px editor diff text',
    controls: () => pixels(Number(poly.store.get('code-font-size', 13)) || 13, 12, 20, 'Code font size', value => {
      document.dispatchEvent(new CustomEvent('poly-theme', { detail: { codeFontSize: value } }));
      shell.emit('prefs', { key: 'code-font-size' });
    }, 0.5),
  };
  const chatStyle = {
    id: 'chat-style', title: 'Chat style',
    keywords: 'chat style bubbles plain terminal tui layout appearance messages',
    controls: () => select([['bubbles', 'Bubbles'], ['plain', 'Plain'], ['terminal', 'Terminal']],
      ['bubbles', 'plain', 'terminal'].includes(poly.store.get('chat-style', 'bubbles')) ? poly.store.get('chat-style', 'bubbles') : 'bubbles',
      value => appearancePreference('chat-style', value), 'Chat style'),
  };
  const chatWidth = {
    id: 'chat-width', title: 'Chat content width', tip: 'Can also be overridden per chat from the chat menu',
    keywords: 'chat content width standard wide full column layout reading',
    controls: () => select([['standard', 'Standard'], ['wide', 'Wide'], ['full', 'Full']],
      ['standard', 'wide', 'full'].includes(poly.store.get('chat-width', 'standard')) ? poly.store.get('chat-width', 'standard') : 'standard',
      value => prefer('chat-width', value), 'Chat content width'),
  };
  const jumpRail = {
    id: 'show-message-rail', title: 'Show message jump rail', tip: 'Your messages and where you are, along the left edge of a long chat',
    keywords: 'message jump rail navigation dashes sidebar left edge prompts',
    controls: () => toggle(poly.store.get('show-message-rail', true) !== false, 'Show message jump rail',
      checked => prefer('show-message-rail', checked)),
  };
  // Mark agents by: Logo, Color (everywhere via `data-agent-marks`), Tag (up to 4-slice tag color pie in chat lists),
  // or None (hides the leading mark in chat lists while keeping unread dots visible); synced with sidebar Display menu.
  const marksValue = () => {
    const saved = poly.store.get('agent-marks', 'logo');
    return saved === 'color' || saved === 'tag' || saved === 'none' ? saved : 'logo';
  };
  const marks = {
    id: 'agent-marks', title: 'Mark agents by',
    tip: 'Logo or Color identifies each chat’s agent; Tag shows a pie of up to 4 tag colors; None hides the mark in chat lists (unread dots stay visible)',
    keywords: 'agent logo color colour tag pie none hide show mark icon icons harness sidebar',
    controls: () => select([['logo', 'Logo'], ['color', 'Color'], ['tag', 'Tag'], ['none', 'None']], marksValue(), value => {
      syncingAppearance = true;
      try { appearancePreference('agent-marks', value); }
      finally { syncingAppearance = false; }
    }, 'Mark agents by'),
  };
  const [colors, ...rest] = appearanceRows();
  const notifSections = notifications();
  return [
    { heading: 'Theme & Display', rows: [theme, light, dark, contrast, colors, marks, chatStyle, chatWidth, jumpRail, diffMarkerPreference(), ...rest.filter(row => row.section !== 'fonts')] },
    ...(isRemoteClient() ? [] : [{ heading: 'Sidebar', className: 'settings-sidebar-section', rows: sidebarRows() }]),
    { heading: 'Fonts', rows: rest.filter(row => row.section === 'fonts').concat([font, size]) },
    ...(isRemoteClient() ? [] : [{ heading: 'CSS snippets', className: 'settings-snippets-section', rows: [snippetsRow()] }]),
    ...(isRemoteClient() ? [] : notifSections.map(part => ({ ...part, heading: 'Notifications', className: 'settings-notifications-section' }))),
  ];
}

// ---- Terminal --------------------------------------------------------------------------------------------------------
function prMergeMethod() {
  const saved = poly.store.get('pr-merge-method', 'merge');
  return select([['merge', 'Merge'], ['squash', 'Squash'], ['rebase', 'Rebase']], ['merge', 'squash', 'rebase'].includes(saved) ? saved : 'merge',
    value => prefer('pr-merge-method', value), 'Pull request merge method');
}
function terminal() {
  const size = {
    id: 'terminal-font-size', title: 'Font size', keywords: 'terminal font size px shell',
    controls: () => pixels(Number(poly.store.get('terminal-font-size', 13)) || 13, 10, 24, 'Terminal font size', value => prefer('terminal-font-size', value), 0.5),
  };
  const meta = {
    id: 'terminal-option-meta', title: 'Option as Meta', keywords: 'terminal option alt meta key shell word',
    controls: () => toggle(poly.store.get('terminal-option-meta', false) === true, 'Option as Meta', checked => prefer('terminal-option-meta', checked)),
  };
  const copy = {
    id: 'terminal-copy-on-select', title: 'Copy on select', keywords: 'terminal copy select selection clipboard',
    controls: () => toggle(poly.store.get('terminal-copy-on-select', false) === true, 'Copy on select', checked => prefer('terminal-copy-on-select', checked)),
  };
  // "Allow TUI clipboard writes (OSC 52)" toggle, enabled by default (`osc52-clipboard-setting-anchor` deep-link id).
  const osc52 = {
    id: 'terminal-osc52-clipboard', title: 'Allow TUI clipboard writes (OSC 52)',
    keywords: 'terminal osc 52 osc52 clipboard copy paste tui zellij tmux neovim nvim fzf grok ssh remote',
    controls: () => toggle(poly.store.get('terminal-osc52-clipboard', true) !== false, 'Allow TUI clipboard writes (OSC 52)', checked => prefer('terminal-osc52-clipboard', checked)),
  };
  // Terminal display preferences (font family, line height, cursor style/blinking, scrollback) applied live by
  // `terminals.js` to both open and new terminals.
  const family = {
    id: 'terminal-font-family', title: 'Font', keywords: 'terminal font family typeface monospace',
    controls: () => fontControl({
      value: poly.store.get('terminal-font-family', '') || '', placeholder: 'Code font', label: 'Terminal font', mono: true,
      onChange: value => prefer('terminal-font-family', value),
    }),
  };
  const line = {
    id: 'terminal-line-height', title: 'Line height', keywords: 'terminal line height spacing',
    controls: () => {
      const input = el('input', { type: 'number', class: 'input', min: '1', max: '2', step: '0.1', value: String(poly.store.get('terminal-line-height', 1.2)), 'aria-label': 'Terminal line height' });
      input.addEventListener('change', () => {
        const value = Math.min(2, Math.max(1, Math.round((Number(input.value) || 1.2) * 10) / 10));
        input.value = String(value); prefer('terminal-line-height', value);
      });
      return el('span', { class: 'settings-number' }, input);
    },
  };
  const cursor = {
    id: 'terminal-cursor-style', title: 'Cursor', keywords: 'terminal cursor style block bar underline',
    controls: () => select([['block', 'Block'], ['bar', 'Bar'], ['underline', 'Underline']], poly.store.get('terminal-cursor-style', 'block'),
      value => prefer('terminal-cursor-style', value), 'Terminal cursor'),
  };
  const blink = {
    id: 'terminal-cursor-blink', title: 'Blinking cursor', keywords: 'terminal cursor blink blinking',
    controls: () => toggle(poly.store.get('terminal-cursor-blink', true) !== false, 'Blinking cursor', checked => prefer('terminal-cursor-blink', checked)),
  };
  const scrollback = {
    id: 'terminal-scrollback', title: 'Scrollback', keywords: 'terminal scrollback history lines buffer',
    controls: () => {
      const input = el('input', { type: 'number', class: 'input', min: '1000', max: '100000', step: '1000', value: String(poly.store.get('terminal-scrollback', 1000)), 'aria-label': 'Terminal scrollback' });
      input.addEventListener('change', () => {
        const value = Math.min(100000, Math.max(1000, Math.round(Number(input.value) || 1000)));
        input.value = String(value); prefer('terminal-scrollback', value);
      });
      return el('span', { class: 'settings-number' }, input);
    },
  };
  return [{ rows: [terminalShellRow(), terminalLocationRow(), size, family, line, cursor, blink, scrollback, meta, copy, osc52] }];
}

// ---- Notifications ---------------------------------------------------------------------------------------------------
function notifications() {
  const turns = {
    id: 'notify-turns', title: 'When a turn ends', keywords: 'notifications notify turn end finished done',
    controls: () => select([['never', 'Never'], ['background', 'When Poly is not in front'], ['always', 'Always']],
      poly.store.get('notify-turns', 'background'), value => poly.store.set('notify-turns', value), 'When a turn ends'),
  };
  // In the Mac app only: browser notifications do not take a sound.
  const sound = notificationSoundRow();
  return [{ rows: [notificationPermissionRow(), turns, ...waitNotificationRows(), sound].filter(Boolean) }];
}

// ---- Keyboard shortcuts ----------------------------------------------------------------------------------------------
// Separate Keyboard Shortcuts tab with logical categories, live keycap recorder dialog, clear/unbind, conflict
// resolution, and Press vs. Long press (hold) trigger modes.
const labels = spec => String(spec || '').split(/,\s+/).map(shell.keyLabel).filter(Boolean).join(', ');
let keyFilter = '';
let capturing = null;
const editable = () => poly.commands.list().filter(command => command.title && !FIXED_COMMANDS.has(command.id));
const CODE_KEYS = { Backquote: '`', BracketLeft: '[', BracketRight: ']', Period: '.', Comma: ',', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", Minus: '-', Equal: '=' };
const NAMED_KEYS = { Enter: 'Return', Tab: 'Tab', ' ': 'Space', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Backspace: '⌫' };
const MODIFIER_CODE_LABELS = {
  AltLeft: shell.isMac ? 'Left ⌥' : 'Left Alt',
  AltRight: shell.isMac ? 'Right ⌥' : 'Right Alt',
  MetaLeft: shell.isMac ? 'Left ⌘' : 'Left Meta',
  MetaRight: shell.isMac ? 'Right ⌘' : 'Right Meta',
  ControlLeft: shell.isMac ? 'Left ⌃' : 'Left Ctrl',
  ControlRight: shell.isMac ? 'Right ⌃' : 'Right Ctrl',
  ShiftLeft: shell.isMac ? 'Left ⇧' : 'Left Shift',
  ShiftRight: shell.isMac ? 'Right ⇧' : 'Right Shift',
};
const MODIFIER_KEY_NAMES = new Set(['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn']);

// A key pressed, in the notation commands register with (`⌥⇧⌘T`), or null for a modifier alone.
function specOf(event) {
  let key = null;
  if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5);
  else if (CODE_KEYS[event.code]) key = CODE_KEYS[event.code];
  else if (/^F([1-9]|1[0-2])$/.test(event.key)) key = event.key;
  else if (NAMED_KEYS[event.key]) key = NAMED_KEYS[event.key];
  if (!key) return null;
  return `${event.ctrlKey ? '⌃' : ''}${event.altKey ? '⌥' : ''}${event.shiftKey ? '⇧' : ''}${event.metaKey ? '⌘' : ''}${key}`;
}
const sameKey = (a, b) => {
  const [x] = shell.parseKey(a);
  const [y] = shell.parseKey(b);
  return Boolean(x && y && Boolean(x.modifierOnly) === Boolean(y.modifierOnly)
    && x.meta === y.meta && x.ctrl === y.ctrl && x.alt === y.alt && x.shift === y.shift && (x.code || x.key) === (y.code || y.key));
};
const sameBinding = (a, b) => {
  const [x] = shell.parseKey(a);
  const [y] = shell.parseKey(b);
  return Boolean(x && y && Boolean(x.hold) === Boolean(y.hold) && sameKey(a, b));
};
// Renders a shortcut spec (e.g. `⇧⌘K`, `hold:AltRight`, `hold:⌥Space`) as crisp individual <kbd> keycaps.
function renderKeycaps(spec, { emptyText = 'Not set' } = {}) {
  const wrap = el('span', { class: 'shortcut-caps' });
  const parsedList = shell.parseKey(spec);
  if (!parsedList.length) {
    wrap.append(el('span', { class: 'shortcut-none' }, emptyText));
    return wrap;
  }
  parsedList.forEach((parsed, idx) => {
    if (idx > 0) wrap.append(el('span', { class: 'shortcut-sep' }, ','));
    if (parsed.hold) wrap.append(el('span', { class: 'shortcut-hold-badge' }, 'Hold'));
    if (parsed.modifierOnly) {
      wrap.append(el('kbd', { class: 'shortcut-cap' }, parsed.label));
      return;
    }
    const parts = shell.isMac
      ? [parsed.ctrl && '⌃', parsed.alt && '⌥', parsed.shift && '⇧', parsed.meta && '⌘', parsed.label].filter(Boolean)
      : [parsed.ctrl && 'Ctrl', parsed.alt && 'Alt', parsed.shift && 'Shift', parsed.label].filter(Boolean);
    for (const part of parts) wrap.append(el('kbd', { class: 'shortcut-cap' }, part));
  });
  return wrap;
}
function terminalLocationRow() {
  return { id: 'terminal-location', title: 'Where terminals open', keywords: 'terminal bottom right location default',
    controls: () => select([['', 'Last placement'], ['down', 'Bottom'], ['right', 'Right']], poly.store.get('terminal-location', ''), value => prefer('terminal-location', value), 'Where terminals open') };
}
function terminalShellRow() {
  return { id: 'terminal-shell', title: 'Integrated terminal shell', keywords: 'terminal shell login bash zsh fish',
    controls: () => {
      const host = el('span', null, 'Loading shells…');
      poly.get('/api/terminal-shells').then(paths => host.replaceChildren(select([['', 'Login shell'], ...paths.map(path => [path, path])],
        poly.store.get('terminal-shell', ''), value => prefer('terminal-shell', value), 'Integrated terminal shell')),
      error => { host.textContent = error.message; });
      return host;
    } };
}
// While recording a shortcut, capture keydown on the window before `keys.js` or any other listener and suspend AppKit
// menu bar equivalents so keys like ⌘N or ⌘B are never stolen by native menus. Plain Tab / ⇧Tab still move focus.
function recordKeys(onKey, { onKeyUp = null, onBlur = null, allowModifiers = false, passButtons = false } = {}) {
  setMenuKeysCapturing(true);
  const listenDown = event => {
    if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) return;
    if (passButtons && document.activeElement?.matches?.('button') && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && (event.key === 'Enter' || event.key === ' ')) return;
    if (event.isComposing) return;
    if (!allowModifiers && MODIFIER_KEY_NAMES.has(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onKey(event);
  };
  const listenUp = event => {
    if (!onKeyUp) return;
    if (passButtons && document.activeElement?.matches?.('button') && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && (event.key === 'Enter' || event.key === ' ')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onKeyUp(event);
  };
  const listenBlur = () => onBlur?.();
  window.addEventListener('keydown', listenDown, true);
  if (onKeyUp) window.addEventListener('keyup', listenUp, true);
  if (onBlur) window.addEventListener('blur', listenBlur);
  return () => {
    window.removeEventListener('keydown', listenDown, true);
    if (onKeyUp) window.removeEventListener('keyup', listenUp, true);
    if (onBlur) window.removeEventListener('blur', listenBlur);
    setMenuKeysCapturing(false);
    sendMenuKeys();
  };
}

// Conventional modal Shortcut Recorder (VS Code / Raycast / macOS style): shows live pressed modifiers and registered
// keycaps, supports Press vs. Long press (including standalone modifier keys like Right ⌥), live conflict preview,
// Clear (unbind), Reset default, and explicit Save/Cancel.
async function openShortcutRecorder(command) {
  const initialSpec = command.key || '';
  const initialParsed = shell.parseKey(initialSpec)[0] || null;
  let mode = initialParsed?.hold ? 'hold' : 'press';
  let draftSpec = null; // null = listening (not yet recorded a new key)
  let heldMods = { ctrl: false, alt: false, shift: false, meta: false };
  let loneModCode = null; // tracks a single modifier key held down in Long press mode
  let loneModSpoiled = false;
  let closeDialog = null;
  let stopRecording = null;

  const stage = el('div', { class: 'shortcut-stage', tabindex: '0', role: 'status', 'aria-live': 'polite' });
  const stageCaps = el('div', { class: 'shortcut-stage-caps' });
  const stageHint = el('p', { class: 'setting-hint shortcut-stage-hint' });
  const statusLine = el('p', { class: 'shortcut-stage-status' });
  stage.append(stageCaps, stageHint);

  const pressBtn = el('button', { type: 'button', 'aria-pressed': String(mode === 'press') }, 'Press');
  const holdBtn = el('button', { type: 'button', 'aria-pressed': String(mode === 'hold') }, 'Long press');
  const modeSwitch = el('div', { class: 'segmented shortcut-mode', role: 'group', 'aria-label': 'Shortcut trigger mode' }, pressBtn, holdBtn);

  const currentLine = el('p', { class: 'setting-hint shortcut-current' },
    'Current: ', renderKeycaps(command.key, { emptyText: 'Not set' }));

  let saveBtn = null;
  const clearBtn = el('button', { type: 'button', class: 'btn' }, 'Clear');
  const defaultChanged = (command.key || '') !== (command.defaultKey || '');
  const resetBtn = defaultChanged ? el('button', { type: 'button', class: 'btn' }, 'Reset default') : null;

  function validateDraft(spec) {
    if (!spec) return { valid: false, error: '', conflict: null };
    const [parsed] = shell.parseKey(spec);
    if (!parsed) return { valid: false, error: 'Unsupported key', conflict: null };
    if (!parsed.modifierOnly && !parsed.meta && !parsed.ctrl && !parsed.alt && !/^F\d+$/.test(parsed.key || '')) {
      return { valid: false, error: mode === 'hold' ? 'Hold a modifier key (like Right ⌥), a key with ⌘/⌃/⌥, or a function key' : 'Use a key with ⌘, ⌃ or ⌥, or a function key', conflict: null };
    }
    const fixed = !parsed.modifierOnly && TAKEN.find(([key]) => sameKey(key, spec));
    if (fixed) return { valid: false, error: `Reserved by ${fixed[1]}`, conflict: null };
    const holder = poly.commands.holder(spec);
    if (holder && holder !== command.id) {
      const other = poly.commands.list().find(item => item.id === holder);
      const name = other?.title || holder;
      if (FIXED_COMMANDS.has(holder) || !other?.title) return { valid: false, error: `Already used by ${name}`, conflict: null };
      return { valid: true, error: '', conflict: { id: holder, name } };
    }
    return { valid: true, error: '', conflict: null };
  }

  function paint() {
    pressBtn.setAttribute('aria-pressed', String(mode === 'press'));
    holdBtn.setAttribute('aria-pressed', String(mode === 'hold'));
    const activeModLabels = shell.isMac
      ? [heldMods.ctrl && '⌃', heldMods.alt && '⌥', heldMods.shift && '⇧', heldMods.meta && '⌘'].filter(Boolean)
      : [heldMods.ctrl && 'Ctrl', heldMods.alt && 'Alt', heldMods.shift && 'Shift', heldMods.meta && 'Meta'].filter(Boolean);

    stage.classList.toggle('has-live', activeModLabels.length > 0 || Boolean(loneModCode));
    stage.classList.toggle('has-draft', Boolean(draftSpec));

    if (mode === 'hold' && loneModCode && !loneModSpoiled && MODIFIER_CODE_LABELS[loneModCode]) {
      stageCaps.replaceChildren(
        el('span', { class: 'shortcut-hold-badge live' }, 'Hold'),
        el('kbd', { class: 'shortcut-cap live' }, MODIFIER_CODE_LABELS[loneModCode]),
      );
      stageHint.textContent = 'Release to register this long-press modifier, or press another key to combine';
    } else if (activeModLabels.length > 0) {
      stageCaps.replaceChildren(
        ...(mode === 'hold' ? [el('span', { class: 'shortcut-hold-badge live' }, 'Hold')] : []),
        ...activeModLabels.map(mod => el('kbd', { class: 'shortcut-cap live' }, mod)),
        el('span', { class: 'shortcut-plus' }, '+ …'),
      );
      stageHint.textContent = 'Press a key to complete the shortcut';
    } else if (draftSpec) {
      stageCaps.replaceChildren(renderKeycaps(draftSpec));
      stageHint.textContent = 'Press another shortcut to replace, or press Return to save';
    } else {
      stageCaps.replaceChildren(el('span', { class: 'shortcut-placeholder' }, mode === 'hold' ? 'Press a modifier key or shortcut…' : 'Press a key combination…'));
      stageHint.textContent = mode === 'hold'
        ? 'Triggers after holding for 0.35 s — works with Right ⌥, Left ⌥, ⌃, ⌥Space, ⌘+key, or F1–F12'
        : 'Press a key with ⌘, ⌃, or ⌥, or a function key (F1–F12)';
    }

    const check = validateDraft(draftSpec);
    statusLine.className = 'shortcut-stage-status';
    if (!draftSpec) {
      statusLine.textContent = '';
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Save'; }
    } else if (!check.valid) {
      statusLine.classList.add('error');
      statusLine.textContent = check.error;
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Save'; }
    } else if (check.conflict) {
      statusLine.classList.add('warn');
      statusLine.textContent = `Currently used by ${check.conflict.name} — saving will reassign it.`;
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save & Reassign'; }
    } else if (sameBinding(command.key, draftSpec)) {
      statusLine.classList.add('ok');
      statusLine.textContent = 'Already assigned to this command.';
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
    } else {
      statusLine.classList.add('ok');
      statusLine.textContent = `Registered: ${labels(draftSpec)}`;
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
    }
  }

  function commit() {
    const check = validateDraft(draftSpec);
    if (!check.valid || !draftSpec) return false;
    if (check.conflict) poly.commands.setKey(check.conflict.id, null);
    poly.commands.setKey(command.id, draftSpec);
    return true;
  }

  function setMode(next) {
    if (mode === next) return;
    mode = next;
    loneModCode = null;
    loneModSpoiled = false;
    // Convert existing draft between Press and Long press if possible.
    if (draftSpec) {
      const [parsed] = shell.parseKey(draftSpec);
      if (mode === 'press') {
        draftSpec = parsed?.modifierOnly ? null : draftSpec.replace(/^hold:/i, '');
      } else {
        draftSpec = draftSpec.startsWith('hold:') ? draftSpec : `hold:${draftSpec}`;
      }
    }
    paint();
    stage.focus({ preventScroll: true });
  }

  pressBtn.onclick = () => setMode('press');
  holdBtn.onclick = () => setMode('hold');
  clearBtn.onclick = () => { poly.commands.setKey(command.id, null); closeDialog?.(true); };
  if (resetBtn) resetBtn.onclick = () => { poly.commands.resetKey(command.id); closeDialog?.(true); };

  function syncMods(event) {
    heldMods = { ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey };
  }

  function onKeyDown(event) {
    syncMods(event);
    const noMods = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (noMods && event.key === 'Escape') { closeDialog?.(false); return; }
    if (noMods && event.key === 'Enter') {
      if (draftSpec && saveBtn && !saveBtn.disabled && commit()) closeDialog?.(true);
      return;
    }
    if (noMods && event.key === 'Backspace') {
      if (draftSpec) { draftSpec = null; paint(); }
      return;
    }

    if (MODIFIER_KEY_NAMES.has(event.key)) {
      if (mode === 'hold' && Object.hasOwn(MODIFIER_CODE_LABELS, event.code)) {
        const count = Number(event.ctrlKey) + Number(event.altKey) + Number(event.shiftKey) + Number(event.metaKey);
        if (count === 1 && !loneModCode) {
          loneModCode = event.code;
          loneModSpoiled = false;
        } else if (count > 1) {
          loneModSpoiled = true;
        }
      }
      paint();
      return;
    }

    // Non-modifier key pressed: any lone modifier press is now a combo.
    if (loneModCode) loneModSpoiled = true;
    const raw = specOf(event);
    if (!raw) { paint(); return; }
    draftSpec = mode === 'hold' ? `hold:${raw}` : raw;
    heldMods = { ctrl: false, alt: false, shift: false, meta: false };
    loneModCode = null;
    paint();
  }

  function onKeyUp(event) {
    syncMods(event);
    if (mode === 'hold' && loneModCode && event.code === loneModCode) {
      if (!loneModSpoiled && Object.hasOwn(MODIFIER_CODE_LABELS, loneModCode)) {
        draftSpec = `hold:${loneModCode}`;
      }
      loneModCode = null;
      loneModSpoiled = false;
    }
    paint();
  }

  function onWindowBlur() {
    heldMods = { ctrl: false, alt: false, shift: false, meta: false };
    loneModCode = null;
    loneModSpoiled = false;
    paint();
  }

  capturing = command.id;
  try {
    await shell.dialog({
      title: `Shortcut for ${command.title}`,
      className: 'settings-dialog shortcut-recorder-dialog',
      submit: 'Save',
      cancel: 'Cancel',
      extra: [clearBtn, resetBtn].filter(Boolean),
      body: [modeSwitch, stage, statusLine, currentLine],
      onSubmit: () => commit(),
      onOpen: (node, close) => {
        closeDialog = close;
        saveBtn = node.querySelector('button[type="submit"]');
        paint();
        stopRecording = recordKeys(onKeyDown, { onKeyUp, onBlur: onWindowBlur, allowModifiers: true, passButtons: true });
        requestAnimationFrame(() => stage.focus({ preventScroll: true }));
      },
    });
  } finally {
    stopRecording?.();
    capturing = null;
    draw('keys');
  }
}
// Fixed shortcuts displayed read-only from the ⌘/ shortcut sheet (`keys.js`), reflecting the active send shortcut.
function fixedKeys() {
  const send = { enter: '⏎ · ⇧⏎', 'cmd-multiline': '⏎ or ⌘⏎ · ⇧⏎', cmd: '⌘⏎ · ⏎' }[poly.store.get('send-shortcut', 'enter')] || '⏎ · ⇧⏎';
  return [['Send · new line', send], ['The last sent message', '↑'], ['Close a menu, deny, or stop', 'Esc'],
    ['Find · Find Next · Find Previous', '⌘F · ⌘G · ⇧⌘G'], ['Close', '⌘W'],
    ...(poly.app.native ? [['Zoom window in · out · actual size', '⌥⌘= · ⌥⌘− · ⌥⌘0']] : []),
    ['Full screen', '⌃⌘F'], ['Quit · hide', '⌘Q · ⌘H'], ['Allow once · deny', '⏎ · Esc'], ['A question\'s options · answer', '1 … 9 · ⏎']];
}
function keysSections() {
  const all = editable();
  const byGroup = new Map(KEY_GROUP_ORDER.map(name => [name, []]));
  for (const command of all) {
    const group = groupOf(command.id);
    (byGroup.get(group) || byGroup.get('App & Workspace')).push(command);
  }
  const groups = KEY_GROUP_ORDER.filter(group => byGroup.get(group).length > 0).map(group => ({
    heading: group, className: 'settings-keys',
    rows: byGroup.get(group).map(command => ({
      id: `key:${command.id}`, title: command.title,
      keywords: `shortcut key keyboard ${group} ${labels(command.key)} ${command.id}`,
      controls: () => {
        const changed = (command.key || '') !== (command.defaultKey || '');
        const keyButton = el('button', {
          type: 'button',
          class: `settings-key${command.key ? '' : ' is-empty'}`,
          'aria-label': `Change shortcut for ${command.title}`,
          onclick: () => openShortcutRecorder(command),
        }, renderKeycaps(command.key, { emptyText: 'Not set' }));
        return [changed ? button('Reset', () => poly.commands.resetKey(command.id), { class: 'btn btn-small', title: `Restore default (${labels(command.defaultKey) || 'Not set'})` }) : null, keyButton];
      },
    })),
  }));
  const fixed = {
    heading: 'Keys that do not change', className: 'settings-keys',
    rows: fixedKeys().map(([name, key]) => ({ id: `fixed:${name}`, title: name, keywords: `shortcut key keyboard fixed ${key}`, controls: () => el('kbd', { class: 'settings-key fixed' }, key) })),
  };
  return [{ rows: [numberShortcuts()] }, ...groups, fixed];
}
// The page's own bar: "Search shortcuts", "Search by keys", and "Reset all to defaults", over the categorized groups.
function keysBar() {
  const field = el('input', { class: 'input', type: 'search', value: keyFilter, placeholder: 'Search shortcuts by name or key…', autocomplete: 'off', 'aria-label': 'Search keyboard shortcuts' });
  field.addEventListener('input', () => { keyFilter = field.value; filterKeys(); });
  const reset = button('Reset all to defaults', async () => {
    const ok = await shell.dialog({ title: 'Reset all keyboard shortcuts?', body: el('p', { class: 'dialog-body' }, 'This will discard all custom shortcuts and restore the defaults'), submit: 'Reset all', cancel: 'Cancel', danger: true, focusCancel: true });
    if (ok) poly.commands.resetKeys();
  });
  return el('div', { class: 'settings-keys-bar' }, field, shortcutSearch(field), reset);
}
function keysPage() {
  const body = el('div', { class: 'settings-keys-wrap' },
    keysBar(),
    ...keysSections().map(sectionNode),
    el('p', { class: 'settings-empty settings-keys-empty', hidden: true }, 'No matching shortcuts'));
  return [{ className: 'settings-keys-container', rows: [], note: body }];
}
// The Storage dialog loads lazily on first use from `final-frame/storage.js`.
const storageDialogs = () => import('../final-frame/storage.js');
const showStorage = () => storageDialogs().then(module => module.showStorage(), shell.fail);
const storageRow = () => ({ id: 'storage', title: 'Storage', keywords: 'storage disk bytes chats archive worktrees history folders subagents',
  controls: () => button('Inspect…', showStorage) });
const fullViewRow = () => ({ id: 'default-full-view', title: 'Open new chats in full view',
  keywords: 'workspace layout full view default', controls: () => toggle(poly.store.get('default-full-view', false), 'Open new chats in full view',
    value => prefer('default-full-view', value)) });
function filterKeys({ clear = false } = {}) {
  const node = sections.get('keys')?.querySelector('.settings-keys-wrap');
  if (!node) return;
  if (clear) {
    keyFilter = '';
    const input = node.querySelector('.settings-keys-bar input[type="search"]');
    if (input) input.value = '';
  }
  const words = keyFilter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let shown = 0;
  for (const line of node.querySelectorAll('.setting')) {
    const text = `${line.textContent} ${line.dataset.keywords || ''}`.toLowerCase();
    line.classList.toggle('filtered', words.length > 0 && !words.every(word => text.includes(word)));
    if (!line.classList.contains('filtered')) shown += 1;
  }
  for (const part of node.querySelectorAll('.settings-section')) part.classList.toggle('filtered', !part.querySelector('.setting:not(.filtered)'));
  const emptyNode = node.querySelector('.settings-keys-empty');
  if (emptyNode) emptyNode.hidden = shown > 0;
}

// ---- Git -------------------------------------------------------------------------------------------------------------
// "Review delivery" (`review-delivery`, defaults to Inline, read by `/review`), "Create draft pull requests"
// (`pr-draft`, on by default, read by the Create pull request dialog), and "Pull request merge method"
// (`pr-merge-method`, defaults to Merge, read by Checks). Review delivery's tooltip explains its options.
const gitRows = {
  review: () => ({
    id: 'review-delivery', title: 'Review delivery', tip: 'Inline runs /review in this chat; Detached in a chat of its own',
    keywords: 'review delivery code review /review inline detached separate chat findings git',
    controls: () => select([['inline', 'Inline'], ['detached', 'Detached']], poly.store.get('review-delivery', 'inline') === 'detached' ? 'detached' : 'inline',
      value => prefer('review-delivery', value), 'Review delivery'),
  }),
  instructions: () => ({ id: 'code-review-instructions', title: 'Review instructions', keywords: 'code review instructions pull request review in chat',
    controls: () => button('Edit…', async () => {
      try { await (await import('../checks.js')).editReviewInstructions(poly); }
      catch (error) { poly.ui.toast(error.message); }
    }) }),
  draft: () => ({
    id: 'pr-draft', title: 'Create draft pull requests',
    keywords: 'pull request pr draft default create git github',
    controls: () => toggle(poly.store.get('pr-draft', true) !== false, 'Create draft pull requests', checked => prefer('pr-draft', checked)),
  }),
  merge: () => ({
    id: 'pr-merge-method', title: 'Pull request merge method',
    keywords: 'pull request pr merge method squash git github',
    controls: prMergeMethod,
  }),
};

// ---- Worktrees -------------------------------------------------------------------------------------------------------
// Worktree location, branch prefix, and cleanup policy. Branch prefix is stored client-side (`branch-prefix`); the rest
// live in `settings.json` (worktree root applies locally on this Mac while remote hosts keep `~/.poly/worktrees`, and
// cleanup settings sync to every machine). Validation errors from the engine show inline on the row.
function worktreesPage() {
  const settings = selectedSettings();
  // Trimmed branch prefix read by the "New branch" field (`review.js`), pre-populated with the caret after it; never
  // passed to agents.
  const prefix = {
    id: 'branch-prefix', title: 'Branch prefix',
    keywords: 'worktrees branch prefix name new branch create git',
    controls: () => {
      const input = el('input', { class: 'input settings-font', value: poly.store.get('branch-prefix', '') || '', placeholder: 'poly/', autocomplete: 'off', 'aria-label': 'Branch prefix' });
      input.spellcheck = false;
      input.addEventListener('change', () => {
        input.value = input.value.trim();
        prefer('branch-prefix', input.value);
      });
      return input;
    },
  };
  if (!settings) return [{ heading: 'Worktrees', rows: [prefix, askRow()], note: unreadable('git') }, { rows: managedWorktreeRows() }];
  // Worktree root: an absolute path, or empty for "{data folder}/worktrees". Choose… opens the macOS folder panel (or
  // focuses the text input in the browser backup). Path validation is performed by the engine.
  const root = {
    // Placeholder shows the default path; hover tooltip names the folder and shows the full entered path.
    id: 'worktree-root', title: 'Worktree root', tip: `Default: ${settings.worktreeRootDefault || 'the data folder’s worktrees'}`,
    keywords: 'worktrees root location folder directory path default where',
    controls: () => {
      const input = el('input', { class: 'input settings-font', value: settings.worktreeRoot || '', placeholder: settings.worktreeRootDefault ? 'Default location' : '', title: settings.worktreeRoot || '', autocomplete: 'off', 'aria-label': 'Worktree root' });
      input.spellcheck = false;
      const save = path => saveEngine(rowOf('worktree-root'), { worktreeRoot: path });
      input.addEventListener('change', () => save(input.value.trim()));
      const choose = button('Choose…', async () => {
        if (!poly.app.native || settingsHost) { input.focus(); return; }
        try {
          const folder = await poly.app.pickFolder();
          if (folder) { input.value = folder; await save(folder); }
        } catch (error) { rowOf('worktree-root')?.showError(error.message); }
      });
      const applyAll = connectedHosts().length ? button('Apply to all', () => applyPatchToAllMachines({ worktreeRoot: input.value.trim() }, 'Worktree root'), {
        class: 'btn btn-small', title: 'Apply this worktree root path to This Mac and all connected remote machines',
      }) : null;
      return [input, choose, applyAll].filter(Boolean);
    },
  };
  const auto = {
    id: 'auto-delete-worktrees', title: 'Automatically delete old worktrees', sharedKey: 'autoDeleteWorktrees',
    tip: 'Without asking, beyond Worktrees to keep. A recovery snapshot is saved first: local commits and file changes, staged ones and untracked files Git doesn’t ignore among them, in the original repository so that Restore worktree brings them back. The folder, with the files Git ignores, goes to the Trash.',
    keywords: 'worktrees automatically delete old cleanup remove recovery snapshot restore',
    // Turning it off asks first, Cancel focused; Cancel leaves it on. Turning it on asks nothing.
    controls: () => toggle(settings.autoDeleteWorktrees, 'Automatically delete old worktrees', async (checked, node) => {
      if (!checked) {
        const ok = await shell.dialog({ title: 'Turn off automatic worktree deletion?', body: el('p', { class: 'dialog-body' }, 'Old worktrees stay on disk until their chats are archived or deleted.'), submit: 'Turn off', focusCancel: true });
        if (!ok) { node.checked = true; return; }
      }
      await saveEngine(rowOf('auto-delete-worktrees'), { autoDeleteWorktrees: checked });
    }),
  };
  // A whole number of 1 or more, with no upper bound, editable while the switch is off; the engine is the one judge of it.
  const keep = {
    id: 'worktrees-to-keep', title: 'Worktrees to keep', sharedKey: 'worktreesToKeep', tip: 'Older worktrees are deleted automatically. Pinned or active chats keep theirs.',
    keywords: 'worktrees keep count limit number recent older deleted automatically pinned active',
    controls: () => {
      const input = el('input', { type: 'number', class: 'input', min: '1', step: '1', value: String(settings.worktreesToKeep), 'aria-label': 'Worktrees to keep' });
      input.addEventListener('change', () => saveEngine(rowOf('worktrees-to-keep'), { worktreesToKeep: Number(input.value) }));
      return el('span', { class: 'settings-number' }, input);
    },
  };
  return [{ heading: 'Worktrees', rows: [root, prefix, upstreamRefreshRow()] }, { heading: 'Worktree cleanup', rows: [askRow(), auto, keep] }, { rows: managedWorktreeRows() }];
}
// Consolidated Git & Worktrees page.
function gitPage() {
  if (settingsHost && !selectedSettings()) return [{ rows: [], note: unreadable('git') }];
  const wt = worktreesPage();
  return [
    { heading: 'Git & Pull Requests', rows: [gitRows.review(), gitRows.instructions(), gitRows.draft(), gitRows.merge(), ...reviewPreferences()] },
    ...wt,
  ];
}

// ---- Connections -----------------------------------------------------------------------------------------------------
// Each connection's row: its name and its host, its state in words, Connect where it applies, the switch and ⋯.
let awaitingFolder = null;
const connections = () => poly.state.connections || [];
// A row's state in words, and why where it failed: the machine's one table (`final-sidebar/shared.js` `machineState`).
function stateWords(status) {
  const { word, why } = machineState(status);
  return why ? [word, why] : [word];
}
// A machine's acts are `machines.js`'s, one set for this page, the sidebar and the status bar; here a failure is said on
// the host's row, and the page is drawn again after a change.
const machineOptions = status => ({ fail: message => rowOf(`connection:${status.id}`)?.showError(message), after: () => draw('connections'), tell });
// ---- Appearance helpers: Status bar, Sidebar, Font picker, Snippets, Colors -----------------------------------------
function themeCardSheet() {
  if (!document.getElementById('theme-cards-sheet')) document.head.append(el('link', { id: 'theme-cards-sheet', rel: 'stylesheet', href: './final-settings/theme-cards.css' }));
}
function shortcutSearch(field) {
  let recording = false;
  let stopRecording = null;
  let loneMod = null;
  let spoiled = false;
  const heard = event => {
    if (event.key === 'Escape') { setRecording(false); return; }
    if (MODIFIER_KEY_NAMES.has(event.key)) {
      const mods = shell.isMac
        ? [event.ctrlKey && '⌃', event.altKey && '⌥', event.shiftKey && '⇧', event.metaKey && '⌘'].filter(Boolean)
        : [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta'].filter(Boolean);
      if (mods.length === 1 && Object.hasOwn(MODIFIER_CODE_LABELS, event.code) && !loneMod) { loneMod = event.code; spoiled = false; }
      else if (mods.length > 1) spoiled = true;
      field.placeholder = mods.length ? `Listening: ${mods.join(' ')} + …` : 'Press shortcut to search…';
      return;
    }
    if (loneMod) spoiled = true;
    const key = specOf(event);
    if (key) { keyFilter = labels(key); field.value = keyFilter; filterKeys(); setRecording(false); }
  };
  const heardUp = event => {
    if (loneMod && event.code === loneMod) {
      if (!spoiled && Object.hasOwn(MODIFIER_CODE_LABELS, loneMod)) {
        keyFilter = labels(`hold:${loneMod}`);
        field.value = keyFilter;
        filterKeys();
        setRecording(false);
      }
      loneMod = null;
      spoiled = false;
    }
  };
  const setRecording = value => {
    recording = value; capturing = value ? 'search' : null;
    loneMod = null; spoiled = false;
    stopRecording?.();
    stopRecording = value ? recordKeys(heard, { onKeyUp: heardUp, allowModifiers: true }) : null;
    capture.setAttribute('aria-pressed', String(recording));
    field.placeholder = recording ? 'Press shortcut to search…' : 'Search shortcuts by name or key…';
    field.readOnly = recording;
  };
  const capture = button('Search by keys', () => {
    setRecording(!recording); field.focus();
  }, { 'aria-pressed': 'false' });
  capture.addEventListener('mousedown', event => event.preventDefault());
  field.addEventListener('blur', () => { if (recording) setRecording(false); });
  disposers.get('keys')?.push(() => { if (recording) setRecording(false); });
  return capture;
}
// Status bar item visibility synced with `status-bar.js`'s right-click menu via `status-bar.items` (`readStatusBarItems`
// handles migrating older saved configurations).
const STATUS_BAR_DEFAULTS = { machine: true, git: true, attention: true, ports: true, terminals: true, agents: true, model: true, context: true, usage: true };
const STATUS_BAR_MINIMAL = { machine: true, git: false, attention: false, ports: false, terminals: false, agents: false, model: false, context: false, usage: true };
const STATUS_BAR_ITEMS = [
  ['machine', 'Machine'],
  ['git', 'Git branch & changes'],
  ['attention', 'Activity'],
  ['ports', 'Ports'],
  ['terminals', 'Terminals'],
  ['agents', 'Sub-agents'],
  ['model', 'Model & permissions'],
  ['context', 'Context'],
  ['usage', 'Usage'],
];
let syncingStatusBar = false;
function statusBarPresetOf(items) {
  if (STATUS_BAR_ITEMS.every(([key]) => items[key] === STATUS_BAR_DEFAULTS[key])) return 'full';
  if (STATUS_BAR_ITEMS.every(([key]) => items[key] === STATUS_BAR_MINIMAL[key])) return 'minimal';
  return 'custom';
}
function writeStatusBarItems(next) {
  syncingStatusBar = true;
  try {
    poly.store.set('status-bar.items', next);
    shell.emit('prefs', { key: 'status-bar.items' });
  } finally { syncingStatusBar = false; }
}
// Sidebar display preferences synced two-way with `sidebar.js` via `poly.store` + `prefs`.
const SIDEBAR_PREF_KEYS = new Set([
  'pinned-style', 'pinned-grouped', 'pinned-order', 'pinned-project', 'pinned-tags', 'pinned-time',
  'show-pinned-in-projects', 'show-tag-bar', 'row-tags', 'row-worktree', 'sidebar-working-sides',
  'worktrees-empty', 'translucent-sidebar',
]);
let syncingSidebarPref = false;
function writeSidebarPref(key, value) {
  syncingSidebarPref = true;
  try {
    poly.store.set(key, value);
    shell.emit('prefs', { key });
  } finally { syncingSidebarPref = false; }
}
function readPinnedStyle() {
  const saved = poly.store.get('pinned-style', null);
  if (saved === 'tall' || saved === 'compact') return saved;
  return (poly.store.get('sidebar-details', null) || {}).pinned === 'on' ? 'tall' : 'compact';
}
function readPinnedGrouped() {
  const saved = poly.store.get('pinned-grouped', null);
  if (saved !== null) return saved === true;
  return poly.store.get('pinned-order', null) === 'project';
}
const readPinnedOrder = () => (poly.store.get('pinned-order', 'manual') === 'recent' ? 'recent' : 'manual');
function readRowWorktree() {
  const saved = poly.store.get('row-worktree', null);
  if (saved === 'worktrees' || saved === 'always' || saved === 'off') return saved;
  const legacy = poly.store.get('show-worktree', null);
  if (legacy === true) return 'always';
  if (legacy === false) return 'off';
  return 'worktrees';
}
function sidebarRows() {
  return [{
    id: 'pinned-style', title: 'Pinned style',
    keywords: 'sidebar pinned style compact tall one line two lines layout density details',
    controls: () => select([['compact', 'Compact (1 line)'], ['tall', 'Tall (2 lines)']], readPinnedStyle(),
      value => writeSidebarPref('pinned-style', value), 'Pinned style'),
  }, {
    id: 'pinned-grouped', title: 'Pinned grouping',
    keywords: 'sidebar pinned group grouping folder project flat projects layout',
    controls: () => select([['flat', 'Flat'], ['grouped', 'Group by project']], readPinnedGrouped() ? 'grouped' : 'flat',
      value => { writeSidebarPref('pinned-grouped', value === 'grouped'); draw('appearance'); }, 'Pinned grouping'),
  }, {
    id: 'pinned-order', title: 'Pinned order',
    keywords: 'sidebar pinned order sort manual drag recent',
    controls: () => select([['manual', 'Manual'], ['recent', 'Most recent']], readPinnedOrder(),
      value => writeSidebarPref('pinned-order', value), 'Pinned order'),
  }, {
    id: 'pinned-project', title: 'Show project on pinned rows',
    tip: 'Show the project folder name on flat pinned rows (disabled while Pinned grouping is Group by project)',
    keywords: 'sidebar pinned project folder name flat rows',
    controls: () => {
      const grouped = readPinnedGrouped();
      const node = toggle(poly.store.get('pinned-project', true) !== false, 'Show project on pinned rows',
        value => writeSidebarPref('pinned-project', value));
      node.disabled = grouped;
      if (grouped) node.title = 'Applies only when Pinned grouping is Flat';
      return node;
    },
  }, {
    id: 'pinned-tags', title: 'Show tags on pinned rows',
    keywords: 'sidebar pinned tags labels badges chips rows',
    controls: () => toggle(poly.store.get('pinned-tags', true) !== false, 'Show tags on pinned rows',
      value => writeSidebarPref('pinned-tags', value)),
  }, {
    id: 'pinned-time', title: 'Show time on pinned rows',
    keywords: 'sidebar pinned time dates age timestamps rows',
    controls: () => toggle(poly.store.get('pinned-time', true) !== false, 'Show time on pinned rows',
      value => writeSidebarPref('pinned-time', value)),
  }, {
    id: 'show-pinned-in-projects', title: 'Also show pinned in regular list',
    keywords: 'sidebar pinned projects folder regular list duplicate show',
    controls: () => toggle(poly.store.get('show-pinned-in-projects', false) === true, 'Also show pinned in regular list',
      value => writeSidebarPref('show-pinned-in-projects', value)),
  }, {
    id: 'show-tag-bar', title: 'Show tag bar',
    tip: 'Show the quick-filter tag strip at the top of the sidebar when tags exist',
    keywords: 'sidebar tag bar strip quick filter tags labels',
    controls: () => toggle(poly.store.get('show-tag-bar', true) !== false, 'Show tag bar',
      value => writeSidebarPref('show-tag-bar', value)),
  }, {
    id: 'row-tags', title: 'Sidebar tags',
    tip: 'Compact: single-row tag bar (+N) and one row of rounded color pills per session; Full: all tags wrapped at top and full tag pills on their own row',
    keywords: 'sidebar tags labels badges chips squares compact full off regular rows chats',
    controls: () => {
      const raw = poly.store.get('row-tags', 'compact');
      const current = raw === false || raw === 'off' ? 'off' : raw === 'full' ? 'full' : 'compact';
      return select([['off', 'Off'], ['compact', 'Compact'], ['full', 'Full']], current,
        value => writeSidebarPref('row-tags', value), 'Sidebar tags');
    },
  }, {
    id: 'tags', title: 'Tags',
    hint: () => {
      const tags = poly.state.settings?.tags || [];
      return tags.length ? `${tags.length} ${tags.length === 1 ? 'tag' : 'tags'}` : 'No tags';
    },
    keywords: 'sidebar tags labels colors manage edit create delete',
    controls: () => button('Manage tags…', () => poly.commands.run('tags.edit')),
  }, {
    id: 'row-worktree', title: 'Worktree line',
    keywords: 'sidebar worktree worktrees branch line rows chats',
    controls: () => select([['worktrees', 'Worktrees only'], ['always', 'Always'], ['off', 'Off']], readRowWorktree(),
      value => writeSidebarPref('row-worktree', value), 'Worktree line'),
  }, {
    id: 'sidebar-working-sides', title: 'Working side chats',
    tip: 'Off: rolls active or waiting side chats onto their parent row; on: shows nested rows',
    keywords: 'sidebar working side chats sub-agents running nested',
    controls: () => toggle(poly.store.get('sidebar-working-sides', true) !== false, 'Working side chats',
      value => writeSidebarPref('sidebar-working-sides', value)),
  }, {
    id: 'worktrees-empty', title: 'Empty worktrees',
    tip: 'Show worktrees with no chats in Worktrees view',
    keywords: 'sidebar worktree worktrees empty worktrees no chats view',
    controls: () => toggle(poly.store.get('worktrees-empty', true) !== false, 'Empty worktrees',
      value => writeSidebarPref('worktrees-empty', value)),
  }, {
    id: 'translucent-sidebar', title: 'Translucent sidebar',
    keywords: 'appearance transparency sidebar translucent backdrop vibrancy',
    controls: () => toggle(poly.store.get('translucent-sidebar', false) === true, 'Translucent sidebar', value => {
      syncingSidebarPref = true;
      try { appearancePreference('translucent-sidebar', value); }
      finally { syncingSidebarPref = false; }
    }),
  }];
}
// Codex desktop's 75-theme catalog; keep the existing palettes and choices intact.
function appearanceRows() {
  // Keep per-theme colour overrides tucked behind the "Customize…" dialog rather than expanded inline.
  return [{ id: 'theme-colors', title: 'Colors', keywords: 'appearance accent background surface foreground ink contrast preset customize colors',
    hint: ['light', 'dark'].some(mode => Object.keys(poly.store.get(`colors-${mode}`, {}) || {}).length) ? 'Customized' : '',
    controls: () => button('Customize…', () => customizeColors()),
  }, { id: 'status-bar', title: 'Status bar',
    keywords: 'appearance status bar footer bottom machine git branch activity needs you working ports terminals sub-agents model effort context usage show hide minimal full',
    // Status bar visibility toggle, synced with `status-bar.js`.
    controls: () => {
      const on = poly.store.get('status-bar', true) !== false;
      const items = readStatusBarItems();
      const preset = statusBarPresetOf(items);
      const options = [['full', 'Full'], ['minimal', 'Minimal'], ...(preset === 'custom' ? [['custom', 'Custom']] : [])];
      const presetControl = on ? select(options, preset, value => {
        if (value === 'full') { writeStatusBarItems({ ...STATUS_BAR_DEFAULTS }); draw('appearance'); }
        else if (value === 'minimal') { writeStatusBarItems({ ...STATUS_BAR_MINIMAL }); draw('appearance'); }
      }, 'Status bar preset') : null;
      if (presetControl) presetControl.classList.add('settings-status-preset');
      const mainToggle = toggle(on, 'Status bar', value => {
        syncingStatusBar = true;
        try { poly.store.set('status-bar', value); shell.emit('prefs', { key: 'status-bar' }); }
        finally { syncingStatusBar = false; }
        draw('appearance');
      });
      return [presetControl, mainToggle];
    },
    body: () => {
      if (poly.store.get('status-bar', true) === false) return null;
      const current = readStatusBarItems();
      const syncPreset = next => {
        const sel = rowOf('status-bar')?.querySelector('.settings-status-preset select');
        if (!sel) return;
        const nextPreset = statusBarPresetOf(next);
        let customOpt = sel.querySelector('option[value="custom"]');
        if (nextPreset === 'custom' && !customOpt) { customOpt = el('option', { value: 'custom' }, 'Custom'); sel.append(customOpt); }
        else if (nextPreset !== 'custom' && customOpt) customOpt.remove();
        sel.value = nextPreset;
      };
      return el('div', { class: 'settings-status-items', role: 'group', 'aria-label': 'Status bar items' },
        ...STATUS_BAR_ITEMS.map(([key, label]) => {
          const box = el('input', { type: 'checkbox', checked: current[key], 'aria-label': label });
          box.addEventListener('change', () => {
            const next = { ...readStatusBarItems(), [key]: box.checked };
            writeStatusBarItems(next);
            syncPreset(next);
          });
          return el('label', { class: 'settings-status-item' }, box, label);
        }));
    },
  }, { id: 'reduce-motion', title: 'Reduce motion', keywords: 'appearance animation accessibility system',
    controls: () => select([['system', 'System'], ['on', 'On'], ['off', 'Off']], poly.store.get('reduce-motion', 'system'),
      value => appearancePreference('reduce-motion', value), 'Reduce motion'),
  }, { id: 'reset-appearance', title: 'Reset appearance', keywords: 'appearance reset default',
    controls: () => button('Reset…', async () => {
      if (!await poly.ui.confirm({ title: 'Reset appearance?', body: 'Restore the default themes, fonts and appearance preferences.', confirm: 'Reset' })) return;
      syncingAppearance = true;
      try {
        for (const key of [...SHARED_FONTS, 'theme-light', 'theme-dark', 'colors-light', 'colors-dark', 'reduce-motion', 'translucent-sidebar', 'increase-contrast', 'agent-marks', 'chat-style', 'css-snippets']) prefer(key, undefined);
      } finally {
        syncingAppearance = false;
      }
      document.dispatchEvent(new CustomEvent('poly-theme', { detail: 'system' }));
      document.dispatchEvent(new CustomEvent('poly-snippets'));
      shell.emit('prefs', { key: 'code-font' }); draw('appearance'); tell('Appearance reset');
    }),
  }, { id: 'ui-font-size', title: 'UI font size', section: 'fonts', keywords: 'appearance font size text',
    // Drawn again after a change: the chat font size shows the UI font size's while none is set.
    controls: () => pixels(Math.max(12, Number(poly.store.get('ui-font-size', 14)) || 14), 12, 24, 'UI font size', value => { appearancePreference('ui-font-size', value); draw('appearance'); }, 0.5),
  }, ...['ui', 'content'].map(kind => {
    const title = kind === 'ui' ? 'UI font' : 'Content font';
    return {
      id: `${kind}-font`, title, section: 'fonts', keywords: 'appearance font family typeface',
      controls: () => fontControl({
        value: poly.store.get(`${kind}-font`, '') || '', placeholder: 'System', label: title, mono: false,
        onChange: value => appearancePreference(`${kind}-font`, value),
      }),
    };
  }), {
    id: 'chat-font-size', title: 'Chat font size', section: 'fonts', keywords: 'appearance font size chat message text conversation reply reading',
    // The conversation's reading text (`theme.js` `--text-reading`). Until the person sets it, it is the UI font size's, which the control shows.
    hint: poly.store.get('chat-font-size') === null ? 'Same as UI font size' : '',
    controls: () => pixels(chatSize(), 12, 24, 'Chat font size', value => { appearancePreference('chat-font-size', value); draw('appearance'); }, 0.5),
  }];
}
// Fallback font presets for the browser backup where macOS `NSFontManager` is unavailable.
const FALLBACK_UI_FONTS = ['SF Pro', 'Inter', 'Helvetica Neue', 'Avenir Next', 'Georgia', 'New York', 'Atkinson Hyperlegible', 'OpenDyslexic'];
const FALLBACK_MONO_FONTS = ['SF Mono', 'JetBrains Mono', 'Fira Code', 'Berkeley Mono', 'Geist Mono', 'Cascadia Code', 'Menlo', 'Monaco', 'Courier New'];
let installedFontsPromise = null;
let syncingAppearance = false;
let activeFontPicker = null;
function closeFontPicker(restoreFocus = false) {
  if (!activeFontPicker) return;
  const current = activeFontPicker;
  activeFontPicker = null;
  current.close(restoreFocus);
}
function loadInstalledFonts(mono) {
  const fallback = mono ? FALLBACK_MONO_FONTS : FALLBACK_UI_FONTS;
  const handler = window.webkit?.messageHandlers?.appearance;
  if (!handler) return Promise.resolve(fallback);
  if (!installedFontsPromise) {
    installedFontsPromise = handler.postMessage({ action: 'fonts' })
      .then(result => (Array.isArray(result?.families) && result.families.length ? result.families : null))
      .catch(() => { installedFontsPromise = null; return null; });
  }
  return installedFontsPromise.then(list => list || fallback);
}
// Free-text font family input paired with a searchable installed-font picker (`NSFontManager` in the Mac app).
function fontControl({ value, placeholder, label, mono, onChange }) {
  const input = el('input', { class: 'input settings-font-input', value, placeholder, autocomplete: 'off', 'aria-label': label });
  input.spellcheck = false;
  const commit = next => {
    const trimmed = next.trim();
    if (input.value !== trimmed) input.value = trimmed;
    onChange(trimmed);
  };
  input.addEventListener('change', () => commit(input.value));
  const trigger = el('button', {
    type: 'button', class: 'btn settings-font-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
    'aria-label': `Choose ${label}`, title: 'Choose installed font',
  }, icon('chevron-down'));
  let openTicket = 0;
  trigger.addEventListener('click', async () => {
    if (activeFontPicker?.anchor === trigger) { closeFontPicker(true); return; }
    closeFontPicker(false);
    const ticket = ++openTicket;
    const families = await loadInstalledFonts(mono);
    if (ticket !== openTicket || !trigger.isConnected) return;
    openFontPicker(trigger, { families, current: input.value.trim(), placeholder, mono, onPick: chosen => { commit(chosen); trigger.focus({ preventScroll: true }); } });
  });
  return el('div', { class: 'settings-font-pick' }, input, trigger);
}
function openFontPicker(anchor, { families, current, placeholder, mono, onPick }) {
  closeFontPicker(false);
  const pop = el('div', { class: 'menu settings-font-menu', role: 'dialog', 'aria-label': 'Installed fonts', popover: 'manual' });
  const search = el('input', { type: 'search', class: 'input', placeholder: 'Filter fonts…', 'aria-label': 'Filter fonts', autocomplete: 'off' });
  search.spellcheck = false;
  const list = el('div', { class: 'settings-font-menu-list', role: 'listbox' });
  pop.append(el('div', { class: 'settings-font-menu-head' }, search), list);
  let closed = false;
  const onOutside = event => {
    if (pop.contains(event.target) || anchor.contains(event.target)) return;
    close(false);
  };
  const onDismiss = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  };
  const close = (restoreFocus = false) => {
    if (closed) return;
    closed = true;
    if (activeFontPicker?.pop === pop) activeFontPicker = null;
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onDismiss, true);
    anchor.setAttribute('aria-expanded', 'false');
    if (pop.matches(':popover-open')) pop.hidePopover();
    pop.remove();
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  };
  activeFontPicker = { pop, anchor, close };
  anchor.setAttribute('aria-expanded', 'true');
  const pick = family => { close(false); onPick(family); };
  const makeItem = (name, value) => {
    const active = current.toLowerCase() === value.toLowerCase();
    const check = el('span', { class: 'menu-check' }, active ? icon('check') : null);
    const labelNode = el('span', { class: 'menu-name' }, name);
    if (value) labelNode.style.setProperty('font-family', `${JSON.stringify(value)}, ${mono ? 'var(--mono)' : 'var(--font)'}`);
    return el('button', { type: 'button', class: 'menu-item', role: 'option', 'aria-selected': String(active), onclick: () => pick(value) }, check, el('span', { class: 'menu-label' }, labelNode));
  };
  const defaultLabel = `${placeholder} (default)`;
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const matched = q ? families.filter(name => name.toLowerCase().includes(q)) : families;
    const nodes = [];
    if (!q || defaultLabel.toLowerCase().includes(q)) nodes.push(makeItem(defaultLabel, ''));
    for (const family of matched) nodes.push(makeItem(family, family));
    if (!nodes.length) list.replaceChildren(el('p', { class: 'settings-snippets-empty settings-font-menu-empty' }, 'No matching fonts'));
    else list.replaceChildren(...nodes);
  };
  search.addEventListener('input', render);
  pop.addEventListener('keydown', event => {
    const buttons = [...list.querySelectorAll('.menu-item')];
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (document.activeElement === search) buttons[0]?.focus();
      else { const i = buttons.indexOf(document.activeElement); buttons[Math.min(buttons.length - 1, i + 1)]?.focus(); }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const i = buttons.indexOf(document.activeElement);
      if (i <= 0) search.focus();
      else buttons[i - 1]?.focus();
    } else if (event.key === 'Enter' && document.activeElement === search) {
      event.preventDefault();
      buttons[0]?.click();
    }
  });
  pop.addEventListener('toggle', event => {
    if (event.newState === 'closed') close(false);
  });
  render();
  document.body.append(pop);
  pop.showPopover();
  poly.ui.place(pop, anchor);
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onDismiss, true);
  search.focus({ preventScroll: true });
}
// Obsidian-style CSS snippets manager: lists `.css` files in `<dataDir>/snippets/`, toggles each live, reloads without restart.
function snippetsRow() {
  let list = null;
  let alive = false;
  let seq = 0;
  const readEnabled = () => {
    const raw = poly.store.get('css-snippets', []);
    return Array.isArray(raw) ? raw.filter(item => typeof item === 'string') : [];
  };
  const setEnabled = next => {
    poly.store.set('css-snippets', next);
    document.dispatchEvent(new CustomEvent('poly-snippets'));
  };
  const render = data => {
    if (!alive || !list) return;
    const hint = rowOf('css-snippets')?.querySelector('.setting-hint');
    if (hint && data?.dir) hint.replaceChildren(cutPath(data.dir));
    const files = Array.isArray(data?.snippets) ? data.snippets : [];
    const enabled = new Set(readEnabled());
    if (!files.length) {
      list.replaceChildren(el('p', { class: 'settings-snippets-empty' }, 'Add .css files to the snippets folder, then click Reload.'));
      return;
    }
    list.replaceChildren(...files.map(name => el('div', { class: 'settings-snippet-row' },
      el('span', { class: 'settings-snippet-name', title: name }, name),
      toggle(enabled.has(name), `Enable ${name}`, checked => {
        const next = new Set(readEnabled());
        if (checked) next.add(name); else next.delete(name);
        setEnabled([...next]);
      }))));
  };
  const refresh = async (reloadLinks = false) => {
    const ticket = ++seq;
    try {
      const data = await poly.get('/api/appearance/snippets');
      if (ticket !== seq) return;
      render(data);
      if (reloadLinks) {
        document.dispatchEvent(new CustomEvent('poly-snippets', { detail: { reload: true } }));
        tell('CSS snippets reloaded');
      }
    } catch (error) {
      if (ticket === seq && alive && list) list.replaceChildren(el('p', { class: 'settings-snippets-empty' }, error.message));
    }
  };
  return {
    id: 'css-snippets', title: 'CSS snippets', hint: '~/.poly/snippets',
    keywords: 'css snippets custom stylesheet appearance theme style overrides herdr obsidian',
    controls: () => [
      button('Reload', () => refresh(true)),
      button('Open folder', async () => {
        const ticket = ++seq;
        try {
          const data = await poly.post('/api/appearance/snippets/open', {});
          if (ticket === seq) render(data);
        } catch (error) {
          shell.fail(error);
        }
      }),
    ],
    body: () => {
      list = el('div', { class: 'settings-snippets-list' }, el('p', { class: 'settings-snippets-empty' }, 'Loading…'));
      alive = true;
      disposers.get('appearance')?.push(() => { alive = false; });
      refresh(false);
      return list;
    },
  };
}
// The chat font size shown: the person's, else the UI font size's, which the conversation's text takes until they choose one.
const chatSize = () => Math.max(12, Number(poly.store.get('chat-font-size')) || Number(poly.store.get('ui-font-size', 14)) || 14);
function appearancePreference(key, value) {
  prefer(key, value);
  document.dispatchEvent(new CustomEvent('poly-theme', { detail: {} }));
}
const SHARED_FONTS = ['ui-font', 'content-font', 'chat-font-size', 'code-font', 'code-font-size', 'ui-font-size'];
function checkColors(colors) {
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) throw new Error('Invalid theme colors');
  for (const [key, value] of Object.entries(colors)) {
    if (key === 'contrast' ? typeof value !== 'number' || value < 0 || value > 100
      : !['accent', 'surface', 'ink'].includes(key) || typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`Invalid theme color: ${key}`);
  }
  return colors;
}
// Mode colour customization dialog: native colour swatches for accent, background, and text, accent presets, contrast
// readout, and reset to theme defaults. Each swatch previews the active theme colour until overridden.
function customizeColors() {
  let mode = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const body = el('div', { class: 'settings-colors' });
  const NAMES = { accent: 'Accent', surface: 'Background', ink: 'Text' };
  const TOKENS = { accent: '--accent', surface: '--bg', ink: '--text' };
  const presets = [['#0066cc', 'Blue'], ['#22863a', 'Green'], ['#b08800', 'Yellow'], ['#d15796', 'Pink'], ['#d56a16', 'Orange'],
    ['#8250df', 'Purple'], ['#000000', 'Black'], ['#ffffff', 'White']];
  const asHex = value => {
    const probe = el('span', { hidden: true });
    document.body.append(probe); probe.style.color = value; const rgb = getComputedStyle(probe).color; probe.remove();
    // `rgb(…)`, or `color(srgb …)` in 0 to 1 for a mixed colour.
    const scale = rgb.startsWith('color(') ? 255 : 1;
    const parts = rgb.match(/\d*\.?\d+/g)?.slice(0, 3).map(Number) || [0, 0, 0];
    return `#${parts.map(part => Math.min(255, Math.round(part * scale)).toString(16).padStart(2, '0')).join('')}`;
  };
  const save = (key, value) => {
    const next = { ...(poly.store.get(`colors-${mode}`, {}) || {}) };
    if (value === '' || value === undefined) delete next[key]; else next[key] = value;
    appearancePreference(`colors-${mode}`, checkColors(next));
    paint();
  };
  const segmented = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Mode' });
  for (const [value, label] of [['light', 'Light'], ['dark', 'Dark']]) segmented.append(el('button', { type: 'button', 'aria-pressed': String(mode === value), dataset: { value },
    onclick: () => { mode = value; for (const node of segmented.children) node.setAttribute('aria-pressed', String(node.dataset.value === mode)); paint(); } }, label));
  function paint() {
    const colors = poly.store.get(`colors-${mode}`, {}) || {};
    // A mode not on screen shows its own values only where the person set them.
    const live = (document.documentElement.dataset.theme || 'dark') === mode;
    const rows = ['accent', 'surface', 'ink'].map(key => {
      const swatch = el('input', { type: 'color', value: colors[key] || (live ? asHex(getComputedStyle(document.documentElement).getPropertyValue(TOKENS[key]).trim()) : '#808080'), 'aria-label': `${NAMES[key]} color` });
      swatch.addEventListener('change', () => save(key, swatch.value));
      const extra = key === 'accent' ? el('button', { type: 'button', class: 'btn', 'aria-haspopup': 'menu', onclick: event => poly.ui.menu(event.currentTarget,
        presets.map(([value, name]) => ({ label: name, checked: colors.accent === value, run: () => save('accent', value) }))) }, 'Presets', icon('chevron-down')) : null;
      return el('div', { class: 'setting' }, el('div', { class: 'setting-text' }, el('span', { class: 'setting-name' }, NAMES[key]),
        colors[key] ? null : el('span', { class: 'setting-hint' }, 'The theme’s')),
        el('div', { class: 'setting-control' }, extra, swatch, colors[key] ? button('Reset', () => save(key, '')) : null));
    });
    const contrast = el('input', { type: 'range', min: '0', max: '100', value: String(colors.contrast ?? 50), 'aria-label': 'Contrast' });
    contrast.addEventListener('change', () => save('contrast', Number(contrast.value)));
    rows.push(el('div', { class: 'setting' }, el('div', { class: 'setting-text' }, el('span', { class: 'setting-name' }, 'Contrast')), el('div', { class: 'setting-control' }, contrast)));
    body.replaceChildren(el('div', { class: 'settings-colors-mode' }, segmented), el('div', { class: 'settings-rows' }, ...rows));
  }
  paint();
  return shell.dialog({ title: 'Colors', className: 'dialog-wide settings-dialog', submit: 'Done', cancel: null, body,
    extra: button('Use theme colors', () => { appearancePreference(`colors-${mode}`, undefined); paint(); }) }).then(() => draw('appearance'));
}
function settingsNavigation() {
  const list = el('div', { class: 'settings-page-list' });
  const shown = visiblePages();
  for (const heading of [...new Set(shown.map(([, , group]) => group))]) {
    const entries = navButtons.filter(node => shown.find(([key]) => key === node.dataset.page)?.[2] === heading);
    if (entries.length) list.append(el('section', null, el('h2', { class: 'settings-nav-heading' }, heading), ...entries));
  }
  // When a remote machine is selected, filter the navigation list to pages that apply to that host.
  clearHost = el('p', { class: 'settings-host-clear' },
    el('button', { type: 'button', onclick: () => chooseScope('all') }, 'All machines'), ' to view all settings');
  if (!isRemoteClient()) list.append(clearHost);
  filterHostPages();
  return el('div', { class: 'settings-navigation' }, list);
}
async function updateConnection(status, patch) {
  rowOf(`connection:${status.id}`)?.showError('');
  return updateMachine(status, patch, machineOptions(status));
}
const turnOff = status => disconnectMachine(status, machineOptions(status));

// ---- Extensions: MCP servers, Plugins, Customize ---------------------------------------------------------------------
// MCP servers & Plugins panels built directly in Settings: `Claude | Codex | Antigravity` always (computer use's agents too,
// `cuaRows`), then each other agent with MCP servers and plugins of its own, where it is installed (`OWN_TABS`), read from
// its own configuration as it reads it (`src/final-machines/integrations.ts`, `ownMcp`, `ownPlugins`).
const HARNESS_TABS = [['claude', 'Claude', 'Claude Code'], ['codex', 'Codex', 'Codex'], ['antigravity', 'Antigravity', 'Antigravity']];
const OWN_TABS = [['opencode', 'OpenCode', 'OpenCode'], ['kilo', 'Kilo', 'Kilo'], ['pi-acp', 'Pi', 'Pi']];
const ownTab = id => OWN_TABS.some(([key]) => key === id);
const shownTabs = () => [...HARNESS_TABS, ...OWN_TABS.filter(([id]) => hostAgentsList().some(agent => agent.id === id && agent.installed))];
const harnessCliName = id => HARNESS_TABS.find(([key]) => key === id)?.[2] || agentName(id);
const capitalize = value => (value ? value[0].toUpperCase() + value.slice(1) : '');
const defaultHarness = () => HARNESS_TABS.find(([id]) => hostAgentsList().some(agent => agent.id === id && agent.installed))?.[0] || 'claude';
const PLUGIN_PAGE = 50;
const integrationHosts = new Map();
const integrationSelectedAgent = { mcp: null, plugins: null };

function agentSwitcher(current, onSelect) {
  const group = el('div', { class: 'segmented settings-agent-tabs', role: 'group', 'aria-label': 'Agent' });
  for (const [id, label, full] of shownTabs()) {
    group.append(el('button', {
      type: 'button', 'aria-pressed': String(current === id), dataset: { value: id }, title: full,
      onclick: () => {
        if (current === id) return;
        current = id;
        for (const node of group.children) node.setAttribute('aria-pressed', String(node.dataset.value === id));
        onSelect(id);
      },
    }, agentMark(id, full), label));
  }
  return group;
}

function editMcpDialog(agentId, server, { projectSelected = false, save }) {
  const fields = new Map();
  const field = (key, label, value = '', { multiline = false, placeholder = '' } = {}) => {
    const input = el(multiline ? 'textarea' : 'input', {
      class: 'input', 'aria-label': label, value: value || '', placeholder, autocomplete: 'off',
      ...(multiline ? { rows: '3' } : {}),
    });
    input.spellcheck = false;
    fields.set(key, input);
    return el('label', { class: 'field' }, label, input);
  };
  const boxed = node => el('span', { class: 'select-box' }, node, icon('chevron-down'));
  const original = server?.config || {};
  const isCodex = agentId === 'codex';
  const pairs = value => Object.entries(value || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  const existingHeaders = original.headers || original.http_headers || {};
  const type = el('select', { 'aria-label': 'Transport' }, el('option', { value: 'stdio' }, 'STDIO'), el('option', { value: 'http' }, 'HTTP'));
  type.value = original.url ? 'http' : 'stdio';
  const showScope = !server && agentId === 'claude' && projectSelected;
  const scopeSelect = showScope ? el('select', { 'aria-label': 'Scope' },
    el('option', { value: 'user' }, 'User (~/.claude.json)'), el('option', { value: 'project' }, 'Project (.mcp.json)')) : null;
  const stdio = el('div', { class: 'mcp-section' },
    field('command', 'Command', original.command, { placeholder: 'npx' }),
    field('args', 'Arguments (one per line)', (original.args || []).join('\n'), { multiline: true }),
    field('env', 'Environment (NAME=value, one per line)', pairs(original.env), { multiline: true }),
    ...(isCodex || original.cwd ? [field('cwd', 'Working directory', original.cwd)] : []),
    ...(isCodex || original.env_vars?.length ? [field('env_vars', 'Environment passthrough (one name per line)',
      (original.env_vars || []).map(value => (typeof value === 'string' ? value : value.name)).join('\n'), { multiline: true })] : []));
  const http = el('div', { class: 'mcp-section' },
    field('url', 'URL', original.url, { placeholder: 'https://example.com/mcp' }),
    field('headers', 'Headers (Name=value, one per line)', pairs(existingHeaders), { multiline: true }),
    ...(isCodex || original.env_http_headers ? [field('env_http_headers', 'Headers from environment (Header=ENV_NAME)', pairs(original.env_http_headers), { multiline: true })] : []),
    ...(isCodex || original.bearer_token_env_var ? [field('bearer_token_env_var', 'Bearer token environment variable', original.bearer_token_env_var)] : []));
  const syncTransport = () => { stdio.hidden = type.value !== 'stdio'; http.hidden = type.value !== 'http'; };
  type.addEventListener('change', syncTransport);
  syncTransport();
  const nameRow = field('name', 'Name', server?.name || '', { placeholder: 'my-server' });
  fields.get('name').disabled = Boolean(server);
  const rawLines = key => (fields.get(key)?.value || '').split('\n').filter(line => line.trim().length);
  const lines = key => rawLines(key).map(line => line.trim());
  const mapping = key => {
    const keys = new Set();
    return Object.fromEntries(rawLines(key).map(line => {
      const at = line.indexOf('=');
      if (at < 1) throw new Error('Use NAME=value, one entry per line.');
      const k = line.slice(0, at).trim();
      if (!k || keys.has(k)) throw new Error(`Rename or remove the duplicate or empty key “${k}”.`);
      keys.add(k);
      return [k, line.slice(at + 1)];
    }));
  };
  return shell.dialog({
    title: server ? `Edit ${server.name}` : `Add ${harnessCliName(agentId)} MCP server`,
    submit: 'Save', className: 'dialog-wide settings-dialog',
    body: el('div', { class: 'mcp-fields' }, nameRow,
      scopeSelect ? el('label', { class: 'field' }, 'Scope', boxed(scopeSelect)) : null,
      el('label', { class: 'field' }, 'Transport', boxed(type)), stdio, http),
    onSubmit: async () => {
      const name = fields.get('name').value.trim();
      if (!name) throw new Error('Name the MCP server.');
      const value = { ...original };
      for (const key of ['command', 'args', 'env', 'env_vars', 'cwd', 'url', 'headers', 'http_headers', 'env_http_headers', 'bearer_token_env_var']) delete value[key];
      if (type.value === 'stdio') {
        const command = fields.get('command').value.trim();
        if (!command) throw new Error('Give the STDIO command.');
        const args = lines('args');
        const env = mapping('env');
        Object.assign(value, { command, args, ...(isCodex || Object.keys(env).length ? { env } : {}) });
        const cwd = fields.get('cwd')?.value.trim();
        if (cwd) value.cwd = cwd;
        if (fields.has('env_vars')) {
          const envVars = lines('env_vars').map(k => (original.env_vars || []).find(entry => typeof entry === 'object' && entry.name === k) || k);
          if (isCodex || envVars.length) value.env_vars = envVars;
        }
      } else {
        const url = fields.get('url').value.trim();
        if (!url) throw new Error('Give an HTTP URL.');
        const headers = mapping('headers');
        if (isCodex) {
          Object.assign(value, { url, http_headers: headers, env_http_headers: mapping('env_http_headers') });
          const bearer = fields.get('bearer_token_env_var')?.value.trim();
          if (bearer) value.bearer_token_env_var = bearer;
        } else {
          Object.assign(value, { url, ...(Object.keys(headers).length ? { headers } : {}) });
        }
      }
      await save(name, value, scopeSelect ? scopeSelect.value : server?.scope || null);
      return true;
    },
  });
}

function buildIntegrationPanel(kind, connection) {
  const projects = poly.state.projects.filter(project => (project.connection || '') === (connection || ''));
  const project = el('select', { 'aria-label': 'Project scope' }, el('option', { value: '' }, 'No project'),
    ...projects.map(item => el('option', { value: item.id }, item.name)));
  if (poly.state.project && projects.some(item => item.id === poly.state.project.id)) project.value = poly.state.project.id;
  let selectedAgent = integrationSelectedAgent[kind] || defaultHarness();
  // An agent picked before and since gone from this machine's tabs gives way to the first installed.
  if (!shownTabs().some(([id]) => id === selectedAgent)) selectedAgent = defaultHarness();
  integrationSelectedAgent[kind] = selectedAgent;
  const searchField = kind === 'plugins' ? el('input', { class: 'input', type: 'search', placeholder: 'Search plugins', autocomplete: 'off', 'aria-label': 'Search plugins' }) : null;
  const warningsBox = el('div', { class: 'settings-warnings', role: 'status', hidden: true });
  const errorBox = el('div', { class: 'setting-error', role: 'alert', hidden: true });
  const result = el('div', { 'aria-live': 'polite' });
  const shownPlugins = new Map();
  let data = null, generation = 0, busy = false, loading = false;

  const boxed = node => el('span', { class: 'select-box' }, node, icon('chevron-down'));
  const moreMenu = (label, items) => (items.length ? el('button', {
    type: 'button', class: 'icon-btn', title: 'More actions', 'aria-label': `${label} actions`, 'aria-haspopup': 'menu',
    onclick: event => poly.ui.menu(event.currentTarget, items),
  }, icon('more')) : null);
  const address = ({ fresh = false } = {}) => `/api/integrations?${new URLSearchParams({
    kind, agent: selectedAgent,
    ...(connection ? { connection } : {}),
    ...(project.value ? { projectId: project.value } : {}),
    ...(fresh ? { fresh: '1' } : {}),
  })}`;
  const setWarnings = list => {
    const lines = (Array.isArray(list) ? list : []).filter(Boolean);
    warningsBox.hidden = !lines.length;
    warningsBox.replaceChildren(...lines.map(text => el('p', null, text)));
  };
  const setError = (text, retry = false) => {
    errorBox.hidden = !text;
    errorBox.replaceChildren(...[text || null, retry ? ' ' : null, retry ? button('Retry', () => read({ fresh: true })) : null].filter(Boolean));
  };
  const act = async (action, payload = {}) => {
    if (busy) throw new Error('An integration change is still in progress.');
    const actAgent = selectedAgent;
    const actGen = generation;
    busy = true;
    setError('');
    try { return await poly.post(address(), { kind, agent: actAgent, action, ...payload }); }
    catch (error) { if (actAgent === selectedAgent && actGen === generation) setError(error.message); throw error; }
    finally { busy = false; }
  };
  const stillCurrent = (actAgent, actGen) => actAgent === selectedAgent && actGen === generation;
  const applyMcpAnswer = (answer, actAgent, actGen) => {
    if (!stillCurrent(actAgent, actGen)) return true;
    if (answer && Array.isArray(answer.servers)) {
      data = answer;
      setWarnings(data.warnings);
      drawList();
      return true;
    }
    return false;
  };
  const mcpSummary = config => {
    if (config?.url) return String(config.url);
    if (config?.command) return [config.command, ...(Array.isArray(config.args) ? config.args : [])].join(' ');
    return '';
  };
  const entryRow = (headNodes, details, controls) => el('div', { class: 'settings-entry' },
    el('div', { class: 'setting-text' },
      el('div', { class: 'settings-entry-head' }, ...headNodes.filter(Boolean)),
      ...details.filter(Boolean)),
    el('div', { class: 'setting-control' }, ...controls.filter(Boolean)));

  const refreshBtn = el('button', { type: 'button', class: 'icon-btn', title: 'Refresh', 'aria-label': 'Refresh', onclick: () => read({ fresh: true }) }, icon('refresh'));
  const primaryBtn = el('button', { type: 'button', class: 'btn btn-primary' });
  // Another agent's own (`OWN_TABS`): its own `mcp add` where it has one (`data.add`), run in a terminal window where it
  // asks its questions, as Set up… runs a sign-in; else its configuration file (`data.file`), where its MCP servers and plugins
  // are written, opened in Poly's editor as Edit config opens it.
  const ownPrimary = () => {
    const add = kind === 'mcp' ? data?.add : null;
    if (add) {
      const host = connection || '';
      const here = terminalHere(host);
      primaryBtn.replaceChildren(icon('plus'), 'Add server');
      primaryBtn.disabled = !here;
      primaryBtn.title = here ? `Runs ${add}` : 'Host is not connected';
      // Its own questions in a terminal window over Settings (`terminalDialog`), the list read again once it closes.
      primaryBtn.onclick = async () => {
        const cli = harnessCliName(selectedAgent);
        try { await terminalDialog({ title: `Add a ${cli} MCP server${onHost(host)}`, command: add, host, words: `${cli} asks for the server here.` }); }
        catch (error) { setError(error.message); }
        await read({ fresh: true });
      };
      return;
    }
    primaryBtn.replaceChildren('Edit config');
    primaryBtn.disabled = !data?.file;
    if (data?.file) primaryBtn.title = `Open ${data.file.replace(/^\/Users\/[^/]+/, '~')}`;
    primaryBtn.onclick = () => openConfigFile(data.file, null, setError);
  };
  const updatePrimary = () => {
    primaryBtn.disabled = false;
    primaryBtn.removeAttribute('title');
    // Pi's servers are saved through its own `pi mcp add` (`integrations.ts` `ownMcp`), so its form is the others'.
    if (ownTab(selectedAgent) && !(kind === 'mcp' && selectedAgent === 'pi-acp')) return ownPrimary();
    if (kind === 'mcp') {
      primaryBtn.replaceChildren(icon('plus'), 'Add server');
      primaryBtn.onclick = () => editMcpDialog(selectedAgent, null, {
        projectSelected: Boolean(project.value),
        save: async (name, value, scopeVal) => {
          const actAgent = selectedAgent, actGen = generation;
          const answer = await act('save', { name, value, ...(scopeVal ? { scope: scopeVal } : {}), ...(data?.version !== undefined ? { version: data.version } : {}) });
          if (!applyMcpAnswer(answer, actAgent, actGen)) await read();
        },
      });
      return;
    }
    if (selectedAgent === 'antigravity') {
      primaryBtn.replaceChildren(icon('plus'), 'Install plugin');
      primaryBtn.onclick = async () => {
        const target = await poly.ui.prompt({ title: 'Install an Antigravity plugin', value: '', placeholder: 'plugin[@marketplace], a URL or a folder' });
        if (target?.trim()) await act('install', { name: target.trim() }).then(read).catch(() => {});
      };
      return;
    }
    primaryBtn.replaceChildren(icon('plus'), 'Add marketplace');
    primaryBtn.onclick = async () => {
      const source = await poly.ui.prompt({ title: `Add a ${harnessCliName(selectedAgent)} marketplace`, value: '', placeholder: 'owner/repo, a URL or a folder' });
      if (source?.trim()) await act('marketplace-add', { name: source.trim() }).then(read).catch(() => {});
    };
  };

  function drawList() {
    result.replaceChildren();
    if (!data) return;
    const cli = harnessCliName(selectedAgent);
    if (kind === 'mcp') {
      const servers = Array.isArray(data.servers) ? data.servers : [];
      if (!servers.length) { result.append(el('p', { class: 'settings-empty' }, `No configured ${cli} MCP servers.`)); return; }
      const rows = servers.map(server => {
        const config = server.config || {};
        const transport = config.url ? 'HTTP' : 'STDIO';
        const summary = mcpSummary(config);
        const canToggle = server.enabled !== null && server.toggleable !== false && selectedAgent !== 'claude';
        const isEnabled = typeof server.enabled === 'boolean' ? server.enabled : config.enabled !== false;
        const sw = canToggle ? toggle(isEnabled, server.name, async (checked, node) => {
          const actAgent = selectedAgent, actGen = generation;
          node.disabled = true;
          try {
            const answer = await act('toggle', {
              name: server.name, enabled: checked,
              ...(server.scope ? { scope: server.scope } : {}),
              ...(data.version !== undefined ? { version: data.version } : {}),
            });
            if (!applyMcpAnswer(answer, actAgent, actGen)) await read();
          } catch { node.checked = !checked; }
          finally { node.disabled = false; }
        }) : null;
        // Another agent's own server (`OWN_TABS`) is changed where it is written, its configuration file (`server.file`).
        const menuItems = server.editable ? [
          { label: 'Edit…', run: () => editMcpDialog(selectedAgent, server, {
            projectSelected: Boolean(project.value),
            save: async (name, value, scopeVal) => {
              const actAgent = selectedAgent, actGen = generation;
              const answer = await act('save', { name, value, ...(scopeVal ? { scope: scopeVal } : {}), ...(data.version !== undefined ? { version: data.version } : {}) });
              if (!applyMcpAnswer(answer, actAgent, actGen)) await read();
            },
          }) },
          { label: 'Remove…', danger: true, run: async () => {
            if (!await poly.ui.confirm({ title: `Remove ${server.name}?`, body: `Remove this server from ${cli}’s configuration.`, confirm: 'Remove', danger: true })) return;
            const actAgent = selectedAgent, actGen = generation;
            try {
              const answer = await act('remove', {
                name: server.name,
                ...(server.scope ? { scope: server.scope } : {}),
                ...(data.version !== undefined ? { version: data.version } : {}),
              });
              if (!applyMcpAnswer(answer, actAgent, actGen)) await read();
            } catch { /* Error shown in panel. */ }
          } },
        ] : [
          ...(server.file ? [{ label: 'Edit in config', run: () => openConfigFile(server.file, null, setError) }] : []),
          // Pi's, removed through its own `pi mcp remove` (`integrations.ts` `ownMcp`).
          ...(server.removable ? [{ label: 'Remove…', danger: true, run: async () => {
            if (!await poly.ui.confirm({ title: `Remove ${server.name}?`, body: `Remove this server from ${cli}’s configuration.`, confirm: 'Remove', danger: true })) return;
            const actAgent = selectedAgent, actGen = generation;
            try {
              const answer = await act('remove', { name: server.name, ...(server.scope ? { scope: server.scope } : {}) });
              if (!applyMcpAnswer(answer, actAgent, actGen)) await read();
            } catch { /* Error shown in panel. */ }
          } }] : []),
        ];
        return entryRow(
          [el('span', { class: 'setting-name' }, server.name),
            el('span', { class: 'badge' }, transport),
            server.scope ? el('span', { class: 'badge' }, capitalize(server.scope)) : null,
            !canToggle && !isEnabled ? el('span', { class: 'badge' }, 'Disabled') : null,
            !server.editable && !server.file ? el('span', { class: 'badge' }, 'Inherited') : null],
          [summary ? el('span', { class: 'setting-hint one-line', title: summary }, summary) : null],
          [sw, moreMenu(server.name, menuItems)],
        );
      });
      result.append(el('div', { class: 'settings-rows' }, ...rows));
      return;
    }

    // Plugins panel (Claude, Codex, Antigravity)
    const query = (searchField?.value || '').trim().toLowerCase();
    if (selectedAgent === 'codex') {
      const feature = select([['', 'CLI default'], ['true', 'Enabled'], ['false', 'Disabled']],
        typeof data.feature === 'boolean' ? String(data.feature) : '',
        value => act('feature', { value: value === '' ? null : value === 'true', version: data.version }).then(read).catch(() => {}),
        'Plugins in Codex');
      result.append(el('div', { class: 'settings-rows' }, entryRow([el('span', { class: 'setting-name' }, 'Plugins in Codex')], [], [feature])));
    }
    if (data.marketplaces === null) { result.append(el('p', { class: 'settings-empty' }, 'The CLI could not load the plugin catalog.')); return; }
    const marketplaces = Array.isArray(data.marketplaces) ? data.marketplaces : [];
    if (!marketplaces.length) {
      result.append(el('p', { class: 'settings-empty' }, selectedAgent === 'antigravity' ? 'No installed Antigravity plugins.'
        : ownTab(selectedAgent) ? `No ${cli} plugins.` : 'No marketplaces reported by the CLI.'));
      return;
    }
    for (const market of marketplaces) {
      const managed = selectedAgent === 'codex' ? Boolean(market.path) : Boolean(market.configured || market.path);
      const marketActions = managed ? [
        { label: 'Update', run: () => act('marketplace-upgrade', { name: market.name }).then(read).catch(() => {}) },
        { label: 'Remove marketplace…', danger: true, run: async () => {
          const installed = (market.plugins || []).filter(plugin => plugin.installed).map(plugin => plugin.name);
          if (await poly.ui.confirm({
            title: `Remove ${market.name}?`,
            body: `Remove this marketplace from ${cli}.${installed.length ? ` Its installed plugins will be removed: ${installed.join(', ')}.` : ''}`,
            confirm: 'Remove', danger: true,
          })) await act('marketplace-remove', { name: market.name }).then(read).catch(() => {});
        } },
      ] : [];
      result.append(el('div', { class: 'settings-market-head' }, el('h3', null, market.name), moreMenu(market.name, marketActions)));
      const matching = (market.plugins || []).filter(plugin => `${plugin.name} ${plugin.interface?.displayName || ''} ${plugin.interface?.shortDescription || ''}`.toLowerCase().includes(query));
      const count = shownPlugins.get(market.name) || PLUGIN_PAGE;
      if (!matching.length) {
        result.append(el('p', { class: 'settings-empty' }, query ? 'No matching plugins.' : 'No plugins in this marketplace.'));
        continue;
      }
      const rows = matching.slice(0, count).map(plugin => {
        const displayName = plugin.interface?.displayName || plugin.name;
        const usable = plugin.availability !== 'DISABLED_BY_ADMIN';
        const scopeLabel = plugin.scope ? capitalize(plugin.scope) : null;
        const change = (action, nextEnabled = !plugin.enabled) => {
          const actAgent = selectedAgent, actGen = generation;
          return act(action, {
            name: plugin.id, enabled: nextEnabled,
            ...(data.version !== undefined ? { version: data.version } : {}),
            ...(plugin.scope ? { scope: plugin.scope } : {}),
          }).then(async answer => {
            if (!stillCurrent(actAgent, actGen)) return;
            if (answer?.shownCommand?.sha256) {
              const ok = await shell.dialog({
                title: `Install ${displayName}?`, submit: 'Run and install', className: 'settings-dialog',
                body: [el('p', null, 'Its marketplace installs it by running:'), el('pre', { class: 'settings-command' }, el('code', null, answer.shownCommand.command))],
              });
              if (ok) answer = await act('install', { name: plugin.id, accept: answer.shownCommand.sha256 });
              else return;
            }
            if (!stillCurrent(actAgent, actGen)) return;
            await read();
            if (answer?.appsNeedingAuth?.length) setWarnings([...(data?.warnings || []), 'Installed. Some services require sign-in in the native CLI; Poly does not sign in.']);
          });
        };
        const actions = [];
        if (plugin.shareContext?.shareUrl || (plugin.installed && plugin.source?.type === 'local')) {
          actions.push({ label: 'Share…', run: async () => {
            if (!plugin.shareContext?.shareUrl && !await poly.ui.confirm({ title: `Share ${displayName}?`, body: 'Upload this plugin through Codex and create an unlisted share link.', confirm: 'Share' })) return;
            try {
              const shared = await act('share', { name: plugin.id });
              if (shared?.shareUrl) await shell.dialog({
                title: `Share ${displayName}`, submit: 'Done', className: 'settings-dialog',
                body: el('div', { class: 'mcp-fields' },
                  el('input', { class: 'input', readonly: true, value: shared.shareUrl, 'aria-label': 'Share link' }),
                  button('Copy link', () => navigator.clipboard.writeText(shared.shareUrl).then(() => tell('Link copied'), error => setError(error.message)))),
              });
            } catch { /* Error shown in panel. */ }
          } });
        }
        // Another agent's own plugin (`OWN_TABS`) opens where it is named: its configuration file, or its own file.
        if (plugin.file) {
          actions.push({ label: plugin.source?.type === 'file' ? 'Open in Poly' : 'Edit in config', run: () => openConfigFile(plugin.file, null, setError) });
        }
        if (usable && plugin.installed && plugin.removable !== false) {
          actions.push({ label: 'Uninstall…', danger: true, run: async () => {
            if (await poly.ui.confirm({ title: `Uninstall ${displayName}?`, body: `Remove this plugin through ${cli}.`, confirm: 'Uninstall', danger: true })) {
              await change('remove').catch(() => {});
            }
          } });
        }
        const sw = usable && plugin.installed && plugin.toggleable !== false ? toggle(plugin.enabled, displayName, async (checked, node) => {
          node.disabled = true;
          try { await change('toggle', checked); }
          catch { node.checked = !checked; }
          finally { node.disabled = false; }
        }) : null;
        const installBtn = usable && !plugin.installed && plugin.installPolicy !== 'NOT_AVAILABLE'
          ? button('Install', () => change('install').catch(() => {})) : null;
        return entryRow(
          [el('span', { class: 'setting-name' }, displayName),
            !usable ? el('span', { class: 'badge' }, 'Disabled by administrator')
              : plugin.installed ? (scopeLabel ? el('span', { class: 'badge' }, scopeLabel) : null)
              : el('span', { class: 'badge' }, 'Not installed')],
          [plugin.interface?.shortDescription ? el('span', { class: 'setting-hint one-line', title: plugin.interface.shortDescription }, plugin.interface.shortDescription) : null],
          [sw, installBtn, moreMenu(displayName, actions)],
        );
      });
      if (matching.length > count) {
        rows.push(entryRow(
          [el('span', { class: 'setting-hint' }, `${(matching.length - count).toLocaleString()} more`)],
          [],
          [button('Show more', () => { shownPlugins.set(market.name, count + PLUGIN_PAGE); drawList(); })],
        ));
      }
      result.append(el('div', { class: 'settings-rows' }, ...rows));
    }
  }

  async function read({ fresh = false } = {}) {
    const current = ++generation;
    loading = true;
    refreshBtn.setAttribute('aria-busy', 'true');
    data = null;
    setError('');
    setWarnings([]);
    result.replaceChildren(el('p', { class: 'settings-empty' }, 'Loading…'));
    // Another agent's primary action is what its list answers (`ownPrimary`).
    if (ownTab(selectedAgent)) updatePrimary();
    try {
      const answer = await poly.get(address({ fresh }));
      if (current !== generation) return;
      data = answer || {};
      setWarnings(data.warnings);
      drawList();
    } catch (error) {
      if (current !== generation) return;
      result.replaceChildren();
      setError(error.message, true);
    } finally {
      if (current === generation) {
        loading = false;
        refreshBtn.setAttribute('aria-busy', 'false');
        if (ownTab(selectedAgent)) updatePrimary();
      }
    }
  }

  project.addEventListener('change', () => read());
  searchField?.addEventListener('input', () => { shownPlugins.clear(); drawList(); });
  updatePrimary();
  const switcher = agentSwitcher(selectedAgent, next => {
    selectedAgent = next;
    integrationSelectedAgent[kind] = next;
    shownPlugins.clear();
    updatePrimary();
    read();
  });
  const projectFilter = projects.length ? el('label', { class: 'settings-filter' }, 'Project', boxed(project)) : null;
  const actions = el('div', { class: 'settings-bar-actions' }, refreshBtn, primaryBtn);
  const bar = searchField
    ? el('div', { class: 'settings-integration-toolbar' },
      el('div', { class: 'settings-keys-bar' }, switcher, projectFilter),
      el('div', { class: 'settings-keys-bar' }, searchField, actions))
    : el('div', { class: 'settings-keys-bar' }, switcher, projectFilter, actions);
  const node = el('div', { class: 'settings-integration-panel' }, bar, warningsBox, errorBox, result);
  return { node, read };
}

function integrationPanel(kind, connection) {
  const built = buildIntegrationPanel(kind, connection);
  integrationHosts.set(kind, built);
  return built.node;
}
let customizeHost = null;
function customizePanel() {
  customizeHost = buildCustomizePanel({ initialTab: customizeSubTab, onClose: close });
  return customizeHost.node;
}
function refreshIntegrations(kind) {
  const host = integrationHosts.get(kind);
  if (host?.node.isConnected) return host.read();
}
function loadExtensionsTab() {
  if (extensionsTab === 'mcp') return refreshIntegrations('mcp');
  if (extensionsTab === 'plugins') return refreshIntegrations('plugins');
  if (extensionsTab === 'customize') return customizeHost?.node.isConnected ? customizeHost.read() : undefined;
  if (extensionsTab === 'prompts') return readPrompts();
}
function extensionsPage() {
  const tabs = settingsHost ? EXTENSION_TABS.filter(([id]) => id === 'mcp' || id === 'plugins') : EXTENSION_TABS;
  if (!tabs.some(([id]) => id === extensionsTab)) extensionsTab = tabs[0][0];
  const bar = el('div', { class: 'segmented settings-ext-tabs', role: 'tablist', 'aria-label': 'Extensions' },
    ...tabs.map(([id, label]) => el('button', {
      type: 'button', role: 'tab', 'aria-selected': String(extensionsTab === id), 'aria-pressed': String(extensionsTab === id), dataset: { tab: id },
      onclick: () => {
        if (extensionsTab === id) return;
        extensionsTab = id;
        draw('extensions');
        loadExtensionsTab();
      },
    }, label)));
  const tabParts = extensionsTab === 'mcp'
    ? [{ className: 'settings-integration-section', rows: [{ id: 'mcp-servers', title: 'MCP servers', untitled: true, keywords: 'mcp servers integrations tools claude codex antigravity stdio http', body: () => integrationPanel('mcp', settingsHost) }] }]
    : extensionsTab === 'plugins'
      ? [{ className: 'settings-integration-section', rows: [{ id: 'plugins', title: 'Plugins and marketplaces', untitled: true, keywords: 'plugins marketplaces install enable disable share claude codex antigravity', body: () => integrationPanel('plugins', settingsHost) }] }]
      : extensionsTab === 'customize'
        ? [{ className: 'settings-integration-section', rows: [{ id: 'customize', title: 'Customize', untitled: true, keywords: 'customize skills commands sub-agents hooks instructions claude codex antigravity', body: () => customizePanel() }] }]
        : promptsPage();
  return [{ className: 'settings-ext-header', rows: [], note: page ? bar : null }, ...tabParts];
}
// Machine scope: 'all' (shared settings sync across This Mac + connected remotes), 'local' (This Mac only), or a remote
// host's connection id. `settingsHost` stays '' for both 'all' and 'local', and equals the remote id for a specific host.
let settingsScope = 'all';
let settingsHost = '';
// ---- Machine scope & remote host settings ----------------------------------------------------------------------------
const hostSettings = new Map(), hostLoading = new Map();
const isHostLoading = (host = settingsHost) => Boolean(host && (hostLoading.get(host) || 0) > 0);
const hostAddress = (address, host = settingsHost) => host ? `${address}${address.includes('?') ? '&' : '?'}connection=${enc(host)}` : address;
const selectedSettings = () => settingsHost ? withHarnessSettings(hostSettings.get(settingsHost)) : poly.state.settings;
const hostAgentsList = (host = settingsHost) => host ? poly.state.remoteAgents[host] || [] : poly.state.agents;
async function refreshHostAgents(id) {
  const agents = await poly.get(hostAddress('/api/agents', id));
  if (!connectedHosts().some(item => item.id === id)) return;
  poly.state.remoteAgents[id] = agents;
  shell.emit('agents', poly.state.agents);
}
const hasRemoteMachines = () => connections().length > 0;
const connectedHosts = () => connections().filter(item => item.state === 'connected');
const hostNameOf = id => (!id ? 'This Mac' : connections().find(item => item.id === id)?.name || id);
const isAllMachinesScope = () => settingsScope === 'all' && hasRemoteMachines();
const remoteSettingsOf = hostId => (hostId ? hostSettings.get(hostId) || settingsForHost(hostId) || null : poly.state.settings);
const hostLocalOverrides = hostId => {
  const list = remoteSettingsOf(hostId)?.localOverrides;
  return Array.isArray(list) ? list : [];
};
const remotesOverriding = key => connectedHosts().filter(item => hostLocalOverrides(item.id).includes(key));
const isOverriddenOnSelected = key => Boolean(settingsHost && hostLocalOverrides(settingsHost).includes(key));
function warmRemoteSettings() {
  for (const item of connectedHosts()) {
    if (hostSettings.has(item.id)) continue;
    const cached = settingsForHost(item.id);
    if (cached) { hostSettings.set(item.id, cached); continue; }
    void readSettingsForHost(item.id).then(value => {
      if (value) { hostSettings.set(item.id, value); if (page) draw(pageName); }
    }).catch(() => {});
  }
}
// With multiple machines, name the actual target in every provider dialog, even when it's this Mac.
const onHost = host => (host || hasRemoteMachines() ? ` on ${hostNameOf(host)}` : '');
async function readHostSettings(targetHost = settingsHost) {
  const selected = targetHost;
  if (!selected) return shell.readSettings();
  hostLoading.set(selected, (hostLoading.get(selected) || 0) + 1);
  if (page && selected === settingsHost) draw(pageName);
  try {
    const [settings] = await Promise.all([readSettingsForHost(selected, true), refreshHostAgents(selected)]);
    if (settings) hostSettings.set(selected, settings);
  } finally {
    const left = (hostLoading.get(selected) || 1) - 1;
    if (left > 0) hostLoading.set(selected, left); else hostLoading.delete(selected);
  }
}
const HOST_PAGES = new Set(['general', 'agents', 'providers', 'git', 'extensions']);
let scopeWrap = null, scopeTrigger = null, scopeBanner = null, clearHost = null;
function openScopeMenu(anchor) {
  const credentials = pageName === 'providers';
  const remotes = connectedHosts();
  const allRemotes = connections();
  const countDetail = remotes.length ? `This Mac + ${remotes.length} remote${remotes.length === 1 ? '' : 's'}` : 'This Mac · no remotes connected';
  poly.ui.menu(anchor, [
    { heading: credentials ? 'Provider credentials' : 'Edit settings for' },
    ...(credentials ? [] : [{ label: 'All machines', detail: countDetail, mark: icon('globe'), checked: settingsScope === 'all', run: () => chooseScope('all') }]),
    { label: 'This Mac', mark: icon('monitor'), checked: credentials ? !settingsHost : settingsScope === 'local', run: () => chooseScope('local') },
    ...(allRemotes.length ? ['-', { heading: 'Remote machines' }, ...allRemotes.map(item => {
      const online = item.state === 'connected';
      return {
        label: item.name,
        detail: online ? (item.host || 'Connected') : machineState(item).word,
        mark: connectionMark(item.id),
        checked: settingsScope === item.id,
        disabled: !online,
        run: () => chooseScope(item.id),
      };
    })] : []),
  ]);
}
function hostPicker() {
  scopeTrigger = el('button', { type: 'button', class: 'settings-scope-trigger', 'aria-haspopup': 'menu', 'aria-label': 'Machine scope',
    onclick: () => openScopeMenu(scopeTrigger) });
  scopeWrap = el('div', { class: 'settings-scope-wrap', hidden: true }, scopeTrigger);
  updateScopeChrome();
  return scopeWrap;
}
function updateScopeChrome() {
  const visible = !isRemoteClient() && pageName !== 'remote-access' && pageName !== 'voice' && hasRemoteMachines();
  const remotes = connectedHosts();
  const host = settingsHost ? connections().find(item => item.id === settingsHost) || null : null;
  if (scopeWrap) scopeWrap.hidden = !visible;
  const credentials = pageName === 'providers';
  const scopeKind = settingsHost ? 'remote' : credentials ? 'local' : settingsScope;
  if (scopeTrigger && visible) {
    scopeTrigger.dataset.scope = scopeKind;
    scopeTrigger.setAttribute('aria-label', credentials ? 'Credential machine' : 'Machine scope');
    const mark = settingsHost ? connectionMark(settingsHost) : icon(scopeKind === 'local' ? 'monitor' : 'globe');
    const name = scopeKind === 'all' ? 'All machines' : hostNameOf(settingsHost);
    const meta = settingsHost || credentials ? '' : scopeKind === 'local' ? 'Only' : remotes.length ? `+${remotes.length}` : 'Offline';
    scopeTrigger.replaceChildren(
      el('span', { class: 'settings-scope-mark' }, mark),
      el('span', { class: 'settings-scope-name' }, name),
      ...(meta ? [el('span', { class: 'settings-scope-count' }, meta)] : []),
      icon('chevron-down'),
    );
  }
  if (scopeBanner) {
    scopeBanner.hidden = !visible;
    if (visible) {
      scopeBanner.dataset.scope = scopeKind;
      const color = host?.color && /^#[0-9a-f]{6}$/i.test(host.color) ? host.color : '';
      if (settingsHost && color) scopeBanner.style.setProperty('--scope-accent', color);
      else scopeBanner.style.removeProperty('--scope-accent');
      if (credentials || pageName === 'agents') {
        // There is no “all machines” key. Keep the existing one-click machine choices next to the actual target.
        const target = hostNameOf(settingsHost);
        const choice = id => el('button', { type: 'button', class: 'btn btn-small settings-machine-chip',
          'aria-label': hostNameOf(id), 'aria-pressed': String(settingsHost === id), onclick: () => chooseScope(id || 'local') },
          id ? connectionMark(id) : icon('monitor'), hostNameOf(id));
        scopeBanner.replaceChildren(
          el('span', { class: 'settings-scope-banner-lead' },
            el('span', { class: 'settings-scope-banner-label' }, credentials ? 'Credentials on ' : 'Credentials and CLI setup on ', el('strong', null, target)),
            credentials ? null : el('span', { class: 'settings-scope-banner-meta' }, 'Agent defaults and model visibility apply to all machines.')),
          ...(remotes.length ? [el('div', { class: 'settings-machine-chips' }, choice(''), ...remotes.map(item => choice(item.id)))] : []));
      } else if (settingsHost) {
        scopeBanner.replaceChildren(
          el('span', { class: 'settings-scope-banner-lead' },
            connectionMark(settingsHost),
            el('span', { class: 'settings-scope-banner-label' }, 'Editing: ', el('strong', null, host?.name || settingsHost))),
          el('div', { class: 'settings-scope-banner-actions' },
            button('All machines', () => chooseScope('all'), { class: 'btn btn-small' })));
      } else if (settingsScope === 'local') {
        scopeBanner.replaceChildren(
          el('span', { class: 'settings-scope-banner-lead' },
            icon('monitor'),
            el('span', { class: 'settings-scope-banner-label' }, 'Editing: ', el('strong', null, 'This Mac only'))),
          el('div', { class: 'settings-scope-banner-actions' },
            button('All machines', () => chooseScope('all'), { class: 'btn btn-small' })));
      } else {
        const metaText = remotes.length
          ? `This Mac + ${remotes.length} remote${remotes.length === 1 ? '' : 's'}`
          : 'This Mac · no remotes connected';
        const switchBtn = el('button', { type: 'button', class: 'btn btn-small', 'aria-haspopup': 'menu',
          onclick: () => openScopeMenu(switchBtn) }, 'Switch…', icon('chevron-down'));
        scopeBanner.replaceChildren(
          el('span', { class: 'settings-scope-banner-lead' },
            icon('globe'),
            el('span', { class: 'settings-scope-banner-label' }, 'Editing: ', el('strong', null, 'All machines')),
            el('span', { class: 'settings-scope-banner-meta' }, metaText)),
          el('div', { class: 'settings-scope-banner-actions' }, switchBtn));
      }
    }
  }
}
function filterHostPages() {
  const remoteOnly = isRemoteClient();
  for (const nav of navButtons) {
    nav.hidden = remoteOnly
      ? !REMOTE_CLIENT_PAGES.has(nav.dataset.page)
      : Boolean(settingsHost) && !HOST_PAGES.has(nav.dataset.page);
  }
  for (const group of clearHost?.parentElement?.querySelectorAll('section') || []) group.hidden = ![...group.querySelectorAll('.side-row')].some(nav => !nav.hidden);
  if (clearHost) clearHost.hidden = remoteOnly || !settingsHost;
  updateScopeChrome();
}
async function chooseScope(nextScope) {
  if (pending) return;
  const normalized = nextScope === 'local' ? 'local' : (!nextScope || nextScope === 'all') ? 'all' : nextScope;
  const nextHost = normalized === 'all' || normalized === 'local' ? '' : normalized;
  if (normalized === settingsScope && nextHost === settingsHost) return;
  const hostChanged = nextHost !== settingsHost;
  settingsScope = normalized;
  settingsHost = nextHost;
  if (hostChanged) {
    starts.clear(); subagentDefaults.clear();
    hostSettings.delete(nextHost);
    claudeProvider = null; codexConfig = null;
    providerGroups = null; pickedProviders.clear();
    resetCuaState();
  }
  filterHostPages();
  if (page && settingsHost && !HOST_PAGES.has(pageName)) show('general');
  const reading = hostChanged ? readHostSettings(settingsHost) : null;
  for (const [key] of PAGES) draw(key);
  if (reading) {
    const selected = settingsHost;
    try { await reading; } catch (error) { tell(error.message); }
    if (selected !== settingsHost) return;
    readModels();
    for (const [key] of PAGES) draw(key);
    ON_SHOW[pageName]?.();
  }
  if (isAllMachinesScope()) warmRemoteSettings();
}
async function chooseHost(value) {
  return chooseScope(value || 'all');
}
poly.on('connection', () => {
  if (settingsHost && !connectedHosts().some(item => item.id === settingsHost)) void chooseScope('all');
  else {
    if (!hasRemoteMachines()) { settingsScope = 'all'; settingsHost = ''; }
    updateScopeChrome();
    if (page && pageName !== 'connections') draw(pageName);
    if (isAllMachinesScope()) warmRemoteSettings();
  }
});
function hostSections(name, parts) {
  if (!settingsHost || name === 'extensions' || name === 'providers') return parts;
  if (!HOST_PAGES.has(name)) return [];
  const ids = new Set([
    'projectless-folder',
    'worktree-root',
    'upstream-refresh',
    'auto-delete-worktrees',
    'worktrees-to-keep',
    'force-push',
    'delete-history-with-chat',
  ]);
  const kept = name === 'agents'
    ? () => true
    : name === 'general'
      ? row => ids.has(row.id) || (typeof row.id === 'string' && row.id.startsWith('cua-'))
      : name === 'git'
        ? row => ids.has(row.id)
        : () => false;
  return parts.map(part => ({ ...part, rows: part.rows.filter(kept) })).filter(part => part.rows.length || part.note);
}
// Settings' model control is the message box's own picker (`model-picker.js` `createModelControl`), on this Mac or on the
// machine Settings shows (`connection`), its models and efforts what that machine's agent lists, an ACP agent's own effort
// in `options` (`acpOptions`).
function hostModelControl(host, options) {
  return poly.models.control(host, { ...options, ...(settingsHost ? { connection: settingsHost } : {}), cliDefaults: id => starts.get(id) || null });
}
// ---- Connections: dialogs & host actions -----------------------------------------------------------------------------
async function connectionDialog(saved, initialHost = '', existing = null) { return (await import('../machines.js')).connectionDialog(saved, initialHost, existing); }
async function discoverConnections(saved) { return (await import('../machines.js')).discoverConnections(saved); }
async function connectNow(status) {
  rowOf(`connection:${status.id}`)?.showError('');
  return retryMachine(status, machineOptions(status));
}
const copySignIn = status => copyMachineSignIn(status, { tell });
const connectionMenu = (status, anchor) => poly.ui.menu(anchor, machineItems(status, { place: 'settings', ...machineOptions(status) }));
// "Add SSH connection": single host input passed directly to `ssh` without reading `~/.ssh`. Once connected, opens the
// remote folder picker for its first project folder.
function addConnection() {
  return connectionDialog(status => {
    awaitingFolder = status.id;
    draw('connections');
    afterConnect(connections().find(item => item.id === status.id));
  });
}
// ---- Mac app preferences & updates -----------------------------------------------------------------------------------
function formatUpdateCheckedAt(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return 'Last checked just now';
  if (minutes < 60) return `Last checked ${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Last checked ${hours}h ago`;
  return `Last checked ${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}
function applyUpdateMeta(row, { lastError = '', lastCheckedAt = '' } = {}) {
  if (!row) return;
  row.showError(lastError || '');
  const textBox = row.querySelector('.setting-text');
  if (!textBox) return;
  let hint = textBox.querySelector('.setting-hint[data-update-checked]');
  const label = formatUpdateCheckedAt(lastCheckedAt);
  if (label) {
    if (!hint) {
      hint = el('span', { class: 'setting-hint', dataset: { updateChecked: '1' } });
      const errorNode = textBox.querySelector('.setting-error');
      if (errorNode) textBox.insertBefore(hint, errorNode);
      else textBox.append(hint);
    }
    hint.textContent = label;
  } else {
    hint?.remove();
  }
}
function refreshUpdateStatus() {
  if (!macNative || !page) return;
  const row = rowOf('mac-auto-update');
  if (!row || row.hidden || row.dataset.unavailable === '1') return;
  mac('pendingUpdate').then(status => {
    if (!status || typeof status !== 'object' || !row.isConnected || row.dataset.unavailable === '1') return;
    applyUpdateMeta(row, { lastError: status.lastError || '', lastCheckedAt: status.lastCheckedAt || '' });
  }).catch(() => {});
}
function macRows() {
  if (!macNative) return [];
  // One reading of the app's settings for all these rows; where it fails, the first row says why, once.
  const read = mac('preferences');
  const choice = (key, options, states) => () => nativeChoice(read, key, options, states, key === 'confirmClose');
  // Boolean macOS app preferences render as switches while persisting string `'on'`/`'off'` values.
  const onOff = (key, label) => () => nativeChoice(read, key, [['off', 'Off'], ['on', 'On']], {}, false, label);
  return [{ id: 'mac-close', title: 'Confirm before closing a window', keywords: 'window close confirmation shortcut',
    controls: choice('confirmClose', [['always', 'Always'], ['shortcut', 'Close shortcut only'], ['never', 'Never']]) },
  { id: 'mac-menu-bar', title: 'Show in menu bar', keywords: 'mac menu bar tray status',
    controls: onOff('menuBar', 'Show in menu bar') },
  { id: 'mac-hide-dock', title: 'Hide Dock icon when window is closed', keywords: 'mac dock icon menu bar accessory background',
    tip: 'Keeps Poly in the menu bar when you close the window; requires Show in menu bar.',
    controls: onOff('hideDockWhenClosed', 'Hide Dock icon when window is closed') },
  { id: 'mac-launch-login', title: 'Launch at login', keywords: 'mac startup login items autostart boot',
    controls: onOff('launchAtLogin', 'Launch at login') },
  { id: 'mac-dock', title: 'Dock icon', keywords: 'mac appearance dock icon',
    controls: choice('dockIcon', [['default', 'Poly'], ['light', 'Light'], ['dark', 'Dark']]) },
  // Global ⌥K quick search shortcut (off by default); only registers the global hotkey once enabled (`setSearchKey`),
  // showing any registration error inline.
  { id: 'mac-search-key', title: 'Search from anywhere with ⌥K', keywords: 'global shortcut search option K', controls: onOff('searchKey', 'Search from anywhere with ⌥K') },
  // Sparkle's: on, updates download and install when Poly quits; off, Sparkle asks first. Only a release build has it.
  { id: 'mac-auto-update', title: 'Update automatically', keywords: 'updates software update automatic install version check error',
    controls: () => [
      nativeChoice(read, 'autoUpdate', [['off', 'Off'], ['on', 'On']], {}, false, 'Update automatically'),
      button('Check now', async () => {
        rowOf('mac-auto-update')?.showError('');
        try {
          await mac('checkForUpdates');
          setTimeout(refreshUpdateStatus, 1500);
        } catch (error) { rowOf('mac-auto-update')?.showError(error.message || String(error)); }
      }),
    ] }];
}
// `states`: a value the app reports that is no choice, as the choice it shows (none: no control) and the words for it.
function nativeChoice(read, key, options, states = {}, saysFailure = false, switchLabel = '') {
  const host = el('span');
  read.then(values => {
    const row = () => host.closest('.setting');
    // A choice this build of the app does not have (the updater, in a build with none): its row is not drawn.
    if (!(key in values)) {
      return queueMicrotask(() => {
        const node = row();
        if (!node) return;
        node.dataset.unavailable = '1';
        node.hidden = true;
      });
    }
    const [shown, words] = states[values[key]] || [values[key]];
    // Explain why an enabled global shortcut could not be registered on startup (e.g., held by another app), or the
    // last Sparkle update error alongside its last check timestamp.
    const why = words || values[`${key}Error`];
    if (key === 'autoUpdate') {
      queueMicrotask(() => applyUpdateMeta(row(), { lastError: why || '', lastCheckedAt: values.autoUpdateCheckedAt || '' }));
    } else if (why) {
      queueMicrotask(() => row()?.showError(why));
    }
    if (shown === null) return;
    let current = shown;
    const change = async (value, set) => {
      try {
        values = await mac('preference', { key, value });
        const [now, said] = states[values[key]] || [values[key]];
        set(current = now ?? value);
        if (key === 'autoUpdate') {
          applyUpdateMeta(row(), { lastError: said || values.autoUpdateError || '', lastCheckedAt: values.autoUpdateCheckedAt || '' });
        } else {
          row()?.showError(said || values[`${key}Error`] || '');
        }
      } catch (error) { set(current); row()?.showError(error.message); }
    };
    const focusIfMarked = () => queueMicrotask(() => {
      const line = row();
      if (line?.classList.contains('marked') && (!document.activeElement || document.activeElement === search || document.activeElement === document.body)) {
        focusIn(line);
      }
    });
    if (switchLabel) {
      host.replaceChildren(toggle(shown === 'on', switchLabel, async (checked, node) => {
        node.disabled = true;
        await change(checked ? 'on' : 'off', value => { node.checked = value === 'on'; });
        node.disabled = false;
      }));
      focusIfMarked();
      return;
    }
    host.replaceChildren(select(options, shown, async (value, node) => {
      node.disabled = true;
      await change(value, now => { node.value = now; });
      node.disabled = false;
    }, key));
    focusIfMarked();
  }, error => {
    // Where the app gave no reading, its first row says why and the rest, with nothing to act on, are not drawn.
    if (saysFailure) queueMicrotask(() => {
      const row = host.closest('.setting');
      row?.showError(error.message);
      for (const other of row?.parentElement?.querySelectorAll('.setting[data-row^="mac-"]') || []) {
        if (other !== row) {
          other.dataset.unavailable = '1';
          other.hidden = true;
        }
      }
    });
  });
  return host;
}
// ---- Connections page ------------------------------------------------------------------------------------------------
function afterConnect(status) {
  if (status?.id !== awaitingFolder || status.state !== 'connected') return;
  awaitingFolder = null;
  poly.commands.run(`connection.add-folder:${status.id}`);
}
// SSH hosts management panel: summary toolbar with host count, Add host, and SSH config import behind ⋯; each host row
// displays its colour dot, name, address, live connection status dot/label, primary action (Connect, Disconnect, Retry),
// overflow menu (Edit… first), and inline error recovery hints. Uses `machines.js` `connectionDialog` for add/edit.
function hostRow(status) {
  const [word, ...lines] = stateWords(status);
  const { tone, problem, busy } = machineState(status);
  const address = [status.host, status.port ? `:${status.port}` : '', status.identityFile ? ` · ${status.identityFile.split('/').pop()}` : ''].join('');
  const lingerOff = status.state === 'connected' && status.linger?.keepsRunning === false;
  // Where logind ends the login session's processes at logout and Poly's work runs there, lingering is no help: only an
  // administrator's change to logind's settings is (`server/remote-linger.ts` `checkLinger`, `reason`).
  const sessionKilled = lingerOff && status.linger?.reason === 'kill-user-processes';
  const lingerUser = status.linger?.user
    ? (/^[A-Za-z0-9_.-]+$/.test(status.linger.user) ? status.linger.user : `'${status.linger.user.replace(/'/g, `'\\''`)}'`)
    : '$USER';
  const lingerCmd = lingerOff && !sessionKilled ? `sudo loginctl enable-linger -- ${lingerUser}` : null;
  return {
    id: `connection:${status.id}`, label: status.name,
    title: el('span', { class: 'settings-host-name' }, connectionColorControl(status), status.name, el('span', { class: 'settings-host' }, address)),
    warning: status.state === 'connected' && status.line || null,
    hint: problem ? lines.filter(Boolean).join(' ') || null
      : sessionKilled ? 'Background sessions stop when you log out of SSH. An administrator must change KillUserProcesses in /etc/systemd/logind.conf.'
      : lingerOff ? `Background sessions may stop after SSH logout. Run: ${lingerCmd}` : null,
    keywords: `connection ssh remote machine host server ${status.name} ${status.host} ${word}${lingerOff ? ' linger background' : ''}`,
    body: (problem || status.line) && status.details ? () => el('details', { class: 'settings-details' }, el('summary', null, 'Details'), el('pre', null, status.details)) : null,
    controls: () => {
      const more = el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': `More for ${status.name}`, 'aria-haspopup': 'menu', onclick: () => connectionMenu(status, more) }, icon('more'));
      const state = status.state === 'off' ? null : el('span', { class: `settings-host-state ${tone === 'off' ? '' : tone}` }, busy ? el('span', { class: 'spinner' }) : el('i'), word);
      const copyLinger = lingerCmd ? button('Copy command', () => navigator.clipboard.writeText(lingerCmd).then(() => tell('Copied'), error => tell(error.message))) : null;
      const act = status.state === 'connected' ? [copyLinger, button('Disconnect', event => turnOff(status, event.currentTarget))]
        : busy ? button('Connecting', null, { disabled: true })
        : status.state === 'off' ? button('Connect', () => updateConnection(status, { on: true }))
        : [status.state === 'sign-in' ? button('Copy sign-in command', () => copySignIn(status)) : null, button('Retry', () => connectNow(status))];
      return [state, act, more].flat();
    },
  };
}
function connectionsPage() {
  const list = connections();
  const bar = el('div', { class: 'settings-keys-bar settings-hosts-bar' },
    list.length ? el('span', { class: 'settings-count' }, list.length === 1 ? '1 host' : `${list.length} hosts`) : null,
    el('span', { class: 'spacer' }),
    el('button', { type: 'button', class: 'btn btn-primary', onclick: () => addConnection() }, icon('plus'), 'Add host'),
    (() => {
      const more = el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': 'More SSH host actions', 'aria-haspopup': 'menu',
        onclick: () => poly.ui.menu(more, [{ label: 'Add from SSH configuration…', run: () => discoverConnections(status => {
          awaitingFolder = status.id; draw('connections'); afterConnect(connections().find(item => item.id === status.id));
        }).catch(error => tell(error.message)) }]) }, icon('more'));
      return more;
    })());
  if (!list.length) return [{ rows: [], note: el('div', null, bar, el('p', { class: 'settings-empty settings-hosts-empty' }, 'No SSH hosts yet')) }];
  return [{ rows: [], note: bar }, { rows: list.map(hostRow) }];
}

// ---- SITREP -------------------------------------------------------------------------------------------------------------
// Optional SITREP trace integration: session and sub-agent links open in the user's browser with their own sign-in;
// inline traces render only when SITREP permits unauthenticated reads (`viewGate`). Queried via the engine
// (`GET /api/sitrep`); Poly stores no SITREP credentials.
let sitrep = null;
function readSitrep() {
  if (settingsHost) return;
  poly.get('/api/sitrep').then(answer => { sitrep = answer || { state: 'off' }; }, error => { sitrep = { state: 'unreachable', error: error.message }; })
    .then(() => draw('general'));
}
// Local-only General section for SITREP: address/toggle rows plus the dashboard link once reachable.
function sitrepRows() {
  const settings = selectedSettings();
  const kept = settings?.sitrep || {};
  const state = sitrep?.state || 'off';
  const words = { off: 'Off', connected: 'Connected', unreachable: 'Can’t reach SITREP' }[state] || state;
  const on = {
    id: 'sitrep-on', title: 'Use SITREP', keywords: 'sitrep traces fleet dashboard sessions integration',
    hint: !kept.on ? '' : [words, sitrep?.error].filter(Boolean).join(' · '),
    controls: () => [kept.on && state === 'unreachable' ? button('Retry', readSitrep) : null,
      toggle(kept.on === true, 'Use SITREP', checked => saveEngine(rowOf('sitrep-on'), { sitrep: { ...kept, on: checked } }).then(readSitrep))],
  };
  const address = {
    id: 'sitrep-url', title: 'Address', keywords: 'sitrep server url address port',
    controls: () => {
      const input = el('input', { class: 'input settings-font', value: kept.url || '', placeholder: 'http://127.0.0.1:7487', autocomplete: 'off', 'aria-label': 'SITREP address' });
      input.spellcheck = false;
      input.addEventListener('change', () => saveEngine(rowOf('sitrep-url'), { sitrep: { ...kept, url: input.value.trim() } }).then(readSitrep));
      return input;
    },
  };
  const dashboard = sitrep?.dashboard ? {
    id: 'sitrep-dashboard', title: 'Dashboard', keywords: 'sitrep dashboard open browser',
    controls: () => el('button', { type: 'button', class: 'link', onclick: () => Promise.resolve(poly.open('browser', { url: sitrep.dashboard })).catch(error => tell(error.message)) }, 'Open in browser'),
  } : null;
  return [on, address, dashboard].filter(Boolean);
}

// ---- Computer & Browser Use (TCC permissions & per-machine CUA presets) ------------------------------------------------
const CUA_DEFAULTS = [
  { id: 'poly-cua', name: 'Poly Native macOS CUA', kind: 'mcp', platforms: ['darwin'], description: 'Desktop apps in the background, through Poly’s helper PolyCUA; Esc stops it', keywords: 'cua computer use macos desktop poly-cua native swift background accessibility screen recording' },
  { id: 'noca', name: 'NOCA (VM & Multi-OS CUA)', kind: 'cli', skillAgents: true, description: 'NVIDIA Open Computer Agent CLI for isolated VMs and multi-OS desktop, browser, and terminal workflows', installCommand: 'curl -fsSL https://github.com/NVIDIA/NOCA/releases/latest/download/install.sh | sh', keywords: 'cua computer use noca nvidia vm linux windows macos desktop browser terminal sandbox cli skill' },
  { id: 'noca-controllers', name: 'NOCA Controllers MCP', kind: 'mcp', description: 'Cross-OS desktop, browser, and terminal CUA over standalone NOCA HTTPS controllers (ports 8000–8002, no Docker required)', keywords: 'cua computer use noca controllers mcp linux windows macos remote desktop browser terminal https' },
  { id: 'lightpanda', name: 'Lightpanda MCP', kind: 'mcp', description: 'Fast Zig headless browser over stdio MCP (lightpanda mcp), low RAM with no Chrome overhead', installCommand: 'brew install lightpanda-io/browser/lightpanda', keywords: 'cua browser lightpanda zig headless mcp computer use' },
  { id: 'agent-browser', name: 'agent-browser', kind: 'cli', description: 'Fast Chromium automation over Unix socket', installCommand: 'npm install -g agent-browser', keywords: 'cua browser agent-browser vercel chromium cli computer use' },
  { id: 'chrome-devtools', name: 'Chrome DevTools (Live Chrome)', kind: 'mcp', description: 'Live authenticated Chrome via --autoConnect', keywords: 'cua browser chrome devtools mcp autoconnect live computer use' },
  { id: 'playwright-cli', name: 'Playwright CLI', kind: 'cli', description: 'Cross-browser Chromium, WebKit and Firefox', installCommand: 'npm install -g @playwright/cli', keywords: 'cua browser playwright cli webkit firefox computer use' },
  { id: 'playwright-mcp', name: 'Playwright MCP (Headless)', kind: 'mcp', description: 'Headless Chrome for each chat, its own clean profile', keywords: 'cua browser playwright mcp headless isolated chrome computer use' },
  { id: 'peekaboo', name: 'Peekaboo MCP', kind: 'mcp', platforms: ['darwin'], description: 'macOS desktop capture and background input', keywords: 'cua computer use macos desktop peekaboo mcp' },
];
let cuaState = null;
let cuaLiveStatus = null;
let cuaError = null;
let cuaLoading = false;
let cuaTicket = 0;
const installingCua = new Set();
const pendingCuaRechecks = new Set();
function resetCuaState() {
  cuaState = null;
  cuaError = null;
  cuaLoading = false;
  cuaTicket += 1;
  pendingCuaRechecks.clear();
}
function applyCuaState(next) {
  cuaTicket += 1;
  cuaLoading = false;
  cuaError = null;
  cuaState = next;
}
const cuaAddress = ({ fresh = false, host = settingsHost } = {}) => {
  const project = poly.state.project;
  const projectId = project && (project.connection || '') === host ? project.id : '';
  const base = `/api/integrations?${new URLSearchParams({
    kind: 'cua',
    ...(projectId ? { projectId } : {}),
    ...(fresh ? { fresh: '1' } : {}),
  })}`;
  return hostAddress(base, host);
};
function readCua({ fresh = false, recheck = null, host = settingsHost } = {}) {
  const targetHost = host;
  if (targetHost !== settingsHost) return;
  if (recheck) pendingCuaRechecks.add(recheck);
  const chatsLegacy = () => (targetHost ? '' : JSON.stringify(['claude', 'codex', 'antigravity'].map(legacyOf)));
  const before = chatsLegacy();
  const ticket = ++cuaTicket;
  cuaLoading = true;
  cuaError = null;
  draw('general');
  Promise.allSettled([
    poly.get(cuaAddress({ fresh, host: targetHost })),
    targetHost ? Promise.resolve(null) : poly.get('/api/cua/status'),
  ]).then(([integrationsRes, statusRes]) => {
    if (ticket !== cuaTicket || targetHost !== settingsHost) return;
    if (integrationsRes.status === 'fulfilled') {
      cuaState = integrationsRes.value || null;
      cuaError = null;
      for (const preset of cuaState?.presets || []) {
        if (preset.ready === true || (pendingCuaRechecks.has(preset.id) && preset.ready === false)) {
          installingCua.delete(`${targetHost}:${preset.id}`);
        }
      }
      pendingCuaRechecks.clear();
    } else {
      cuaError = integrationsRes.reason?.message || String(integrationsRes.reason);
    }
    if (!targetHost && statusRes.status === 'fulfilled' && statusRes.value) {
      cuaLiveStatus = statusRes.value;
    }
  }).finally(() => {
    if (ticket === cuaTicket && targetHost === settingsHost) {
      cuaLoading = false;
      draw('general');
      if (!targetHost && chatsLegacy() !== before) draw('agents');
    }
  });
}
// Computer use's helper, PolyCUA, holds both, so they are known only while it runs, as computer use is on.
function cuaPermissions() {
  const off = cuaLiveStatus?.available === false;
  const live = cuaLiveStatus?.permissions;
  const cached = cuaState?.permissions;
  const pick = key => (off ? null : typeof live?.[key] === 'boolean' ? live[key] : typeof cached?.[key] === 'boolean' ? cached[key] : null);
  return {
    accessibility: pick('accessibility'),
    screenRecording: pick('screenRecording'),
  };
}
async function openMacPermission(kind) {
  rowOf('cua-permissions')?.showError('');
  try {
    await poly.post('/api/cua/control', { action: 'open-permissions', kind });
  } catch (error) {
    rowOf('cua-permissions')?.showError(error.message || String(error));
  }
}
function presetAgentState(preset, agentId) {
  const map = preset?.agents ?? preset?.harnesses;
  if (map && Object.hasOwn(map, agentId)) {
    const entry = map[agentId];
    if (entry === null) return null;
    if (typeof entry === 'boolean') return entry;
    if (entry && typeof entry === 'object') return Boolean(entry.enabled ?? entry.configured ?? entry.installed);
  }
  if (Array.isArray(preset?.enabledAgents)) return preset.enabledAgents.includes(agentId);
  if (preset?.enabled && typeof preset.enabled === 'object') return Boolean(preset.enabled[agentId]);
  return false;
}
// The legacy Node bridge's banner and its switch to PolyCUA's binary (`cua.ts` `upgrade-poly-cua`): for every CLI on
// computer use's row (`who` names them), or for one CLI (`agent`) on its Message other chats row (Settings › Agents),
// where the switch moves that CLI's servers alone.
function legacyBanner(rowId, servers, who = '', agent = null) {
  const what = servers.length > 1 ? 'Computer use and Message other chats run'
    : servers[0] === 'poly-chats' ? 'Message other chats runs' : 'Computer use runs';
  const host = settingsHost;
  const upgradeBtn = button('Switch to native', async () => {
    rowOf(rowId)?.showError('');
    upgradeBtn.disabled = true;
    try {
      const answer = await poly.post(cuaAddress({ host }), { kind: 'cua', action: 'upgrade-poly-cua', ...(agent ? { agent } : {}) });
      if (host !== settingsHost) return;
      if (answer?.prerequisites) { applyCuaState(answer); draw('general'); draw('agents'); }
      else readCua({ fresh: true, host });
    } catch (error) {
      if (host !== settingsHost) return;
      const msg = error?.message || String(error);
      try {
        const next = await poly.get(cuaAddress({ fresh: true, host }));
        if (host !== settingsHost) return;
        if (next?.prerequisites) applyCuaState(next);
      } catch { /* keep current state */ }
      if (host !== settingsHost) return;
      draw('general');
      draw('agents');
      rowOf(rowId)?.showError(msg);
    }
  });
  return el('div', { class: 'cua-legacy-banner' },
    el('span', { class: 'cua-legacy-text' },
      who ? `${what} on the legacy Node bridge for ${who} (~60 MB/agent)` : `${what} on the legacy Node bridge (~60 MB)`),
    upgradeBtn);
}
// What each CLI's settings still run through Node (`cua.ts` `legacyByAgent`), as computer use's list last read it.
const legacyOf = agentId => {
  if (settingsHost) return [];
  const own = cuaState?.presets?.find(preset => preset.id === 'poly-cua')?.legacyByAgent?.[agentId];
  return Array.isArray(own) ? own : [];
};
function cuaPresetList({ isRemote = false, hostPlatform = null } = {}) {
  const byId = new Map(CUA_DEFAULTS.map(item => [item.id, item]));
  const backend = Array.isArray(cuaState?.presets) ? cuaState.presets : [];
  const raw = backend.length
    ? (() => {
        const merged = backend.map(item => {
          const fallback = byId.get(item.id) || {};
          const kind = item.kind || item.type || fallback.kind || (['chrome-devtools', 'playwright-mcp', 'peekaboo', 'poly-cua', 'noca-controllers', 'lightpanda'].includes(item.id) ? 'mcp' : 'cli');
          return {
            ...fallback, ...item, kind,
            name: item.name || item.title || fallback.name || item.id,
            description: item.description || item.summary || fallback.description || '',
            installCommand: item.installCommand !== undefined ? item.installCommand : (item.install || fallback.installCommand || null),
            keywords: `${fallback.keywords || ''} cua browser computer use ${item.id || ''} ${item.name || ''}`,
          };
        });
        for (const fallback of CUA_DEFAULTS) {
          if (!merged.some(item => item.id === fallback.id)) merged.push(fallback);
        }
        return merged;
      })()
    : CUA_DEFAULTS;
  return raw.filter(preset => {
    if (isRemote && preset.id === 'poly-cua') return false;
    if (Array.isArray(preset.platforms) && preset.platforms.length) {
      if (hostPlatform) return preset.platforms.includes(hostPlatform);
      if (isRemote) return false;
    }
    return true;
  });
}
function cuaRows() {
  const host = settingsHost;
  const isRemote = Boolean(host);
  const hostPlatform = cuaState?.platform || (isRemote ? null : 'darwin');
  const isMac = hostPlatform === 'darwin';
  const settings = selectedSettings();
  const prereqs = cuaState?.prerequisites || null;
  const installedHarnesses = HARNESS_TABS.filter(([id]) => hostAgentsList(host).some(agent => agent.id === id && agent.installed));
  const here = terminalHere(host);

  const perms = cuaPermissions();
  // A card only for what the helper read: none while unknown. `listed` is the entry macOS lists in that pane: PolyCUA's
  // own for Accessibility; for Screen Recording, Poly's, as macOS gives a helper's screen capture to the app it is inside.
  const permCard = (kind, label, granted, listed) => typeof granted !== 'boolean' ? null : el('div', { class: 'cua-perm-card' },
    el('div', { class: 'cua-perm-info' },
      el('span', { class: `cua-perm-name ${granted ? 'ok' : 'warn'}` }, el('i'), label),
      el('span', { class: `cua-perm-status ${granted ? 'ok' : 'warn'}` }, granted ? 'Granted' : `Turn on ${listed}`)),
    granted ? null : button('Open Settings', () => openMacPermission(kind)));

  const permissionsRow = !isRemote && isMac ? {
    id: 'cua-permissions', title: 'macOS permissions & live viewer',
    tip: 'Accessibility (listed as PolyCUA) and Screen Recording (listed as Poly), read by Poly’s computer-use helper while computer use is on',
    keywords: 'cua permissions tcc accessibility screen recording macos live viewer computer use',
    controls: () => [
      button('Open Live Viewer', () => { close(); poly.commands.run('cua.viewer'); }),
      el('button', { type: 'button', class: 'icon-btn', title: 'Check permissions', 'aria-label': 'Check macOS permissions again',
        'aria-busy': String(cuaLoading), disabled: cuaLoading, onclick: () => readCua({ fresh: true, host }) }, icon('refresh')),
    ],
    body: perms.accessibility === null && perms.screenRecording === null ? null : () => el('div', { class: 'cua-perm-cards' },
      permCard('accessibility', 'Accessibility', perms.accessibility, 'PolyCUA'),
      permCard('screenRecording', 'Screen Recording', perms.screenRecording, 'Poly')),
  } : null;

  const prereqRow = {
    id: 'cua-prerequisites', title: 'Prerequisites',
    hint: cuaError || (!prereqs && cuaLoading ? 'Checking installed tools…' : ''),
    keywords: 'cua browser chrome autoconnect noca lightpanda agent-browser playwright npx prerequisites computer use',
    controls: () => [
      cuaError ? button('Retry', () => readCua({ fresh: true, host })) : null,
      el('button', { type: 'button', class: 'icon-btn', title: 'Refresh', 'aria-label': 'Check prerequisites again',
        'aria-busy': String(cuaLoading), disabled: cuaLoading, onclick: () => readCua({ fresh: true, host }) }, icon('refresh')),
    ],
    body: () => {
      if (!prereqs) return null;
      const chrome = prereqs.chrome || { installed: false, version: null, autoConnect: false };
      const chromeTone = chrome.installed ? (chrome.autoConnect ? 'ok' : 'warn') : '';
      const chromeLabel = chrome.installed ? `Chrome${chrome.version ? ` ${chrome.version}` : ''}` : 'Chrome not found';
      return el('div', { class: 'cua-prereqs' },
        el('span', { class: `cua-prereq${chromeTone ? ` ${chromeTone}` : ''}` }, el('i'), chromeLabel,
          chrome.installed ? el('span', { class: `badge ${chrome.autoConnect ? 'cua-badge-ok' : 'cua-badge-warn'}` },
            chrome.autoConnect ? '--autoConnect ready' : 'Chrome 144+ needed') : null),
        el('span', { class: `cua-prereq${prereqs.noca ? ' ok' : ''}` }, el('i'),
          prereqs.noca ? 'NOCA' : 'NOCA · Not installed'),
        el('span', { class: `cua-prereq${prereqs.nocaControllers ? ' ok' : ''}` }, el('i'),
          prereqs.nocaControllers ? 'NOCA Controllers' : 'NOCA Controllers · Set token env'),
        el('span', { class: `cua-prereq${prereqs.lightpanda ? ' ok' : ''}` }, el('i'),
          prereqs.lightpanda ? 'Lightpanda' : 'Lightpanda · Not installed'),
        el('span', { class: `cua-prereq${prereqs.agentBrowser ? ' ok' : ''}` }, el('i'),
          prereqs.agentBrowser ? 'agent-browser' : 'agent-browser · Not installed'),
        el('span', { class: `cua-prereq${prereqs.playwrightCli ? ' ok' : ''}` }, el('i'),
          prereqs.playwrightCli ? 'playwright-cli' : 'playwright-cli · Not installed'),
        el('span', { class: `cua-prereq${prereqs.npx ? ' ok' : ' warn'}` }, el('i'),
          prereqs.npx ? 'npx' : 'npx · Missing'));
    },
  };

  const claudeChromeRow = !isRemote && settings ? {
    // Claude Code's "Enabled by default" setting (`claudeInChromeDefaultEnabled`, written the same way `/chrome` does).
    id: 'cua-claude-chrome', title: 'Claude in Chrome', tip: 'Claude Code’s own setting, as /chrome sets it',
    keywords: 'cua browser chrome claude native computer use --chrome',
    controls: () => toggle(settings.claudeChrome === true, 'Claude in Chrome',
      checked => saveEngine(rowOf('cua-claude-chrome'), { claudeChrome: checked })),
  } : null;

  const codexPolicyRows = cuaState?.codexPolicy?.available ? [
    ['browser_use', 'browserUse', 'Codex Browser Use', 'cua browser codex policy computer use'],
    ['computer_use', 'computerUse', 'Codex Computer Use', 'cua computer use desktop codex policy'],
  ].map(([key, prop, label, keywords]) => ({
    id: `cua-codex-${key}`, title: label, keywords,
    controls: () => toggle(cuaState.codexPolicy[prop] === true, label, async (checked, node) => {
      const rowId = `cua-codex-${key}`;
      rowOf(rowId)?.showError('');
      node.disabled = true;
      try {
        const answer = await poly.post(cuaAddress({ host }), { kind: 'cua', action: 'codex-policy', key, enabled: checked });
        if (host !== settingsHost) return;
        if (answer?.prerequisites) { applyCuaState(answer); draw('general'); }
        else readCua({ fresh: true, host });
      } catch (error) {
        node.checked = !checked;
        if (host === settingsHost) rowOf(rowId)?.showError(error.message);
      } finally { node.disabled = false; }
    }),
  })) : [];

  const installControl = preset => {
    const key = `${host}:${preset.id}`;
    if (installingCua.has(key)) return button('Check again', () => readCua({ fresh: true, recheck: preset.id, host }), { disabled: cuaLoading });
    const cmd = preset.installCommand;
    if (!cmd) return el('span', { class: 'setting-hint' }, 'Not installed');
    return button('Install', async () => {
      const ok = await shell.dialog({
        title: `Install ${preset.name}${onHost(host)}?`, submit: 'Install', className: 'settings-dialog',
        body: [el('pre', { class: 'settings-command' }, el('code', null, cmd)),
          el('p', { class: 'setting-hint' }, `Runs in a terminal window${onHost(host)}, where you can follow it.`)],
      });
      if (!ok) return;
      installingCua.add(key);
      draw('general');
      try {
        await terminalDialog({ title: `Install ${preset.name}${onHost(host)}`, command: cmd, host, under: 'Done checks for the installed CLI.' });
        if (host !== settingsHost) { installingCua.delete(key); return; }
        readCua({ fresh: true, recheck: preset.id, host });
      } catch (error) { installingCua.delete(key); tell(error.message); draw('general'); }
    }, { disabled: !here, title: here ? `Runs ${cmd}` : 'Host is not connected' });
  };

  const agentPills = (preset, rowId, { disableOff = false } = {}) =>
    el('div', { class: 'cua-pills', role: 'group', 'aria-label': `${preset.name} agents` },
      ...installedHarnesses.map(([agentId, label, full]) => {
        const state = presetAgentState(preset, agentId);
        const unavailable = state === null;
        const enabled = state === true;
        const blocked = disableOff && !enabled;
        const check = enabled ? icon('check') : null;
        if (check) check.classList.add('cua-pill-check');
        const unavailableTip = preset.id === 'noca' && agentId === 'antigravity'
          ? 'NOCA’s native skill installer supports Claude Code and Codex'
          : `${full} configuration unavailable`;
        const pill = el('button', {
          type: 'button', class: 'btn cua-pill', 'aria-pressed': String(enabled),
          title: unavailable ? unavailableTip
            : blocked ? `Install ${preset.name} first`
            : `${enabled ? 'Disable' : 'Enable'} ${preset.name} for ${full}`,
          disabled: !cuaState || unavailable || blocked,
          onclick: async () => {
            rowOf(rowId)?.showError('');
            pill.disabled = true;
            try {
              const answer = await poly.post(cuaAddress({ host }), {
                kind: 'cua', action: 'toggle-preset', preset: preset.id, agent: agentId, enabled: !enabled,
              });
              if (host !== settingsHost) return;
              if (answer?.prerequisites) { applyCuaState(answer); draw('general'); }
              else readCua({ fresh: true, host });
            } catch (error) {
              pill.disabled = false;
              if (host === settingsHost) rowOf(rowId)?.showError(error.message);
            }
          },
        }, agentMark(agentId, full), label, check);
        return pill;
      }));

  const presetRows = cuaPresetList({ isRemote, hostPlatform }).map(preset => {
    const rowId = `cua-preset:${preset.id}`;
    const isMcp = preset.kind === 'mcp';
    const hasAgentPills = isMcp || preset.skillAgents === true;
    const legacyAgents = !isRemote && preset.id === 'poly-cua' && Array.isArray(preset.legacyAgents) ? preset.legacyAgents : [];
    return {
      id: rowId, title: preset.name, tip: preset.description || '',
      // Why computer use's helper could not start, while it could not (`cua-stream.ts` `withStartFailure`).
      hint: preset.helperError || '',
      keywords: preset.keywords,
      controls: () => {
        if (hasAgentPills) {
          if (!cuaState && (preset.installCommand || preset.skillAgents)) return el('span', { class: 'setting-hint' }, cuaError ? 'Unavailable' : 'Checking…');
          if (preset.skillAgents && Boolean(cuaState) && preset.ready === false) return installControl(preset);
          const needsInstall = Boolean(cuaState) && preset.ready === false && Boolean(preset.installCommand);
          if (needsInstall) {
            const anyEnabled = installedHarnesses.some(([id]) => presetAgentState(preset, id) === true);
            const install = installControl(preset);
            return anyEnabled ? [install, agentPills(preset, rowId, { disableOff: true })] : install;
          }
          if (!installedHarnesses.length) return el('span', { class: 'setting-hint' }, 'No compatible agent installed');
          return agentPills(preset, rowId);
        }
        if (!cuaState && (cuaLoading || isHostLoading(host))) return el('span', { class: 'setting-hint' }, 'Checking…');
        const installed = preset.installed === true
          || preset.ready === true
          || (preset.id === 'agent-browser' && prereqs?.agentBrowser === true)
          || (preset.id === 'playwright-cli' && prereqs?.playwrightCli === true);
        if (installed) return el('span', { class: 'badge cua-badge-ok' }, icon('check'), 'Installed');
        return installControl(preset);
      },
      ...(legacyAgents.length ? {
        // Which of Poly's own servers still start Node (`cua.ts` `legacyServers`): one switch moves them all.
        body: () => legacyBanner(rowId, Array.isArray(preset.legacyServers) && preset.legacyServers.length ? preset.legacyServers : ['poly-cua'],
          legacyAgents.map(id => names[id] || agentName(id)).join(', ')),
      } : {}),
    };
  });

  return [permissionsRow, prereqRow, claudeChromeRow, ...codexPolicyRows, ...presetRows].filter(Boolean);
}

// ---- Prompts ---------------------------------------------------------------------------------------------------------
let promptsError = null;
function readPrompts() {
  if (settingsHost) return;
  readPromptSkills().then(() => draw('extensions'));
}
const readPromptSkills = () => poly.get('/api/integrations?kind=prompts')
  .then(list => { poly.prompts.take(list); promptsError = null; }, error => { promptsError = `Couldn't read the prompts' skills. ${error.message}`; });
const writePrompt = async (id, text) => {
  const refused = [];
  for (const agent of ['claude', 'codex']) {
    const item = { kind: 'skill', agent, level: 'user', name: `poly-${id}` };
    await poly.post('/api/integrations', text !== null ? { kind: 'customize', action: 'write', item, text }
      : { kind: 'customize', action: 'remove', item }).catch(error => refused.push(error.message));
  }
  await readPromptSkills();
  if (refused.length) throw new Error(refused.join(' '));
};
async function switchPrompt(id, on) {
  poly.prompts.set(id, { off: !on });
  let failure = null;
  try { await writePrompt(id, on ? poly.prompts.get(id).text : null); }
  catch (error) {
    failure = error.message;
    if (on && !poly.prompts.get(id).on) poly.prompts.set(id, { off: true });
  }
  draw('extensions');
  if (failure) rowOf(`prompt:${id}`)?.showError(failure);
}
function promptsPage() {
  const rows = poly.prompts.list().map(prompt => ({
    id: `prompt:${prompt.id}`, title: prompt.title, keywords: `prompts prompt skill command ${prompt.title} ${prompt.text}`,
    hint: () => el('span', { class: 'settings-prompt' }, prompt.on ? el('code', { title: `Claude Code: /poly-${prompt.id} · Codex: $poly-${prompt.id}` }, `/poly-${prompt.id}`) : null,
      prompt.on ? ' ' : null, prompt.text.split('\n')[0]),
    controls: () => [
      el('button', { type: 'button', class: 'icon-btn', title: `Edit ${prompt.title}`, 'aria-label': `Edit ${prompt.title}`, onclick: () => editPrompt(prompt.id) }, icon('pencil')),
      toggle(prompt.enabled, prompt.title, (checked, node) => { node.disabled = true; void switchPrompt(prompt.id, checked); }),
    ],
  }));
  return [{ rows, note: promptsError ? el('p', { class: 'setting-error', role: 'alert' }, promptsError) : null }];
}
async function editPrompt(id) {
  const prompt = poly.prompts.get(id);
  const text = el('textarea', { class: 'input', rows: '10', 'aria-label': prompt.title, value: prompt.text });
  let finish = null;
  const reset = prompt.edited ? button('Restore default', async () => {
    try {
      poly.prompts.set(id, { text: '' });
      if (poly.prompts.get(id).on) await writePrompt(id, prompt.defaultText);
      finish?.(true);
      draw('extensions');
    } catch (error) {
      const line = text.closest('form')?.querySelector('.dialog-error');
      if (line) { line.textContent = error.message; line.hidden = false; }
    }
  }) : null;
  return shell.dialog({ title: prompt.title, className: 'dialog-wide settings-dialog', submit: 'Save', body: text, extra: reset,
    onOpen: (node, close) => { finish = close; },
    onSubmit: async () => {
      const value = text.value.trim();
      if (!value) throw new Error('A prompt needs words.');
      poly.prompts.set(id, { text: value === prompt.defaultText ? '' : value });
      if (poly.prompts.get(id).enabled) await writePrompt(id, value);
      draw('extensions');
      return true;
    } });
}

// ---- Remote Access & Voice -------------------------------------------------------------------------------------------
const remoteAccess = createRemoteAccess({
  draw: () => draw('remote-access'),
  tell,
  rowOf,
  toggle,
  select,
  addDisposer: fn => { disposers.get('remote-access')?.push(fn); },
  isVisible: () => viewingRemote,
});

const voiceSettings = createVoiceSettings({
  draw: () => draw('voice'),
  tell,
  rowOf,
  toggle,
  select,
  addDisposer: fn => { disposers.get('voice')?.push(fn); },
  isVisible: () => viewingVoice,
});

// ---- The 11 Pages ----------------------------------------------------------------------------------------
const DRAW = {
  general,
  voice: () => voiceSettings.page(),
  agents,
  providers: providersPage,
  appearance,
  keys: keysPage,
  git: gitPage,
  terminal,
  extensions: extensionsPage,
  connections: connectionsPage,
  'remote-access': () => remoteAccess.page(),
};
const ON_SHOW = {
  general: () => { readEditors(); readSitrep(); readCua(); },
  agents: () => { readStarts(); readSubagentDefaults(); readAgentConfigs(); if (poly.app.native && !settingsHost && !cuaState && !cuaLoading) readCua(); for (const agent of hostAgentsList().filter(item => KEY_AGENTS.has(item.id) && item.installed)) { readAgentKeys(agent, settingsHost, true); readOwnOff(agent); } if (settingsHost) readModels(true); else shell.readAgents().then(() => readModels(true), shell.fail); },
  git: readReviewWorktrees,
  extensions: loadExtensionsTab,
  // Poly's kept keys, and each key-carrying agent's own list, read again whenever the page shows.
  providers: () => {
    readProviderGroups();
    readCatalogue(settingsHost || null).then(() => draw('providers'), error => tell(error.message));
    for (const agent of hostAgentsList().filter(item => KEY_AGENTS.has(item.id) && item.installed)) readAgentKeys(agent, settingsHost, true);
    // Claude Code's maker and Codex's makers by name, which this page names as set up.
    const installed = id => hostAgentsList().some(agent => agent.id === id && agent.installed);
    Promise.all([installed('claude') ? readClaudeProvider() : null, installed('codex') ? readCodexConfig() : null]).then(() => draw('providers'));
  },
};
function sectionNode(part) {
  return el('section', { id: part.id || null, class: `settings-section${part.className ? ` ${part.className}` : ''}` },
    part.heading ? el('h2', { class: 'group-title' }, part.heading) : null,
    part.rows.length ? el('div', { class: 'settings-rows' }, ...part.rows.map(rowNode)) : null,
    part.note || null);
}
// A page drawn again keeps the focus on the same row's control.
function draw(name) {
  if (!page || !DRAW[name]) return;
  if (isRemoteClient() && !REMOTE_CLIENT_PAGES.has(name)) return;
  closeFontPicker(false);
  const old = sections.get(name);
  const focused = old?.contains(document.activeElement) ? document.activeElement.closest('.setting')?.dataset.row : null;
  for (const dispose of disposers.get(name) || []) dispose();
  disposers.set(name, []);
  if (name === 'agents') runsOnNodes.clear();
  const label = pageTitle(name);
  const node = el('div', { class: 'settings-group', dataset: { page: name, label } },
    el('h2', { class: 'settings-title settings-page-heading', hidden: true }, label),
    ...hostSections(name, [...DRAW[name](), ...(name === 'general' ? [{ rows: macRows() }] : [])]).map(sectionNode));
  if (old) old.replaceWith(node); else content.insertBefore(node, empty);
  sections.set(name, node);
  if (name === 'keys') filterKeys();
  filter();
  if (name === 'voice' && pendingVoiceRow && pageOpen && pageName === 'voice' && !search?.value.trim()) {
    const targetLine = node.querySelector(`.setting[data-row="${CSS.escape(pendingVoiceRow)}"]`);
    if (targetLine && !targetLine.hidden) {
      pendingVoiceRow = null;
      unmark();
      targetLine.classList.add('marked');
      targetLine.scrollIntoView({ block: 'center' });
      focusIn(targetLine);
      return;
    } else if (!node.querySelector('.setting[data-row="voice-loading"]')) {
      pendingVoiceRow = null;
    }
  }
  if (focused) node.querySelector(`.setting[data-row="${CSS.escape(focused)}"]`)?.querySelector('select, input, button')?.focus({ preventScroll: true });
}
// Settings search: matches every row across all pages whose indexed text contains all typed terms.
let switchingExtensionSearch = false;
function filter() {
  if (!page) return;
  const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length > 0 && !switchingExtensionSearch) {
    const extNode = sections.get('extensions');
    const extLabelMatch = extNode && words.every(word => extNode.dataset.label.toLowerCase().includes(word));
    const extRowMatch = extNode && [...extNode.querySelectorAll('.setting')].some(line => {
      if (line.dataset.unavailable === '1') return false;
      const text = `${line.textContent} ${line.dataset.keywords || ''}`.toLowerCase();
      return words.every(word => text.includes(word));
    });
    if (extNode && !extLabelMatch && !extRowMatch) {
      const tabs = settingsHost ? EXTENSION_TABS.filter(([id]) => id === 'mcp' || id === 'plugins') : EXTENSION_TABS;
      const matched = tabs.find(([id, label, kw]) => id !== extensionsTab && words.every(word => `${id} ${label} ${kw}`.toLowerCase().includes(word)));
      if (matched) {
        switchingExtensionSearch = true;
        try {
          extensionsTab = matched[0];
          draw('extensions');
          loadExtensionsTab();
        } finally {
          switchingExtensionSearch = false;
        }
        return;
      }
    }
  }
  title.textContent = pageTitle(pageName);
  title.hidden = words.length > 0;
  for (const nav of navButtons) nav.classList.toggle('selected', !words.length && nav.dataset.page === pageName);
  let found = 0;
  for (const [name, node] of sections) {
    const heading = node.querySelector(':scope > .settings-page-heading');
    if (heading) heading.hidden = !words.length;
    const bar = node.querySelector('.settings-keys-bar');
    if (bar && name === 'keys') {
      bar.hidden = words.length > 0;
      if (words.length > 0) filterKeys({ clear: true });
    }
    if (!words.length) {
      node.hidden = name !== pageName;
      for (const part of node.querySelectorAll('.setting')) part.hidden = part.dataset.unavailable === '1';
      for (const part of node.querySelectorAll('.settings-section')) part.hidden = false;
      continue;
    }
    const pageMatch = words.every(word => node.dataset.label.toLowerCase().includes(word));
    let matches = 0;
    for (const line of node.querySelectorAll('.setting')) {
      if (line.dataset.unavailable === '1') { line.hidden = true; continue; }
      const text = `${line.textContent} ${line.dataset.keywords || ''}`.toLowerCase();
      line.hidden = !pageMatch && !words.every(word => text.includes(word));
      if (!line.hidden) matches += 1;
    }
    for (const part of node.querySelectorAll('.settings-section')) part.hidden = !pageMatch && !part.querySelector('.setting:not([hidden])');
    node.hidden = !pageMatch && matches === 0;
    found += pageMatch ? 1 : matches;
  }
  empty.hidden = !words.length || found > 0;
  // Search reveals rows without navigating. Only probe the host on entry, never from redraws.
  const shown = pageOpen && !settingsHost && sections.get('remote-access')?.hidden === false;
  if (shown !== viewingRemote) {
    viewingRemote = shown;
    clearTimeout(remoteSearchTimer);
    if (shown && words.length) remoteSearchTimer = setTimeout(() => remoteAccess.read(), 180);
    else if (shown) void remoteAccess.read();
  }
  const voiceShown = pageOpen && !settingsHost && sections.get('voice')?.hidden === false;
  if (voiceShown !== viewingVoice) {
    viewingVoice = voiceShown;
    clearTimeout(voiceSearchTimer);
    if (voiceShown && words.length) voiceSearchTimer = setTimeout(() => voiceSettings.read(), 180);
    else if (voiceShown) void voiceSettings.read();
  }
}
function unmark() { for (const node of page?.querySelectorAll('.setting.marked') || []) node.classList.remove('marked'); }
function resolveTarget(rawName, rawRow) {
  let requested = typeof rawName === 'string' ? rawName : '';
  let row = rawRow;
  if (typeof row === 'string' && Object.hasOwn(ROW_ALIASES, row)) {
    const aliased = ROW_ALIASES[row];
    requested = aliased.page;
    row = aliased.row;
  }
  const name = ALIASES[requested] || requested;
  return { requested, name, row };
}
function resetHostForLocalPage(name) {
  if (!settingsHost) return false;
  if (!visiblePages().some(([key]) => key === name) || HOST_PAGES.has(name)) return false;
  settingsScope = 'all';
  settingsHost = '';
  starts.clear(); subagentDefaults.clear();
  claudeProvider = null; codexConfig = null;
  providerGroups = null; pickedProviders.clear();
  resetCuaState();
  if (page) {
    filterHostPages();
    for (const [key] of PAGES) draw(key);
  }
  return true;
}
function show(rawName, rawRow = null) {
  const prev = pageName;
  let { requested, name, row } = resolveTarget(rawName, rawRow);
  pendingVoiceRow = null;
  if (['mcp', 'plugins', 'customize', 'prompts'].includes(requested)) {
    extensionsTab = requested;
    if (requested === 'customize' && typeof row === 'string' && row.startsWith('customize:')) {
      customizeSubTab = row.slice('customize:'.length) || 'skills';
      row = null;
    }
  } else if (requested === 'skills') {
    extensionsTab = 'customize';
    customizeSubTab = 'skills';
  }
  resetHostForLocalPage(name);
  const holder = row ? [...sections.values()].find(node => node.querySelector(`.setting[data-row="${CSS.escape(String(row))}"]`))?.dataset.page : null;
  if (holder && holder !== name && name !== 'connections') name = holder;
  const allowed = visiblePages();
  const fallback = isRemoteClient() ? 'remote-access' : (name ? 'general' : allowed[0][0]);
  pageName = allowed.some(([key]) => key === name) && (!settingsHost || HOST_PAGES.has(name)) ? name : fallback;
  updateScopeChrome();
  pageOpen = true;
  if (prev === 'remote-access' && pageName !== 'remote-access') {
    for (const dispose of disposers.get('remote-access') || []) dispose();
    disposers.set('remote-access', []);
    remoteAccess.onLeave();
  }
  if (prev === 'voice' && pageName !== 'voice') {
    for (const dispose of disposers.get('voice') || []) dispose();
    disposers.set('voice', []);
    voiceSettings.onLeave();
  }
  if (pageName === 'extensions') draw('extensions');
  else if (pageName === 'remote-access') draw('remote-access');
  else if (pageName === 'voice') draw('voice');
  search.value = '';
  unmark();
  ON_SHOW[pageName]?.();
  filter();
  content.parentElement.scrollTop = 0;
  const id = row && pageName === 'connections' && !String(row).startsWith('connection:') && !['add-connection'].includes(row) ? `connection:${row}` : row;
  if (id && pageName === 'keys') filterKeys({ clear: true });
  const line = id ? rowOf(String(id)) : null;
  if (line && !line.hidden) {
    line.classList.add('marked');
    line.scrollIntoView({ block: 'center' });
    return line;
  } else if (id && pageName === 'voice' && rowOf('voice-loading')) {
    pendingVoiceRow = String(id);
  } else if (!row) {
    // Scroll cleanly to merged sub-section when navigated via legacy alias.
    const anchorSelector = requested === 'notifications' ? '.settings-notifications-section'
      : requested === 'sidebar' ? '.settings-sidebar-section'
      : requested === 'worktrees' ? '.setting[data-row="worktree-root"]'
      : requested === 'sitrep' ? '.setting[data-row="sitrep-on"]'
      : requested === 'scheduled' ? '#settings-scheduled'
      : null;
    const anchor = anchorSelector ? sections.get(pageName)?.querySelector(anchorSelector) : null;
    if (anchor) anchor.scrollIntoView({ block: 'start' });
  }
  return null;
}
// Settings takes the keys whenever it opens, as VS Code's and a Mac app's settings window do: the control of the row it
// opened at, else its search field; never the chat's box behind it, which would send what is typed here.
const CONTROLS = 'input:not([type="hidden"]), select, button, textarea, [tabindex="0"], [role="switch"]';
function firstControlIn(line) {
  if (!line) return null;
  const candidates = [
    ...(line.querySelector('.setting-control')?.querySelectorAll(CONTROLS) || []),
    ...line.querySelectorAll(CONTROLS),
  ];
  return candidates.find(node => !node.disabled && node.getAttribute('aria-disabled') !== 'true' && node.getClientRects().length > 0) || null;
}
function focusIn(line) {
  const control = firstControlIn(line);
  (control || search).focus({ preventScroll: true });
}
function onEscape(event) {
  if (event.key !== 'Escape' || event.defaultPrevented || !page || capturing || document.querySelector('dialog[open], :popover-open:not(#toasts)')) return;
  event.preventDefault();
  const field = document.activeElement;
  if (field?.matches?.('.settings-keys-bar input') && field.value) { field.value = ''; field.dispatchEvent(new Event('input')); return; }
  if (search.value) { search.value = ''; filter(); } else close();
}
function close() {
  if (!page || pending > 0) return;
  closeFontPicker(false);
  pageOpen = false;
  viewingRemote = false;
  clearTimeout(remoteSearchTimer);
  viewingVoice = false;
  clearTimeout(voiceSearchTimer);
  pendingVoiceRow = null;
  document.removeEventListener('keydown', onEscape, true);
  for (const list of disposers.values()) for (const dispose of list) dispose();
  disposers.clear();
  remoteAccess.onLeave(true);
  voiceSettings.onLeave(true);
  page.remove();
  // Nothing of the Settings closed stays held: each open draws them all anew.
  page = null;
  notice = null;
  content = null;
  title = null;
  search = null;
  empty = null;
  navButtons = [];
  scopeWrap = null;
  scopeTrigger = null;
  scopeBanner = null;
  clearHost = null;
  customizeHost = null;
  integrationHosts.clear();
  capturing = null;
  sections.clear();
  runsOnNodes.clear();
  pickedProviders.clear();
  // Never leave a disconnected remote host pinned across close/reopen.
  if (settingsHost && !connectedHosts().some(item => item.id === settingsHost)) {
    settingsScope = 'all';
    settingsHost = '';
    resetCuaState();
  }
  const app = document.getElementById('shell');
  if (app) app.inert = false;
  shell.emit('settings-view', false);
  shell.returnFocus(focusBack);
  focusBack = null;
}
// `back`: where the focus goes back as it closes (`core.js` `focusBefore`), taken as Settings was asked for (`settings.js`
// `open`), before its pages had loaded.
function open(name = '', row = null, back = undefined) {
  const target = typeof name === 'string' ? name : '';
  if (page) { shell.closeOverlays?.(); focusIn(show(target, row)); return true; }
  // Ensure reopening Settings never lands on a disconnected remote host (or keeps a stale remote when none exist).
  if (!hasRemoteMachines() || (settingsHost && !connectedHosts().some(item => item.id === settingsHost))) {
    const hadHost = Boolean(settingsHost);
    settingsScope = 'all';
    settingsHost = '';
    if (hadHost) resetCuaState();
  }
  resetHostForLocalPage(resolveTarget(target, row).name);
  focusBack = back === undefined ? shell.focusBefore() : back;
  shell.closeOverlays?.();
  const shownPages = visiblePages();
  search = el('input', { class: 'input settings-search', type: 'search', placeholder: 'Search settings', autocomplete: 'off', 'aria-label': 'Search settings' });
  navButtons = shownPages.map(([key, label]) => el('button', { type: 'button', class: 'side-row', dataset: { page: key }, onclick: () => show(key) }, el('span', { class: 'side-label' }, label)));
  title = el('h1', { class: 'settings-title' });
  empty = el('p', { class: 'settings-empty', hidden: true }, 'No settings match');
  notice = el('div', { class: 'settings-notice', 'aria-live': 'polite' });
  scopeBanner = el('div', { class: 'settings-scope-banner', hidden: true });
  content = el('div', { class: 'settings-inner' }, scopeBanner, title, empty);
  page = el('div', { class: `settings-page${poly.app.native ? ' native' : ''}`, role: 'region', 'aria-label': 'Settings' },
    el('nav', { class: 'settings-nav', 'aria-label': 'Settings pages' },
      el('div', { class: 'sidebar-top settings-top', 'data-drag': '' },
        el('button', { type: 'button', class: 'side-row back-row', onclick: close }, icon('chevron-left'), el('span', { class: 'side-label' }, 'Back to app'))),
      hostPicker(),
      el('div', { class: 'settings-search-row' }, search), settingsNavigation()),
    el('div', { class: 'settings-main' }, el('div', { class: 'settings-main-top', 'data-drag': '' }), notice, el('div', { class: 'settings-content' }, content)));
  search.addEventListener('input', () => { pendingVoiceRow = null; unmark(); filter(); });
  // Pressing Enter or ArrowDown in Settings search picks the first visible matching row and focuses its control.
  search.addEventListener('keydown', event => {
    if ((event.key !== 'Enter' && event.key !== 'ArrowDown') || !search.value.trim()) return;
    const match = [...content.querySelectorAll('.settings-group:not([hidden]) .setting:not([hidden])')]
      .find(line => line.getClientRects().length > 0);
    if (!match) return;
    event.preventDefault();
    unmark();
    match.classList.add('marked');
    match.scrollIntoView({ block: 'center' });
    focusIn(match);
  });
  // Picking a search result row by clicking its label/text focuses the row's first interactive control.
  content.addEventListener('click', event => {
    if (!search?.value.trim()) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest(`${CONTROLS}, a, label, summary`)) return;
    const line = target.closest('.setting:not([hidden])');
    if (!line) return;
    unmark();
    line.classList.add('marked');
    line.scrollIntoView({ block: 'center' });
    focusIn(line);
  });
  page.addEventListener('pointerdown', unmark);
  document.addEventListener('keydown', onEscape, true);
  document.body.append(page);
  // The app behind is out of reach until Settings closes: no key or click reaches its box or its rows.
  const app = document.getElementById('shell');
  if (app) app.inert = true;
  shell.emit('settings-view', true);
  const readingHost = !isRemoteClient() && settingsHost ? readHostSettings(settingsHost) : null;
  for (const [key] of shownPages) draw(key);
  if (readingHost) void readingHost.then(() => { if (page) { for (const [key] of shownPages) draw(key); readModels(); } }).catch(() => { if (page) for (const [key] of shownPages) draw(key); });
  else if (!isRemoteClient() && isAllMachinesScope()) warmRemoteSettings();
  focusIn(show(target, row));
  return true;
}

// Expose every row across all pages for ⌘K quick search under Actions & Settings.
function rows() {
  const out = [];
  for (const [name, label] of visiblePages()) {
    for (const part of DRAW[name]()) {
      for (const spec of part.rows) out.push({ page: name, pageTitle: label, row: spec.id, title: spec.label || spec.title, keywords: spec.keywords || '' });
    }
  }
  if (isRemoteClient()) return out;
  // Include Voice settings rows for ⌘K quick search even before Settings › Voice has loaded backend status.
  for (const spec of voiceSettings.searchRows()) {
    if (!out.some(entry => entry.page === 'voice' && entry.row === spec.row)) {
      out.push({ page: 'voice', pageTitle: 'Voice', row: spec.row, title: spec.title, keywords: spec.keywords });
    }
  }
  // Include Keyboard Shortcuts (rendered inside keysPage's note wrapper) and Extensions sub-tabs for ⌘K search.
  for (const part of keysSections()) {
    for (const spec of part.rows) out.push({ page: 'keys', pageTitle: 'Keyboard Shortcuts', row: spec.id, title: spec.label || spec.title, keywords: spec.keywords || '', shortcut: true });
  }
  for (const [tabId, tabTitle, kw] of [
    ['mcp', 'MCP servers', 'mcp servers integrations tools claude codex antigravity'],
    ['plugins', 'Plugins', 'plugins marketplaces install enable disable claude codex antigravity'],
    ['customize', 'Customize', 'customize skills commands sub-agents hooks instructions'],
    ['prompts', 'Prompts', 'prompts skill command templates'],
  ]) {
    if (!out.some(entry => entry.page === 'extensions' && entry.title === tabTitle)) {
      out.push({ page: tabId, pageTitle: 'Extensions', row: null, title: tabTitle, keywords: kw });
    }
  }
  return out;
}

const baseGeneral = DRAW.general;
DRAW.general = () => [
  ...baseGeneral(),
  ...(settingsHost ? [] : [{
    id: 'settings-scheduled',
    heading: 'Scheduled tasks',
    className: 'settings-integration-section settings-scheduled-section',
    rows: [{
      id: 'scheduled-tasks',
      title: 'Scheduled tasks',
      untitled: true,
      keywords: 'scheduled tasks automations cron recurring timer schedule',
      body: () => {
        const host = el('div', { class: 'settings-scheduled-host' });
        const dispose = mountSchedules(host, close);
        disposers.get('general')?.push(dispose);
        return host;
      },
    }],
  }]),
  { heading: 'Computer & Browser Use', rows: cuaRows() },
  ...(settingsHost ? [] : [{ heading: 'SITREP', rows: sitrepRows() }]),
];
poly.on('media-ready', () => { if (viewingVoice) void voiceSettings.read(); else draw('voice'); });
poly.on('speech', event => voiceSettings.onEvent(event));
poly.on('settings', () => { draw('general'); draw('agents'); draw('git'); if (!capturing) draw('appearance'); });
poly.on('agents', () => { if (page && pageName === 'agents') readModels(); draw('agents'); if (page && pageName === 'general') draw('general'); });
// The engine's word that an agent's providers or models changed on a machine (its own sign-in or configuration files, a
// refresh): its providers list read again where Settings has read it.
poly.on('agent-lists', event => {
  const host = event?.connection || '';
  const at = `${host}:${event?.agent || ''}`;
  if (!event?.agent || !KEY_AGENTS.has(event.agent) || !keyViews.has(at)) return;
  // Skip immediate echo from a `POST /api/agent-keys` whose fresh response we just stored.
  if (Date.now() - (keyViewFreshAt.get(at) || 0) < 2_000) return;
  const agent = (host === settingsHost ? hostAgentsList() : []).find(item => item.id === event.agent) || { id: event.agent };
  readAgentKeys(agent, host, true);
});
poly.on('usage', event => {
  const node = runsOnNodes.get(event?.agent);
  if (!node || (event?.connection || '') !== settingsHost) return;
  node.textContent = poly.usage.runsOn(event.agent, settingsHost || null) || '';
});
poly.on('cua', event => {
  const status = event?.status || event;
  if (status && typeof status === 'object') {
    cuaLiveStatus = { ...status };
    if (page && pageName === 'general') draw('general');
  }
});
poly.on('keys', () => { if (!capturing) draw('keys'); });
poly.on('notification-outcome', () => draw('appearance'));
poly.on('prefs', ({ key } = {}) => {
  if (capturing) return;
  if (key === 'send-shortcut') draw('keys');
  if (!syncingAppearance && (key === 'chat-style' || key === 'css-snippets' || key === 'agent-marks')) draw('appearance');
  if (!syncingStatusBar && (key === 'status-bar' || key === 'status-bar.items')) draw('appearance');
  if (!syncingSidebarPref && SIDEBAR_PREF_KEYS.has(key)) draw('appearance');
  if (key === 'media-microphone' || key === 'media-dictation-mode' || key === 'media-noise-reduction' || key === 'voice-auto-send') draw('voice');
});
poly.on('connection', data => { draw('connections'); afterConnect(data?.status); });
poly.on('remote-access', () => { if (viewingRemote) void remoteAccess.read(); });
window.addEventListener('focus', () => {
  if (page && pageName === 'general') {
    readCua({ fresh: false });
    if (!settingsHost) {
      const updateRow = rowOf('mac-auto-update');
      if (updateRow && updateRow.dataset.unavailable !== '1' && !updateRow.hidden) refreshUpdateStatus();
    }
  }
  if (viewingRemote) void remoteAccess.read();
  if (viewingVoice) void voiceSettings.read();
});
poly.on('route', close);
export { open, rows, draw, tell };
