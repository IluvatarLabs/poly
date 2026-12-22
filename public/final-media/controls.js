// Only controls that the first screen draws, command registration and native capability metadata live here.
// Dialog/capture implementation is imported at the user's action, as files.js defers its renderer.
import { poly, shell } from '../core.js';
const { el, toast } = poly.ui;
const native = () => window.webkit?.messageHandlers?.media;
const mainTarget = {
  actions: () => document.querySelector('.tab-chat:not(.chat-away) .composer-actions'),
  input: () => document.querySelector('.tab-chat:not(.chat-away) .composer-input'),
  containsFocus: () => Boolean(document.querySelector('.tab-chat:not(.chat-away)')?.contains(document.activeElement)),
  available: () => {
    const actions = mainTarget.actions();
    const input = document.querySelector('.tab-chat:not(.chat-away) .composer-input:not(:disabled)');
    return Boolean(poly.state.project && actions && input && !actions.closest('[hidden], [inert]') && poly.tabs.isShown('chat'));
  },
  origin: () => ({ kind: 'main', target: mainTarget, chat: poly.state.chatId, project: poly.state.project?.id, composer: poly.composer }),
  same: source => source.kind === 'main' && source.chat === poly.state.chatId && source.project === poly.state.project?.id && source.composer === poly.composer,
  insert: text => poly.composer.insert(text),
  submit: () => Boolean(poly.composer?.submit?.()),
};
const sessionTargets = new Set();
let capabilities = { audio: false, dictation: false, appleSpeech: false };
let busy = false, mounted = false, feature;
// Current dictation state rendered on the active target's button: 'idle', 'starting', 'recording', 'transcribing', or 'cleaning'.
let dictation = 'idle';
let recordingTarget = null;
let livePreview = '';
let skipCleanupFn = null;
let activeMicName = '';
let menuGen = 0;
let ready = Promise.resolve();
let stylesheet;

function mediaStyles() {
  stylesheet ||= new Promise((resolve, reject) => {
    const link = el('link', { rel: 'stylesheet', href: poly.url('/media.css') });
    link.onload = resolve;
    link.onerror = () => { link.remove(); stylesheet = null; reject(new Error('Media styles could not load. Try again.')); };
    document.head.append(link);
  });
  return stylesheet;
}

