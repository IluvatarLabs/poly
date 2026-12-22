// Speech Engine coordinator: settings, model catalog, worker lifecycle, WAV I/O,
// primary -> fallback transcription, streaming sessions, and cancellable AI cleanup.
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolyError } from '../contract.ts';
import { readJson, writeJson } from '../log.ts';
import { SILERO_VAD, SpeechCatalog } from './catalog.ts';
import {
  DEFAULT_CLEANUP_INSTRUCTIONS,
  applyDictionaryAliases,
  removeFillers,
  runAiCleanup,
} from './cleanup.ts';
import { SpeechKeyStore, transcribeCloud, validateEndpointUrl } from './cloud.ts';
import {
  DEFAULT_SPEECH_SETTINGS,
  type DictionaryEntry,
  type SpeechCleanupCloudProvider,
  type SpeechCleanupProvider,
  type SpeechCleanupRequest,
  type SpeechCleanupResponse,
  type SpeechCloudProvider,
  type SpeechContext,
  type SpeechEngine,
  type SpeechEngineKind,
  type SpeechEvent,
  type SpeechFallbackKind,
  type SpeechHardware,
  type SpeechHardwareBackend,
  type SpeechKeyProvider,
  type SpeechModelState,
  type SpeechSettings,
  type SpeechSettingsPatch,
  type SpeechStreamChunkRequest,
  type SpeechStreamFinishRequest,
  type SpeechStreamStartRequest,
  type SpeechStreamStartResponse,
  type SpeechStreamUpdate,
  type SpeechStatus,
  type SpeechTranscribeRequest,
  type SpeechTranscribeResponse,
  type SpeechUnloadMinutes,
} from './types.ts';
import type { WorkerMessage, WorkerPayload, WorkerRequest } from './worker.ts';

const WORKER_PATH = fileURLToPath(new URL('./worker.ts', import.meta.url));
const TARGET_SAMPLE_RATE = 16_000;
const WORKER_CALL_TIMEOUT_MS = 180_000;
const SILERO_RETRY_COOLDOWN_MS = 5 * 60_000;
const MAX_WAV_DATA_BYTES = 64 * 1024 * 1024;
const MAX_WAV_FILE_BYTES = MAX_WAV_DATA_BYTES + 1024 * 1024;
const MAX_PCM16_BYTES = 32 * 1024 * 1024;
const MAX_CMD_STDOUT_BYTES = 256 * 1024;
const MAX_CMD_STDERR_BYTES = 64 * 1024;
const WAV_SUBFORMAT_PCM = Buffer.from([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);
const WAV_SUBFORMAT_IEEE_FLOAT = Buffer.from([
  0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

const VALID_ENGINES = new Set<SpeechEngineKind>(['local', 'apple', 'cloud', 'command']);
const VALID_FALLBACKS = new Set<SpeechFallbackKind>(['apple', 'local', 'none']);
const VALID_CLOUD_PROVIDERS = new Set<SpeechCloudProvider>(['openai', 'groq', 'deepgram', 'aqua', 'gemini', 'openrouter', 'custom']);
const VALID_HARDWARE = new Set<SpeechHardware>(['auto', 'gpu', 'cpu']);
const VALID_UNLOAD = new Set<SpeechUnloadMinutes>([0, 1, 5, 15]);
const VALID_CLEANUP_PROVIDERS = new Set<SpeechCleanupProvider>(['claude', 'codex', 'cloud', 'command']);
const VALID_CLEANUP_CLOUD = new Set<SpeechCleanupCloudProvider>(['openai', 'groq', 'gemini', 'anthropic', 'openrouter', 'custom']);

function normalizeDictionary(raw: unknown): DictionaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: DictionaryEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { term?: unknown; aliases?: unknown };
    const term = typeof rec.term === 'string' ? rec.term.trim() : '';
    if (!term || term.length > 120) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const aliases = Array.isArray(rec.aliases)
      ? [...new Set(rec.aliases
        .filter((a): a is string => typeof a === 'string')
        .map(a => a.trim())
        .filter(a => a.length > 0 && a.length <= 120 && a.toLowerCase() !== key))]
      : undefined;
    out.push(aliases?.length ? { term, aliases } : { term });
    if (out.length >= 200) break;
  }
  return out;
}

function mergeSettings(base: SpeechSettings, raw: unknown): SpeechSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return structuredClone(base);
  const src = raw as Record<string, unknown>;
  const cleanupSrc = (src.cleanup && typeof src.cleanup === 'object' && !Array.isArray(src.cleanup))
    ? (src.cleanup as Record<string, unknown>)
    : {};

  const next: SpeechSettings = {
    engine: VALID_ENGINES.has(src.engine as SpeechEngineKind) ? (src.engine as SpeechEngineKind) : base.engine,
    fallback: VALID_FALLBACKS.has(src.fallback as SpeechFallbackKind) ? (src.fallback as SpeechFallbackKind) : base.fallback,
    language: typeof src.language === 'string' ? src.language.trim().slice(0, 32) : base.language,
    localModelId: typeof src.localModelId === 'string' && src.localModelId.trim()
      ? src.localModelId.trim().slice(0, 200)
      : base.localModelId,
    vad: typeof src.vad === 'boolean' ? src.vad : base.vad,
    streaming: typeof src.streaming === 'boolean' ? src.streaming : base.streaming,
    hardware: VALID_HARDWARE.has(src.hardware as SpeechHardware) ? (src.hardware as SpeechHardware) : base.hardware,
    unloadMinutes: VALID_UNLOAD.has(src.unloadMinutes as SpeechUnloadMinutes)
      ? (src.unloadMinutes as SpeechUnloadMinutes)
      : base.unloadMinutes,
    cloudProvider: VALID_CLOUD_PROVIDERS.has(src.cloudProvider as SpeechCloudProvider)
      ? (src.cloudProvider as SpeechCloudProvider)
      : base.cloudProvider,
    cloudModel: typeof src.cloudModel === 'string' ? src.cloudModel.trim().slice(0, 200) : base.cloudModel,
    cloudBaseUrl: typeof src.cloudBaseUrl === 'string' ? src.cloudBaseUrl.trim().slice(0, 500) : base.cloudBaseUrl,
    customCommand: typeof src.customCommand === 'string' ? src.customCommand.trim().slice(0, 1000) : base.customCommand,
    customTimeoutSec: typeof src.customTimeoutSec === 'number' && Number.isFinite(src.customTimeoutSec)
      ? Math.max(5, Math.min(300, Math.round(src.customTimeoutSec)))
      : base.customTimeoutSec,
    removeFillers: typeof src.removeFillers === 'boolean' ? src.removeFillers : base.removeFillers,
    includeProjectContext: typeof src.includeProjectContext === 'boolean'
      ? src.includeProjectContext
      : base.includeProjectContext,
    dictionary: src.dictionary !== undefined ? normalizeDictionary(src.dictionary) : base.dictionary.map(d => ({ ...d, ...(d.aliases ? { aliases: [...d.aliases] } : {}) })),
    cleanup: {
      enabled: typeof cleanupSrc.enabled === 'boolean' ? cleanupSrc.enabled : base.cleanup.enabled,
      provider: VALID_CLEANUP_PROVIDERS.has(cleanupSrc.provider as SpeechCleanupProvider)
        ? (cleanupSrc.provider as SpeechCleanupProvider)
        : base.cleanup.provider,
      model: typeof cleanupSrc.model === 'string' ? cleanupSrc.model.trim().slice(0, 200) : base.cleanup.model,
      cloudProvider: VALID_CLEANUP_CLOUD.has(cleanupSrc.cloudProvider as SpeechCleanupCloudProvider)
        ? (cleanupSrc.cloudProvider as SpeechCleanupCloudProvider)
        : base.cleanup.cloudProvider,
      cloudBaseUrl: typeof cleanupSrc.cloudBaseUrl === 'string'
        ? cleanupSrc.cloudBaseUrl.trim().slice(0, 500)
        : base.cleanup.cloudBaseUrl,
      customCommand: typeof cleanupSrc.customCommand === 'string'
        ? cleanupSrc.customCommand.trim().slice(0, 1000)
        : base.cleanup.customCommand,
      correctionCue: typeof cleanupSrc.correctionCue === 'string'
        ? cleanupSrc.correctionCue.trim().slice(0, 80)
        : base.cleanup.correctionCue,
      instructions: typeof cleanupSrc.instructions === 'string'
        ? cleanupSrc.instructions.slice(0, 4000)
        : base.cleanup.instructions,
      timeoutSec: typeof cleanupSrc.timeoutSec === 'number' && Number.isFinite(cleanupSrc.timeoutSec)
        ? Math.max(3, Math.min(120, Math.round(cleanupSrc.timeoutSec)))
        : base.cleanup.timeoutSec,
    },
  };
  return next;
}

