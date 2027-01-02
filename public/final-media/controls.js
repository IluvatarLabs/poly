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
  origin: () => ({
    kind: 'main', target: mainTarget, actions: mainTarget.actions(), chat: poly.state.chatId, project: poly.state.project?.id, composer: poly.composer,
    start: !poly.state.chatId ? poly.composer?.exportStart?.() || null : null,
  }),
  same: source => source.kind === 'main' && source.chat === poly.state.chatId && source.project === poly.state.project?.id && source.composer === poly.composer,
  insert: text => poly.composer.insert(text),
  submit: () => Boolean(poly.composer?.submit?.()),
};
const sessionTargets = new Set();
let capabilities = { dictation: false, appleSpeech: false };
let busy = false, mounted = false, feature;
// Current dictation state rendered on the active target's button: 'idle', 'starting', 'recording', 'transcribing', or 'cleaning'.
let dictation = 'idle';
let recordingTarget = null;
// The chat a recording was started in (`origin`): the main chat's button is the same whichever chat is on screen.
let recordingSource = null;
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
// Whether the chat a recording was started in still stands beside the one in focus, with a microphone button of its own.
export const standsBeside = source => source?.kind === 'main' && source.actions !== mainTarget.actions() && source.actions?.getClientRects().length > 0;
export function setDictationTarget(target, source = null) { recordingTarget = target || null; recordingSource = source; sync(); }
export function setDictationState(value) {
  dictation = value;
  if (value !== 'recording') levels = [];
  if (value !== 'recording' && !(shell.phone && ['transcribing', 'cleaning'].includes(value))) livePreview = '';
  if (value !== 'cleaning') skipCleanupFn = null;
  sync();
}
export function setDictationPreview(text) {
  const next = String(text || '').trim();
  // On a phone the words heard stand in the box itself till those written take their place (`setDictationState`).
  if (next === livePreview || (!next && shell.phone)) return;
  livePreview = next;
  sync();
}
export function setCleanupSkip(fn) {
  skipCleanupFn = fn;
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
export function registerDictationTarget({ actions, root, input, insert, submit = null, chat = null }) {
  const target = {
    actions: () => actions,
    input: () => input,
    containsFocus: () => Boolean((root?.closest?.('.agent-session') || root || actions.closest('.agent-session') || actions.closest('.composer-place'))?.contains(document.activeElement)),
    available: () => Boolean(actions.isConnected && input.isConnected && !input.disabled && !actions.closest('[hidden], [inert]') && actions.getClientRects().length > 0),
    origin: () => ({ kind: 'session', target, ...(chat ? { chat: chat() || null } : {}) }),
    same: source => source.kind === 'session' && source.target === target,
    live: () => sessionTargets.has(target),
    insert: (text, focused = true) => insert(text, false, focused),
    submit: () => Boolean(submit?.()),
  };
  sessionTargets.add(target);
  sync();
  queueMicrotask(sync);
  requestAnimationFrame(sync);
  return () => {
    sessionTargets.delete(target);
    for (const node of actions.querySelectorAll('.media-dictate, .media-level, .media-preview-live, .media-cleaning')) node.remove();
    const box = actions.closest('.composer-bar')?.parentElement;
    if (box?.classList.contains('composer-box')) {
      for (const node of box.querySelectorAll(':scope > .media-preview-live')) node.remove();
    }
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
function execute(action, ...args) {
  const page = shell.phonePage;
  return implementation().then(module => {
    if (page === shell.phonePage) return module.perform(action, ...args);
  }).catch(error => toast(error.message, { error: true }));
}
export const chooseMicrophone = () => implementation().then(module => module.chooseMicrophone());

function registerDictation() {
  if (!capabilities.dictation) {
    poly.commands.register('media.dictation', { run: () => toast('Microphone dictation is not available in this browser.', { error: true }) });
    return;
  }
  poly.commands.register('media.dictation', { title: 'Dictation', key: null, run: trigger => execute('dictation', trigger) });
  poly.commands.register('media.dictation.finish', { run: () => execute('finish', 'long-press') });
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

// The app's microphones as the button's menu lists them, a chosen one that is unplugged named too.
function microphoneRows(items) {
  const saved = String(poly.store.get('media-microphone', ''));
  const found = saved ? items.find(item => String(item.id) === saved) : null;
  if (found) {
    const next = found.name || String(found.id);
    if (next !== activeMicName) { activeMicName = next; sync(); }
  }
  const rows = [
    { heading: 'Microphone' },
    { label: 'System default', checked: !saved, run: () => selectMic('', '') },
    ...items.map(item => {
      const id = String(item.id);
      const name = item.name || id;
      return { label: name, checked: id === saved, run: () => selectMic(id, name) };
    }),
  ];
  if (saved && !found) {
    rows.push({ label: activeMicName ? `${activeMicName} (disconnected)` : 'Disconnected microphone', checked: true, disabled: true });
  }
  return rows;
}
async function openMicMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  if (dictation !== 'idle') return;
  const at = { x: event.clientX, y: event.clientY };
  const gen = ++menuGen;
  let items, speechStatus;
  try { [items, speechStatus] = await Promise.all([mediaList('microphones'), poly.get('/api/speech/status').catch(() => null)]); }
  catch (error) { if (gen === menuGen) toast(error.message, { error: true }); return; }
  if (gen !== menuGen || dictation !== 'idle') return;
  const menuItems = items ? microphoneRows(items)
    : [{ label: 'Choose microphone…', run: () => chooseMicrophone().catch(error => toast(error.message, { error: true })) }];
  menuItems.push('-');
  if (speechStatus?.settings) {
    const on = Boolean(speechStatus.settings.cleanup?.enabled);
    menuItems.push({ label: 'AI cleanup', checked: on, run: () => toggleAiCleanup(!on) });
  }
  menuItems.push({ label: 'Voice settings…', run: () => poly.settings.open('voice') });
  poly.ui.menu(at, menuItems);
}

function syncTarget(target, key, actions = target.actions()) {
  if (!actions) return;
  if (capabilities.dictation && !actions.querySelector('.media-dictate')) {
    actions.insertBefore(el('button', {
      type: 'button',
      class: 'icon-btn media-dictate',
      onclick: () => execute('toggle', target),
      oncontextmenu: openMicMenu,
    }), actions.querySelector('.round-btn'));
  }
  const beside = standsBeside(recordingSource);
  const isOwner = recordingTarget === target && (!beside || actions === recordingSource.actions);
  // With another chat on screen the button is that chat's own, but while it records: then it says whose, and stops it.
  const elsewhere = isOwner && !beside && recordingSource && !target.same(recordingSource) ? shell.chatSummary(recordingSource.chat)?.title || 'New chat' : '';
  const state = isOwner && (!elsewhere || dictation === 'recording') ? dictation : 'idle';
  const recording = state === 'recording';
  const preview = elsewhere ? `${elsewhere}${livePreview ? `: ${livePreview}` : ''}` : livePreview;
  const cleaning = state === 'cleaning';
  for (const control of actions.querySelectorAll('.media-dictate')) {
    const words = recording ? `Stop dictation${elsewhere ? ` in ${elsewhere}` : ''}`
      : state === 'transcribing' ? 'Transcribing…'
        : cleaning ? 'Cleaning up…'
          : state === 'starting' ? 'Starting dictation…'
            : 'Dictate';
    if (control.dataset.state !== state || !control.firstChild) {
      control.dataset.state = state;
      control.replaceChildren(recording ? poly.ui.icon('stop') : poly.ui.icon('mic'));
    }
    const micSuffix = state === 'idle' && activeMicName ? ` · ${activeMicName}` : '';
    control.title = `${words}${key && state === 'idle' ? ` ${key}` : ''}${micSuffix}`;
    control.setAttribute('aria-label', words);
    control.setAttribute('aria-pressed', String(recording));
    control.setAttribute('aria-busy', String(state === 'starting' || state === 'transcribing' || cleaning));
    // While it records a click finishes it, and while its words are recognized one starts the next.
    control.disabled = !recording && (busy || !target.available());

    let meter = actions.querySelector('.media-level');
    if (recording && !meter) control.before(meter = el('span', { class: 'media-level', 'aria-hidden': 'true' }, ...Array.from({ length: BARS }, () => el('i'))));
    else if (!recording && meter) { meter.remove(); meter = null; }
    meter?.querySelectorAll('i').forEach((bar, index) => {
      const level = levels[index - (BARS - levels.length)];
      bar.style.height = `${level === undefined ? 2 : barHeight(level)}px`;
    });

    const bar = actions.closest('.composer-bar');
    const previewBox = bar?.parentElement?.classList.contains('composer-box') ? bar.parentElement : null;
    let previewNode = previewBox
      ? previewBox.querySelector(':scope > .media-preview-live')
      : actions.querySelector('.media-preview-live');
    if (previewBox) {
      for (const stale of actions.querySelectorAll('.media-preview-live')) stale.remove();
    }
    if ((recording || shell.phone) && preview) {
      if (!previewNode) {
        previewNode = el('span', { class: 'media-preview-live', 'aria-live': 'polite' });
        if (previewBox) bar.before(previewNode);
        else (meter || control).before(previewNode);
      }
      if (previewNode.textContent !== preview) {
        previewNode.textContent = preview;
        previewNode.title = preview;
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
  if (standsBeside(recordingSource)) syncTarget(mainTarget, key, recordingSource.actions);
  for (const target of sessionTargets) syncTarget(target, key);
}

function prewarmNative() {
  if (!native() || !capabilities.dictation || dictation !== 'idle') return;
  native().postMessage({ action: 'prewarm', microphone: String(poly.store.get('media-microphone', '')) }).catch(() => {});
}

function schedulePreload() {
  if (!capabilities.dictation) return;
  const run = () => {
    if (!capabilities.dictation) return;
    void implementation().catch(() => {});
    prewarmNative();
  };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 1500 });
  else setTimeout(run, 800);
}

export function mount() {
  if (mounted) return;
  mounted = true;
  // The app declares microphone/speech usage in Info.plist. This metadata read requests no permissions; idle prewarm
  // only configures a stopped capture session when access is already granted, and recording starts only on user action.
  if (native()) {
    ready = native().postMessage({ action: 'capabilities' }).then(value => {
      capabilities = {
        dictation: Boolean(value?.dictation),
        appleSpeech: Boolean(value?.appleSpeech),
      };
      registerDictation();
      sync();
      refreshMicName();
      schedulePreload();
      shell.emit('media-ready');
    }).catch(error => { toast(error.message, { error: true }); throw error; });
  } else {
    capabilities = { dictation: Boolean(navigator.mediaDevices?.getUserMedia), appleSpeech: false };
    registerDictation();
    sync();
    schedulePreload();
  }
  ready.catch(() => {});
  // The shortcut held down is one press: its repeats would each run the command again and end the recording just begun.
  document.addEventListener('keydown', event => {
    if (!event.repeat) return;
    const command = poly.commands.list().find(item => item.id === 'media.dictation');
    if (shell.parseKey(command?.key).some(key => !key.hold && shell.matchesKey(key, event))) event.preventDefault();
  }, true);
  // The page's own shortcut release: needed for both 'hold' and 'auto' (tap vs hold) modes so release follows press
  // however soon the dictation module has loaded. Long-press (`hold:`) shortcuts release through `keys.js`.
  document.addEventListener('keyup', event => {
    const mode = poly.store.get('media-dictation-mode', 'auto');
    if (!capabilities.dictation || (mode !== 'hold' && mode !== 'auto')) return;
    const command = poly.commands.list().find(item => item.id === 'media.dictation');
    if (shell.parseKey(command?.key).some(key => !key.hold && (key.code ? key.code === event.code : key.key === event.key))) execute('finish');
  });
  poly.on('prefs', ({ key } = {}) => {
    if (key === 'media-microphone') {
      refreshMicName();
      prewarmNative();
    }
  });
  for (const event of ['route', 'chat', 'tabs', 'layout', 'connection']) poly.on(event, () => queueMicrotask(sync));
}
