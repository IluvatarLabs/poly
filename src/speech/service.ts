// Speech Engine coordinator: settings, model catalog, worker lifecycle, WAV I/O,
// primary -> fallback transcription, streaming sessions, and cancellable AI cleanup.
import { execFile, fork, type ChildProcess, type ExecFileException } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PolyError } from '../contract.ts';
import { readJson, writeJson } from '../log.ts';
import { endChild } from '../platform/index.ts';
import { SILERO_VAD, SpeechCatalog } from './catalog.ts';
import {
  DEFAULT_CLEANUP_INSTRUCTIONS,
  applyDictionaryAliases,
  listCleanupTargets,
  providerKeyForCloud,
  removeFillers,
  runAiCleanup,
  startClaude,
} from './cleanup.ts';
import { SpeechKeyStore, transcribeCloud, validateEndpointUrl } from './cloud.ts';
import {
  DEFAULT_SPEECH_SETTINGS,
  type DictionaryEntry,
  type SpeechCleanupCloudProvider,
  type SpeechCleanupFallback,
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
const MAX_CMD_OUTPUT_BYTES = 256 * 1024;
const execFileAsync = promisify(execFile);

const VALID_ENGINES = new Set<SpeechEngineKind>(['local', 'apple', 'cloud', 'command']);
const VALID_FALLBACKS = new Set<SpeechFallbackKind>(['apple', 'local', 'none']);
const VALID_CLOUD_PROVIDERS = new Set<SpeechCloudProvider>(['openai', 'groq', 'deepgram', 'aqua', 'gemini', 'openrouter', 'custom']);
const VALID_HARDWARE = new Set<SpeechHardware>(['auto', 'gpu', 'cpu']);
const VALID_UNLOAD = new Set<SpeechUnloadMinutes>([0, 1, 5, 15]);
const BUILTIN_CLEANUP_PROVIDERS = new Set<string>(['claude', 'codex', 'cloud', 'command']);
const PROVIDER_TARGET_RE = /^provider:[a-zA-Z0-9._:@-]{1,120}$/;
const VALID_CLEANUP_CLOUD = new Set<SpeechCleanupCloudProvider>(['openai', 'groq', 'gemini', 'anthropic', 'openrouter', 'custom']);

function isValidCleanupProvider(value: unknown): value is SpeechCleanupProvider {
  return typeof value === 'string' && (BUILTIN_CLEANUP_PROVIDERS.has(value) || PROVIDER_TARGET_RE.test(value));
}

function normalizeCleanupModels(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidCleanupProvider(key)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim().slice(0, 200);
    if (trimmed) out[key] = trimmed;
    count += 1;
    if (count >= 50) break;
  }
  return out;
}

function normalizeCleanupFallback(raw: unknown, fallback: SpeechCleanupFallback): SpeechCleanupFallback {
  if (raw === 'takeover' || raw === 'none') return raw;
  if (Array.isArray(raw)) {
    const out: SpeechCleanupProvider[] = [];
    for (const item of raw) {
      if (isValidCleanupProvider(item) && !out.includes(item)) {
        out.push(item);
        if (out.length >= 10) break;
      }
    }
    return out.length ? out : 'none';
  }
  return fallback;
}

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

  const nextCleanupProvider: SpeechCleanupProvider = isValidCleanupProvider(cleanupSrc.provider)
    ? cleanupSrc.provider
    : base.cleanup.provider;
  const nextCloudProvider: SpeechCleanupCloudProvider = VALID_CLEANUP_CLOUD.has(cleanupSrc.cloudProvider as SpeechCleanupCloudProvider)
    ? (cleanupSrc.cloudProvider as SpeechCleanupCloudProvider)
    : base.cleanup.cloudProvider;

  const nextModels: Record<string, string> = normalizeCleanupModels(base.cleanup.models);
  if (base.cleanup.model.trim() && !nextModels[base.cleanup.provider]) {
    nextModels[base.cleanup.provider] = base.cleanup.model.trim();
  }
  if (cleanupSrc.models && typeof cleanupSrc.models === 'object' && !Array.isArray(cleanupSrc.models)) {
    for (const [key, value] of Object.entries(cleanupSrc.models as Record<string, unknown>)) {
      if (!isValidCleanupProvider(key) || typeof value !== 'string') continue;
      const trimmed = value.trim().slice(0, 200);
      if (trimmed) nextModels[key] = trimmed;
      else delete nextModels[key];
    }
  }
  if (nextCloudProvider !== base.cleanup.cloudProvider && cleanupSrc.model === undefined && !(cleanupSrc.models && Object.hasOwn(cleanupSrc.models, 'cloud'))) {
    delete nextModels.cloud;
  }
  if (typeof cleanupSrc.model === 'string') {
    const trimmed = cleanupSrc.model.trim().slice(0, 200);
    // Preserve per-provider override when an older caller sends `{ provider: next, model: '' }` on provider switch.
    const switchingWithBlank = cleanupSrc.provider !== undefined && nextCleanupProvider !== base.cleanup.provider && trimmed === '' && cleanupSrc.models === undefined;
    if (!switchingWithBlank) {
      if (trimmed) nextModels[nextCleanupProvider] = trimmed;
      else delete nextModels[nextCleanupProvider];
    }
  }
  const cappedModels = normalizeCleanupModels(nextModels);
  const syncedModel = cappedModels[nextCleanupProvider] ?? '';
  const baseFallback: SpeechCleanupFallback = base.cleanup.fallback ?? 'takeover';
  const nextFallback = cleanupSrc.fallback !== undefined
    ? normalizeCleanupFallback(cleanupSrc.fallback, baseFallback)
    : (Array.isArray(baseFallback) ? [...baseFallback] : baseFallback);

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
      provider: nextCleanupProvider,
      model: syncedModel,
      models: cappedModels,
      fallback: nextFallback,
      cloudProvider: nextCloudProvider,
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

