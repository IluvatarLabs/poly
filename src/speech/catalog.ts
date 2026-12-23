// Curated SHA-256-pinned GGUF speech model catalog, Silero VAD helper, local cache reuse,
// abortable streaming downloads, and user-linked custom GGUF models.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { PolyError } from '../contract.ts';
import { readJson, writeJson } from '../log.ts';
import type { SpeechDownloadProgress, SpeechModelSpec, SpeechModelState } from './types.ts';

export const SILERO_VAD = {
  id: 'handy-computer/silero-vad-v6.2-gguf',
  revision: '97bbd75179f535e4708bccdf61e9278b8b60dfc7',
  filename: 'silero-vad-v6.2-F32.gguf',
  size: 1_241_056,
  sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6',
} as const;

const EUROPEAN_25 = [
  'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it',
  'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'es', 'sv', 'uk',
];

const QWEN_30 = [
  'zh', 'en', 'yue', 'ar', 'de', 'fr', 'es', 'pt', 'id', 'it', 'ko', 'ru', 'th',
  'vi', 'ja', 'tr', 'hi', 'ms', 'nl', 'sv', 'da', 'fi', 'pl', 'cs', 'fil', 'fa',
  'el', 'ro', 'hu', 'mk',
];

export const SPEECH_CATALOG: readonly SpeechModelSpec[] = [
  {
    id: 'handy-computer/parakeet-unified-en-0.6b-gguf',
    revision: '7e948f21b7bdbac698d3318db9d350f1096f3b6c',
    name: 'Parakeet Unified EN 0.6B',
    description: 'Recommended for English dictation with live streaming',
    filename: 'parakeet-unified-en-0.6b-Q8_0.gguf',
    size: 731_357_568,
    sha256: '4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795',
    languages: ['en'],
    languageSummary: 'English · live streaming',
    recommended: true,
    supportsStreaming: true,
  },
  {
    id: 'handy-computer/parakeet-tdt-0.6b-v2-gguf',
    revision: '07cee0616125a08ef619729bb47f40ef747e4bc4',
    name: 'Parakeet TDT 0.6B v2',
    description: 'Fast, high-accuracy English-only dictation',
    filename: 'parakeet-tdt-0.6b-v2-Q8_0.gguf',
    size: 729_574_912,
    sha256: 'f0d0e99cebb6d3b83f1f7069b82b5d3c2e39a54545b0da039cb4bafd9c4e5caa',
    languages: ['en'],
    languageSummary: 'English',
    supportsStreaming: false,
  },
  {
    id: 'handy-computer/parakeet-tdt-0.6b-v3-gguf',
    revision: '85ac09ea12fc4b1112fa76810059364bc6adc9de',
    name: 'Parakeet TDT 0.6B v3',
    description: 'Fast multilingual model with automatic language detection',
    filename: 'parakeet-tdt-0.6b-v3-Q8_0.gguf',
    size: 739_508_576,
    sha256: '5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7',
    languages: EUROPEAN_25,
    languageSummary: '25 European languages · auto-detect',
    supportsStreaming: false,
  },
  {
    id: 'handy-computer/parakeet-ultra-gguf',
    revision: '39eeb55181f0d354fd934f06e92fd8d5037fed8e',
    name: 'Parakeet Ultra',
    description: 'Moondream fine-tune with top accuracy across 25 European languages',
    filename: 'parakeet-ultra-Q8_0.gguf',
    size: 740_363_168,
    sha256: '007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59',
    languages: EUROPEAN_25,
    languageSummary: '25 European languages',
    supportsStreaming: false,
  },
  {
    id: 'handy-computer/Qwen3-ASR-0.6B-gguf',
    revision: 'e4e16599b900eb0cb36e524514756bb92eb092b7',
    name: 'Qwen3-ASR 0.6B',
    description: 'Context-aware decoder strong on English, Chinese, and Asian languages',
    filename: 'Qwen3-ASR-0.6B-Q8_0.gguf',
    size: 850_423_456,
    sha256: 'f081b2d5e23bd669d92cc331d722a8a0681943b8e6f34b48996fd5c319b5acd8',
    languages: QWEN_30,
    languageSummary: '30 languages · context-aware',
    supportsStreaming: false,
  },
  {
    id: 'handy-computer/Qwen3-ASR-1.7B-gguf',
    revision: '92282af1610a2db19d66f2bef1e260f5deca782d',
    name: 'Qwen3-ASR 1.7B',
    description: 'Highest local accuracy across 30 languages with context-aware decoding',
    filename: 'Qwen3-ASR-1.7B-Q8_0.gguf',
    size: 2_185_030_624,
    sha256: '9a0d81792dfea2d5f278b8a63deb3ea6e02139ce42c2301f32ea19c4f77526b7',
    languages: QWEN_30,
    languageSummary: '30 languages · highest accuracy',
    supportsStreaming: false,
  },
  {
    id: 'handy-computer/whisper-large-v3-turbo-gguf',
    revision: '5eaf945c7978e564bae5b28a5b1639dd93c2bfb1',
    name: 'Whisper Large v3 Turbo',
    description: 'Broad coverage across ~100 languages',
    filename: 'whisper-large-v3-turbo-Q8_0.gguf',
    size: 886_381_760,
    sha256: 'b2e30cc286bc9f3aba4db9099fc7403543497c05ce7100d0d83091ddfd25a183',
    languages: ['multi'],
    languageSummary: '~100 languages',
    supportsStreaming: false,
  },
  {
    id: 'handy-computer/whisper-tiny-gguf',
    revision: '6687f30c99641ee265df421e582354adbc8848fc',
    name: 'Whisper Tiny',
    description: 'Smallest local model (~44 MB) for quick testing',
    filename: 'whisper-tiny-Q8_0.gguf',
    size: 45_981_088,
    sha256: '325b9c7997cd1eff81ef709d55766565e71be696130cc3a3d444713798706834',
    languages: ['multi'],
    languageSummary: '~99 languages · quick try',
    supportsStreaming: false,
  },
];