/** Validates that a `wavPath` is a regular non-symlink Poly dictation recording inside `os.tmpdir()`. */
export function validateDictationWavPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new PolyError('invalid', 'Provide a valid dictation audio path.');
  }
  const candidate = path.resolve(rawPath);
  const base = path.basename(candidate);
  if (base !== 'poly-last-dictation.wav') {
    throw new PolyError('invalid', 'Dictation audio path is outside the allowed temporary dictation files.');
  }
  let parentReal: string;
  try {
    parentReal = fs.realpathSync(path.dirname(candidate));
  } catch {
    throw new PolyError('not-found', 'Dictation audio file was not found.');
  }
  const realTmp = fs.realpathSync(os.tmpdir());
  if (parentReal !== realTmp) {
    throw new PolyError('invalid', 'Dictation audio path is outside the allowed temporary dictation files.');
  }
  const safePath = path.join(parentReal, base);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(safePath);
  } catch {
    throw new PolyError('not-found', 'Dictation audio file was not found.');
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new PolyError('invalid', 'Dictation audio path must be a regular file.');
  }
  return safePath;
}

/** Opens and reads the temporary dictation WAV file via a single `O_NOFOLLOW` descriptor. */
function readDictationWavFile(rawPath: string): { path: string; wav: Buffer } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new PolyError('invalid', 'Provide a valid dictation audio path.');
  }
  const candidate = path.resolve(rawPath);
  const base = path.basename(candidate);
  if (base !== 'poly-last-dictation.wav') {
    throw new PolyError('invalid', 'Dictation audio path is outside the allowed temporary dictation files.');
  }
  let parentReal: string;
  try {
    parentReal = fs.realpathSync(path.dirname(candidate));
  } catch {
    throw new PolyError('not-found', 'Dictation audio file was not found.');
  }
  const realTmp = fs.realpathSync(os.tmpdir());
  if (parentReal !== realTmp) {
    throw new PolyError('invalid', 'Dictation audio path is outside the allowed temporary dictation files.');
  }
  const safePath = path.join(parentReal, base);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(safePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new PolyError('not-found', 'Dictation audio file was not found.');
    if (code === 'ELOOP') throw new PolyError('invalid', 'Dictation audio path must be a regular file.');
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new PolyError('invalid', 'Dictation audio path must be a regular file.');
    }
    if (stat.size > MAX_WAV_FILE_BYTES) {
      throw new PolyError('invalid', 'WAV audio exceeds maximum allowed size (64 MiB).');
    }
    return { path: safePath, wav: fs.readFileSync(fd) };
  } finally {
    fs.closeSync(fd);
  }
}

