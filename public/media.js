// Unified dictation (recorded in place and inserted at the composer caret with no dialog).
// Supports local GPU/CPU engines, Apple Speech, cloud BYOK providers, custom commands,
// streaming live preview, automatic IDE context biasing, and opt-in AI cleanup with instant Skip.
import { attachedTexts, poly, randomId, shell } from './core.js';
import { keepSteer } from './final-conversation/sending.js';
import {
  mediaCapabilities, resolveDictationTarget, setCleanupSkip, setDictationLevel, setDictationPreview,
  setDictationState, setDictationTarget, setMediaBusy, standsBeside,
} from './final-media/controls.js';
import { isSideChat, summaryOf } from './projects.js';

const { el, toast } = poly.ui;
const native = () => window.webkit?.messageHandlers?.media;
const isAppleAvailable = () => Boolean(native() && mediaCapabilities().appleSpeech);
const callNative = (action, extra = {}) => native().postMessage({ action, ...extra });
const onPage = actions => !shell.phone || Boolean(shell.phonePage && actions?.closest('.phone-page') === shell.phonePage.node);
const targetMatches = source => Boolean(source?.target?.same(source) && source.target.available() && onPage(source.target.actions()));
const NON_RETRYABLE = new Set([
  'The recording contains no audio.',
  'No recording is active.',
  'Dictation was cancelled.',
  'The dictation recording is empty.',
  'No cached dictation recording is available to retry.',
]);

let mounted = false;
let active = false;
let finishDictation = null;
let dictationStarting = false;
let finishWhenReady = false;
let activeCleanupSkip = null;
let notifiedAppleFallback = false;
let lastBrowserCapture = null;
let toldMicrophone = '';
let cachedSpeechStatus = null;
// Recordings made, the last alone being kept for Retry.
let takes = 0;

// Active dictation session mode ('auto', 'hold', or 'toggle') and cancellation handle; gesture state lives below.
let dictationMode = null, cancelDictation = null;
let held = null, generation = 0, pendingGeneration = null, ending = Promise.resolve();

const AUTO_HOLD_MS = 250;
const TAP_MS = 100;

function modePref() {
  const value = poly.store.get('media-dictation-mode', 'auto');
  return value === 'hold' || value === 'toggle' || value === 'auto' ? value : 'auto';
}
// Apple neural voice isolation is OFF by default; turn on only in noisy rooms.
const noiseReduction = () => poly.store.get('media-noise-reduction', false) === true;
const autoSendEnabled = () => poly.store.get('voice-auto-send', false) === true;
const microphoneId = () => String(poly.store.get(native() ? 'media-microphone' : 'media-browser-microphone', ''));

// The browser's microphones; the app's are its menu's and Settings' own (`controls.js` `mediaList`).
export async function chooseMicrophone() {
  let devices;
  const key = 'media-browser-microphone';
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  try { devices = (await navigator.mediaDevices.enumerateDevices()).filter(item => item.kind === 'audioinput').map(item => ({ id: item.deviceId, name: item.label })); }
  finally { stream.getTracks().forEach(track => track.stop()); }
  const select = el('select', { class: 'input', 'aria-label': 'Microphone' }, el('option', { value: '' }, 'System default'),
    ...devices.map(item => el('option', { value: String(item.id) }, item.name || String(item.id))));
  select.value = String(poly.store.get(key, ''));
  await shell.dialog({ title: 'Microphone', body: select, submit: 'Use microphone', onSubmit: () => {
    poly.store.set(key, select.value); shell.emit('prefs', { key }); return true;
  } });
}

// ---- IDE context extraction (zero network calls) ---------------------------------------------------------------------
function collectContext(target) {
  const projectName = String(poly.state.project?.name || '');
  const files = [];
  const seen = new Set();
  const addFile = raw => {
    if (files.length >= 40) return;
    const cleaned = String(raw || '').trim();
    if (!cleaned) return;
    // Prefer short relative path or filename (strip leading absolute path prefixes if long).
    const short = cleaned.length > 80 ? cleaned.split('/').slice(-2).join('/') : cleaned;
    const key = short.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    files.push(short);
  };
  for (const tab of poly.tabs?.list?.() || []) {
    if (tab.kind !== 'file' && tab.kind !== 'diff') continue;
    addFile(tab.title || tab.tooltip);
    if (tab.tooltip && tab.tooltip !== tab.title) addFile(tab.tooltip);
  }
  for (const node of document.querySelectorAll('.review-file[data-path], .diff-file[data-path], .change-row[data-path], .git-file[data-path]')) {
    addFile(node.getAttribute('data-path'));
  }

  let draftBefore = '', draftSelection = '', draftAfter = '';
  const input = target?.input?.();
  if (input) {
    const richEl = input.closest?.('.composer')?.querySelector?.('.ProseMirror[contenteditable="true"]');
    if (richEl && richEl.offsetParent !== null) {
      const full = richEl.textContent || '';
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && richEl.contains(sel.anchorNode)) {
        try {
          const range = sel.getRangeAt(0);
          const pre = document.createRange();
          pre.selectNodeContents(richEl);
          pre.setEnd(range.startContainer, range.startOffset);
          const post = document.createRange();
          post.selectNodeContents(richEl);
          post.setStart(range.endContainer, range.endOffset);
          draftBefore = pre.toString().slice(-1024);
          draftSelection = range.toString().slice(0, 1024);
          draftAfter = post.toString().slice(0, 1024);
        } catch {
          draftBefore = full.slice(-1024);
        }
      } else {
        draftBefore = full.slice(-1024);
      }
    } else if (typeof input.value === 'string') {
      const value = input.value;
      const start = typeof input.selectionStart === 'number' ? input.selectionStart : value.length;
      const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
      draftBefore = value.slice(Math.max(0, start - 1024), start);
      draftSelection = value.slice(start, Math.min(end, start + 1024));
      draftAfter = value.slice(end, end + 1024);
    }
  }

  return { projectName, files, draftBefore, draftSelection, draftAfter };
}