interface CustomModelRecord {
  id: string;
  name: string;
  filename: string;
  path: string;
  size: number;
}

interface DownloadEntry {
  controller: AbortController;
  promise: Promise<string>;
  progress: SpeechDownloadProgress;
}

interface DownloadableSpec {
  id: string;
  revision: string;
  filename: string;
  size: number;
  sha256: string;
}

const GGUF_MAGIC = Buffer.from('GGUF', 'ascii');
const MAX_SCAN_DEPTH = 4;
const PROGRESS_EMIT_INTERVAL_MS = 120;

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

function isGgufFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 4) return false;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(4);
    const read = fs.readSync(fd, head, 0, 4, 0);
    return read === 4 && head.equals(GGUF_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function externalSearchRoots(): string[] {
  const home = os.homedir();
  return [
    path.join(home, 'Library', 'Application Support', 'com.pais.handy', 'models'),
    path.join(home, 'Library', 'Application Support', 'Handy', 'models'),
    path.join(home, '.t3code'),
    path.join(home, 'Library', 'Application Support', 't3code'),
    path.join(home, 'Library', 'Application Support', 'T3 Code'),
    path.join(home, '.cache', 'huggingface', 'hub'),
  ];
}

function walkMatchingSizeFiles(dir: string, sizes: Set<number>, depth: number, out: string[]): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMatchingSizeFiles(full, sizes, depth + 1, out);
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    try {
      const stat = fs.statSync(full);
      if (stat.isFile() && sizes.has(stat.size)) out.push(full);
    } catch {
      // Ignore broken symlinks or unreadable entries.
    }
  }
}

function slugifyCustomId(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath));
  const clean = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';
  const suffix = createHash('sha256').update(filePath).digest('hex').slice(0, 8);
  return `custom:${clean}-${suffix}`;
}

export class SpeechCatalog {
  private readonly modelsDir: string;
  private readonly customFile: string;
  private readonly onProgress: (progress: SpeechDownloadProgress) => void;
  private readonly downloads = new Map<string, DownloadEntry>();

  constructor(dataDir: string, onProgress: (progress: SpeechDownloadProgress) => void) {
    this.modelsDir = path.join(dataDir, 'speech', 'models');
    this.customFile = path.join(dataDir, 'speech', 'custom-models.json');
    this.onProgress = onProgress;
  }

  private ensureModelsDir(): void {
    fs.mkdirSync(this.modelsDir, { recursive: true, mode: 0o700 });
  }

  private loadCustomModels(): CustomModelRecord[] {
    let raw: unknown;
    try {
      raw = readJson(this.customFile);
    } catch {
      return [];
    }
    if (!Array.isArray(raw)) return [];
    const records: CustomModelRecord[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<CustomModelRecord>;
      if (typeof rec.id === 'string' && typeof rec.path === 'string' && typeof rec.name === 'string' && typeof rec.filename === 'string') {
        records.push({
          id: rec.id,
          name: rec.name,
          filename: rec.filename,
          path: rec.path,
          size: typeof rec.size === 'number' ? rec.size : 0,
        });
      }
    }
    return records;
  }