/** Linearly resamples mono float32 PCM from `fromRate` to `toRate`. */
function resampleMono(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[Math.min(idx + 1, samples.length - 1)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/** Parses PCM16, IEEE Float32, or WAVE_FORMAT_EXTENSIBLE WAV bytes into 16 kHz mono Float32Array. */
export function parseWavToFloat32(buf: Buffer): Float32Array {
  if (buf.byteLength < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new PolyError('invalid', 'Audio data is not a valid WAV file.');
  }

  let hasFmt = false;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    const available = buf.byteLength - body;
    const chunkLen = Math.min(size, available);

    if (id === 'fmt ') {
      if (chunkLen < 16) {
        throw new PolyError('invalid', 'WAV format chunk is truncated.');
      }
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
      if (audioFormat === 0xFFFE) {
        if (chunkLen < 40) {
          throw new PolyError('invalid', 'WAV extensible format chunk is truncated.');
        }
        const subFormat = buf.subarray(body + 24, body + 40);
        if (subFormat.equals(WAV_SUBFORMAT_PCM)) {
          audioFormat = 1;
        } else if (subFormat.equals(WAV_SUBFORMAT_IEEE_FLOAT)) {
          audioFormat = 3;
        } else {
          throw new PolyError('invalid', 'Unsupported WAV extensible SubFormat.');
        }
      }
      hasFmt = true;
    } else if (id === 'data' && dataStart < 0) {
      dataStart = body;
      dataSize = chunkLen;
    }

    const nextOffset = body + size + (size % 2);
    if (nextOffset <= offset || nextOffset > buf.byteLength) break;
    offset = nextOffset;
  }

  if (!hasFmt || dataStart < 0) {
    throw new PolyError('invalid', 'WAV file is missing format or audio data.');
  }
  if (channels < 1 || channels > 8) {
    throw new PolyError('invalid', `Unsupported WAV channel count (${channels}).`);
  }
  if (sampleRate < 8000 || sampleRate > 192000) {
    throw new PolyError('invalid', `Unsupported WAV sample rate (${sampleRate} Hz).`);
  }
  if (!((audioFormat === 1 && bitsPerSample === 16) || (audioFormat === 3 && bitsPerSample === 32))) {
    throw new PolyError('invalid', `Unsupported WAV encoding (format ${audioFormat}, ${bitsPerSample}-bit).`);
  }
  if (dataSize > MAX_WAV_DATA_BYTES) {
    throw new PolyError('invalid', 'WAV audio exceeds maximum allowed size (64 MiB).');
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameBytes = bytesPerSample * channels;
  const frameCount = Math.floor(dataSize / frameBytes);
  const mono = new Float32Array(frameCount);

  if (audioFormat === 1 && bitsPerSample === 16) {
    for (let i = 0; i < frameCount; i += 1) {
      let sum = 0;
      const base = dataStart + i * frameBytes;
      for (let c = 0; c < channels; c += 1) {
        sum += buf.readInt16LE(base + c * 2) / 32768;
      }
      mono[i] = sum / channels;
    }
  } else {
    for (let i = 0; i < frameCount; i += 1) {
      let sum = 0;
      const base = dataStart + i * frameBytes;
      for (let c = 0; c < channels; c += 1) {
        sum += buf.readFloatLE(base + c * 4);
      }
      mono[i] = sum / channels;
    }
  }

  return resampleMono(mono, sampleRate, TARGET_SAMPLE_RATE);
}

/** Encodes 16 kHz mono Int16 PCM buffer into a standard 44-byte header WAV buffer. */
export function encodePcm16ToWav(pcm16: Buffer, sampleRate = TARGET_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm16.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm16.byteLength, 40);
  return Buffer.concat([header, pcm16]);
}

function float32ToPcm16Buffer(samples: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out.writeInt16LE(clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), i * 2);
  }
  return out;
}

function pcm16Base64ResampledTo16k(base64: string, sampleRate?: number): Buffer {
  if (typeof base64 !== 'string') {
    throw new PolyError('invalid', 'Audio pcm16Base64 must be a base64 string.');
  }
  if (sampleRate !== undefined) {
    if (typeof sampleRate !== 'number' || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
      throw new PolyError('invalid', 'Audio sampleRate must be between 8000 and 192000 Hz.');
    }
  }
  const trimmed = base64.trim();
  if (trimmed.length > Math.ceil(MAX_PCM16_BYTES * 4 / 3) + 16) {
    throw new PolyError('invalid', 'Audio payload exceeds maximum allowed size (32 MiB).');
  }
  const raw = Buffer.from(trimmed, 'base64');
  if (raw.byteLength > MAX_PCM16_BYTES) {
    throw new PolyError('invalid', 'Audio payload exceeds maximum allowed size (32 MiB).');
  }
  const evenLen = raw.byteLength & ~1;
  const aligned = evenLen === raw.byteLength ? raw : raw.subarray(0, evenLen);
  if (!sampleRate || sampleRate === TARGET_SAMPLE_RATE) return aligned;
  const count = evenLen / 2;
  const float32 = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    float32[i] = aligned.readInt16LE(i * 2) / 32768;
  }
  return float32ToPcm16Buffer(resampleMono(float32, sampleRate, TARGET_SAMPLE_RATE));
}

function extractContextTerms(settings: SpeechSettings, context?: SpeechContext): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const value = raw?.trim();
    if (!value || value.length < 2 || value.length > 80) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    terms.push(value);
  };

  for (const entry of settings.dictionary) add(entry.term);
  if (settings.includeProjectContext && context) {
    add(context.projectName);
    for (const file of context.files ?? []) {
      const base = path.basename(file);
      add(base);
      const stem = base.replace(/\.[^.]+$/, '');
      if (stem && stem !== base) add(stem);
      if (terms.length >= 60) break;
    }
  }
  return terms.slice(0, 60);
}

function buildLocalContextPrompt(terms: string[], context?: SpeechContext): string {
  const parts: string[] = [];
  if (context?.projectName?.trim()) parts.push(`Project: ${context.projectName.trim()}.`);
  if (terms.length > 0) parts.push(`Terms: ${terms.slice(0, 40).join(', ')}.`);
  return parts.join(' ');
}

interface PendingWorkerCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface SpeechServiceDeps {
  dataDir: string;
  emit: (event: SpeechEvent) => void;
  programs?: () => Record<string, string>;
}

export class SpeechService implements SpeechEngine {
  private readonly settingsFile: string;
  private readonly emitEvent: (event: SpeechEvent) => void;
  private readonly getPrograms: () => Record<string, string>;
  private readonly catalog: SpeechCatalog;
  private readonly keys: SpeechKeyStore;
  private currentSettings: SpeechSettings;