export const mediaCapabilities = () => ({ ...capabilities });
// Settings' lists, the app's alone (`Media.swift`): its microphones.
export const mediaList = action => native()?.postMessage({ action }) ?? null;
export function setMediaBusy(value) { busy = value; sync(); }
export function setDictationTarget(target) { recordingTarget = target || null; sync(); }
export function setDictationState(value) {
  dictation = value;
  if (value !== 'recording') levels = [];
  if (value !== 'recording') livePreview = '';
  if (value !== 'cleaning') skipCleanupFn = null;
  sync();
}
export function setDictationPreview(text) {
  const next = String(text || '').trim();
  if (next === livePreview) return;
  livePreview = next;
  sync();
}
export function setCleanupSkip(fn) {
  skipCleanupFn = typeof fn === 'function' ? fn : null;
  sync();
}
export function resolveDictationTarget() {
  const all = [mainTarget, ...sessionTargets];
  const focused = all.find(target => target.available() && target.containsFocus());
  if (focused) return focused;
  const activeId = poly.tabs.active?.();
  const activeBody = activeId ? poly.tabs.body?.(activeId) : null;
  if (activeBody) {
    const inActiveTab = all.find(target => target.available() && activeBody.contains(target.actions()));
    if (inActiveTab) return inActiveTab;
  }
  if (mainTarget.available()) return mainTarget;
  return [...sessionTargets].find(target => target.available()) || null;
}
export function registerDictationTarget({ actions, root, input, insert, submit = null }) {
  const target = {
    actions: () => actions,
    input: () => input,
    containsFocus: () => Boolean((root?.closest?.('.agent-session') || root || actions.closest('.agent-session') || actions.closest('.composer-place'))?.contains(document.activeElement)),
    available: () => Boolean(actions.isConnected && input.isConnected && !input.disabled && !actions.closest('[hidden], [inert]') && actions.getClientRects().length > 0),
    origin: () => ({ kind: 'session', target }),
    same: source => source.kind === 'session' && source.target === target,
    insert: text => insert(text),
    submit: () => Boolean(submit?.()),
  };
  sessionTargets.add(target);
  sync();
  queueMicrotask(sync);
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sync);
  return () => {
    sessionTargets.delete(target);
    for (const node of actions.querySelectorAll('.media-dictate, .media-level, .media-preview-live, .media-cleaning')) node.remove();
    if (recordingTarget === target) {
      if (dictation === 'starting' || dictation === 'recording') execute('finish', 'long-press');
      else if (dictation === 'cleaning') skipCleanupFn?.();
      else if (dictation === 'idle') recordingTarget = null;
    }
    sync();
  };
}
// The input level while it records: a strip of bars left of the button, the newest at the right, one a read (OpenWhispr's
// `PillWaveform`, MIT: 2 px bars 2 px apart; its `normalizeWaveformLevel`: RMS above a 0.0018 floor, against 0.055,
// curved by 0.68).
const BARS = 20;
let levels = [];
export function setDictationLevel(rms) { levels = [...levels, rms].slice(-BARS); sync(); }
const barHeight = rms => 2 + Math.pow(Math.min(1, Math.max(0, rms - 0.0018) / 0.055), 0.68) * 14;
async function implementation() {
  await Promise.all([ready, mediaStyles()]);
  feature ||= import('../media.js').then(module => { module.mount(); return module; }).catch(error => { feature = null; throw error; });
  return feature;
}
const execute = (action, ...args) => implementation().then(module => module.perform(action, ...args)).catch(error => toast(error.message, { error: true }));
export const chooseMicrophone = () => implementation().then(module => module.chooseMicrophone());

function registerDictation() {
  if (!capabilities.dictation) {
    poly.commands.register('media.dictation', { run: () => toast('Microphone dictation is not available in this browser.', { error: true }) });
    return;
  }
  poly.commands.register('media.dictation', { title: 'Dictation', key: null, run: trigger => execute('dictation', trigger) });
  poly.commands.register('media.dictation.finish', { run: () => execute('finish', 'long-press') });
}

// Icon-only dictation button left of Send (microphone icon, switching to a filled square while recording), with its
// action name and shortcut in the tooltip. Drawn on the page's 24-unit stroke grid.
const MIC = 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM19 11a7 7 0 0 1-14 0M12 18v3';
function micIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon icon-mic');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', MIC);
  svg.append(path);
  return svg;
}
function selectMic(id, name) {
  poly.store.set('media-microphone', id);
  activeMicName = id ? name : '';
  shell.emit('prefs', { key: 'media-microphone' });
  sync();
}

function refreshMicName() {
  const saved = String(poly.store.get('media-microphone', ''));
  if (!saved || !native()) {
    if (activeMicName) { activeMicName = ''; sync(); }
    return;
  }
  mediaList('microphones')?.then(items => {
    if (String(poly.store.get('media-microphone', '')) !== saved) return;
    const match = items.find(item => String(item.id) === saved);
    const next = match ? (match.name || String(match.id)) : '';
    if (next !== activeMicName) { activeMicName = next; sync(); }
  }, () => {});
}

async function toggleAiCleanup(enabled) {
  try {
    await poly.post('/api/speech/settings', { cleanup: { enabled: Boolean(enabled) } });
    shell.emit('speech', { kind: 'status' });
    toast(enabled ? 'AI cleanup enabled for dictation.' : 'AI cleanup disabled for dictation.');
  } catch (error) {
    toast(error?.message || 'Could not update AI cleanup setting.', { error: true });
  }
}

const isRemoteClient = () => poly.state.remoteSession?.remote === true;

