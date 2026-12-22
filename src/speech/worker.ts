// Dedicated child worker for local transcribe-cpp (GGUF + Metal/CPU + Silero VAD) inference.
// Runs in a forked Node process so native FFI memory and crashes stay isolated from the main engine.
import {
  TranscribeModel,
  getAvailableBackendsAsync,
  setLogHandler,
  type Backend,
  type Session,
  type Stream,
  type StreamOptions,
  type TranscribeOptions,
  type VadSession,
} from 'transcribe-cpp';
import type { SpeechHardware } from './types.ts';

export type WorkerPayload =
  | { kind: 'backends' }
  | {
    kind: 'transcribe';
    modelPath: string;
    vadPath: string | null;
    hardware: SpeechHardware;
    unloadMinutes: number;
    pcm16Base64: string;
    language: string;
    vocabulary: string[];
    prompt: string;
    removeFillers: boolean;
  }
  | {
    kind: 'streamStart';
    modelPath: string;
    hardware: SpeechHardware;
    unloadMinutes: number;
    language: string;
    vocabulary: string[];
    prompt: string;
    removeFillers: boolean;
  }
  | {
    kind: 'streamChunk';
    pcm16Base64: string;
  }
  | {
    kind: 'streamFinish';
    vadPath: string | null;
  }
  | { kind: 'streamCancel' }
  | { kind: 'unload' };

export type WorkerRequest = WorkerPayload & { id: string };

export type WorkerResponse =
  | { id: string; ok: true; data: unknown }
  | { id: string; ok: false; error: string };

export type WorkerEvent = { event: 'unloaded' };
export type WorkerMessage = WorkerResponse | WorkerEvent;

const SAMPLE_RATE = 16_000;
const VAD_MIN_SAMPLES = SAMPLE_RATE / 2; // 0.5s
const VAD_PAD_SAMPLES = Math.round(SAMPLE_RATE * 0.08); // 80ms padding
const MIN_SPLIT_SAMPLES = 4_000; // 0.25s

let loadedModel: TranscribeModel | null = null;
let loadedModelPath: string | null = null;
let loadedBackend: Backend | null = null;
let loadedVadModel: TranscribeModel | null = null;
let loadedVadPath: string | null = null;
let loadedVadSession: VadSession | null = null;
let unloadTimer: NodeJS.Timeout | null = null;
let lastUnloadMinutes = 5;
let inFlight = 0;
const metalFailedPaths = new Set<string>();

interface ActiveStreamState {
  nativeStreaming: boolean;
  session: Session | null;
  stream: Stream | null;
  chunks: Float32Array[];
  heardAudio: boolean;
  revision: number;
  language: string;
  vocabulary: string[];
  prompt: string;
  removeFillers: boolean;
  modelPath: string;
  hardware: SpeechHardware;
}

let activeStream: ActiveStreamState | null = null;

// Silence routine ggml info/debug chatter; only forward GGML_LOG_LEVEL_ERROR (4).
try {
  setLogHandler((level, text) => {
    if (level === 4) process.stderr.write(`[speech-worker] ${text}\n`);
  });
} catch {
  // Best-effort log handler setup.
}

