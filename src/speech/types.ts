// Speech-to-text, local GGUF model catalog, cloud STT, and opt-in AI dictation cleanup types.

export type SpeechEngineKind = 'local' | 'apple' | 'cloud' | 'command';
export type SpeechFallbackKind = 'apple' | 'local' | 'none';
export type SpeechCloudProvider = 'openai' | 'groq' | 'deepgram' | 'aqua' | 'gemini' | 'openrouter' | 'custom';
export type SpeechHardware = 'auto' | 'gpu' | 'cpu';
export type SpeechUnloadMinutes = 0 | 1 | 5 | 15;
export type SpeechCleanupProvider = 'claude' | 'codex' | 'cloud' | 'command' | `provider:${string}`;
export type SpeechCleanupFallback = 'takeover' | 'none' | SpeechCleanupProvider[];
export type SpeechCleanupCloudProvider = 'openai' | 'groq' | 'gemini' | 'anthropic' | 'openrouter' | 'custom';
export type SpeechKeyProvider = SpeechCloudProvider | SpeechCleanupCloudProvider | 'custom-cleanup';

export interface SpeechCleanupTarget {
  id: SpeechCleanupProvider;
  label: string;
  source: 'cli' | 'providers' | 'cloud' | 'command';
  protocol?: 'anthropic' | 'openai' | 'openai-responses' | 'gemini';
  defaultModel: string;
  models: string[];
  available: boolean;
  installed?: boolean;
  hasKey?: boolean;
}

export interface DictionaryEntry {
  term: string;
  aliases?: string[];
}

export interface SpeechCleanupSettings {
  enabled: boolean;
  provider: SpeechCleanupProvider;
  model: string;
  models?: Record<string, string>;
  fallback?: SpeechCleanupFallback;
  cloudProvider: SpeechCleanupCloudProvider;
  cloudBaseUrl: string;
  customCommand: string;
  correctionCue: string;
  instructions: string;
  timeoutSec: number;
}

export interface SpeechSettings {
  engine: SpeechEngineKind;
  fallback: SpeechFallbackKind;
  language: string;
  localModelId: string;
  vad: boolean;
  streaming: boolean;
  hardware: SpeechHardware;
  unloadMinutes: SpeechUnloadMinutes;
  cloudProvider: SpeechCloudProvider;
  cloudModel: string;
  cloudBaseUrl: string;
  customCommand: string;
  customTimeoutSec: number;
  removeFillers: boolean;
  includeProjectContext: boolean;
  dictionary: DictionaryEntry[];
  cleanup: SpeechCleanupSettings;
}

export type SpeechSettingsPatch = Partial<Omit<SpeechSettings, 'cleanup'>> & {
  cleanup?: Partial<SpeechCleanupSettings>;
};

export const DEFAULT_LOCAL_MODEL_ID = 'handy-computer/parakeet-unified-en-0.6b-gguf';

export const DEFAULT_SPEECH_SETTINGS: SpeechSettings = {
  engine: 'local',
  fallback: 'apple',
  language: '',
  localModelId: DEFAULT_LOCAL_MODEL_ID,
  vad: true,
  streaming: true,
  hardware: 'auto',
  unloadMinutes: 5,
  cloudProvider: 'openai',
  cloudModel: '',
  cloudBaseUrl: '',
  customCommand: '',
  customTimeoutSec: 30,
  removeFillers: true,
  includeProjectContext: true,
  dictionary: [],
  cleanup: {
    enabled: false,
    provider: 'claude',
    model: '',
    models: {},
    fallback: 'takeover',
    cloudProvider: 'groq',
    cloudBaseUrl: '',
    customCommand: '',
    correctionCue: '',
    instructions: '',
    timeoutSec: 15,
  },
};

export interface SpeechContext {
  projectName?: string;
  files?: string[];
  draftBefore?: string;
  draftSelection?: string;
  draftAfter?: string;
}

export interface SpeechTranscribeRequest {
  wavPath?: string;
  pcm16Base64?: string;
  sampleRate?: number;
  appleAvailable?: boolean;
  skipCleanup?: boolean;
  requestId?: string;
  context?: SpeechContext;
}