  private saveCustomModels(records: CustomModelRecord[]): void {
    fs.mkdirSync(path.dirname(this.customFile), { recursive: true, mode: 0o700 });
    writeJson(this.customFile, records);
  }

  private specFor(modelId: string): DownloadableSpec | null {
    if (modelId === SILERO_VAD.id) return SILERO_VAD;
    return SPEECH_CATALOG.find(item => item.id === modelId) ?? null;
  }

  private modelDestPath(filename: string): string {
    return path.join(this.modelsDir, filename);
  }

  private inspectInstalled(destPath: string, expectedSize: number): { installed: boolean; reusedFrom: string | null } {
    try {
      const stat = fs.statSync(destPath);
      if (stat.isFile() && stat.size === expectedSize) {
        return { installed: true, reusedFrom: fs.lstatSync(destPath).isSymbolicLink() ? fs.realpathSync(destPath) : null };
      }
    } catch { /* Not there, or a link to nothing. */ }
    return { installed: false, reusedFrom: null };
  }

  resolveModelPath(modelId: string): string | null {
    const spec = this.specFor(modelId);
    if (spec) {
      const dest = this.modelDestPath(spec.filename);
      return this.inspectInstalled(dest, spec.size).installed ? dest : null;
    }
    const custom = this.loadCustomModels().find(item => item.id === modelId);
    if (custom && isGgufFile(custom.path)) return custom.path;
    return null;
  }

  sileroVadStatus(): { installed: boolean; downloading: boolean; size: number } {
    return {
      installed: this.resolveModelPath(SILERO_VAD.id) !== null,
      downloading: this.downloads.has(SILERO_VAD.id),
      size: SILERO_VAD.size,
    };
  }

  firstInstalledModelId(preferredId?: string): string | null {
    if (preferredId && this.resolveModelPath(preferredId)) return preferredId;
    return this.listModels().find(model => model.installed)?.id ?? null;
  }

  activeDownloads(): SpeechDownloadProgress[] {
    return [...this.downloads.values()].map(entry => ({ ...entry.progress }));
  }

  listModels(): SpeechModelState[] {
    const out: SpeechModelState[] = SPEECH_CATALOG.map(spec => {
      const dest = this.modelDestPath(spec.filename);
      const { installed, reusedFrom } = this.inspectInstalled(dest, spec.size);
      const active = this.downloads.get(spec.id);
      return {
        ...spec,
        installed,
        path: installed ? dest : null,
        reusedFrom,
        downloading: Boolean(active),
        downloadedBytes: active ? active.progress.downloadedBytes : (installed ? spec.size : 0),
        totalBytes: active ? active.progress.totalBytes : spec.size,
      };
    });

    for (const custom of this.loadCustomModels()) {
      let size = custom.size;
      let installed = false;
      try {
        const stat = fs.statSync(custom.path);
        if (stat.isFile() && isGgufFile(custom.path)) {
          installed = true;
          size = stat.size;
        }
      } catch {
        installed = false;
      }
      out.push({
        id: custom.id,
        revision: 'local',
        name: custom.name,
        description: `Linked local GGUF (${custom.path})`,
        filename: custom.filename,
        size,
        sha256: '',
        languages: ['multi'],
        languageSummary: 'Custom local GGUF',
        supportsStreaming: false,
        custom: true,
        installed,
        path: installed ? custom.path : null,
        reusedFrom: custom.path,
        downloading: false,
        downloadedBytes: installed ? size : 0,
        totalBytes: size,
      });
    }
    return out;
  }

  /** Scans Handy, T3 Code, and Hugging Face caches for SHA-256-matching catalog/VAD models and symlinks them. */
  async scanExistingModels(onlyIds?: Set<string>, signal?: AbortSignal): Promise<string[]> {
    const targets: DownloadableSpec[] = [
      ...SPEECH_CATALOG,
      SILERO_VAD,
    ].filter(spec => {
      if (onlyIds && !onlyIds.has(spec.id)) return false;
      return !this.inspectInstalled(this.modelDestPath(spec.filename), spec.size).installed;
    });
    if (targets.length === 0) return [];

    const sizeSet = new Set(targets.map(item => item.size));
    const candidates: string[] = [];
    for (const root of externalSearchRoots()) {
      walkMatchingSizeFiles(root, sizeSet, 0, candidates);
    }
    if (candidates.length === 0) return [];

    const bySize = new Map<number, DownloadableSpec[]>();
    for (const spec of targets) {
      const list = bySize.get(spec.size) ?? [];
      list.push(spec);
      bySize.set(spec.size, list);
    }

    const linked: string[] = [];
    const matchedIds = new Set<string>();
    const seenReal = new Set<string>();

    for (const candidate of candidates) {
      if (signal?.aborted) break;
      let real: string;
      let size: number;
      try {
        real = fs.realpathSync(candidate);
        if (seenReal.has(real)) continue;
        seenReal.add(real);
        size = fs.statSync(real).size;
      } catch {
        continue;
      }
      const specs = (bySize.get(size) ?? []).filter(item => !matchedIds.has(item.id));
      if (specs.length === 0) continue;
      let digest: string;
      try {
        digest = await sha256File(real, signal);
      } catch {
        if (signal?.aborted) break;
        continue;
      }
      if (signal?.aborted) break;
      const hit = specs.find(item => item.sha256 === digest);
      if (!hit) continue;
      this.symlinkIntoStore(hit.filename, real);
      matchedIds.add(hit.id);
      linked.push(hit.id);
    }
    return linked;
  }