function pcm16Base64ToFloat32(base64: string): Float32Array {
  const buf = Buffer.from(base64, 'base64');
  const count = Math.floor(buf.byteLength / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

function concatFloat32(chunks: Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function preferredBackend(hardware: SpeechHardware, modelPath?: string): Backend {
  if (hardware === 'cpu') return 'cpu';
  if (hardware === 'gpu') return process.platform === 'darwin' ? 'metal' : 'auto';
  if (modelPath && metalFailedPaths.has(modelPath)) return 'cpu';
  return 'auto';
}

function clearUnloadTimer(): void {
  if (unloadTimer) {
    clearTimeout(unloadTimer);
    unloadTimer = null;
  }
}

function disposeStream(): void {
  if (!activeStream) return;
  try { activeStream.stream?.reset(); } catch { /* ignore */ }
  try { activeStream.session?.dispose(); } catch { /* ignore */ }
  activeStream = null;
}

function disposeAsrModel(): void {
  disposeStream();
  try { loadedModel?.dispose(); } catch { /* ignore */ }
  loadedModel = null;
  loadedModelPath = null;
  loadedBackend = null;
}

function disposeVadModel(): void {
  try { loadedVadSession?.dispose(); } catch { /* ignore */ }
  try { loadedVadModel?.dispose(); } catch { /* ignore */ }
  loadedVadSession = null;
  loadedVadModel = null;
  loadedVadPath = null;
}

function disposeAll(): void {
  clearUnloadTimer();
  disposeAsrModel();
  disposeVadModel();
}

function scheduleUnload(unloadMinutes: number): void {
  lastUnloadMinutes = unloadMinutes;
  clearUnloadTimer();
  if (!Number.isFinite(unloadMinutes) || unloadMinutes <= 0) return;
  unloadTimer = setTimeout(() => {
    unloadTimer = null;
    if (inFlight === 0 && !activeStream) {
      const hadModel = Boolean(loadedModel || loadedVadModel);
      disposeAll();
      if (hadModel) {
        process.send?.({ event: 'unloaded' } satisfies WorkerEvent);
      }
    }
  }, unloadMinutes * 60_000);
  unloadTimer.unref();
}

async function ensureAsrModel(modelPath: string, backend: Backend): Promise<TranscribeModel> {
  if (loadedModel && loadedModelPath === modelPath && loadedBackend === backend) {
    return loadedModel;
  }
  disposeAsrModel();
  const model = await TranscribeModel.load(modelPath, { backend });
  loadedModel = model;
  loadedModelPath = modelPath;
  loadedBackend = backend;
  return model;
}

async function loadAsrWithFallback(modelPath: string, hardware: SpeechHardware): Promise<TranscribeModel> {
  const primary = preferredBackend(hardware, modelPath);
  try {
    return await ensureAsrModel(modelPath, primary);
  } catch (error) {
    if (hardware === 'auto' && primary !== 'cpu') {
      metalFailedPaths.add(modelPath);
      process.stderr.write(`[speech-worker] ${primary} load failed, falling back to CPU: ${(error as Error).message}\n`);
      return await ensureAsrModel(modelPath, 'cpu');
    }
    throw error;
  }
}

async function applySileroVad(pcm: Float32Array, vadPath: string | null): Promise<Float32Array> {
  if (!vadPath || pcm.length < VAD_MIN_SAMPLES) return pcm;
  try {
    if (!loadedVadModel || !loadedVadSession || loadedVadPath !== vadPath) {
      disposeVadModel();
      loadedVadModel = await TranscribeModel.load(vadPath, { backend: 'cpu' });
      loadedVadSession = loadedVadModel.createVadSession({ nThreads: 1 });
      loadedVadPath = vadPath;
    }
    const result = await loadedVadSession.run(pcm);
    if (!result.segments.length) return new Float32Array(0);

    // Pad and merge overlapping speech segments.
    const merged: Array<{ start: number; end: number }> = [];
    for (const seg of result.segments) {
      const start = Math.max(0, seg.startSample - VAD_PAD_SAMPLES);
      const end = Math.min(pcm.length, seg.endSample + VAD_PAD_SAMPLES);
      if (end <= start) continue;
      const prev = merged[merged.length - 1];
      if (prev && start <= prev.end) {
        prev.end = Math.max(prev.end, end);
      } else {
        merged.push({ start, end });
      }
    }
    if (!merged.length) return new Float32Array(0);

    const pieces = merged.map(seg => pcm.subarray(seg.start, seg.end));
    return concatFloat32(pieces);
  } catch (error) {
    process.stderr.write(`[speech-worker] Silero VAD unavailable, using raw audio: ${(error as Error).message}\n`);
    disposeVadModel();
    return pcm;
  }
}

function buildRunOptions(
  model: TranscribeModel,
  opts: { language: string; vocabulary: string[]; prompt: string; removeFillers: boolean },
): TranscribeOptions {
  const out: TranscribeOptions = {};
  const lang = opts.language.trim().split(/[-_]/)[0]?.toLowerCase() ?? '';
  if (lang) {
    const supported = model.capabilities.languages;
    if (!supported.length || supported.includes(lang)) {
      out.language = lang;
    }
  }
  if (opts.vocabulary.length > 0 && model.supports('vocabulary')) {
    out.vocabulary = opts.vocabulary;
  }
  if (opts.prompt.trim() && model.supports('context_prompt')) {
    out.prompt = opts.prompt.trim();
  }
  if (opts.removeFillers && model.supports('transcript_style')) {
    out.transcriptStyle = 'clean';
  }
  return out;
}

function buildStreamOptions(
  model: TranscribeModel,
  opts: { language: string; vocabulary: string[]; prompt: string; removeFillers: boolean },
): StreamOptions {
  const runOpts = buildRunOptions(model, opts);
  const out: StreamOptions = {};
  if (runOpts.language) out.language = runOpts.language;
  if (runOpts.vocabulary) out.vocabulary = runOpts.vocabulary;
  if (runOpts.prompt) out.prompt = runOpts.prompt;
  if (runOpts.transcriptStyle) out.transcriptStyle = runOpts.transcriptStyle;
  return out;
}

async function transcribeChunked(model: TranscribeModel, pcm: Float32Array, opts: TranscribeOptions): Promise<string> {
  if (pcm.length === 0) return '';
  try {
    const result = await model.transcribe(pcm, opts);
    return result.text.trim();
  } catch (error) {
    const name = (error as { constructor?: { name?: string }; name?: string } | null)?.constructor?.name
      ?? (error as { name?: string } | null)?.name ?? '';
    if ((name === 'InputTooLong' || name === 'OutputTruncated') && pcm.length > MIN_SPLIT_SAMPLES) {
      const mid = Math.floor(pcm.length / 2);
      const left = await transcribeChunked(model, pcm.subarray(0, mid), opts);
      const right = await transcribeChunked(model, pcm.subarray(mid), opts);
      return [left, right].filter(Boolean).join(' ').trim();
    }
    throw error;
  }
}

async function runBatchTranscribe(params: {
  modelPath: string;
  vadPath: string | null;
  hardware: SpeechHardware;
  pcm: Float32Array;
  language: string;
  vocabulary: string[];
  prompt: string;
  removeFillers: boolean;
}): Promise<{ text: string; backend: string }> {
  const speechPcm = await applySileroVad(params.pcm, params.vadPath);
  if (speechPcm.length === 0) {
    return { text: '', backend: loadedModel?.backend ?? preferredBackend(params.hardware, params.modelPath) };
  }

  let model = await loadAsrWithFallback(params.modelPath, params.hardware);
  try {
    const opts = buildRunOptions(model, params);
    const text = await transcribeChunked(model, speechPcm, opts);
    return { text, backend: model.backend };
  } catch (error) {
    const isBusy = (error as { name?: string })?.name === 'Busy'
      || (error as { constructor?: { name?: string } })?.constructor?.name === 'Busy'
      || /\bBusy\b/i.test(String((error as Error)?.message ?? ''));
    if (!isBusy && params.hardware === 'auto' && loadedBackend !== 'cpu') {
      metalFailedPaths.add(params.modelPath);
      process.stderr.write(`[speech-worker] transcribe failed on ${loadedBackend}, retrying on CPU: ${(error as Error).message}\n`);
      model = await ensureAsrModel(params.modelPath, 'cpu');
      const opts = buildRunOptions(model, params);
      const text = await transcribeChunked(model, speechPcm, opts);
      return { text, backend: model.backend };
    }
    throw error;
  }
}

async function handleMessage(msg: WorkerRequest): Promise<unknown> {
  if (msg.kind === 'backends') {
    const list = await getAvailableBackendsAsync();
    return list.map(item => ({
      name: item.name,
      description: item.description,
      kind: item.kind,
      deviceType: item.deviceType,
    }));
  }

  if (msg.kind === 'unload') {
    disposeAll();
    return { unloaded: true };
  }

  if (msg.kind === 'transcribe') {
    clearUnloadTimer();
    const pcm = pcm16Base64ToFloat32(msg.pcm16Base64);
    try {
      return await runBatchTranscribe({
        modelPath: msg.modelPath,
        vadPath: msg.vadPath,
        hardware: msg.hardware,
        pcm,
        language: msg.language,
        vocabulary: msg.vocabulary,
        prompt: msg.prompt,
        removeFillers: msg.removeFillers,
      });
    } finally {
      scheduleUnload(msg.unloadMinutes);
    }
  }

  if (msg.kind === 'streamStart') {
    clearUnloadTimer();
    disposeStream();
    lastUnloadMinutes = msg.unloadMinutes;
    const model = await loadAsrWithFallback(msg.modelPath, msg.hardware);
    const nativeStreaming = Boolean(model.capabilities.supportsStreaming);
    let session: Session | null = null;
    let stream: Stream | null = null;
    if (nativeStreaming) {
      session = model.createSession();
      try {
        stream = await session.stream(buildStreamOptions(model, msg));
      } catch (err) {
        try { session.dispose(); } catch { /* ignore */ }
        throw err;
      }
    }
    activeStream = {
      nativeStreaming,
      session,
      stream,
      chunks: [],
      heardAudio: false,
      revision: 0,
      language: msg.language,
      vocabulary: msg.vocabulary,
      prompt: msg.prompt,
      removeFillers: msg.removeFillers,
      modelPath: msg.modelPath,
      hardware: msg.hardware,
    };
    return {
      streaming: nativeStreaming,
      backend: model.backend,
    };
  }

  if (msg.kind === 'streamChunk') {
    if (!activeStream) throw new Error('No active speech stream.');
    const pcm = pcm16Base64ToFloat32(msg.pcm16Base64);
    if (pcm.length === 0) {
      if (activeStream.stream?.state === 'failed') {
        const errMsg = activeStream.stream.lastStatus?.message || 'Speech stream entered failed state.';
        disposeStream();
        scheduleUnload(lastUnloadMinutes);
        throw new Error(errMsg);
      }
      const text = activeStream.stream ? activeStream.stream.text : { committed: '', tentative: '', full: '' };
      return { ...text, revision: activeStream.revision };
    }
    activeStream.heardAudio = true;
    activeStream.revision += 1;
    if (activeStream.nativeStreaming && activeStream.stream) {
      try {
        await activeStream.stream.feed(pcm);
        if (activeStream.stream.state === 'failed') {
          const errMsg = activeStream.stream.lastStatus?.message || 'Speech stream entered failed state.';
          disposeStream();
          scheduleUnload(lastUnloadMinutes);
          throw new Error(errMsg);
        }
        const text = activeStream.stream.text;
        return {
          committed: text.committed,
          tentative: text.tentative,
          full: text.full,
          revision: activeStream.revision,
        };
      } catch (error) {
        disposeStream();
        scheduleUnload(lastUnloadMinutes);
        throw error;
      }
    }
    activeStream.chunks.push(pcm);
    return {
      committed: '',
      tentative: '',
      full: '',
      revision: activeStream.revision,
    };
  }

  if (msg.kind === 'streamFinish') {
    const state = activeStream;
    if (!state) throw new Error('No active speech stream.');
    try {
      if (state.nativeStreaming && state.stream) {
        if (state.heardAudio) await state.stream.finalize();
        if (state.stream.state === 'failed') {
          throw new Error(state.stream.lastStatus?.message || 'Speech stream failed during finalize.');
        }
        const text = state.heardAudio ? state.stream.text.full.trim() : '';
        return { text, backend: loadedModel?.backend ?? preferredBackend(state.hardware, state.modelPath) };
      }
      const pcm = concatFloat32(state.chunks);
      return await runBatchTranscribe({
        modelPath: state.modelPath,
        vadPath: msg.vadPath,
        hardware: state.hardware,
        pcm,
        language: state.language,
        vocabulary: state.vocabulary,
        prompt: state.prompt,
        removeFillers: state.removeFillers,
      });
    } finally {
      disposeStream();
      scheduleUnload(lastUnloadMinutes);
    }
  }

  if (msg.kind === 'streamCancel') {
    disposeStream();
    scheduleUnload(lastUnloadMinutes);
    return { cancelled: true };
  }

  throw new Error(`Unknown speech worker message: ${String((msg as { kind?: unknown }).kind)}`);
}

// Serialize IPC commands so native sessions never run concurrently on one model instance.
let queue: Promise<void> = Promise.resolve();

process.on('message', (raw: WorkerRequest) => {
  queue = queue.then(async () => {
    inFlight += 1;
    try {
      const data = await handleMessage(raw);
      process.send?.({ id: raw.id, ok: true, data } satisfies WorkerResponse);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.send?.({ id: raw.id, ok: false, error: message } satisfies WorkerResponse);
    } finally {
      inFlight -= 1;
    }
  });
});

process.on('disconnect', () => {
  // Native ggml/Metal teardown during active inference can crash; terminate immediately when busy.
  if (inFlight > 0) {
    process.kill(process.pid, 'SIGKILL');
    return;
  }
  disposeAll();
  process.exit(0);
});