// ---- Browser 16 kHz mono Int16 PCM capture (AudioWorklet + native OfflineAudioContext resampling) --------------------
const TARGET_SAMPLE_RATE = 16000;

function float32ToInt16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i += 1) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

function concatFloat32(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

async function resampleTo16k(float32, inputRate) {
  if (inputRate === TARGET_SAMPLE_RATE || !float32.length) return float32;
  const targetLength = Math.max(1, Math.round((float32.length * TARGET_SAMPLE_RATE) / inputRate));
  const offline = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
  const buffer = offline.createBuffer(1, float32.length, inputRate);
  buffer.copyToChannel(float32, 0);
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

function int16ToBase64(int16) {
  const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
  const parts = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(parts.join(''));
}

async function startBrowserRecorder({ deviceId, onLevel, onChunk, signal }) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  } catch (error) {
    signal?.throwIfAborted();
    if (deviceId && (error?.name === 'OverconstrainedError' || error?.name === 'NotFoundError')) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } else throw error;
  }
  // Permission and loading the worklet can both outlast the page that asked for the microphone.
  const stopTracks = () => stream.getTracks().forEach(track => track.stop());
  if (signal?.aborted) { stopTracks(); signal.throwIfAborted(); }
  signal?.addEventListener('abort', stopTracks, { once: true });
  // 16 kHz where the browser can take the microphone into such a context; else (Firefox refuses a microphone at another
  // rate than the device's) the device's rate, resampled to 16 kHz by the browser's own OfflineAudioContext.
  const open = async options => {
    const ctx = new AudioContext(options);
    try {
      if (!ctx.audioWorklet) throw new Error('Browser audio capture requires AudioWorklet (HTTPS or localhost).');
      await ctx.resume().catch(() => {});
      await ctx.audioWorklet.addModule('/final-media/pcm-worklet.js');
      signal?.throwIfAborted();
      const source = ctx.createMediaStreamSource(stream);
      // 'explicit' + 'speakers' mixes every input channel down to mono, as ScriptProcessorNode(…, 1, 1) did.
      const worklet = new AudioWorkletNode(ctx, 'poly-pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      return { ctx, source, worklet };
    } catch (error) {
      ctx.close().catch(() => {});
      throw error;
    }
  };
  let audioCtx;
  let sourceNode;
  let workletNode;
  try {
    ({ ctx: audioCtx, source: sourceNode, worklet: workletNode } = await open({ sampleRate: TARGET_SAMPLE_RATE })
      .catch(() => { signal?.throwIfAborted(); return open(); }));
  } catch (error) {
    stopTracks();
    throw error;
  } finally {
    signal?.removeEventListener('abort', stopTracks);
  }

  const capturedSampleRate = audioCtx.sampleRate;
  const exactRate = capturedSampleRate === TARGET_SAMPLE_RATE;
  const canStream = Boolean(onChunk);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  const allChunks = [];
  let pendingStreamChunks = [];
  let closed = false;
  let peakRms = 0;
  let lastLevelAt = 0;
  const startedAt = performance.now();

  // Chunks go out in order; at another rate each is resampled on its own (live preview only, see `exactRate`).
  let streamed = Promise.resolve();
  const flushStream = () => {
    if (!canStream || !pendingStreamChunks.length) return;
    const combined = concatFloat32(pendingStreamChunks);
    pendingStreamChunks = [];
    streamed = streamed
      .then(() => resampleTo16k(combined, capturedSampleRate))
      .then(pcm => { if (pcm.length) onChunk(int16ToBase64(float32ToInt16(pcm))); })
      .catch(() => {});
  };
  const flushTimer = canStream ? setInterval(flushStream, 180) : 0;

  workletNode.port.onmessage = event => {
    if (closed) return;
    const { samples, rms } = event.data || {};
    if (!(samples instanceof Float32Array) || !samples.length) return;
    allChunks.push(samples);
    if (canStream) pendingStreamChunks.push(samples);
    if (typeof rms === 'number' && rms > peakRms) peakRms = rms;
    const now = performance.now();
    if (now - lastLevelAt >= 100) {
      lastLevelAt = now;
      onLevel?.(peakRms);
      peakRms = 0;
    }
  };

  sourceNode.connect(workletNode);
  workletNode.connect(silentGain);
  silentGain.connect(audioCtx.destination);
  // The microphone in use was unplugged: the recording goes on with the system default, as the app's (`Media.swift`, `recover`).
  const watch = () => stream.getAudioTracks()[0]?.addEventListener('ended', async () => {
    if (closed) return;
    try {
      const next = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (closed) { next.getTracks().forEach(track => track.stop()); return; }
      sourceNode.disconnect();
      stream = next;
      sourceNode = audioCtx.createMediaStreamSource(next);
      sourceNode.connect(workletNode);
      watch();
      toast(`Microphone disconnected — using ${next.getAudioTracks()[0]?.label || 'the system default'}.`);
    } catch { toast('Microphone disconnected.', { error: true }); }
  });
  watch();

  const teardown = () => {
    if (closed) return;
    closed = true;
    if (flushTimer) clearInterval(flushTimer);
    workletNode.port.onmessage = null;
    try { workletNode.port.close(); } catch { /* ignore */ }
    try { workletNode.disconnect(); } catch { /* ignore */ }
    try { sourceNode.disconnect(); } catch { /* ignore */ }
    try { silentGain.disconnect(); } catch { /* ignore */ }
    stopTracks();
    audioCtx.close().catch(() => {});
  };

  return {
    exactRate,
    async stop() {
      flushStream();
      teardown();
      await streamed;
      const combined = concatFloat32(allChunks);
      if (!combined.length) throw new Error('The recording contains no audio.');
      const resampled = await resampleTo16k(combined, capturedSampleRate);
      return {
        pcm16Base64: int16ToBase64(float32ToInt16(resampled)),
        sampleRate: TARGET_SAMPLE_RATE,
        durationMs: Math.round(performance.now() - startedAt),
      };
    },
    abort() {
      pendingStreamChunks = [];
      allChunks.length = 0;
      teardown();
    },
  };
}