  private symlinkIntoStore(filename: string, sourceRealPath: string): void {
    this.ensureModelsDir();
    const dest = this.modelDestPath(filename);
    fs.rmSync(dest, { force: true });
    fs.symlinkSync(sourceRealPath, dest);
  }

  /** Downloads a curated catalog model or Silero VAD (reusing local caches when found) with SHA-256 verification. */
  async downloadModel(modelId: string): Promise<string> {
    const spec = this.specFor(modelId);
    if (!spec) throw new PolyError('not-found', `Unknown speech model: ${modelId}`);

    const existing = this.resolveModelPath(modelId);
    if (existing) return existing;

    const inFlight = this.downloads.get(modelId);
    if (inFlight) return inFlight.promise;

    const controller = new AbortController();
    const progress: SpeechDownloadProgress = {
      modelId,
      downloadedBytes: 0,
      totalBytes: spec.size,
      state: 'downloading',
    };

    const { signal } = controller;
    const run = async (): Promise<string> => {
      try {
        // Fast path: existing local caches (Handy / T3 Code / Hugging Face) before the network; one that cannot be read is no reason to stop.
        const linked = await this.scanExistingModels(new Set([modelId]), signal).catch(() => []);
        signal.throwIfAborted();
        const dest = (linked.length ? this.resolveModelPath(modelId) : null) ?? await this.performDownload(spec, signal, progress);
        progress.downloadedBytes = spec.size;
        progress.totalBytes = spec.size;
        progress.state = 'installed';
        return dest;
      } catch (error) {
        progress.state = signal.aborted ? 'cancelled' : 'error';
        if (signal.aborted) throw new PolyError('cancelled', 'Model download cancelled.');
        progress.error = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        this.onProgress({ ...progress });
      }
    };

    const promise = run().finally(() => {
      if (this.downloads.get(modelId)?.controller === controller) {
        this.downloads.delete(modelId);
      }
    });

    this.downloads.set(modelId, { controller, promise, progress });
    this.onProgress({ ...progress });
    return promise;
  }

  private async performDownload(
    spec: DownloadableSpec,
    signal: AbortSignal,
    progress: SpeechDownloadProgress,
  ): Promise<string> {
    this.ensureModelsDir();
    const dest = this.modelDestPath(spec.filename);
    const part = `${dest}.${process.pid}.${randomUUID()}.part`;
    const url = `https://huggingface.co/${spec.id}/resolve/${spec.revision}/${spec.filename}`;

    try {
      const response = await fetch(url, { signal, headers: { 'User-Agent': 'Poly/1.0' } });
      if (!response.ok || !response.body) throw new Error(`Download failed with HTTP ${response.status}.`);

      const rawContentLen = response.headers.get('content-length');
      if (rawContentLen !== null && rawContentLen.trim() !== '') {
        const contentLen = Number(rawContentLen);
        if (Number.isFinite(contentLen) && contentLen > spec.size) {
          try { await response.body.cancel(); } catch { /* ignore */ }
          throw new Error(`Download size (${contentLen} bytes) exceeds expected model size (${spec.size} bytes).`);
        }
        if (Number.isFinite(contentLen) && contentLen > 0) {
          progress.totalBytes = contentLen;
        }
      }

      const hash = createHash('sha256');
      const writer = fs.createWriteStream(part, { mode: 0o600 });
      let lastEmit = 0;

      const report = () => this.onProgress({ ...progress });
      const counted = async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          progress.downloadedBytes += chunk.length;
          if (progress.downloadedBytes > spec.size) throw new Error(`Downloaded data exceeds expected model size (${spec.size} bytes).`);
          hash.update(chunk);
          const now = Date.now();
          if (now - lastEmit >= PROGRESS_EMIT_INTERVAL_MS) {
            lastEmit = now;
            report();
          }
          yield chunk;
        }
      };
      await pipeline(Readable.fromWeb(response.body as unknown as WebReadableStream), counted, writer, { signal });