async function openMicMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  if (dictation !== 'idle') return;
  const at = { x: event.clientX, y: event.clientY };
  const gen = ++menuGen;
  const remote = isRemoteClient();
  const statusPromise = remote ? Promise.resolve(null) : poly.get('/api/speech/status').catch(() => null);
  if (!native()) {
    const speechStatus = await statusPromise;
    if (gen !== menuGen || dictation !== 'idle') return;
    const menuItems = [
      { label: 'Choose microphone…', run: () => chooseMicrophone().catch(error => toast(error.message, { error: true })) },
    ];
    if (!remote) {
      menuItems.push('-');
      if (speechStatus?.settings) {
        const on = Boolean(speechStatus.settings.cleanup?.enabled);
        menuItems.push({ label: 'AI cleanup', checked: on, run: () => toggleAiCleanup(!on) });
      }
      menuItems.push({ label: 'Voice settings…', run: () => poly.settings.open('voice') });
    }
    poly.ui.menu(at, menuItems);
    return;
  }
  let items, speechStatus;
  try { [items, speechStatus] = await Promise.all([mediaList('microphones'), statusPromise]); }
  catch (error) { if (gen === menuGen) toast(error.message, { error: true }); return; }
  if (gen !== menuGen || dictation !== 'idle') return;
  const saved = String(poly.store.get('media-microphone', ''));
  const found = saved ? items.find(item => String(item.id) === saved) : null;
  if (found) {
    const next = found.name || String(found.id);
    if (next !== activeMicName) { activeMicName = next; sync(); }
  }
  const menuItems = [
    { heading: 'Microphone' },
    { label: 'System default', checked: !saved, run: () => selectMic('', '') },
    ...items.map(item => {
      const id = String(item.id);
      const name = item.name || id;
      return { label: name, checked: id === saved, run: () => selectMic(id, name) };
    }),
  ];
  if (saved && !found) {
    menuItems.push({ label: activeMicName ? `${activeMicName} (disconnected)` : 'Disconnected microphone', checked: true, disabled: true });
  }
  if (!remote) {
    menuItems.push('-');
    if (speechStatus?.settings) {
      const on = Boolean(speechStatus.settings.cleanup?.enabled);
      menuItems.push({ label: 'AI cleanup', checked: on, run: () => toggleAiCleanup(!on) });
    }
    menuItems.push({ label: 'Voice settings…', run: () => poly.settings.open('voice') });
  }
  poly.ui.menu(at, menuItems);
}