// ---- Transcription + Apple Speech delegation + cancellable AI cleanup pipeline ----------------------------------------
// The AI cleanup of words already heard; Skip ends it at once with them as they are.
async function cleanUp({ text, context, onState, onRegisterSkip }) {
  onState?.('cleaning');
  const requestId = randomId();
  let skip;
  const skipped = new Promise(resolve => {
    skip = () => {
      poly.post('/api/speech/cleanup/cancel', { requestId }).catch(() => {});
      resolve({ text, skipped: true });
    };
  });
  onRegisterSkip?.(skip);
  try {
    return await Promise.race([skipped, poly.post('/api/speech/cleanup', { requestId, text, skipFillers: true, context })
      .catch(error => ({ text, cleanupError: error?.message || 'AI cleanup failed.' }))]);
  } finally {
    onRegisterSkip?.(null);
  }
}

async function finishTranscriptionPipeline({
  status, capture, sessionId, context, onState, onRegisterSkip,
}) {
  const startedAt = performance.now();
  const cleanupEnabled = Boolean(status?.settings?.cleanup?.enabled);
  const lang = String(status?.settings?.language || '');
  const appleAvailable = isAppleAvailable();

  const buildTranscribeBody = () => ({
    context,
    skipCleanup: cleanupEnabled,
    appleAvailable,
    ...(capture.wavPath ? { wavPath: capture.wavPath } : { pcm16Base64: capture.pcm16Base64, sampleRate: capture.sampleRate || 16000 }),
  });

  let res;
  if (sessionId) {
    try {
      res = await poly.post('/api/speech/stream/finish', {
        sessionId,
        context,
        skipCleanup: cleanupEnabled,
        appleAvailable,
      });
    } catch {
      poly.post('/api/speech/stream/cancel', { sessionId }).catch(() => {});
      res = await poly.post('/api/speech/transcribe', buildTranscribeBody());
    }
  } else {
    res = await poly.post('/api/speech/transcribe', buildTranscribeBody());
  }

  const captureWarning = Boolean(capture?.warning);
  const warning = res?.warning || capture.warning || '';
  let engine = res?.engine || status?.settings?.engine || 'local';
  const usedFallback = Boolean(res?.usedFallback);
  let timings = { ...(res?.timings || {}) };

  if (res?.delegateToApple) {
    if (!native()) throw new Error('Apple Speech is only available in the Poly Mac app.');
    const appleStart = performance.now();
    const appleRes = await callNative('appleTranscribe', {
      language: lang,
      noiseReduction: noiseReduction(),
      contextualStrings: Array.isArray(res.contextTerms) ? res.contextTerms : [],
    });
    timings.transcribeMs = Math.round(performance.now() - appleStart);
    engine = 'apple';
    // Fillers and the dictionary first (~1 ms), so that Skip during AI cleanup still keeps clean text.
    const heard = String(appleRes?.text || '');
    res = heard.trim() ? await poly.post('/api/speech/cleanup', { text: heard, skipCleanup: true, context }) : { text: '' };
  }

  const filtered = String(res?.filteredText ?? res?.text ?? '');
  const done = cleanupEnabled && filtered.trim() ? await cleanUp({ text: filtered, context, onState, onRegisterSkip }) : res;
  if (done?.timings?.cleanupMs) timings.cleanupMs = done.timings.cleanupMs;
  return {
    rawText: String(res?.rawText ?? res?.text ?? ''),
    text: String(done?.text || ''),
    engine,
    usedFallback,
    cleaned: Boolean(done?.cleaned),
    skipped: Boolean(done?.skipped),
    cleanupError: done?.cleanupError || '',
    captureWarning,
    warning,
    timings,
    totalMs: Math.round(performance.now() - startedAt),
  };
}

function checkFirstRunAvailability(status) {
  const settings = status?.settings;
  if (!settings) return { ok: true };
  const models = Array.isArray(status.models) ? status.models : [];
  if (!native() && settings.engine === 'apple') {
    const hasInstalledLocal = models.some(m => m.installed);
    if (settings.fallback === 'local' && hasInstalledLocal) return { ok: true };
    toast(
      'Apple Speech is only available in the Poly Mac app. Choose Local or Cloud in Settings › Voice.',
      { error: true, action: 'Open Voice settings', run: () => poly.settings.open('voice') },
    );
    return { ok: false };
  }
  if (settings.engine !== 'local') return { ok: true };
  const activeInstalled = models.some(m => m.id === settings.localModelId && m.installed);
  if (activeInstalled) return { ok: true };
  if (settings.fallback === 'apple' && isAppleAvailable()) {
    return { ok: true, willFallbackToApple: true };
  }
  toast(
    'No local speech model is installed yet.',
    { error: true, action: 'Open Voice settings', run: () => poly.settings.open('voice') },
  );
  return { ok: false };
}

const hostDisconnected = project => Boolean(project?.connection) && poly.state.connections.find(item => item.id === project.connection)?.state !== 'connected';
const sourceTitle = source => (source?.chat ? summaryOf(source.chat)?.title || 'New chat' : 'New chat');
const openSource = (source, chatId = null) => {
  const id = chatId || source?.chat;
  if (id) {
    const summary = summaryOf(id);
    if (summary && isSideChat(summary)) {
      return import('./final-conversation/side.js').then(mod => mod.reopenSideChat(poly, { parentId: summary.sideParent, sideId: summary.id }));
    }
    return poly.openChat(id, { reveal: true });
  }
  if (source?.project) return poly.newChat(source.project, { reveal: true });
  return null;
};