      progress.state = 'verifying';
      this.onProgress({ ...progress });

      const digest = hash.digest('hex');
      if (digest !== spec.sha256) {
        throw new Error(`Downloaded file checksum mismatch for ${spec.filename}.`);
      }

      signal.throwIfAborted();
      // Over an earlier file or link.
      fs.renameSync(part, dest);
      return dest;
    } finally {
      fs.rmSync(part, { force: true });
    }
  }

  cancelDownload(modelId: string): boolean {
    const active = this.downloads.get(modelId);
    if (!active) return false;
    active.controller.abort();
    return true;
  }

  cancelAllDownloads(): void {
    for (const active of this.downloads.values()) {
      active.controller.abort();
    }
    this.downloads.clear();
  }

  /** Links an external `.gguf` file or folder of `.gguf` files into Poly without copying. */
  async linkExternalModel(targetPath: string, modelId?: string): Promise<SpeechModelState[]> {
    const resolvedInput = path.resolve(expandHome(targetPath));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedInput);
    } catch {
      throw new PolyError('not-found', `Path not found: ${resolvedInput}`);
    }

    const files: string[] = [];
    if (stat.isFile()) {
      files.push(resolvedInput);
    } else if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(resolvedInput, { withFileTypes: true })) {
        const full = path.join(resolvedInput, entry.name);
        if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase().endsWith('.gguf')) {
          files.push(full);
        } else if (entry.isDirectory()) {
          try {
            for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
              if ((sub.isFile() || sub.isSymbolicLink()) && sub.name.toLowerCase().endsWith('.gguf')) {
                files.push(path.join(full, sub.name));
              }
            }
          } catch {
            // Skip unreadable subdirectory.
          }
        }
      }
    } else {
      throw new PolyError('invalid', 'Choose a .gguf model file or a folder containing .gguf models.');
    }

    const ggufFiles = files.filter(isGgufFile);
    if (ggufFiles.length === 0) {
      throw new PolyError('invalid', 'No valid GGUF model files were found at that path.');
    }

    const custom = this.loadCustomModels();
    let customChanged = false;
    const touchedIds = new Set<string>();

    for (const file of ggufFiles) {
      const real = fs.realpathSync(file);
      const fileSize = fs.statSync(real).size;

      // Check catalog + Silero VAD match by exact size + SHA-256.
      const sizeMatches = [...SPEECH_CATALOG, SILERO_VAD].filter(spec => spec.size === fileSize);
      let matchedCatalog: DownloadableSpec | null = null;
      if (sizeMatches.length > 0) {
        const digest = await sha256File(real);
        matchedCatalog = sizeMatches.find(spec => spec.sha256 === digest) ?? null;
      }

      if (matchedCatalog && (!modelId || modelId === matchedCatalog.id)) {
        this.symlinkIntoStore(matchedCatalog.filename, real);
        touchedIds.add(matchedCatalog.id);
        continue;
      }

      if (modelId) {
        const requested = this.specFor(modelId);
        if (requested) {
          throw new PolyError('invalid', `Selected file does not match the verified SHA-256 checksum for ${requested.filename}.`);
        }
      }

      const id = slugifyCustomId(real);
      const filename = path.basename(real);
      const name = filename.replace(/\.gguf$/i, '');
      const existingIdx = custom.findIndex(item => item.id === id || item.path === real);
      const record: CustomModelRecord = { id, name, filename, path: real, size: fileSize };
      if (existingIdx >= 0) {
        custom[existingIdx] = record;
      } else {
        custom.push(record);
      }
      customChanged = true;
      touchedIds.add(id);
    }

    if (customChanged) this.saveCustomModels(custom);
    const all = this.listModels();
    return all.filter(item => touchedIds.has(item.id));
  }

  /** Deletes an owned model file or unlinks a symlink (never deletes external symlink targets). */
  deleteModel(modelId: string): boolean {
    this.cancelDownload(modelId);
    const spec = this.specFor(modelId);
    if (spec) {
      const dest = this.modelDestPath(spec.filename);
      try {
        fs.unlinkSync(dest);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    }

    const custom = this.loadCustomModels();
    const next = custom.filter(item => item.id !== modelId);
    if (next.length === custom.length) return false;
    this.saveCustomModels(next);
    return true;
  }
}