function syncTarget(target, key) {
  const actions = target.actions();
  if (!actions) return;
  if (capabilities.dictation && !actions.querySelector('.media-dictate')) {
    actions.insertBefore(el('button', {
      type: 'button',
      class: 'icon-btn media-dictate',
      onclick: () => execute('toggle', target),
      oncontextmenu: openMicMenu,
    }), actions.querySelector('.round-btn'));
  }
  const isOwner = recordingTarget === target;
  const state = isOwner ? dictation : 'idle';
  const recording = state === 'recording';
  const cleaning = state === 'cleaning';
  for (const control of actions.querySelectorAll('.media-dictate')) {
    const words = recording ? 'Stop dictation'
      : state === 'transcribing' ? 'Transcribing…'
        : cleaning ? 'Cleaning up…'
          : state === 'starting' ? 'Starting dictation…'
            : 'Dictate';
    if (control.dataset.state !== state || !control.firstChild) {
      control.dataset.state = state;
      control.replaceChildren(recording ? poly.ui.icon('stop') : micIcon());
    }
    const micSuffix = state === 'idle' && activeMicName ? ` · ${activeMicName}` : '';
    const hint = state === 'idle' ? ' (Right-click for mic & voice options)' : '';
    control.title = `${words}${key && state === 'idle' ? ` ${key}` : ''}${micSuffix}${hint}`;
    control.setAttribute('aria-label', words);
    control.setAttribute('aria-pressed', String(recording));
    control.setAttribute('aria-busy', String(state === 'starting' || state === 'transcribing' || cleaning));
    // While it records it stays a button: a click finishes it.
    control.disabled = !recording && (busy || !target.available());

    let meter = actions.querySelector('.media-level');
    if (recording && !meter) control.before(meter = el('span', { class: 'media-level', 'aria-hidden': 'true' }, ...Array.from({ length: BARS }, () => el('i'))));
    else if (!recording && meter) { meter.remove(); meter = null; }
    meter?.querySelectorAll('i').forEach((bar, index) => {
      const level = levels[index - (BARS - levels.length)];
      bar.style.height = `${level === undefined ? 2 : barHeight(level)}px`;
    });

    let previewNode = actions.querySelector('.media-preview-live');
    if (recording && livePreview) {
      if (!previewNode) {
        previewNode = el('span', { class: 'media-preview-live', 'aria-live': 'polite' });
        (meter || control).before(previewNode);
      }
      if (previewNode.textContent !== livePreview) {
        previewNode.textContent = livePreview;
        previewNode.title = livePreview;
      }
    } else if (previewNode) {
      previewNode.remove();
    }

    let cleanNode = actions.querySelector('.media-cleaning');
    if (cleaning) {
      if (!cleanNode) {
        cleanNode = el('span', { class: 'media-cleaning', role: 'status', 'aria-live': 'polite' },
          el('span', { class: 'media-cleaning-label' }, 'Cleaning up…'),
          el('button', {
            type: 'button',
            class: 'btn media-skip-btn',
            title: 'Skip AI cleanup and insert raw transcript (Esc)',
            onclick: () => skipCleanupFn?.(),
          }, 'Skip'));
        control.before(cleanNode);
      }
    } else if (cleanNode) {
      cleanNode.remove();
    }
  }
}

function sync() {
  const key = poly.commands.keyLabel?.('media.dictation') || '';
  syncTarget(mainTarget, key);
  for (const target of sessionTargets) syncTarget(target, key);
}

export function mount() {
  if (mounted) return;
  mounted = true;
  // The app declares microphone/speech usage in Info.plist. This metadata read requests no permissions; capture and
  // recording start only on user action in the lazy-loaded implementation.
  if (native()) {
    ready = native().postMessage({ action: 'capabilities' }).then(value => {
      capabilities = {
        audio: Boolean(value?.audio),
        dictation: Boolean(value?.dictation),
        appleSpeech: Boolean(value?.appleSpeech),
      };
      registerDictation();
      sync();
      refreshMicName();
      shell.emit('media-ready');
    }).catch(error => { toast(error.message, { error: true }); throw error; });
  } else {
    const canMic = Boolean(navigator.mediaDevices?.getUserMedia);
    const canAudioCtx = Boolean(window.AudioContext || window.webkitAudioContext);
    capabilities = { audio: canMic, dictation: canMic && canAudioCtx, appleSpeech: false };
    registerDictation();
    sync();
  }
  ready.catch(() => {});
  // The page's own shortcut release: needed for both 'hold' and 'auto' (tap vs hold) modes so release follows press
  // however soon the dictation module has loaded. Long-press (`hold:`) shortcuts release through `keys.js`.
  document.addEventListener('keyup', event => {
    const mode = poly.store.get('media-dictation-mode', 'auto');
    if (!capabilities.dictation || (mode !== 'hold' && mode !== 'auto')) return;
    const command = poly.commands.list().find(item => item.id === 'media.dictation');
    if (shell.parseKey(command?.key).some(key => !key.hold && (key.code ? key.code === event.code : key.key === event.key))) execute('finish');
  });
  poly.on('prefs', ({ key } = {}) => { if (key === 'media-microphone') refreshMicName(); });
  for (const event of ['route', 'chat', 'tabs', 'layout', 'connection']) poly.on(event, () => queueMicrotask(sync));
}
