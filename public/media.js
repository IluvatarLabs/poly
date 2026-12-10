// On-device dictation (recorded in place and inserted at the composer caret with no dialog) and attachment previews.
// Nothing initializes at page load.
import { poly, shell } from './core.js';
import { mediaCapabilities, setDictationLevel, setDictationState, setMediaBusy } from './final-media/controls.js';

const { el, toast } = poly.ui;
const native = () => window.webkit?.messageHandlers?.media;
const callNative = (action, extra = {}) => native().postMessage({ action, ...extra });
const origin = () => ({ chat: poly.state.chatId, project: poly.state.project?.id });
const same = source => source.chat === poly.state.chatId && source.project === poly.state.project?.id;
const input = () => document.querySelector('.tab-chat:not(.chat-away) .composer-input');
const available = () => Boolean(poly.state.project && input() && !input().disabled && poly.tabs.isShown('chat'));
const capabilities = mediaCapabilities();
let mounted = false;
let active = false;
let finishDictation = null;
let dictationStarting = false;
let finishWhenReady = false;
// Active dictation session mode ('hold' or 'toggle') and cancellation handle; held-shortcut gesture state lives below.
let dictationMode = null, cancelDictation = null;
let held = null, generation = 0, pendingGeneration = null, ending = Promise.resolve();

const holding = () => poly.store.get('media-dictation-mode', 'toggle') === 'hold';
// Settings › General › Dictation: the system's noise reduction (on unless turned off) and the language, none the system's.
const noiseReduction = () => poly.store.get('media-noise-reduction', true) !== false;
const language = () => String(poly.store.get('media-dictation-language', ''));
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;

export async function chooseMicrophone() {
  let devices;
  const key = native() ? 'media-microphone' : 'media-browser-microphone';
  if (native()) devices = await callNative('microphones');
  else {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    try { devices = (await navigator.mediaDevices.enumerateDevices()).filter(item => item.kind === 'audioinput').map(item => ({ id: item.deviceId, name: item.label })); }
    finally { stream.getTracks().forEach(track => track.stop()); }
  }
  const select = el('select', { class: 'input', 'aria-label': 'Microphone' }, el('option', { value: '' }, 'System default'),
    ...devices.map(item => el('option', { value: String(item.id) }, item.name || String(item.id))));
  select.value = String(poly.store.get(key, ''));
  await shell.dialog({ title: 'Microphone', body: select, submit: 'Use microphone', onSubmit: () => {
    poly.store.set(key, select.value); shell.emit('prefs', { key }); return true;
  } });
}

// The meter's reads while it records, one each 100 ms (OpenWhispr's `getRecordingAudioLevel`, MIT): in the app, its
// tap's loudest level since the last read; in a browser, an analyser's RMS (its `analyserRms`). A failed read ends the
// meter, never the recording, whose own end reports its failure.
function meter(stream) {
  let stopped = false, timer, context, analyser, samples;
  if (!native()) {
    context = new AudioContext();
    context.resume().catch(() => {});
    analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
    samples = new Float32Array(analyser.fftSize);
  }
  const read = async () => {
    if (native()) return Number((await callNative('level')).level) || 0;
    analyser.getFloatTimeDomainData(samples);
    return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
  };
  const tick = () => read().then(level => {
    if (stopped) return;
    setDictationLevel(level);
    timer = setTimeout(tick, 100);
  }, error => { stopped = true; console.warn('Dictation level meter stopped:', error); });
  tick();
  return () => { stopped = true; clearTimeout(timer); context?.close().catch(() => {}); };
}

// In-place dictation (no modal dialog): the microphone button reflects recording state, and a second click, pressing
// the shortcut again, releasing in Hold mode, or pressing Esc finishes recording and keeps the transcribed text. Words
// transcribe on-device and insert at the caret with spacing before prior text so they can be edited before sending. A
// brief tap of the held shortcut discards the recording. Capped at 60 seconds.
async function dictate(mode = 'toggle', gen = null, started = () => {}) {
  if (gen !== null && gen !== generation) return;
  const source = origin();
  let stream, recognition, speechEnded, speechFailure, transcript = '', timer, finished, endMeter;
  let stopping = false;
  const done = new Promise(resolve => { finished = resolve; });
  const stop = async keep => {
    if (stopping) return;
    stopping = true; clearTimeout(timer); endMeter?.();
    if (keep) setDictationState('transcribing');
    try {
      if (keep) {
        if (native()) {
          const recording = await callNative('stop');
          transcript = (await callNative('transcribe', { data: recording.data, language: language() })).text || '';
        } else {
          recognition.stop();
          await speechEnded;
          if (speechFailure) throw speechFailure;
        }
        requireOrigin(source);
        if (transcript.trim()) poly.composer.insert(transcript.trim());
        else toast('No speech was recognized.');
      }
    } catch (error) { toast(error.message, { error: true }); }
    finally { finished(); }
  };
  dictationMode = mode;
  dictationStarting = true;
  setDictationState('starting');
  try {
    if (native()) await callNative('record', { microphone: String(poly.store.get('media-microphone', '')), noiseReduction: noiseReduction() });
    else {
      recognition = new Speech(); recognition.processLocally = true; recognition.continuous = true; recognition.interimResults = false;
      const device = poly.store.get('media-browser-microphone', '');
      stream = await navigator.mediaDevices.getUserMedia({ audio: device ? { deviceId: { exact: device } } : true });
      speechEnded = new Promise(resolve => recognition.addEventListener('end', resolve, { once: true }));
      recognition.addEventListener('result', event => { transcript = [...event.results].filter(result => result.isFinal).map(result => result[0].transcript).join(' '); });
      recognition.addEventListener('error', event => { speechFailure = new Error(`On-device recognition failed: ${event.error}.`); });
      recognition.start(stream.getAudioTracks()[0]);
    }
    requireOrigin(source);
    // A tap of the held shortcut cancelled it while it started: nothing was heard, and nothing is kept.
    if (gen !== null && gen !== generation) return;
    finishDictation = () => { stop(true); return true; };
    cancelDictation = () => { stop(false); return true; };
    dictationStarting = false;
    setDictationState('recording');
    endMeter = meter(stream);
    started();
    timer = setTimeout(() => stop(true), 60_000);
    if (finishWhenReady) { finishWhenReady = false; stop(true); }
    await done;
  } finally {
    clearTimeout(timer); endMeter?.(); finishDictation = null; dictationStarting = false; finishWhenReady = false;
    // A start with no release (the palette's Dictation in Hold mode) ends with its dictation.
    dictationMode = null; cancelDictation = null; if (gen !== null && held?.gen === gen) held = null; started();
    if (native()) await callNative('cancel').catch(error => toast(error.message));
    recognition?.abort();
    stream?.getTracks().forEach(track => track.stop());
    setDictationState('idle');
  }
}