async function copyFallback(text, prefix = 'Chat changed while dictating') {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${prefix} — copied your text to the clipboard.`);
  } catch {
    toast(`${prefix} — click Copy to copy your text.`, {
      error: true,
      action: 'Copy',
      run: () => navigator.clipboard.writeText(text).then(
        () => toast('Copied your dictation to the clipboard.'),
        error => toast(error.message, { error: true }),
      ),
    });
  }
}

async function sendAwayDictation(source, key, text) {
  const main = source.kind === 'main';
  const summary = source.chat ? summaryOf(source.chat) : null;
  const project = source.chat
    ? (summary ? shell.projectById(summary.project) : null)
    : (main && source.project ? shell.projectById(source.project) : null);
  const place = main ? (source.chat ? summary : project) : summary;
  if (!place) return { handled: false };
  const images = main && key ? poly.store.get(`${key}:images`, []) : [];
  const unsent = main && key ? poly.store.get(`${key}:unsent`, null) : null;
  if (summary?.archived || (main && !source.chat && project?.available === false) || hostDisconnected(project) || unsent || (Array.isArray(images) && images.length > 0)) {
    return { handled: false };
  }
  const kept = main && key ? String(poly.store.get(key, '') || '') : '';
  const extraItems = main && key ? poly.store.get(`${key}:texts`, []) : [];
  const extraTexts = Array.isArray(extraItems) ? attachedTexts(extraItems) : [];
  const mergedInput = `${kept}${kept && !/\s$/.test(kept) ? ' ' : ''}${text}`;
  const promptText = [mergedInput, ...extraTexts].filter(Boolean).join('\n').trim();
  let targetChatId = source.chat || null;
  try {
    const createdNew = !targetChatId;
    if (createdNew) {
      const createBody = source.start?.worktree ? { worktree: true, ...(source.start.worktreeOptions || {}) } : {};
      const created = await poly.post(`/api/projects/${encodeURIComponent(project.id)}/chats`, createBody);
      shell.applySummary(created);
      targetChatId = created.id;
    }
    const requestId = randomId();
    const wantsQueue = summary?.status === 'running' && poly.store.get('follow-up', 'steer') === 'queue';
    if (wantsQueue) {
      const queued = await poly.post(`/api/chats/${encodeURIComponent(targetChatId)}/follow-ups`, { text: promptText, requestId });
      if (queued?.given?.message && promptText) keepSteer(poly.store, targetChatId, { id: queued.given.message, text: promptText, turn: queued.given.turn, after: 0 });
    } else {
      const sendBody = createdNew && source.start?.selection
        ? { ...source.start.selection, text: promptText, requestId }
        : { text: promptText, requestId };
      try {
        const result = await poly.post(`/api/chats/${encodeURIComponent(targetChatId)}/send`, sendBody);
        if (result?.steered && result.message && promptText) keepSteer(poly.store, targetChatId, { id: result.message, text: promptText, turn: result.turn, after: 0 });
      } catch (error) {
        if (error?.code !== 'not-steerable') throw error;
        const queued = await poly.post(`/api/chats/${encodeURIComponent(targetChatId)}/follow-ups`, { text: promptText, requestId: randomId() });
        if (queued?.given?.message && promptText) keepSteer(poly.store, targetChatId, { id: queued.given.message, text: promptText, turn: queued.given.turn, after: 0 });
      }
    }
    if (main && key) {
      if (source.composer?.exportDraft?.().key === key) {
        source.composer.clearDraft?.({ key, text: kept, items: Array.isArray(extraItems) ? extraItems : [] });
      } else if (String(poly.store.get(key, '') || '') === kept && JSON.stringify(poly.store.get(`${key}:texts`, [])) === JSON.stringify(extraItems)) {
        poly.store.set(key, '');
        poly.store.set(`${key}:texts`, []);
      }
    }
    return { handled: true };
  } catch (error) {
    if (main) {
      const saveKey = targetChatId ? `draft:${targetChatId}` : key;
      if (saveKey && source.composer?.exportDraft?.().key === saveKey) {
        source.composer.insert(text, false, false);
      } else if (saveKey) {
        const current = String(poly.store.get(saveKey, '') || '');
        const next = targetChatId && targetChatId !== source.chat && !current
          ? mergedInput
          : `${current}${current && !/\s$/.test(current) ? ' ' : ''}${text}`;
        poly.store.set(saveKey, next);
      }
      toast(error?.message || 'Could not auto-send dictation.', {
        error: true,
        action: 'Open',
        run: () => openSource(source, targetChatId)?.catch?.(shell.fail),
      });
    } else {
      await copyFallback(text, error?.message || 'Could not auto-send dictation');
    }
    return { handled: true };
  }
}

async function deliverTranscript(transcript, source, { allowAutoSend = true } = {}) {
  const text = (transcript || '').trim();
  if (!text) return false;
  // Into the box while it holds that chat, else auto-send directly when `voice-auto-send` is on, or into the saved draft.
  const main = source.kind === 'main';
  const key = main ? `draft:${source.chat || `new:${source.project}`}` : null;
  const shouldAutoSend = allowAutoSend && autoSendEnabled();
  if (main ? source.composer.exportDraft().key === key : source.target.live()) {
    const actionsEl = main ? source.actions : source.target.actions?.();
    const visible = Boolean(actionsEl?.isConnected && onPage(actionsEl) && !actionsEl.closest('[hidden], [inert]') && actionsEl.getClientRects().length > 0);
    const typing = document.activeElement;
    const inSource = main
      ? Boolean(source.actions?.closest('.tab-chat')?.contains(typing))
      : Boolean(source.target.containsFocus?.());
    const elsewhereFocused = Boolean(typing && typing !== document.body && !inSource);
    const here = targetMatches(source) && !elsewhereFocused;
    if (main) source.composer.insert(text, false, here); else source.target.insert(text, here);
    if (!here && typing?.isConnected && document.activeElement !== typing) typing.focus({ preventScroll: true });
    let submitted = false;
    if (shouldAutoSend && (!here || !document.querySelector('dialog[open]'))) {
      submitted = Boolean(main ? source.composer.submit?.({ focus: here }) : source.target.submit?.());
      if (!here && typing?.isConnected && document.activeElement !== typing) typing.focus({ preventScroll: true });
    }
    if (!submitted && !here && !visible) {
      const title = sourceTitle(source);
      const summary = source.chat ? summaryOf(source.chat) : null;
      const canOpen = main ? Boolean(source.chat || source.project) : Boolean(summary && isSideChat(summary));
      toast(`Dictation added to ${title}`, canOpen ? { action: 'Open', run: () => openSource(source)?.catch?.(shell.fail) } : undefined);
    }
    return true;
  }
  if (shouldAutoSend) {
    const sent = await sendAwayDictation(source, key, text);
    if (sent.handled) return true;
  }
  const place = main && (source.chat ? summaryOf(source.chat) : shell.projectById(source.project));
  if (place) {
    const kept = String(poly.store.get(key, '') || '');
    poly.store.set(key, `${kept}${kept && !/\s$/.test(kept) ? ' ' : ''}${text}`);
    toast(`Dictation added to ${source.chat ? place.title || 'New chat' : 'New chat'}`, { action: 'Open', run: () => openSource(source)?.catch?.(shell.fail) });
    return true;
  }
  await copyFallback(text);
  return true;
}

function showRetryToast(message, source) {
  const canRetry = (native() || Boolean(lastBrowserCapture)) && !NON_RETRYABLE.has(message);
  if (canRetry && source.take === takes) toast(message, { error: true, action: 'Retry', run: () => (source.take === takes ? retryDictation(source) : toast('A newer recording replaced that one.', { error: true })) });
  else toast(message, { error: true });
}

function registerComposerSkip(fn) {
  activeCleanupSkip = fn;
  setCleanupSkip(fn);
}

async function retryDictation(source) {
  if (active || (!native() && !lastBrowserCapture)) return;
  active = true;
  setMediaBusy(true);
  setDictationTarget(source?.target || null, source);
  setDictationState('transcribing');
  try {
    const status = await poly.get('/api/speech/status');
    const capture = native()
      ? await callNative('retryAudio')
      : lastBrowserCapture;
    const context = collectContext(source?.target);
    const result = await finishTranscriptionPipeline({
      status,
      capture,
      sessionId: null,
      context,
      onState: next => setDictationState(next),
      onRegisterSkip: registerComposerSkip,
    });
    const allowAutoSend = !result.captureWarning && !result.cleanupError && !result.skipped;
    const delivered = await deliverTranscript(result.text, source, { allowAutoSend });
    if (result.cleanupError) toast(`AI cleanup skipped: ${result.cleanupError}`);
    if (result.warning) showRetryToast(result.warning, source);
    else if (!delivered) toast('No speech was recognized.');
  } catch (error) {
    showRetryToast(error?.message || String(error), source);
  } finally {
    registerComposerSkip(null);
    active = false;
    setMediaBusy(false);
    setDictationTarget(null);
    setDictationState('idle');
  }
}

function wantsStreamingFor(status) {
  const activeModel = (status?.models || []).find(m => m.id === status?.settings?.localModelId);
  return status?.settings?.engine === 'local'
    && status?.settings?.streaming !== false
    && Boolean(activeModel?.installed && activeModel?.supportsStreaming);
}

function canStartImmediately(status) {
  const settings = status?.settings;
  if (!settings) return false;
  const models = Array.isArray(status.models) ? status.models : [];
  if (!native() && settings.engine === 'apple') {
    return settings.fallback === 'local' && models.some(m => m.installed);
  }
  if (settings.engine !== 'local') return true;
  if (models.some(m => m.id === settings.localModelId && m.installed)) return true;
  return settings.fallback === 'apple' && isAppleAvailable();
}

function refreshSpeechStatus() {
  return poly.get('/api/speech/status').then(value => {
    cachedSpeechStatus = value;
    return value;
  });
}

// ---- Reusable capture session (used by both composer dictation and Settings › Voice Test dictation) ------------------
async function startCaptureSession({ context, onState, onLevel, onPreview, onRegisterSkip, signal }) {
  // When cached speech status confirms dictation is configured, open the native mic immediately in parallel with
  // refreshing /api/speech/status so engine IPC never delays the first spoken words.
  const optimisticNative = Boolean(native() && canStartImmediately(cachedSpeechStatus));
  const optimisticStream = optimisticNative ? wantsStreamingFor(cachedSpeechStatus) : false;
  const statusPromise = refreshSpeechStatus();
  const recPromise = optimisticNative
    ? callNative('record', { microphone: microphoneId(), streamChunks: optimisticStream })
    : null;
  // Prevent unhandledrejection if native record rejects before statusPromise resolves.
  recPromise?.catch(() => {});

  let status;
  try {
    status = await statusPromise;
  } catch (error) {
    if (recPromise) {
      await Promise.allSettled([callNative('cancel'), recPromise]);
    }
    throw error;
  }
  const preflight = signal?.aborted ? null : checkFirstRunAvailability(status);
  if (!preflight?.ok) {
    if (recPromise) {
      await Promise.allSettled([callNative('cancel'), recPromise]);
    }
    return null;
  }

  // If native capture started optimistically without chunk buffering before settings flipped streaming on, finish
  // this recording via the lossless full WAV batch path; cachedSpeechStatus is now updated for the next recording.
  const wantsStreaming = wantsStreamingFor(status) && (!recPromise || optimisticStream);

  const take = ++takes;
  let sessionId = null;
  let streamCancelled = false;
  let streamFailed = false;
  let browserPendingChunks = [];
  let chunkChain = Promise.resolve();
  let sending = false;

  const cancelStream = async id => {
    if (!id) return;
    await poly.post('/api/speech/stream/cancel', { sessionId: id }).catch(() => {});
  };

  const enqueueChunk = pcm16Base64 => {
    if (!pcm16Base64 || streamCancelled || streamFailed) return;
    if (!sessionId) {
      if (!native() && wantsStreaming && browserPendingChunks.length < 200) {
        browserPendingChunks.push(pcm16Base64);
      }
      return;
    }
    const sid = sessionId;
    sending = true;
    chunkChain = chunkChain.then(() => {
      if (streamCancelled || streamFailed) return;
      return poly.post('/api/speech/stream/chunk', { sessionId: sid, pcm16Base64, sampleRate: 16000 })
        .then(res => {
          if (streamCancelled || streamFailed) return;
          const text = String(res?.full || res?.tentative || res?.committed || '').trim();
          if (text) onPreview?.(text);
        })
        .catch(() => {});
    }).finally(() => { sending = false; });
  };

  // Start /api/speech/stream/start in parallel with mic capture so cold GGUF Metal load never drops the first words
  // or delays `recording` state for auto-mode holds. Native chunks buffer in MediaRecording's ring buffer until ready.
  if (wantsStreaming) {
    void poly.post('/api/speech/stream/start', { context })
      .then(startedStream => {
        const id = startedStream?.streaming && startedStream?.sessionId ? startedStream.sessionId : null;
        if (!id) {
          streamFailed = true;
          browserPendingChunks = [];
          return;
        }
        if (streamCancelled) {
          cancelStream(id);
          return;
        }
        sessionId = id;
        if (browserPendingChunks.length) {
          const queued = browserPendingChunks;
          browserPendingChunks = [];
          for (const chunk of queued) enqueueChunk(chunk);
        }
      })
      .catch(() => {
        streamFailed = true;
        browserPendingChunks = [];
      });
  }

  let pollTimer = 0;
  let pollingStopped = false;
  let inFlightPoll = Promise.resolve();
  let browserRecorder = null;

  try {
    if (native()) {
      const recRes = await (recPromise || callNative('record', {
        microphone: microphoneId(),
        streamChunks: wantsStreaming,
      }));
      // Which other microphone it uses is told once, not at each recording.
      if (recRes?.notice && recRes.notice !== toldMicrophone) toast(recRes.notice);
      toldMicrophone = recRes?.notice || '';
      const tick = () => {
        if (pollingStopped) return;
        // Until `sessionId` is ready, and while the last chunk is still being heard, the sound waits in MediaRecording's
        // ring buffer (only `level` is read) and goes as one: chunks sent on the clock queued up on a busy Mac, all to be
        // waited for at the end.
        const useDrain = Boolean(sessionId) && !sending;
        const intervalMs = useDrain ? 150 : 100;
        const promise = useDrain ? callNative('drainChunks') : callNative('level');
        inFlightPoll = promise.then(res => {
          if (useDrain && res?.pcm16Base64 && !streamCancelled) enqueueChunk(res.pcm16Base64);
          // The microphone in use was unplugged and another took over in the same recording.
          if (res?.notice) toast(res.notice);
          if (pollingStopped) return;
          onLevel?.(Number(res?.level) || 0);
          pollTimer = setTimeout(tick, intervalMs);
        }, error => {
          pollingStopped = true;
          console.warn('Dictation audio poll stopped:', error);
        });
      };
      tick();
    } else {
      browserRecorder = await startBrowserRecorder({
        signal,
        deviceId: microphoneId(),
        onLevel,
        onChunk: wantsStreaming ? enqueueChunk : null,
      });
    }
  } catch (error) {
    streamCancelled = true;
    browserPendingChunks = [];
    if (sessionId) {
      cancelStream(sessionId);
      sessionId = null;
    }
    if (signal?.aborted) return null;
    throw error;
  }

  let finished = false;
  return {
    status,
    preflight,
    take,
    async stop(latestContext) {
      if (finished) return null;
      finished = true;
      pollingStopped = true;
      clearTimeout(pollTimer);
      onPreview?.('');
      onState?.('transcribing');

      let capture;
      try {
        if (native()) {
          const stopPromise = callNative('stopAudio', { drainTrailing: wantsStreaming });
          stopPromise.catch(() => {});
          await inFlightPoll.catch(() => {});
          capture = await stopPromise;
        } else {
          capture = await browserRecorder.stop();
          lastBrowserCapture = capture;
        }
      } catch (error) {
        streamCancelled = true;
        browserPendingChunks = [];
        if (sessionId) {
          cancelStream(sessionId);
          sessionId = null;
        }
        throw error;
      }

      if (sessionId && browserRecorder && !browserRecorder.exactRate) {
        // Chunks resampled one by one served the live preview; the final text comes from the whole recording, resampled
        // once (`startBrowserRecorder`), so no chunk edge reaches it.
        streamCancelled = true;
        await chunkChain.catch(() => {});
        await cancelStream(sessionId);
        sessionId = null;
      } else if (sessionId) {
        if (native() && capture.pcm16Base64) enqueueChunk(capture.pcm16Base64);
        await chunkChain.catch(() => {});
      } else {
        // Stream did not finish starting before recording stopped: cancel any in-flight start before batch transcribe.
        streamCancelled = true;
        browserPendingChunks = [];
        if (wantsStreaming && !streamFailed) {
          await poly.post('/api/speech/stream/cancel', {}).catch(() => {});
        }
      }

      return finishTranscriptionPipeline({
        status,
        capture,
        sessionId,
        context: latestContext || context,
        onState,
        onRegisterSkip,
      });
    },
    async abort() {
      if (finished) return;
      finished = true;
      pollingStopped = true;
      streamCancelled = true;
      browserPendingChunks = [];
      clearTimeout(pollTimer);
      onPreview?.('');
      if (sessionId) {
        cancelStream(sessionId);
        sessionId = null;
      } else if (wantsStreaming && !streamFailed) {
        poly.post('/api/speech/stream/cancel', {}).catch(() => {});
      }
      if (native()) await callNative('cancel').catch(() => {});
      else browserRecorder?.abort();
    },
  };
}

// Inline test dictation for Settings › Voice (never touches any composer).
export async function startTestDictation({ signal, onState, onLevel, onPreview, onRegisterSkip } = {}) {
  if (active) throw new Error('Another dictation is currently active.');
  active = true;
  setMediaBusy(true);
  onState?.('starting');
  let session;
  try {
    session = await startCaptureSession({
      signal,
      context: { projectName: '', files: [], draftBefore: '', draftSelection: '', draftAfter: '' },
      onState,
      onLevel,
      onPreview,
      onRegisterSkip,
    });
    if (!session) {
      active = false;
      setMediaBusy(false);
      onState?.('idle');
      return null;
    }
    onState?.('recording');
  } catch (error) {
    active = false;
    setMediaBusy(false);
    onState?.('idle');
    throw error;
  }

  let settled = false;
  const releaseLock = () => {
    if (settled) return;
    settled = true;
    onRegisterSkip?.(null);
    active = false;
    setMediaBusy(false);
    onState?.('idle');
  };

  return {
    async stop() {
      try {
        return await session.stop();
      } finally {
        releaseLock();
      }
    },
    async cancel() {
      try {
        await session.abort();
      } finally {
        releaseLock();
      }
    },
  };
}

// ---- Composer dictation lifecycle ------------------------------------------------------------------------------------
// The dictation the mic button shows, and the last one's words on their way to their chat. The microphone is free for the
// next as soon as the words are recognized: AI cleanup of the last goes on by itself, and each lands in the order spoken.
let shown = null, landing = Promise.resolve();
async function dictate(target, mode = 'toggle', gen = null, started = () => {}) {
  if (gen !== null && gen !== generation) return;
  const source = target.origin();
  const signal = shell.phonePage?.signal;
  source.signal = signal;
  let session = null;
  let context = null;
  let finished;
  let stopping = false;
  let freed = false;
  let autoSendSuppressed = false;
  const done = new Promise(resolve => { finished = resolve; });
  const free = () => { freed = true; finished(); };
  const show = state => { if (shown === source) setDictationState(state); };
  const hide = () => {
    if (shown !== source) return;
    shown = null;
    registerComposerSkip(null);
    setDictationTarget(null);
    setDictationState('idle');
  };

  const finishOnLeave = () => stop(true, { suppressAutoSend: true });
  const stop = async (keep, { suppressAutoSend = false } = {}) => {
    if (suppressAutoSend) autoSendSuppressed = true;
    if (stopping) return;
    stopping = true;
    signal?.removeEventListener('abort', finishOnLeave);
    finishDictation = null;
    cancelDictation = null;
    if (!keep) {
      try { await session.abort(); } finally { finished(); }
      return;
    }
    const before = landing;
    let landed;
    landing = new Promise(resolve => { landed = resolve; });
    try {
      const result = await session.stop(targetMatches(source) ? collectContext(target) : context);
      await before;
      const expectedAppleFallback = Boolean(result.usedFallback && session.preflight?.willFallbackToApple);
      const warning = expectedAppleFallback ? '' : (result.warning || '');
      const allowAutoSend = !result.captureWarning && !result.cleanupError && !result.skipped && !autoSendSuppressed;
      const delivered = await deliverTranscript(result.text, source, { allowAutoSend });
      if (!delivered && !warning) toast('No speech was recognized.');
      if (result.cleanupError) toast(`AI cleanup skipped: ${result.cleanupError}`);
      if (expectedAppleFallback && !notifiedAppleFallback) {
        notifiedAppleFallback = true;
        toast(
          'Transcribed with Apple Speech (no local model installed).',
          { action: 'Download local model', run: () => poly.settings.open('voice') },
        );
      }
      if (warning) showRetryToast(warning, source);
    } catch (error) {
      showRetryToast(error?.message || String(error), source);
    } finally {
      landed();
      if (freed) hide(); else finished();
    }
  };

  shown = source;
  registerComposerSkip(null);
  dictationMode = mode;
  dictationStarting = true;
  setDictationTarget(target, source);
  setDictationState('starting');
  try {
    context = collectContext(target);
    session = await startCaptureSession({
      signal,
      context,
      onState: next => { show(next); if (next === 'cleaning') free(); },
      onLevel: rms => { if (!stopping) setDictationLevel(rms); },
      onPreview: text => { if (shown === source) setDictationPreview(text); },
      onRegisterSkip: skip => { if (shown === source) registerComposerSkip(skip); },
    });
    if (!session) return;
    source.take = session.take;
    if (signal?.aborted || (gen !== null && gen !== generation)) {
      await session.abort();
      return;
    }
    // Leaving mid-sentence keeps the words for review, as Escape does.
    signal?.addEventListener('abort', finishOnLeave, { once: true });
    finishDictation = opts => { stop(true, opts); return true; };
    cancelDictation = () => { stop(false); return true; };
    dictationStarting = false;
    setDictationState('recording');
    started();
    if (finishWhenReady) { finishWhenReady = false; stop(true); }
    await done;
  } finally {
    finishDictation = null;
    dictationStarting = false;
    finishWhenReady = false;
    dictationMode = null;
    cancelDictation = null;
    if (gen !== null && held?.gen === gen) held = null;
    started();
    if (session && !stopping) await session.abort();
    if (!freed) hide();
  }
}

let queued = null;
function toggleDictation(target = null) {
  if (finishDictation) {
    // Another chat's microphone, two side by side: this recording ends, and that chat's starts.
    const other = target && (target !== shown?.target || standsBeside(shown));
    finishDictation();
    if (!other) return true;
  }
  if (dictationStarting && !shown?.signal?.aborted) { finishWhenReady = true; return true; }
  // A second tap waits for transcription, but cannot start after the user leaves and returns.
  const page = shell.phonePage;
  if (queued && queued.page === page) return true;
  if (!mediaCapabilities().dictation) return false;
  const request = { page };
  queued = request;
  const go = () => {
    if (queued !== request) return false;
    queued = null;
    return run(resolved => dictate(resolved, 'toggle'), target, page);
  };
  const result = ending.then(go, go);
  ending = result.catch(() => {});
  return result;
}

function cancelPending() {
  generation += 1;
  pendingGeneration = null;
  cancelDictation?.();
  return true;
}

function begin(mode) {
  const gen = ++generation;
  pendingGeneration = gen;
  held.gen = gen;
  let started;
  const listening = new Promise(resolve => { started = resolve; });
  Promise.all([listening, new Promise(resolve => setTimeout(resolve, mode === 'hold' ? TAP_MS : 0))])
    .then(() => { if (pendingGeneration === gen) pendingGeneration = null; });
  const page = shell.phonePage;
  const go = () => run(resolved => dictate(resolved, mode, gen, started), null, page).finally(started);
  const result = ending.then(go, go);
  ending = result.catch(() => {});
  return result;
}

function press(mode) {
  if (held) return true;
  held = { mode: 'consumed', downAt: performance.now(), gen: 0 };
  if (mode === 'hold' && pendingGeneration !== null) return cancelPending();
  if (finishDictation) return dictationMode === 'toggle' || dictationMode === 'auto' ? finishDictation() : true;
  if (dictationStarting && !shown?.signal?.aborted) { finishWhenReady = true; return true; }
  if (!mediaCapabilities().dictation) return false;
  held.mode = mode;
  return begin(mode);
}

function release() {
  if (!held) return false;
  const { mode, downAt } = held;
  held = null;
  if (mode === 'consumed') return true;
  if (mode === 'hold') {
    if (pendingGeneration !== null) return cancelPending();
    return dictationMode === 'hold' && finishDictation ? finishDictation() : true;
  }
  if (mode === 'auto') {
    const elapsed = performance.now() - downAt;
    if (elapsed < AUTO_HOLD_MS) {
      // Quick tap (< 250 ms): promote to hands-free toggle mode and keep recording.
      dictationMode = 'toggle';
      return true;
    }
    // Held (>= 250 ms): finish on release; let go before it could start (the last one still being recognized), it never does.
    if (pendingGeneration !== null && !dictationStarting && !finishDictation) return cancelPending();
    if (dictationStarting) { finishWhenReady = true; return true; }
    return finishDictation ? finishDictation() : true;
  }
  return true;
}

async function run(action, requestedTarget, page) {
  if (page !== shell.phonePage) return false;
  const target = requestedTarget || resolveDictationTarget();
  if (active || !target || !target.available()) return false;
  if (!onPage(target.actions())) return false;
  active = true;
  try { await action(target); }
  catch (error) {
    if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') toast(error?.message || String(error), { error: true });
    else toast('Microphone capture was cancelled or permission was denied.');
  } finally {
    active = false;
  }
  return true;
}

export function perform(action, arg) {
  const mode = modePref();
  switch (action) {
    // A long-press (`hold:`) binding already waited its hold threshold, so start immediately and stop on release.
    case 'dictation':
      if (arg === 'long-press') return toggleDictation();
      return mode === 'toggle' ? toggleDictation() : press(mode);
    case 'toggle':
      return toggleDictation(arg || null);
    case 'finish':
      if (arg !== 'long-press' && (mode === 'hold' || mode === 'auto')) return release();
      if (dictationStarting) finishWhenReady = true;
      return finishDictation?.() ?? false;
    default:
      throw new Error('Unknown media action.');
  }
}

export function mount() {
  if (mounted) return;
  mounted = true;
  void refreshSpeechStatus().catch(() => {});
  poly.on('speech', event => {
    if (!event || event.kind === 'status') void refreshSpeechStatus().catch(() => {});
  });
  window.addEventListener('blur', () => { if (held) release(); });
  document.addEventListener('keydown', event => {
    if (event.repeat) return;
    // Esc during AI cleanup skips cleanup immediately and inserts the raw/filler-stripped text.
    if (event.key === 'Escape' && !event.isComposing && activeCleanupSkip && (!shown || targetMatches(shown))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      activeCleanupSkip();
      return;
    }
    if (!finishDictation && !dictationStarting) return;
    // Esc finishes recording and keeps the transcribed text for review (never auto-sends) before the composer's Esc.
    if (event.key === 'Escape' && !event.isComposing && finishDictation) {
      event.preventDefault();
      event.stopImmediatePropagation();
      finishDictation({ suppressAutoSend: true });
      return;
    }
    const command = poly.commands.list().find(item => item.id === 'media.dictation');
    if (shell.parseKey(command?.key).some(key => !key.hold && shell.matchesKey(key, event))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      perform('dictation');
    }
  }, true);
}