  private worker: ChildProcess | null = null;
  private workerPending = new Map<string, PendingWorkerCall>();
  private workerLoadedModelId: string | null = null;
  private cachedBackends: SpeechHardwareBackend[] | null = null;
  private activeStreamSession: { id: string; modelId: string; startedAt: number; context?: SpeechContext } | null = null;
  private streamEpoch = 0;
  private pendingStreamStart: Promise<unknown> | null = null;
  private activeCleanups = new Map<string, AbortController>();
  private sileroLastFailAt = 0;
  private closed = false;

  constructor(deps: SpeechServiceDeps) {
    this.settingsFile = path.join(deps.dataDir, 'speech.json');
    this.emitEvent = deps.emit;
    this.getPrograms = deps.programs ?? (() => ({}));
    this.keys = new SpeechKeyStore(deps.dataDir);
    this.catalog = new SpeechCatalog(deps.dataDir, progress => {
      this.emitEvent({
        type: 'speech',
        kind: 'download',
        modelId: progress.modelId,
        downloadedBytes: progress.downloadedBytes,
        totalBytes: progress.totalBytes,
        state: progress.state,
        ...(progress.error ? { error: progress.error } : {}),
      });
    });

    let stored: unknown = null;
    try {
      stored = readJson(this.settingsFile);
    } catch {
      stored = null;
    }
    this.currentSettings = mergeSettings(DEFAULT_SPEECH_SETTINGS, stored);
  }

  settings(): SpeechSettings {
    return structuredClone(this.currentSettings);
  }

  updateSettings(patch: SpeechSettingsPatch): SpeechSettings {
    const next = mergeSettings(this.currentSettings, patch);
    if (next.cleanup.model.startsWith('-')) {
      throw new PolyError('invalid', 'Cleanup model name cannot start with "-".');
    }
    if (next.cloudProvider === 'custom' && next.cloudBaseUrl) {
      validateEndpointUrl(next.cloudBaseUrl);
    }
    if (next.cleanup.provider === 'cloud' && next.cleanup.cloudProvider === 'custom' && next.cleanup.cloudBaseUrl) {
      validateEndpointUrl(next.cleanup.cloudBaseUrl);
    }
    this.currentSettings = next;
    writeJson(this.settingsFile, next);
    this.emitEvent({ type: 'speech', kind: 'status' });
    return this.settings();
  }

  setKey(provider: SpeechKeyProvider, key: string | null): Record<SpeechKeyProvider, boolean> {
    const result = this.keys.set(provider, key);
    this.emitEvent({ type: 'speech', kind: 'status' });
    return result;
  }

  async status(): Promise<SpeechStatus> {
    return {
      settings: this.settings(),
      models: this.catalog.listModels(),
      sileroVad: this.catalog.sileroVadStatus(),
      keys: this.keys.presence(),
      activeDownloads: this.catalog.activeDownloads(),
      hardwareBackends: this.cachedBackends ?? [],
      workerLoadedModelId: this.workerLoadedModelId,
      defaultCleanupInstructions: DEFAULT_CLEANUP_INSTRUCTIONS,
    };
  }

  async downloadModel(modelId: string): Promise<SpeechModelState> {
    await this.catalog.downloadModel(modelId);
    const updated = this.catalog.listModels().find(item => item.id === modelId);
    if (!updated) throw new PolyError('not-found', `Unknown speech model: ${modelId}`);
    if (modelId !== SILERO_VAD.id && this.catalog.resolveModelPath(this.currentSettings.localModelId) === null) {
      this.currentSettings.localModelId = modelId;
      writeJson(this.settingsFile, this.currentSettings);
    }
    this.emitEvent({ type: 'speech', kind: 'status' });
    return updated;
  }

  cancelDownload(modelId: string): { cancelled: boolean } {
    const cancelled = this.catalog.cancelDownload(modelId);
    if (cancelled) this.emitEvent({ type: 'speech', kind: 'status' });
    return { cancelled };
  }

  deleteModel(modelId: string): { deleted: boolean } {
    const deleted = this.catalog.deleteModel(modelId);
    if (deleted) {
      if (this.currentSettings.localModelId === modelId) {
        const replacement = this.catalog.firstInstalledModelId();
        if (replacement) {
          this.currentSettings.localModelId = replacement;
          writeJson(this.settingsFile, this.currentSettings);
        }
      }
      if (this.workerLoadedModelId === modelId) {
        void this.unloadWorker();
      }
      this.emitEvent({ type: 'speech', kind: 'status' });
    }
    return { deleted };
  }

  async linkExternalModel(targetPath: string, modelId?: string): Promise<SpeechModelState[]> {
    const linked = await this.catalog.linkExternalModel(targetPath, modelId);
    if (this.catalog.resolveModelPath(this.currentSettings.localModelId) === null) {
      const firstInstalled = linked.find(item => item.installed && item.id !== SILERO_VAD.id);
      if (firstInstalled) {
        this.currentSettings.localModelId = firstInstalled.id;
        writeJson(this.settingsFile, this.currentSettings);
      }
    }
    this.emitEvent({ type: 'speech', kind: 'status' });
    return linked;
  }

  // ---- Worker lifecycle ---------------------------------------------------------------------------------------------