export interface SpeechTranscribeResponse {
  rawText: string;
  filteredText: string;
  text: string;
  engine: string;
  usedFallback?: boolean;
  cleaned: boolean;
  cleanupError?: string;
  warning?: string;
  delegateToApple?: boolean;
  contextTerms?: string[];
  timings: {
    transcribeMs: number;
    cleanupMs?: number;
    totalMs: number;
  };
}

export interface SpeechCleanupRequest {
  text: string;
  requestId?: string;
  skipCleanup?: boolean;
  skipFillers?: boolean;
  context?: SpeechContext;
}

export interface SpeechCleanupResponse {
  rawText: string;
  filteredText: string;
  text: string;
  cleaned: boolean;
  cleanupError?: string;
  warning?: string;
  timings: {
    cleanupMs?: number;
    totalMs: number;
  };
}

export interface SpeechStreamStartRequest {
  modelId?: string;
  context?: SpeechContext;
}

export interface SpeechStreamStartResponse {
  sessionId: string;
  modelId: string;
  streaming: boolean;
  backend: string;
}

export interface SpeechStreamChunkRequest {
  sessionId: string;
  pcm16Base64: string;
  sampleRate?: number;
}

export interface SpeechStreamUpdate {
  sessionId: string;
  committed: string;
  tentative: string;
  full: string;
  revision: number;
}

export interface SpeechStreamFinishRequest {
  sessionId: string;
  requestId?: string;
  appleAvailable?: boolean;
  skipCleanup?: boolean;
  context?: SpeechContext;
}

export interface SpeechModelSpec {
  id: string;
  revision: string;
  name: string;
  description: string;
  filename: string;
  size: number;
  sha256: string;
  languages: string[];
  languageSummary: string;
  recommended?: boolean;
  supportsStreaming: boolean;
  custom?: boolean;
}

export interface SpeechDownloadProgress {
  modelId: string;
  downloadedBytes: number;
  totalBytes: number;
  state: 'downloading' | 'verifying' | 'installed' | 'cancelled' | 'error';
  error?: string;
}

export interface SpeechModelState extends SpeechModelSpec {
  installed: boolean;
  path: string | null;
  reusedFrom: string | null;
  downloading: boolean;
  downloadedBytes: number;
  totalBytes: number;
}

export interface SpeechHardwareBackend {
  name: string;
  description: string;
  kind: string;
  deviceType: string;
}

export interface SpeechStatus {
  settings: SpeechSettings;
  models: SpeechModelState[];
  sileroVad: {
    installed: boolean;
    downloading: boolean;
    size: number;
  };
  keys: Record<SpeechKeyProvider, boolean>;
  cleanupTargets: SpeechCleanupTarget[];
  activeDownloads: SpeechDownloadProgress[];
  hardwareBackends: SpeechHardwareBackend[];
  defaultCleanupInstructions: string;
}

export interface SpeechEvent {
  type: 'speech';
  kind: 'download' | 'status';
  modelId?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  state?: SpeechDownloadProgress['state'];
  error?: string;
}

export interface SpeechEngine {
  status(): Promise<SpeechStatus>;
  settings(): SpeechSettings;
  updateSettings(patch: SpeechSettingsPatch): SpeechSettings;
  setKey(provider: SpeechKeyProvider, key: string | null): Record<SpeechKeyProvider, boolean>;
  downloadModel(modelId: string): Promise<SpeechModelState>;
  downloadHuggingFaceModel(repoOrUrl: string): Promise<SpeechModelState>;
  cancelDownload(modelId: string): { cancelled: boolean };
  deleteModel(modelId: string): { deleted: boolean };
  linkExternalModel(targetPath: string, modelId?: string): Promise<SpeechModelState[]>;
  transcribe(req: SpeechTranscribeRequest): Promise<SpeechTranscribeResponse>;
  cleanupText(req: SpeechCleanupRequest): Promise<SpeechCleanupResponse>;
  cancelCleanup(requestId?: string): { cancelled: number };
  streamStart(req?: SpeechStreamStartRequest): Promise<SpeechStreamStartResponse>;
  streamChunk(req: SpeechStreamChunkRequest): Promise<SpeechStreamUpdate>;
  streamFinish(req: SpeechStreamFinishRequest): Promise<SpeechTranscribeResponse>;
  streamCancel(sessionId?: string): Promise<{ cancelled: boolean }>;
  close(): Promise<void>;
}