function toggleDictation() {
  if (finishDictation) return finishDictation();
  if (dictationStarting) { finishWhenReady = true; return true; }
  return capabilities.dictation ? run(dictate) : false;
}

// Hold-to-dictate gesture state: pressing starts dictation and releasing finishes it; releasing within 100 ms while
// startup is still pending treats it as an accidental tap and cancels dictation.
const TAP_MS = 100;
function cancelPending() {
  generation += 1; pendingGeneration = null;
  cancelDictation?.();
  return true;
}
// A start waits for a dictation a tap cancelled to end; it is pending until it listens, and a held one 100 ms at least.
function begin(mode) {
  const gen = ++generation;
  pendingGeneration = gen;
  held.gen = gen;
  let started;
  const listening = new Promise(resolve => { started = resolve; });
  Promise.all([listening, new Promise(resolve => setTimeout(resolve, mode === 'hold' ? TAP_MS : 0))])
    .then(() => { if (pendingGeneration === gen) pendingGeneration = null; });
  const go = () => run(() => dictate(mode, gen, started)).finally(started);
  const result = ending.then(go, go);
  ending = result.catch(() => {});
  return result;
}
function press() {
  if (held) return true;
  held = { mode: 'consumed' };
  if (pendingGeneration !== null) return cancelPending();
  if (finishDictation) return dictationMode === 'toggle' ? finishDictation() : true;
  if (!capabilities.dictation) return false;
  held.mode = 'hold';
  return begin('hold');
}
function release() {
  if (!held) return false;
  const { mode } = held;
  held = null;
  if (mode !== 'hold') return true;
  if (pendingGeneration !== null) return cancelPending();
  return dictationMode === 'hold' && finishDictation ? finishDictation() : true;
}

function requireOrigin(source) {
  if (!same(source) || !available()) throw new Error('The chat changed while you dictated. Start again in the chat you meant.');
}

async function run(action) {
  if (active || !available()) return false;
  active = true;
  setMediaBusy(true);
  try { await action(); } catch (error) { if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') toast(error.message, { error: true }); else toast('Capture was cancelled or permission was denied.'); }
  finally { active = false; setMediaBusy(false); }
  return true;
}

export function perform(action, image) {
  switch (action) {
    // The shortcut's press and release; the composer's Dictate button is a click, and starts or finishes ('toggle').
    case 'dictation': return holding() ? press() : toggleDictation();
    case 'toggle': return toggleDictation();
    case 'finish':
      if (holding()) return release();
      if (dictationStarting) finishWhenReady = true; return finishDictation?.() ?? false;
    case 'preview': return shell.dialog({ title: image.alt || 'Attachment', body: el('img', { class: 'media-preview', src: image.src, alt: image.alt }), submit: 'Done', cancel: null });
    default: throw new Error('Unknown media action.');
  }
}

export function mount() {
  if (mounted) return;
  mounted = true;
  document.addEventListener('keydown', event => {
    if (!finishDictation && !dictationStarting || event.repeat) return;
    // Esc finishes it and keeps the text (the Codex app's `settings.keyboardShortcuts.dictation.appHint`), before the
    // composer's own Esc can stop a turn.
    if (event.key === 'Escape' && !event.isComposing && finishDictation) { event.preventDefault(); event.stopImmediatePropagation(); finishDictation(); return; }
    const command = poly.commands.list().find(item => item.id === 'media.dictation');
    if (shell.parseKey(command?.key).some(key => shell.matchesKey(key, event))) { event.preventDefault(); event.stopImmediatePropagation(); perform('dictation'); }
  }, true);
}