  private ensureWorker(): ChildProcess {
    if (this.closed) throw new PolyError('unavailable', 'Speech engine is shutting down.');
    if (this.worker && this.worker.connected && !this.worker.killed) {
      return this.worker;
    }
    const child = fork(WORKER_PATH, [], {
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.stderr?.on('data', chunk => {
      const line = String(chunk).trim();
      if (line) console.error(line);
    });
    child.on('message', (msg: WorkerMessage) => {
      if ('event' in msg) {
        if (msg.event === 'unloaded') {
          this.workerLoadedModelId = null;
          this.emitEvent({ type: 'speech', kind: 'status' });
        }
        return;
      }
      const pending = this.workerPending.get(msg.id);
      if (!pending) return;
      this.workerPending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.data);
      else pending.reject(new Error(msg.error || 'Local speech worker error.'));
    });
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.worker === child) {
        this.worker = null;
        this.workerLoadedModelId = null;
        this.activeStreamSession = null;
      }
      for (const [id, pending] of this.workerPending) {
        this.workerPending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error(`Local speech worker exited unexpectedly (${signal ?? code ?? 'unknown'}).`));
      }
    };
    child.on('exit', onExit);
    child.on('error', err => {
      if (this.worker === child) {
        this.worker = null;
        this.workerLoadedModelId = null;
        this.activeStreamSession = null;
      }
      for (const [id, pending] of this.workerPending) {
        this.workerPending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(err);
      }
    });
    this.worker = child;
    return child;
  }

  private callWorker<T>(request: WorkerPayload, timeoutMs = WORKER_CALL_TIMEOUT_MS): Promise<T> {
    const child = this.ensureWorker();
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.workerPending.delete(id);
        this.killWorker();
        reject(new Error('Local speech transcription timed out.'));
      }, timeoutMs);
      timer.unref();
      this.workerPending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
      });
      child.send({ ...request, id } as WorkerRequest, err => {
        if (!err) return;
        this.workerPending.delete(id);
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private async unloadWorker(): Promise<void> {
    if (!this.worker || !this.worker.connected) return;
    try {
      await this.callWorker({ kind: 'unload' }, 5_000);
      this.workerLoadedModelId = null;
    } catch {
      this.killWorker();
    }
  }

  private killWorker(): void {
    const child = this.worker;
    this.worker = null;
    this.workerLoadedModelId = null;
    this.activeStreamSession = null;
    if (!child) return;
    try {
      if (child.connected) child.disconnect();
    } catch { /* ignore */ }
    try {
      child.kill('SIGKILL');
    } catch { /* ignore */ }
  }

  private maybeEnsureSileroVadBackground(): string | null {
    if (!this.currentSettings.vad) return null;
    const existing = this.catalog.sileroVadPath();
    if (existing) return existing;
    if (this.catalog.sileroVadStatus().downloading) return null;
    if (Date.now() - this.sileroLastFailAt < SILERO_RETRY_COOLDOWN_MS) return null;

    // Non-blocking background acquire (reuses local cache or fetches ~1.2 MB Silero VAD).
    void this.catalog.downloadModel(SILERO_VAD.id)
      .then(() => { this.emitEvent({ type: 'speech', kind: 'status' }); })
      .catch(() => { this.sileroLastFailAt = Date.now(); });
    return null;
  }

  // ---- Audio decoding helpers ---------------------------------------------------------------------------------------

  private readAudioInput(req: SpeechTranscribeRequest): { pcm16: Buffer; wav: Buffer; tempWavPath: string | null } {
    if (req.wavPath) {
      const { path: validPath, wav: wavBuf } = readDictationWavFile(req.wavPath);
      const float32 = parseWavToFloat32(wavBuf);
      const pcm16 = float32ToPcm16Buffer(float32);
      return { pcm16, wav: wavBuf, tempWavPath: validPath };
    }
    if (req.pcm16Base64) {
      const pcm16 = pcm16Base64ResampledTo16k(req.pcm16Base64, req.sampleRate);
      const wav = encodePcm16ToWav(pcm16, TARGET_SAMPLE_RATE);
      return { pcm16, wav, tempWavPath: null };
    }
    throw new PolyError('invalid', 'Provide wavPath or pcm16Base64 audio data.');
  }

  private async runLocalTranscribe(
    modelId: string,
    pcm16: Buffer,
    contextTerms: string[],
    context?: SpeechContext,
  ): Promise<{ text: string; engine: string }> {
    const modelPath = this.catalog.resolveModelPath(modelId);
    if (!modelPath) {
      throw new PolyError('unavailable', `Local speech model "${modelId}" is not downloaded yet.`);
    }
    const vadPath = this.maybeEnsureSileroVadBackground();
    const res = await this.callWorker<{ text: string; backend: string }>({
      kind: 'transcribe',
      modelPath,
      vadPath,
      hardware: this.currentSettings.hardware,
      unloadMinutes: this.currentSettings.unloadMinutes,
      pcm16Base64: pcm16.toString('base64'),
      language: this.currentSettings.language,
      vocabulary: contextTerms,
      prompt: buildLocalContextPrompt(contextTerms, context),
      removeFillers: this.currentSettings.removeFillers,
    });
    this.workerLoadedModelId = modelId;
    if (!this.cachedBackends) {
      void this.callWorker<SpeechHardwareBackend[]>({ kind: 'backends' }, 5_000)
        .then(list => { this.cachedBackends = list; })
        .catch(() => { /* optional */ });
    }
    return { text: res.text.trim(), engine: `local:${modelId}` };
  }

  private async runCommandTranscribe(wav: Buffer, existingWavPath: string | null): Promise<{ text: string; engine: string }> {
    const cmdTemplate = this.currentSettings.customCommand.trim();
    if (!cmdTemplate) {
      throw new PolyError('invalid', 'Enter a speech-to-text command in Settings › Voice.');
    }
    let audioPath = existingWavPath;
    let ownsTemp = false;
    if (!audioPath) {
      audioPath = path.join(os.tmpdir(), `poly-speech-cmd-${process.pid}-${randomUUID()}.wav`);
      fs.writeFileSync(audioPath, wav, { mode: 0o600 });
      ownsTemp = true;
    }

    const command = cmdTemplate.replace(/"\{audio\}"|'\{audio\}'|\{audio\}/g, '"$POLY_AUDIO_FILE"');
    const timeoutMs = this.currentSettings.customTimeoutSec * 1000;

    try {
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn('/bin/sh', ['-c', command], {
          cwd: os.tmpdir(),
          env: { ...process.env, POLY_AUDIO_FILE: audioPath },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let killEscalation: NodeJS.Timeout | null = null;
        const killChild = () => {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          killEscalation = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }, 1500);
          killEscalation.unref();
        };
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killEscalation) clearTimeout(killEscalation);
          reject(err);
        };
        const timer = setTimeout(() => {
          killChild();
          fail(new Error(`Custom speech command timed out after ${this.currentSettings.customTimeoutSec}s.`));
        }, timeoutMs);
        timer.unref();

        child.stdout.on('data', (chunk: Buffer) => {
          if (settled) return;
          stdoutBytes += chunk.byteLength;
          if (stdoutBytes > MAX_CMD_STDOUT_BYTES) {
            killChild();
            fail(new Error('Custom speech command output exceeded maximum allowed size (256 KiB).'));
            return;
          }
          stdoutChunks.push(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
          if (settled) return;
          stderrBytes += chunk.byteLength;
          if (stderrBytes > MAX_CMD_STDERR_BYTES) {
            killChild();
            fail(new Error('Custom speech command error output exceeded maximum allowed size (64 KiB).'));
            return;
          }
          stderrChunks.push(chunk);
        });
        child.on('error', err => fail(err));
        child.on('close', code => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killEscalation) clearTimeout(killEscalation);
          if (code !== 0) {
            const stderr = Buffer.concat(stderrChunks).toString('utf8');
            reject(new Error(stderr.trim().slice(0, 240) || `Custom speech command exited with status ${code}.`));
            return;
          }
          resolve(Buffer.concat(stdoutChunks).toString('utf8').trim());
        });
      });
      return { text: output, engine: 'command' };
    } finally {
      if (ownsTemp && audioPath) {
        try { fs.unlinkSync(audioPath); } catch { /* ignore */ }
      }
    }
  }

  // ---- Post-processing (fillers -> dictionary -> opt-in AI cleanup) -------------------------------------------------

  private async postProcess(
    rawText: string,
    opts: {
      requestId?: string;
      skipCleanup?: boolean;
      skipFillers?: boolean;
      context?: SpeechContext;
    },
  ): Promise<{
    rawText: string;
    filteredText: string;
    text: string;
    cleaned: boolean;
    cleanupError?: string;
    cleanupMs?: number;
  }> {
    const raw = rawText.trim();
    let filtered = raw;
    if (!opts.skipFillers && this.currentSettings.removeFillers) {
      filtered = removeFillers(filtered, this.currentSettings.language, this.currentSettings.cleanup.correctionCue);
    }
    if (this.currentSettings.dictionary.length > 0) {
      filtered = applyDictionaryAliases(filtered, this.currentSettings.dictionary);
    }

    if (!filtered || opts.skipCleanup || !this.currentSettings.cleanup.enabled) {
      return { rawText: raw, filteredText: filtered, text: filtered, cleaned: false };
    }

    const reqId = opts.requestId?.trim() || randomUUID();
    const controller = new AbortController();
    this.activeCleanups.set(reqId, controller);
    const t0 = performance.now();
    try {
      const cleanedText = await runAiCleanup(
        filtered,
        this.currentSettings,
        opts.context,
        this.keys,
        controller.signal,
        this.getPrograms(),
      );
      const cleanupMs = Math.round(performance.now() - t0);
      return {
        rawText: raw,
        filteredText: filtered,
        text: cleanedText,
        cleaned: true,
        cleanupMs,
      };
    } catch (error) {
      const cleanupMs = Math.round(performance.now() - t0);
      const message = error instanceof Error ? error.message : String(error);
      return {
        rawText: raw,
        filteredText: filtered,
        text: filtered,
        cleaned: false,
        cleanupError: message,
        cleanupMs,
      };
    } finally {
      if (this.activeCleanups.get(reqId) === controller) {
        this.activeCleanups.delete(reqId);
      }
    }
  }

  // ---- Public transcription & cleanup APIs --------------------------------------------------------------------------

  async transcribe(req: SpeechTranscribeRequest): Promise<SpeechTranscribeResponse> {
    const tStart = performance.now();
    const engineChoice = this.currentSettings.engine;
    const fallback = this.currentSettings.fallback;
    const appleAllowed = req.appleAvailable !== false;
    const contextTerms = extractContextTerms(this.currentSettings, req.context);

    if (engineChoice === 'apple') {
      if (appleAllowed) {
        const totalMs = Math.round(performance.now() - tStart);
        return {
          rawText: '',
          filteredText: '',
          text: '',
          engine: 'apple',
          cleaned: false,
          delegateToApple: true,
          contextTerms,
          timings: { transcribeMs: 0, totalMs },
        };
      }
      const fallbackModelId = fallback === 'local'
        ? this.catalog.firstInstalledModelId(this.currentSettings.localModelId)
        : null;
      if (!fallbackModelId) {
        throw new PolyError('unavailable', 'Apple Speech dictation is only available in Poly on your Mac. Choose a local or cloud engine in Settings › Voice.');
      }
      const { pcm16 } = this.readAudioInput(req);
      const tStt = performance.now();
      const res = await this.runLocalTranscribe(fallbackModelId, pcm16, contextTerms, req.context);
      const transcribeMs = Math.round(performance.now() - tStt);
      const processed = await this.postProcess(res.text, {
        requestId: req.requestId,
        skipCleanup: req.skipCleanup,
        context: req.context,
      });
      return {
        rawText: processed.rawText,
        filteredText: processed.filteredText,
        text: processed.text,
        engine: res.engine,
        usedFallback: true,
        cleaned: processed.cleaned,
        ...(processed.cleanupError ? { cleanupError: processed.cleanupError } : {}),
        warning: 'Apple Speech is unavailable on this device — used local fallback.',
        contextTerms,
        timings: {
          transcribeMs,
          ...(processed.cleanupMs !== undefined ? { cleanupMs: processed.cleanupMs } : {}),
          totalMs: Math.round(performance.now() - tStart),
        },
      };
    }

    // Fast path before reading audio when local model is missing and Apple fallback is configured.
    if (engineChoice === 'local' && !this.catalog.resolveModelPath(this.currentSettings.localModelId)) {
      if (fallback === 'apple' && appleAllowed) {
        const totalMs = Math.round(performance.now() - tStart);
        return {
          rawText: '',
          filteredText: '',
          text: '',
          engine: 'apple',
          usedFallback: true,
          cleaned: false,
          delegateToApple: true,
          contextTerms,
          warning: 'Local model not downloaded yet — used Apple Speech fallback.',
          timings: { transcribeMs: 0, totalMs },
        };
      }
      throw new PolyError('unavailable', 'Local speech model is not downloaded yet. Download a model in Settings › Voice or enable Apple Speech fallback.');
    }

    const { pcm16, wav, tempWavPath } = this.readAudioInput(req);
    const tStt = performance.now();
    let rawText = '';
    let usedEngine: string = engineChoice;
    let usedFallback = false;
    let warning: string | undefined;

    try {
      if (engineChoice === 'local') {
        const res = await this.runLocalTranscribe(this.currentSettings.localModelId, pcm16, contextTerms, req.context);
        rawText = res.text;
        usedEngine = res.engine;
      } else if (engineChoice === 'cloud') {
        rawText = await transcribeCloud({
          provider: this.currentSettings.cloudProvider,
          model: this.currentSettings.cloudModel,
          baseUrl: this.currentSettings.cloudBaseUrl,
          apiKey: this.keys.get(this.currentSettings.cloudProvider),
          wav,
          language: this.currentSettings.language,
          vocabulary: contextTerms,
          removeFillers: this.currentSettings.removeFillers,
        });
        usedEngine = `cloud:${this.currentSettings.cloudProvider}`;
      } else if (engineChoice === 'command') {
        const res = await this.runCommandTranscribe(wav, tempWavPath);
        rawText = res.text;
        usedEngine = res.engine;
      } else {
        throw new PolyError('invalid', `Unsupported speech engine: ${String(engineChoice)}`);
      }
    } catch (primaryError) {
      const reason = primaryError instanceof Error ? primaryError.message : String(primaryError);

      if (fallback === 'local' && engineChoice !== 'local') {
        const fallbackModelId = this.catalog.firstInstalledModelId(this.currentSettings.localModelId);
        if (fallbackModelId) {
          const res = await this.runLocalTranscribe(fallbackModelId, pcm16, contextTerms, req.context);
          rawText = res.text;
          usedEngine = res.engine;
          usedFallback = true;
          warning = `${engineChoice} transcription failed (${reason}) — used local fallback.`;
        } else {
          throw primaryError;
        }
      } else if (fallback === 'apple' && appleAllowed) {
        const totalMs = Math.round(performance.now() - tStart);
        return {
          rawText: '',
          filteredText: '',
          text: '',
          engine: 'apple',
          usedFallback: true,
          cleaned: false,
          delegateToApple: true,
          contextTerms,
          warning: `${engineChoice} transcription failed (${reason}) — used Apple Speech fallback.`,
          timings: { transcribeMs: Math.round(performance.now() - tStt), totalMs },
        };
      } else {
        throw primaryError;
      }
    }

    const transcribeMs = Math.round(performance.now() - tStt);
    const processed = await this.postProcess(rawText, {
      requestId: req.requestId,
      skipCleanup: req.skipCleanup,
      context: req.context,
    });
    const totalMs = Math.round(performance.now() - tStart);

    return {
      rawText: processed.rawText,
      filteredText: processed.filteredText,
      text: processed.text,
      engine: usedEngine,
      ...(usedFallback ? { usedFallback: true } : {}),
      cleaned: processed.cleaned,
      ...(processed.cleanupError ? { cleanupError: processed.cleanupError } : {}),
      ...(warning ? { warning } : {}),
      contextTerms,
      timings: {
        transcribeMs,
        ...(processed.cleanupMs !== undefined ? { cleanupMs: processed.cleanupMs } : {}),
        totalMs,
      },
    };
  }

  async cleanupText(req: SpeechCleanupRequest): Promise<SpeechCleanupResponse> {
    if (typeof req.text !== 'string') {
      throw new PolyError('invalid', 'Provide text to clean up.');
    }
    const t0 = performance.now();
    const processed = await this.postProcess(req.text, {
      requestId: req.requestId,
      skipCleanup: req.skipCleanup,
      skipFillers: req.skipFillers,
      context: req.context,
    });
    return {
      rawText: processed.rawText,
      filteredText: processed.filteredText,
      text: processed.text,
      cleaned: processed.cleaned,
      ...(processed.cleanupError ? { cleanupError: processed.cleanupError } : {}),
      timings: {
        ...(processed.cleanupMs !== undefined ? { cleanupMs: processed.cleanupMs } : {}),
        totalMs: Math.round(performance.now() - t0),
      },
    };
  }

  cancelCleanup(requestId?: string): { cancelled: number } {
    if (requestId) {
      const controller = this.activeCleanups.get(requestId);
      if (!controller) return { cancelled: 0 };
      this.activeCleanups.delete(requestId);
      controller.abort();
      return { cancelled: 1 };
    }
    let count = 0;
    for (const [id, controller] of this.activeCleanups) {
      this.activeCleanups.delete(id);
      controller.abort();
      count += 1;
    }
    return { cancelled: count };
  }

  // ---- Live streaming APIs ------------------------------------------------------------------------------------------

  async streamStart(req: SpeechStreamStartRequest = {}): Promise<SpeechStreamStartResponse> {
    const modelId = req.modelId?.trim() || this.currentSettings.localModelId;
    const modelPath = this.catalog.resolveModelPath(modelId);
    if (!modelPath) {
      throw new PolyError('unavailable', `Local speech model "${modelId}" is not downloaded yet.`);
    }

    const epoch = ++this.streamEpoch;
    const prevPending = this.pendingStreamStart;
    const hadPriorSession = Boolean(this.activeStreamSession);
    this.activeStreamSession = null;

    const startPromise = (async (): Promise<SpeechStreamStartResponse> => {
      if (prevPending) {
        await prevPending.catch(() => { /* wait for prior start to finish cleanly */ });
      }
      if (this.streamEpoch !== epoch) {
        throw new PolyError('cancelled', 'Speech stream start was cancelled.');
      }
      if (hadPriorSession && this.worker && this.worker.connected) {
        try {
          await this.callWorker({ kind: 'streamCancel' }, 3_000);
        } catch {
          this.killWorker();
        }
      }
      if (this.streamEpoch !== epoch) {
        throw new PolyError('cancelled', 'Speech stream start was cancelled.');
      }

      const contextTerms = extractContextTerms(this.currentSettings, req.context);
      const res = await this.callWorker<{ streaming: boolean; backend: string }>({
        kind: 'streamStart',
        modelPath,
        hardware: this.currentSettings.hardware,
        unloadMinutes: this.currentSettings.unloadMinutes,
        language: this.currentSettings.language,
        vocabulary: contextTerms,
        prompt: buildLocalContextPrompt(contextTerms, req.context),
        removeFillers: this.currentSettings.removeFillers,
      });
      this.workerLoadedModelId = modelId;

      if (this.streamEpoch !== epoch) {
        if (this.worker && this.worker.connected) {
          try {
            await this.callWorker({ kind: 'streamCancel' }, 3_000);
          } catch {
            this.killWorker();
          }
        }
        throw new PolyError('cancelled', 'Speech stream start was cancelled.');
      }

      const sessionId = randomUUID();
      this.activeStreamSession = {
        id: sessionId,
        modelId,
        startedAt: performance.now(),
        context: req.context,
      };
      return {
        sessionId,
        modelId,
        streaming: res.streaming,
        backend: res.backend,
      };
    })();

    const settledMarker = startPromise.catch(() => { /* tracked for serialization only */ });
    this.pendingStreamStart = settledMarker;
    settledMarker.finally(() => {
      if (this.pendingStreamStart === settledMarker) {
        this.pendingStreamStart = null;
      }
    });

    return await startPromise;
  }

  async streamChunk(req: SpeechStreamChunkRequest): Promise<SpeechStreamUpdate> {
    if (!this.activeStreamSession || this.activeStreamSession.id !== req.sessionId) {
      throw new PolyError('not-found', 'Speech stream session is not active.');
    }
    const pcm16 = pcm16Base64ResampledTo16k(req.pcm16Base64, req.sampleRate);
    const res = await this.callWorker<{ committed: string; tentative: string; full: string; revision: number }>({
      kind: 'streamChunk',
      pcm16Base64: pcm16.toString('base64'),
    });
    return {
      sessionId: req.sessionId,
      committed: res.committed,
      tentative: res.tentative,
      full: res.full,
      revision: res.revision,
    };
  }

  async streamFinish(req: SpeechStreamFinishRequest): Promise<SpeechTranscribeResponse> {
    const session = this.activeStreamSession;
    if (!session || session.id !== req.sessionId) {
      throw new PolyError('not-found', 'Speech stream session is not active.');
    }
    this.activeStreamSession = null;
    const tFinish = performance.now();
    const vadPath = this.maybeEnsureSileroVadBackground();
    const context = req.context ?? session.context;
    const contextTerms = extractContextTerms(this.currentSettings, context);

    let res: { text: string; backend: string };
    try {
      res = await this.callWorker<{ text: string; backend: string }>({
        kind: 'streamFinish',
        vadPath,
      });
    } catch (error) {
      const appleAllowed = req.appleAvailable !== false;
      if (appleAllowed && this.currentSettings.fallback === 'apple') {
        const reason = error instanceof Error ? error.message : String(error);
        const totalMs = Math.round(performance.now() - tFinish);
        return {
          rawText: '',
          filteredText: '',
          text: '',
          engine: 'apple',
          usedFallback: true,
          cleaned: false,
          delegateToApple: true,
          contextTerms,
          warning: `Local streaming transcription failed (${reason}) — used Apple Speech fallback.`,
          timings: { transcribeMs: totalMs, totalMs },
        };
      }
      throw error;
    }

    const transcribeMs = Math.round(performance.now() - tFinish);
    const processed = await this.postProcess(res.text, {
      requestId: req.requestId,
      skipCleanup: req.skipCleanup,
      context,
    });
    return {
      rawText: processed.rawText,
      filteredText: processed.filteredText,
      text: processed.text,
      engine: `local:${session.modelId}`,
      cleaned: processed.cleaned,
      ...(processed.cleanupError ? { cleanupError: processed.cleanupError } : {}),
      contextTerms,
      timings: {
        transcribeMs,
        ...(processed.cleanupMs !== undefined ? { cleanupMs: processed.cleanupMs } : {}),
        totalMs: Math.round(performance.now() - tFinish),
      },
    };
  }

  async streamCancel(sessionId?: string): Promise<{ cancelled: boolean }> {
    if (sessionId && (!this.activeStreamSession || this.activeStreamSession.id !== sessionId)) {
      return { cancelled: false };
    }
    const cancelEpoch = ++this.streamEpoch;
    const hadSession = Boolean(this.activeStreamSession || this.pendingStreamStart);
    this.activeStreamSession = null;
    const pending = this.pendingStreamStart;
    if (pending) {
      await pending.catch(() => { /* ignore */ });
    }
    if (this.streamEpoch === cancelEpoch && this.worker && this.worker.connected) {
      try {
        await this.callWorker({ kind: 'streamCancel' }, 3_000);
      } catch {
        this.killWorker();
      }
    }
    return { cancelled: hadSession };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.streamEpoch += 1;
    this.catalog.cancelAllDownloads();
    this.cancelCleanup();
    const child = this.worker;
    this.worker = null;
    this.workerLoadedModelId = null;
    this.activeStreamSession = null;
    for (const [id, pending] of this.workerPending) {
      this.workerPending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error('Speech engine closed.'));
    }
    if (!child) return;
    await new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish();
      }, 1_500);
      timer.unref();
      child.once('exit', finish);
      try {
        if (child.connected) child.disconnect();
        else child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }
}
