// Only controls that the first screen draws, command registration and native capability metadata live here.
// Dialog/capture implementation is imported at the user's action, as files.js defers its renderer.
import { poly, shell } from '../core.js';
const { el, toast } = poly.ui;
const native = () => window.webkit?.messageHandlers?.media;
const available = () => Boolean(poly.state.project && document.querySelector('.tab-chat:not(.chat-away) .composer-input:not(:disabled)') && poly.tabs.isShown('chat'));
let capabilities = { audio: false, dictation: false };
let busy = false, mounted = false, feature;
// Current dictation state rendered on the button: 'idle', 'starting', 'recording', or 'transcribing' (`media.js`).
let dictation = 'idle';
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
// Settings' lists, the app's alone (`Media.swift`): its microphones, or the languages it recognizes on-device.
export const mediaList = action => native()?.postMessage({ action }) ?? null;
export function setMediaBusy(value) { busy = value; sync(); }
export function setDictationState(value) { dictation = value; if (value !== 'recording') levels = []; sync(); }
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
  // Without on-device dictation the dictation key still says why it cannot start, in the app's words
  // (`Transcription.swift`); with no title, no menu, palette or shortcut lists it.
  if (!capabilities.dictation) {
    poly.commands.register('media.dictation', { run: () => toast('On-device dictation is not available in this build or language.', { error: true }) });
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

async function openMicMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  if (dictation !== 'idle') return;
  const at = { x: event.clientX, y: event.clientY };
  if (!native()) {
    poly.ui.menu(at, [
      { label: 'Choose microphone…', run: () => chooseMicrophone().catch(error => toast(error.message, { error: true })) },
      '-',
      { label: 'Dictation settings…', run: () => poly.settings.open('general', 'media-microphone') },
    ]);
    return;
  }
  const gen = ++menuGen;
  let items;
  try { items = await mediaList('microphones'); }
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
  menuItems.push('-', { label: 'Dictation settings…', run: () => poly.settings.open('general', 'media-microphone') });
  poly.ui.menu(at, menuItems);
}

function sync() {
  const actions = document.querySelector('.tab-chat:not(.chat-away) .composer-actions');
  if (actions && capabilities.dictation && !actions.querySelector('.media-dictate')) {
    actions.insertBefore(el('button', {
      type: 'button',
      class: 'icon-btn media-dictate',
      onclick: () => execute('toggle'),
      oncontextmenu: openMicMenu,
    }), actions.querySelector('.round-btn'));
  }
  const key = poly.commands.keyLabel?.('media.dictation') || '';
  for (const control of actions?.querySelectorAll('.media-dictate') || []) {
    const recording = dictation === 'recording';
    const words = recording ? 'Stop dictation' : dictation === 'transcribing' ? 'Transcribing…' : 'Dictate';
    if (control.dataset.state !== dictation || !control.firstChild) {
      control.dataset.state = dictation;
      control.replaceChildren(recording ? poly.ui.icon('stop') : micIcon());
    }
    const micSuffix = dictation === 'idle' && activeMicName ? ` · ${activeMicName}` : '';
    const hint = dictation === 'idle' ? ' (Right-click to switch mic)' : '';
    control.title = `${words}${key && dictation === 'idle' ? ` ${key}` : ''}${micSuffix}${hint}`;
    control.setAttribute('aria-label', words);
    control.setAttribute('aria-pressed', String(recording));
    control.setAttribute('aria-busy', String(dictation === 'starting' || dictation === 'transcribing'));
    // While it records it stays a button: a click finishes it.
    control.disabled = !recording && (busy || !available());
    let meter = control.previousElementSibling?.classList.contains('media-level') ? control.previousElementSibling : null;
    if (recording && !meter) control.before(meter = el('span', { class: 'media-level', 'aria-hidden': 'true' }, ...Array.from({ length: BARS }, () => el('i'))));
    else if (!recording && meter) { meter.remove(); meter = null; }
    meter?.querySelectorAll('i').forEach((bar, index) => {
      const level = levels[index - (BARS - levels.length)];
      bar.style.height = `${level === undefined ? 2 : barHeight(level)}px`;
    });
  }
}

export function mount() {
  if (mounted) return;
  mounted = true;
  // The app declares microphone/speech usage in Info.plist. This metadata read requests no permissions; capture and
  // recording start only on user action in the lazy-loaded implementation.
  if (native()) ready = native().postMessage({ action: 'capabilities' }).then(value => { capabilities = value; registerDictation(); sync(); refreshMicName(); shell.emit('media-ready'); }).catch(error => { toast(error.message, { error: true }); throw error; });
  else {
    const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
    const speech = Speech ? new Speech() : null;
    capabilities = { audio: Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder), dictation: Boolean(speech && 'processLocally' in speech && navigator.mediaDevices?.getUserMedia) };
    registerDictation();
  }
  ready.catch(() => {});
  // The page's own shortcut, held: its release is heard here, so that it follows the press however soon the dictation
  // module has loaded (both go through `execute`, in order). Long-press (`hold:`) shortcuts release through `keys.js`.
  document.addEventListener('keyup', event => {
    if (!capabilities.dictation || poly.store.get('media-dictation-mode', 'toggle') !== 'hold') return;
    const command = poly.commands.list().find(item => item.id === 'media.dictation');
    if (shell.parseKey(command?.key).some(key => !key.hold && (key.code ? key.code === event.code : key.key === event.key))) execute('finish');
  });
  poly.on('prefs', ({ key } = {}) => { if (key === 'media-microphone') refreshMicName(); });
  for (const event of ['route', 'chat', 'tabs', 'connection']) poly.on(event, () => queueMicrotask(sync));
}
