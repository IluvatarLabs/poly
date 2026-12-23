// Unified dictation (recorded in place and inserted at the composer caret with no dialog).
// Supports local GPU/CPU engines, Apple Speech, cloud BYOK providers, custom commands,
// streaming live preview, automatic IDE context biasing, and opt-in AI cleanup with instant Skip.
import { poly, shell } from './core.js';
import {
  mediaCapabilities, resolveDictationTarget, setCleanupSkip, setDictationLevel, setDictationPreview,
  setDictationState, setDictationTarget, setMediaBusy,
} from './final-media/controls.js';

const { el, toast } = poly.ui;
const native = () => window.webkit?.messageHandlers?.media;
const isAppleAvailable = () => Boolean(native() && mediaCapabilities().appleSpeech);
const isRemoteClient = () => poly.state.remoteSession?.remote === true;
const callNative = (action, extra = {}) => native().postMessage({ action, ...extra });
const targetMatches = source => Boolean(source?.target?.same(source) && source.target.available());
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
const nextRequestId = () => (typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `sp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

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
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const offline = new OfflineCtx(1, targetLength, TARGET_SAMPLE_RATE);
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

async function startBrowserRecorder({ deviceId, onLevel, onChunk }) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  } catch (error) {
    if (deviceId && (error?.name === 'OverconstrainedError' || error?.name === 'NotFoundError')) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } else throw error;
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let audioCtx;
  let sourceNode;
  let workletNode;
  try {
    try { audioCtx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE }); }
    catch { audioCtx = new AudioCtx(); }
    if (!audioCtx.audioWorklet) {
      throw new Error('Browser audio capture requires AudioWorklet (HTTPS or localhost).');
    }
    await audioCtx.resume().catch(() => {});
    await audioCtx.audioWorklet.addModule('/final-media/pcm-worklet.js');
    sourceNode = audioCtx.createMediaStreamSource(stream);
    // 'explicit' + 'speakers' mixes every input channel down to mono, as ScriptProcessorNode(…, 1, 1) did.
    workletNode = new AudioWorkletNode(audioCtx, 'poly-pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
  } catch (error) {
    stream.getTracks().forEach(track => track.stop());
    audioCtx?.close().catch(() => {});
    throw error;
  }

  const capturedSampleRate = audioCtx.sampleRate;
  const canStream = Boolean(onChunk && capturedSampleRate === TARGET_SAMPLE_RATE);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  const allChunks = [];
  let pendingStreamChunks = [];
  let closed = false;
  let peakRms = 0;
  let lastLevelAt = 0;
  const startedAt = performance.now();

  const flushStream = () => {
    if (!canStream || !pendingStreamChunks.length) return;
    const combined = concatFloat32(pendingStreamChunks);
    pendingStreamChunks = [];
    if (combined.length) onChunk(int16ToBase64(float32ToInt16(combined)));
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

  const teardown = () => {
    if (closed) return;
    closed = true;
    if (flushTimer) clearInterval(flushTimer);
    workletNode.port.onmessage = null;
    try { workletNode.port.close(); } catch { /* ignore */ }
    try { workletNode.disconnect(); } catch { /* ignore */ }
    try { sourceNode.disconnect(); } catch { /* ignore */ }
    try { silentGain.disconnect(); } catch { /* ignore */ }
    stream.getTracks().forEach(track => track.stop());
    audioCtx.close().catch(() => {});
  };

  return {
    streaming: canStream,
    async stop() {
      flushStream();
      teardown();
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
async function runCleanupStep({ text, context, cleanupEnabled, onState, onRegisterSkip }) {
  const raw = String(text || '');
  if (!raw.trim()) return { rawText: raw, filteredText: raw, text: '', cleaned: false };
  const requestId = nextRequestId();
  if (!cleanupEnabled) {
    // Still run deterministic filler removal & personal dictionary via backend (fast, no LLM call).
    const res = await poly.post('/api/speech/cleanup', { requestId, text: raw, skipCleanup: true, context });
    return {
      rawText: res?.rawText ?? raw,
      filteredText: res?.filteredText ?? raw,
      text: res?.text ?? raw,
      cleaned: Boolean(res?.cleaned),
      cleanupError: res?.cleanupError || '',
      cleanupMs: res?.timings?.cleanupMs || 0,
    };
  }
  onState?.('cleaning');
  let skipped = false;
  let resolveSkip;
  const skipPromise = new Promise(resolve => { resolveSkip = resolve; });
  const skip = () => {
    if (skipped) return;
    skipped = true;
    poly.post('/api/speech/cleanup/cancel', { requestId }).catch(() => {});
    resolveSkip({ rawText: raw, filteredText: raw, text: raw, cleaned: false, skipped: true });
  };
  onRegisterSkip?.(skip);
  try {
    const apiPromise = poly.post('/api/speech/cleanup', { requestId, text: raw, skipFillers: true, context })
      .then(res => ({
        rawText: res?.rawText ?? raw,
        filteredText: res?.filteredText ?? raw,
        text: res?.text ?? raw,
        cleaned: Boolean(res?.cleaned),
        cleanupError: res?.cleanupError || '',
        cleanupMs: res?.timings?.cleanupMs || 0,
      }))
      .catch(error => ({
        rawText: raw,
        filteredText: raw,
        text: raw,
        cleaned: false,
        cleanupError: error?.message || 'AI cleanup failed.',
      }));
    return await Promise.race([skipPromise, apiPromise]);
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
  let warning = res?.warning || capture.warning || '';
  let engine = res?.engine || status?.settings?.engine || 'local';
  const usedFallback = Boolean(res?.usedFallback);
  let timings = { ...(res?.timings || {}) };

  if (res?.delegateToApple) {
    if (!native()) throw new Error('Apple Speech is only available in the Poly Mac app.');
    const appleStart = performance.now();
    const appleRes = await callNative('appleTranscribe', {
      wavPath: capture.wavPath,
      language: lang,
      noiseReduction: noiseReduction(),
      contextualStrings: Array.isArray(res.contextTerms) ? res.contextTerms : [],
    });
    timings.transcribeMs = Math.round(performance.now() - appleStart);
    engine = 'apple';
    if (appleRes?.warning) warning = appleRes.warning;
    const appleText = String(appleRes?.text || '');
    // Run deterministic filler removal + dictionary aliases first (~1 ms) so Skip during AI cleanup still keeps clean text.
    const filteredStep = await runCleanupStep({
      text: appleText,
      context,
      cleanupEnabled: false,
      onState,
      onRegisterSkip,
    });
    if (cleanupEnabled && filteredStep.filteredText.trim()) {
      const cleanedRes = await runCleanupStep({
        text: filteredStep.filteredText,
        context,
        cleanupEnabled: true,
        onState,
        onRegisterSkip,
      });
      if (cleanedRes.cleanupMs) timings.cleanupMs = cleanedRes.cleanupMs;
      return {
        rawText: filteredStep.rawText,
        filteredText: filteredStep.filteredText,
        text: cleanedRes.text,
        engine,
        usedFallback,
        cleaned: cleanedRes.cleaned,
        skipped: Boolean(cleanedRes.skipped),
        cleanupError: cleanedRes.cleanupError || '',
        captureWarning,
        warning,
        timings,
        totalMs: Math.round(performance.now() - startedAt),
      };
    }
    return {
      rawText: filteredStep.rawText,
      filteredText: filteredStep.filteredText,
      text: filteredStep.text,
      engine,
      usedFallback,
      cleaned: false,
      skipped: false,
      cleanupError: '',
      captureWarning,
      warning,
      timings,
      totalMs: Math.round(performance.now() - startedAt),
    };
  }

  const baseRaw = String(res?.rawText ?? res?.text ?? '');
  const baseFiltered = String(res?.filteredText ?? res?.text ?? '');
  if (cleanupEnabled && baseFiltered.trim()) {
    const cleanedRes = await runCleanupStep({
      text: baseFiltered,
      context,
      cleanupEnabled: true,
      onState,
      onRegisterSkip,
    });
    if (cleanedRes.cleanupMs) timings.cleanupMs = cleanedRes.cleanupMs;
    return {
      rawText: baseRaw,
      filteredText: baseFiltered,
      text: cleanedRes.text,
      engine,
      usedFallback,
      cleaned: cleanedRes.cleaned,
      skipped: Boolean(cleanedRes.skipped),
      cleanupError: cleanedRes.cleanupError || '',
      captureWarning,
      warning,
      timings,
      totalMs: Math.round(performance.now() - startedAt),
    };
  }

  return {
    rawText: baseRaw,
    filteredText: baseFiltered,
    text: String(res?.text || ''),
    engine,
    usedFallback,
    cleaned: Boolean(res?.cleaned),
    skipped: false,
    cleanupError: res?.cleanupError || '',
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
      isRemoteClient()
        ? { error: true }
        : { error: true, action: 'Open Voice settings', run: () => poly.settings.open('voice') },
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
    isRemoteClient()
      ? { error: true }
      : { error: true, action: 'Open Voice settings', run: () => poly.settings.open('voice') },
  );
  return { ok: false };
}

async function deliverTranscript(transcript, source, { allowAutoSend = true } = {}) {
  const text = (transcript || '').trim();
  if (!text) return false;
  if (targetMatches(source)) {
    source.target.insert(text);
    if (allowAutoSend && autoSendEnabled() && !document.querySelector('dialog[open]') && targetMatches(source)) {
      source.target.submit?.();
    }
    return true;
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('Chat changed while dictating — copied your text to the clipboard.');
  } catch {
    toast('Chat changed while dictating — click Copy to copy your text.', {
      error: true,
      action: 'Copy',
      run: () => navigator.clipboard.writeText(text).then(
        () => toast('Copied your dictation to the clipboard.'),
        error => toast(error.message, { error: true }),
      ),
    });
  }
  return true;
}

function showRetryToast(message, source) {
  const canRetry = (native() || Boolean(lastBrowserCapture)) && !NON_RETRYABLE.has(message);
  if (canRetry) toast(message, { error: true, action: 'Retry', run: () => retryDictation(source) });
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
  setDictationTarget(source?.target || null);
  setDictationState('transcribing');
  try {
    const status = await poly.get('/api/speech/status');
    const capture = native()
      ? await callNative('retryAudio')
      : lastBrowserCapture;
    if (!capture || (!capture.wavPath && !capture.pcm16Base64)) {
      throw new Error('No cached dictation recording is available to retry.');
    }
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

// ---- Reusable capture session (used by both composer dictation and Settings › Voice Test dictation) ------------------
async function startCaptureSession({ context, onState, onLevel, onPreview, onRegisterSkip }) {
  const status = await poly.get('/api/speech/status');
  const preflight = checkFirstRunAvailability(status);
  if (!preflight.ok) return null;

  const activeModel = (status?.models || []).find(m => m.id === status?.settings?.localModelId);
  const wantsStreaming = !isRemoteClient()
    && status?.settings?.engine === 'local'
    && status?.settings?.streaming !== false
    && Boolean(activeModel?.installed && activeModel?.supportsStreaming);

  let sessionId = null;
  let streamCancelled = false;
  let streamFailed = false;
  let browserPendingChunks = [];
  let chunkChain = Promise.resolve();

  const cancelStream = id => {
    if (!id) return;
    poly.post('/api/speech/stream/cancel', { sessionId: id }).catch(() => {});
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
    chunkChain = chunkChain.then(() => {
      if (streamCancelled || streamFailed) return;
      return poly.post('/api/speech/stream/chunk', { sessionId: sid, pcm16Base64, sampleRate: 16000 })
        .then(res => {
          if (streamCancelled || streamFailed) return;
          const text = String(res?.full || res?.tentative || res?.committed || '').trim();
          if (text) onPreview?.(text);
        })
        .catch(() => {});
    });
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
      const recRes = await callNative('record', {
        microphone: microphoneId(),
        noiseReduction: noiseReduction(),
        streamChunks: wantsStreaming,
      });
      if (recRes?.notice) toast(recRes.notice);
      const tick = () => {
        if (pollingStopped) return;
        // Poll `level` until `sessionId` is ready so chunks stay buffered in MediaRecording's ring buffer.
        const useDrain = Boolean(sessionId);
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
        deviceId: microphoneId(),
        onLevel,
        onChunk: wantsStreaming ? enqueueChunk : null,
      });
      if (wantsStreaming && !browserRecorder.streaming) {
        // Browser refused native 16 kHz capture; cancel live streaming and batch-resample via OfflineAudioContext on stop.
        streamCancelled = true;
        browserPendingChunks = [];
        if (sessionId) {
          cancelStream(sessionId);
          sessionId = null;
        } else if (!streamFailed) {
          poly.post('/api/speech/stream/cancel', {}).catch(() => {});
        }
      }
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

  let finished = false;
  return {
    status,
    preflight,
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
          const stopPromise = callNative('stopAudio');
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

      if (sessionId) {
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
export async function startTestDictation({ onState, onLevel, onPreview, onRegisterSkip } = {}) {
  if (active) throw new Error('Another dictation is currently active.');
  active = true;
  setMediaBusy(true);
  onState?.('starting');
  let session;
  try {
    session = await startCaptureSession({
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
async function dictate(target, mode = 'toggle', gen = null, started = () => {}) {
  if (gen !== null && gen !== generation) return;
  const source = target.origin();
  let session = null;
  let finished;
  let stopping = false;
  let stopError = null;
  let stopWarning = '';
  let cleanupNotice = '';
  let fallbackNotice = false;
  let autoSendSuppressed = false;
  const done = new Promise(resolve => { finished = resolve; });

  const stop = async (keep, { suppressAutoSend = false } = {}) => {
    if (suppressAutoSend) autoSendSuppressed = true;
    if (stopping) return;
    stopping = true;
    try {
      if (keep && session) {
        const result = await session.stop(collectContext(target));
        if (result) {
          cleanupNotice = result.cleanupError || '';
          const isExpectedAppleFallback = Boolean(result.usedFallback && session.preflight?.willFallbackToApple);
          if (isExpectedAppleFallback && !notifiedAppleFallback) {
            fallbackNotice = true;
            notifiedAppleFallback = true;
          }
          stopWarning = isExpectedAppleFallback ? '' : (result.warning || '');
          const allowAutoSend = !result.captureWarning && !result.cleanupError && !result.skipped && !autoSendSuppressed;
          const delivered = await deliverTranscript(result.text, source, { allowAutoSend });
          if (!delivered && !stopWarning) toast('No speech was recognized.');
        }
      } else if (session) {
        await session.abort();
      }
    } catch (error) {
      stopError = error;
    } finally {
      finished();
    }
  };

  dictationMode = mode;
  dictationStarting = true;
  setDictationTarget(target);
  setDictationState('starting');
  try {
    const context = collectContext(target);
    session = await startCaptureSession({
      context,
      onState: next => setDictationState(next),
      onLevel: rms => setDictationLevel(rms),
      onPreview: text => setDictationPreview(text),
      onRegisterSkip: registerComposerSkip,
    });
    if (!session) return;
    requireOrigin(source);
    if (gen !== null && gen !== generation) {
      await session.abort();
      return;
    }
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
    registerComposerSkip(null);
    if (gen !== null && held?.gen === gen) held = null;
    started();
    if (session && !stopping) await session.abort();
    setDictationTarget(null);
    setDictationState('idle');
  }
  if (cleanupNotice) toast(`AI cleanup skipped: ${cleanupNotice}`);
  if (fallbackNotice) {
    toast(
      'Transcribed with Apple Speech (no local model installed).',
      isRemoteClient()
        ? {}
        : { action: 'Download local model', run: () => poly.settings.open('voice') },
    );
  }
  if (stopWarning) showRetryToast(stopWarning, source);
  if (stopError) showRetryToast(stopError.message, source);
}

function toggleDictation(target = null) {
  if (finishDictation) return finishDictation();
  if (dictationStarting) { finishWhenReady = true; return true; }
  return mediaCapabilities().dictation ? run(resolved => dictate(resolved, 'toggle'), target) : false;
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
  const go = () => run(resolved => dictate(resolved, mode, gen, started)).finally(started);
  const result = ending.then(go, go);
  ending = result.catch(() => {});
  return result;
}

function press(mode) {
  if (held) return true;
  held = { mode: 'consumed', downAt: performance.now(), gen: 0 };
  if (mode === 'hold' && pendingGeneration !== null) return cancelPending();
  if (finishDictation) return dictationMode === 'toggle' || dictationMode === 'auto' ? finishDictation() : true;
  if (dictationStarting) { finishWhenReady = true; return true; }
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
    // Held (>= 250 ms): finish on release.
    if (dictationStarting) { finishWhenReady = true; return true; }
    return finishDictation ? finishDictation() : true;
  }
  return true;
}

function requireOrigin(source) {
  if (!targetMatches(source)) throw new Error('The chat changed while you dictated. Start again in the chat you meant.');
}

async function run(action, requestedTarget = null) {
  const target = requestedTarget || resolveDictationTarget();
  if (active || !target || !target.available()) return false;
  active = true;
  setMediaBusy(true);
  try { await action(target); }
  catch (error) {
    if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') toast(error?.message || String(error), { error: true });
    else toast('Microphone capture was cancelled or permission was denied.');
  } finally {
    active = false;
    setMediaBusy(false);
  }
  return true;
}

export function perform(action, arg) {
  const mode = modePref();
  switch (action) {
    // A long-press (`hold:`) binding already waited 350 ms, so start immediately and stop on release.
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
  window.addEventListener('blur', () => { if (held) release(); });
  document.addEventListener('keydown', event => {
    if (event.repeat) return;
    // Esc during AI cleanup skips cleanup immediately and inserts the raw/filler-stripped text.
    if (event.key === 'Escape' && !event.isComposing && activeCleanupSkip) {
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