/** Extracts raw 16 kHz mono 16-bit PCM bytes from a Poly dictation WAV buffer without re-quantizing. */
export function extractWavPcm16(buf: Buffer): Buffer {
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
    const chunkLen = Math.min(size, buf.byteLength - body);
    if (id === 'fmt ') {
      if (chunkLen < 16) throw new PolyError('invalid', 'WAV format chunk is truncated.');
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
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
  if (audioFormat !== 1 || channels !== 1 || sampleRate !== TARGET_SAMPLE_RATE || bitsPerSample !== 16) {
    throw new PolyError(
      'invalid',
      `Expected 16 kHz mono 16-bit PCM WAV (got format ${audioFormat}, ${channels} ch, ${sampleRate} Hz, ${bitsPerSample}-bit).`,
    );
  }
  if (dataSize > MAX_WAV_DATA_BYTES) {
    throw new PolyError('invalid', 'WAV audio exceeds maximum allowed size (64 MiB).');
  }
  return buf.subarray(dataStart, dataStart + (dataSize & ~1));
}

/** Opens the temporary dictation WAV via a single `O_NOFOLLOW` descriptor and returns its verified 16 kHz PCM16 slice. */
export function readDictationWavPcm16(rawPath: string): { path: string; wav: Buffer; pcm16: Buffer } {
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
  let wav: Buffer;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new PolyError('invalid', 'Dictation audio path must be a regular file.');
    }
    if (stat.size > MAX_WAV_FILE_BYTES) {
      throw new PolyError('invalid', 'WAV audio exceeds maximum allowed size (64 MiB).');
    }
    wav = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { path: safePath, wav, pcm16: extractWavPcm16(wav) };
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

/** Decodes a client's 16 kHz mono Int16 PCM (every Poly client records at 16 kHz: the Mac app natively, the page through
 * its AudioContext or `OfflineAudioContext`). */
function pcm16Base64At16k(base64: string, sampleRate?: number): Buffer {
  if (typeof base64 !== 'string') {
    throw new PolyError('invalid', 'Audio pcm16Base64 must be a base64 string.');
  }
  if (sampleRate !== undefined && sampleRate !== TARGET_SAMPLE_RATE) {
    throw new PolyError('invalid', `Audio must be 16 kHz mono 16-bit PCM (got ${String(sampleRate)} Hz).`);
  }
  const trimmed = base64.trim();
  if (trimmed.length > Math.ceil(MAX_PCM16_BYTES * 4 / 3) + 16) {
    throw new PolyError('invalid', 'Audio payload exceeds maximum allowed size (32 MiB).');
  }
  const raw = Buffer.from(trimmed, 'base64');
  if (raw.byteLength > MAX_PCM16_BYTES) {
    throw new PolyError('invalid', 'Audio payload exceeds maximum allowed size (32 MiB).');
  }
  return raw.byteLength % 2 ? raw.subarray(0, raw.byteLength - 1) : raw;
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

/** Dictated words after fillers, the dictionary and AI cleanup (`postProcess`). */
interface Processed { rawText: string; filteredText: string; text: string; cleaned: boolean; cleanupError?: string; cleanupWarning?: string; cleanupMs?: number }

/** An answer of words; `warning` says why a fallback was used, where one was. */
const answered = (
  { cleanupMs, cleanupWarning, ...words }: Processed, engine: string, contextTerms: string[], since: number, transcribeMs: number, warning?: string,
): SpeechTranscribeResponse => {
  const combinedWarning = [warning, cleanupWarning].filter(Boolean).join(' ');
  return {
    ...words, engine, contextTerms,
    ...(warning ? { usedFallback: true } : {}),
    ...(combinedWarning ? { warning: combinedWarning } : {}),
    timings: { transcribeMs, ...(cleanupMs !== undefined ? { cleanupMs } : {}), totalMs: Math.round(performance.now() - since) },
  };
};

/** An answer that leaves the recording to Apple Speech, in the Mac app; `warning` where it is the fallback. */
const toApple = (contextTerms: string[], since: number, transcribeMs: number, warning?: string): SpeechTranscribeResponse => ({
  ...answered({ rawText: '', filteredText: '', text: '', cleaned: false }, 'apple', contextTerms, since, transcribeMs, warning),
  delegateToApple: true,
});

interface PendingWorkerCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface SpeechServiceDeps {
  dataDir: string;
  emit: (event: SpeechEvent) => void;
  programs?: () => Record<string, string>;
  order?: () => string[];
}

const running = (run: ReturnType<typeof startClaude>): boolean => run?.child.exitCode === null && run.child.signalCode === null;

export class SpeechService implements SpeechEngine {
  private readonly dataDir: string;
  private readonly settingsFile: string;
  private readonly emitEvent: (event: SpeechEvent) => void;
  private readonly getPrograms: () => Record<string, string>;
  private readonly getOrder: () => string[];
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
  /** Cleanups running, and how to end a custom speech command that is: waited for as Poly quits, so none is left running. */
  private readonly cleaning = new Set<Promise<unknown>>();
  /** Claude Code, started with the recording whose words it will clean up. */
  private claude: ReturnType<typeof startClaude> = null;
  private endCommand: (() => Promise<void>) | null = null;
  private sileroLastFailAt = 0;
  private closed = false;

  constructor(deps: SpeechServiceDeps) {
    this.dataDir = deps.dataDir;
    this.settingsFile = path.join(deps.dataDir, 'speech.json');
    this.emitEvent = deps.emit;
    this.getPrograms = deps.programs ?? (() => ({}));
    this.getOrder = deps.order ?? (() => []);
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
    if (next.cleanup.model.startsWith('-') || Object.values(next.cleanup.models ?? {}).some(value => value.startsWith('-'))) {
      throw new PolyError('invalid', 'Cleanup model name cannot start with "-".');
    }
    if (next.cloudProvider === 'custom' && next.cloudBaseUrl) {
      validateEndpointUrl(next.cloudBaseUrl);
    }
    if (next.cleanup.provider === 'cloud' && next.cleanup.cloudProvider === 'custom' && next.cleanup.cloudBaseUrl) {
      validateEndpointUrl(next.cleanup.cloudBaseUrl);
    }
    this.currentSettings = next;
    void this.endClaude();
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
      cleanupTargets: listCleanupTargets(this.dataDir, this.currentSettings, this.keys, this.getPrograms()),
      activeDownloads: this.catalog.activeDownloads(),
      hardwareBackends: this.cachedBackends ?? [],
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

  async downloadHuggingFaceModel(repoOrUrl: string): Promise<SpeechModelState> {
    const { modelId } = await this.catalog.downloadHuggingFaceModel(repoOrUrl);
    const updated = this.catalog.listModels().find(item => item.id === modelId);
    if (!updated) throw new PolyError('not-found', `Downloaded speech model not found: ${modelId}`);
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
    const gone = (error: Error) => {
      if (this.worker === child) this.dropWorker();
      this.rejectPending(error);
    };
    child.on('exit', (code, signal) => gone(new Error(`Local speech worker exited unexpectedly (${signal ?? code ?? 'unknown'}).`)));
    child.on('error', gone);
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

  /** Forgets the worker, with the model and stream it held; the caller ends its process. */
  private dropWorker(): ChildProcess | null {
    const child = this.worker;
    this.worker = null;
    this.workerLoadedModelId = null;
    this.activeStreamSession = null;
    return child;
  }

  private rejectPending(error: Error): void {
    for (const pending of this.workerPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.workerPending.clear();
  }

  private killWorker(): void {
    const child = this.dropWorker();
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
    const existing = this.catalog.resolveModelPath(SILERO_VAD.id);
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
      const { path: validPath, wav, pcm16 } = readDictationWavPcm16(req.wavPath);
      return { pcm16, wav, tempWavPath: validPath };
    }
    if (req.pcm16Base64) {
      const pcm16 = pcm16Base64At16k(req.pcm16Base64, req.sampleRate);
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

    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const run = execFileAsync('/bin/sh', ['-c', command], {
        cwd: os.tmpdir(), env: { ...process.env, POLY_AUDIO_FILE: audioPath }, maxBuffer: MAX_CMD_OUTPUT_BYTES, killSignal: 'SIGKILL',
      });
      // A timeout, and Poly quitting (`close`), end the shell with its descendants.
      this.endCommand = () => endChild(run.child);
      timer = setTimeout(() => { timedOut = true; void endChild(run.child); }, timeoutMs);
      run.child.stdin?.end();
      return { text: (await run).stdout.trim(), engine: 'command' };
    } catch (error) {
      if (timedOut) throw new Error(`Custom speech command timed out after ${this.currentSettings.customTimeoutSec}s.`);
      const e = error as ExecFileException;
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Custom speech command output exceeded maximum allowed size (256 KiB).');
      if (typeof e.code === 'number' || e.signal) {
        throw new Error(String(e.stderr ?? '').trim().slice(0, 240) || `Custom speech command exited with status ${e.code ?? e.signal}.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.endCommand = null;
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
  ): Promise<Processed> {
    const raw = rawText.trim();
    let filtered = raw;
    if (!opts.skipFillers && this.currentSettings.removeFillers) {
      filtered = removeFillers(filtered, this.currentSettings.language, this.currentSettings.cleanup.correctionCue);
    }
    if (this.currentSettings.dictionary.length > 0) {
      filtered = applyDictionaryAliases(filtered, this.currentSettings.dictionary);
    }

    if (!filtered) void this.endClaude();
    if (!filtered || opts.skipCleanup || !this.currentSettings.cleanup.enabled) {
      return { rawText: raw, filteredText: filtered, text: filtered, cleaned: false };
    }

    const reqId = opts.requestId?.trim() || randomUUID();
    const controller = new AbortController();
    this.activeCleanups.set(reqId, controller);
    const t0 = performance.now();
    const ready = running(this.claude) ? this.claude : null;
    this.claude = null;
    try {
      const runningCleanup = runAiCleanup(
        filtered,
        this.currentSettings,
        opts.context,
        this.keys,
        controller.signal,
        {
          dataDir: this.dataDir,
          programs: this.getPrograms(),
          order: this.getOrder(),
          ready,
        },
      );
      this.cleaning.add(runningCleanup);
      const cleanedResult = await runningCleanup.finally(() => this.cleaning.delete(runningCleanup));
      const cleanupMs = Math.round(performance.now() - t0);
      return {
        rawText: raw,
        filteredText: filtered,
        text: cleanedResult.text,
        cleaned: true,
        ...(cleanedResult.warning ? { cleanupWarning: cleanedResult.warning } : {}),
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

  private async endClaude(): Promise<void> {
    const run = this.claude;
    this.claude = null;
    if (run) await endChild(run.child);
  }

  // ---- Public transcription & cleanup APIs --------------------------------------------------------------------------

  async transcribe(req: SpeechTranscribeRequest): Promise<SpeechTranscribeResponse> {
    const tStart = performance.now();
    const engineChoice = this.currentSettings.engine;
    const fallback = this.currentSettings.fallback;
    const appleAllowed = req.appleAvailable !== false;
    const contextTerms = extractContextTerms(this.currentSettings, req.context);

    if (engineChoice === 'apple') {
      if (appleAllowed) return toApple(contextTerms, tStart, 0);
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
      return answered(processed, res.engine, contextTerms, tStart, transcribeMs, 'Apple Speech is unavailable on this device — used local fallback.');
    }

    // Fast path before reading audio when local model is missing and Apple fallback is configured.
    if (engineChoice === 'local' && !this.catalog.resolveModelPath(this.currentSettings.localModelId)) {
      if (fallback === 'apple' && appleAllowed) {
        return toApple(contextTerms, tStart, 0, 'Local model not downloaded yet — used Apple Speech fallback.');
      }
      throw new PolyError('unavailable', 'Local speech model is not downloaded yet. Download a model in Settings › Voice or enable Apple Speech fallback.');
    }

    const { pcm16, wav, tempWavPath } = this.readAudioInput(req);
    const tStt = performance.now();
    let rawText = '';
    let usedEngine: string = engineChoice;
    let warning: string | undefined;

    try {
      if (engineChoice === 'local') {
        const res = await this.runLocalTranscribe(this.currentSettings.localModelId, pcm16, contextTerms, req.context);
        rawText = res.text;
        usedEngine = res.engine;
      } else if (engineChoice === 'cloud') {
        const sttProvider = this.currentSettings.cloudProvider;
        const sttKey = this.keys.get(sttProvider)
          ?? (sttProvider === 'openrouter' || sttProvider === 'openai' || sttProvider === 'groq' || sttProvider === 'gemini'
            ? providerKeyForCloud(this.dataDir, sttProvider)
            : null);
        rawText = await transcribeCloud({
          provider: sttProvider,
          model: this.currentSettings.cloudModel,
          baseUrl: this.currentSettings.cloudBaseUrl,
          apiKey: sttKey,
          wav,
          language: this.currentSettings.language,
          vocabulary: contextTerms,
          removeFillers: this.currentSettings.removeFillers,
        });
        usedEngine = `cloud:${sttProvider}`;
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
          warning = `${engineChoice} transcription failed (${reason}) — used local fallback.`;
        } else {
          throw primaryError;
        }
      } else if (fallback === 'apple' && appleAllowed) {
        return toApple(contextTerms, tStart, Math.round(performance.now() - tStt), `${engineChoice} transcription failed (${reason}) — used Apple Speech fallback.`);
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
    return answered(processed, usedEngine, contextTerms, tStart, transcribeMs, warning);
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
      ...(processed.cleanupWarning ? { warning: processed.cleanupWarning } : {}),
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

  private async cancelWorkerStream(): Promise<void> {
    if (!this.worker?.connected) return;
    try {
      await this.callWorker({ kind: 'streamCancel' }, 3_000);
    } catch {
      this.killWorker();
    }
  }

  async streamStart(req: SpeechStreamStartRequest = {}): Promise<SpeechStreamStartResponse> {
    const modelId = req.modelId?.trim() || this.currentSettings.localModelId;
    const modelPath = this.catalog.resolveModelPath(modelId);
    if (!modelPath) {
      throw new PolyError('unavailable', `Local speech model "${modelId}" is not downloaded yet.`);
    }

    if (!running(this.claude)) this.claude = startClaude(this.currentSettings, this.getPrograms());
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
      if (hadPriorSession) await this.cancelWorkerStream();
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
        await this.cancelWorkerStream();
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
    const pcm16 = pcm16Base64At16k(req.pcm16Base64, req.sampleRate);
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
        return toApple(contextTerms, tFinish, Math.round(performance.now() - tFinish), `Local streaming transcription failed (${reason}) — used Apple Speech fallback.`);
      }
      throw error;
    }

    const transcribeMs = Math.round(performance.now() - tFinish);
    const processed = await this.postProcess(res.text, {
      requestId: req.requestId,
      skipCleanup: req.skipCleanup,
      context,
    });
    return answered(processed, `local:${session.modelId}`, contextTerms, tFinish, transcribeMs);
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
    if (this.streamEpoch === cancelEpoch) await this.cancelWorkerStream();
    return { cancelled: hadSession };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.streamEpoch += 1;
    this.catalog.cancelAllDownloads();
    this.cancelCleanup();
    const child = this.dropWorker();
    this.rejectPending(new Error('Speech engine closed.'));
    await Promise.allSettled([this.endCommand?.(), this.endClaude(), ...this.cleaning]);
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
