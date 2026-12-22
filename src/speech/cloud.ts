// Opt-in BYOK cloud speech-to-text, cloud cleanup LLM calls, and mode-0600 speech API key store.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PolyError } from '../contract.ts';
import type {
  SpeechCleanupCloudProvider,
  SpeechCloudProvider,
  SpeechKeyProvider,
} from './types.ts';

export const SPEECH_KEY_PROVIDERS: readonly SpeechKeyProvider[] = [
  'openai',
  'groq',
  'deepgram',
  'aqua',
  'gemini',
  'anthropic',
  'openrouter',
  'custom',
  'custom-cleanup',
];

const LOCALHOST_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const DEFAULT_STT_MODELS: Record<SpeechCloudProvider, string> = {
  openai: 'gpt-4o-mini-transcribe',
  groq: 'whisper-large-v3-turbo',
  deepgram: 'nova-3',
  aqua: 'avalon-v1-en',
  gemini: 'gemini-2.5-flash',
  openrouter: '',
  custom: 'whisper-1',
};

const DEFAULT_CLEANUP_MODELS: Record<SpeechCleanupCloudProvider, string> = {
  groq: 'llama-3.1-8b-instant',
  openai: 'gpt-4.1-nano',
  gemini: 'gemini-2.5-flash-lite',
  anthropic: 'claude-haiku-4-5-20251001',
  openrouter: 'google/gemini-2.5-flash-lite',
  custom: '',
};

const STT_TIMEOUT_MS = 60_000;

/** Validates a user-configured endpoint URL: HTTPS required, except localhost/127.0.0.1 for local servers. */
export function validateEndpointUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed) throw new PolyError('invalid', 'Enter a base URL for the custom endpoint.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PolyError('invalid', 'Enter a valid http:// or https:// endpoint URL.');
  }
  if (parsed.username || parsed.password) {
    throw new PolyError('invalid', 'Do not embed credentials in the endpoint URL.');
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed;
  }
  throw new PolyError('invalid', 'Custom endpoints must use https:// (or http://localhost / http://127.0.0.1 for local servers).');
}

function joinEndpoint(baseUrl: string, suffix: string): string {
  const parsed = validateEndpointUrl(baseUrl);
  const clean = parsed.toString().replace(/\/+$/, '');
  if (clean.endsWith(suffix)) return clean;
  return `${clean}${suffix}`;
}

function readNoFollowUtf8(filePath: string): string | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new PolyError('invalid', `Refusing symlink at ${filePath}.`);
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new PolyError('invalid', `${filePath} is not a regular file.`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function writeAtomic0600(filePath: string, payload: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(temp, flags, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, filePath);
}

export class SpeechKeyStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'speech-keys.json');
  }

  private readAll(): Partial<Record<SpeechKeyProvider, string>> {
    const raw = readNoFollowUtf8(this.filePath);
    if (!raw) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new PolyError('invalid', `Could not parse ${this.filePath}.`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Partial<Record<SpeechKeyProvider, string>> = {};
    for (const provider of SPEECH_KEY_PROVIDERS) {
      const value = (parsed as Record<string, unknown>)[provider];
      if (typeof value === 'string' && value.trim()) out[provider] = value.trim();
    }
    return out;
  }

  get(provider: SpeechKeyProvider): string | null {
    return this.readAll()[provider] ?? null;
  }

  presence(): Record<SpeechKeyProvider, boolean> {
    const all = this.readAll();
    const out = {} as Record<SpeechKeyProvider, boolean>;
    for (const provider of SPEECH_KEY_PROVIDERS) {
      out[provider] = Boolean(all[provider]);
    }
    return out;
  }

  set(provider: SpeechKeyProvider, key: string | null): Record<SpeechKeyProvider, boolean> {
    if (!SPEECH_KEY_PROVIDERS.includes(provider)) {
      throw new PolyError('invalid', `Unknown speech key provider: ${provider}`);
    }
    const all = this.readAll();
    const cleaned = typeof key === 'string' ? key.trim() : '';
    if (cleaned) {
      all[provider] = cleaned;
    } else {
      delete all[provider];
    }
    writeAtomic0600(this.filePath, `${JSON.stringify(all, null, 2)}\n`);
    return this.presence();
  }
}

function scrubApiKey(text: string, apiKey?: string | null): string {
  const secret = apiKey?.trim();
  if (!secret) return text;
  return text.replaceAll(secret, '[redacted]');
}

async function readErrorBody(response: Response, apiKey?: string | null): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return `HTTP ${response.status}`;
    let message = text;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof parsed.error === 'string') message = parsed.error;
      else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
        message = parsed.error.message;
      } else if (typeof parsed.message === 'string') {
        message = parsed.message;
      }
    } catch {
      // Plain text error body.
    }
    return scrubApiKey(message, apiKey).slice(0, 240);
  } catch {
    return `HTTP ${response.status}`;
  }
}

function combinedSignal(signal?: AbortSignal, timeoutMs = STT_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function buildVocabularyPrompt(terms: string[], removeFillers: boolean): string {
  const parts: string[] = [];
  if (removeFillers) {
    parts.push('Transcribe cleanly with proper punctuation and without filler words (um, uh, hmm).');
  } else {
    parts.push('Transcribe accurately with proper punctuation.');
  }
  if (terms.length > 0) {
    parts.push(`Important vocabulary: ${terms.slice(0, 40).join(', ')}.`);
  }
  return parts.join(' ');
}

export interface CloudSttInput {
  provider: SpeechCloudProvider;
  model: string;
  baseUrl: string;
  apiKey: string | null;
  wav: Buffer;
  language: string;
  vocabulary: string[];
  removeFillers: boolean;
  signal?: AbortSignal;
}

async function transcribeOpenAiMultipart(
  endpoint: string,
  model: string,
  apiKey: string | null,
  input: CloudSttInput,
): Promise<string> {
  const form = new FormData();
  const wavCopy = new Uint8Array(input.wav.byteLength);
  wavCopy.set(input.wav);
  form.append('file', new Blob([wavCopy], { type: 'audio/wav' }), 'dictation.wav');
  if (model) form.append('model', model);
  if (input.language.trim()) form.append('language', input.language.trim().split(/[-_]/)[0]);
  const prompt = buildVocabularyPrompt(input.vocabulary, input.removeFillers);
  if (prompt) form.append('prompt', prompt);

  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: form,
    redirect: 'error',
    signal: combinedSignal(input.signal),
  });
  if (!response.ok) {
    throw new Error(`${input.provider} transcription failed (${response.status}): ${await readErrorBody(response, apiKey)}`);
  }
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = (await response.json()) as { text?: unknown };
    return typeof data.text === 'string' ? data.text.trim() : '';
  }
  return (await response.text()).trim();
}

export async function transcribeCloud(input: CloudSttInput): Promise<string> {
  const model = input.model.trim() || DEFAULT_STT_MODELS[input.provider];
  const key = input.apiKey?.trim() || null;

  if (input.provider !== 'custom' && !key) {
    throw new PolyError('unavailable', `Add an API key for ${input.provider} in Settings › Voice.`);
  }

  if (input.provider === 'openai') {
    return transcribeOpenAiMultipart('https://api.openai.com/v1/audio/transcriptions', model, key, input);
  }
  if (input.provider === 'groq') {
    return transcribeOpenAiMultipart('https://api.groq.com/openai/v1/audio/transcriptions', model, key, input);
  }
  if (input.provider === 'aqua') {
    return transcribeOpenAiMultipart('https://api.aquavoice.com/v1/audio/transcriptions', model, key, input);
  }
  if (input.provider === 'custom') {
    const endpoint = joinEndpoint(input.baseUrl, '/audio/transcriptions');
    return transcribeOpenAiMultipart(endpoint, model, key, input);
  }

  if (input.provider === 'deepgram') {
    const params = new URLSearchParams({
      model,
      smart_format: 'true',
      punctuate: 'true',
      filler_words: input.removeFillers ? 'false' : 'true',
    });
    if (input.language.trim()) {
      params.set('language', input.language.trim());
    } else {
      params.set('detect_language', 'true');
    }
    for (const term of input.vocabulary.slice(0, 40)) {
      if (term.trim()) params.append('keyterm', term.trim());
    }
    const wavCopy = new Uint8Array(input.wav.byteLength);
    wavCopy.set(input.wav);
    const response = await fetch(`https://api.deepgram.com/v1/listen?${params.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${key}`,
        'Content-Type': 'audio/wav',
      },
      body: wavCopy,
      redirect: 'error',
      signal: combinedSignal(input.signal),
    });
    if (!response.ok) {
      throw new Error(`Deepgram transcription failed (${response.status}): ${await readErrorBody(response, key)}`);
    }
    const data = (await response.json()) as {
      results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
    };
    return (data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '').trim();
  }

  if (input.provider === 'gemini') {
    const prompt = [
      'Transcribe the spoken audio accurately. Output ONLY the transcript text with no commentary or quotes.',
      input.removeFillers ? 'Omit filler words (um, uh, hmm) and false starts.' : '',
      input.language.trim() ? `Spoken language hint: ${input.language.trim()}.` : '',
      input.vocabulary.length ? `Domain vocabulary: ${input.vocabulary.slice(0, 40).join(', ')}.` : '',
    ].filter(Boolean).join(' ');

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key!,
      },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            { inline_data: { mime_type: 'audio/wav', data: input.wav.toString('base64') } },
          ],
        }],
        generationConfig: { temperature: 0 },
      }),
      redirect: 'error',
      signal: combinedSignal(input.signal),
    });
    if (!response.ok) {
      throw new Error(`Gemini transcription failed (${response.status}): ${await readErrorBody(response, key)}`);
    }
    const data = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    return parts.map(part => part.text ?? '').join('').trim();
  }

  if (input.provider === 'openrouter') {
    if (!model) {
      throw new PolyError('invalid', 'Enter an audio-capable OpenRouter model ID in Settings › Voice.');
    }
    const prompt = [
      'Transcribe this audio cleanly and accurately. Output ONLY the transcript text with no commentary.',
      input.removeFillers ? 'Omit filler words (um, uh, hmm).' : '',
      input.language.trim() ? `Language hint: ${input.language.trim()}.` : '',
      input.vocabulary.length ? `Domain vocabulary: ${input.vocabulary.slice(0, 40).join(', ')}.` : '',
    ].filter(Boolean).join(' ');

    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        provider: { zdr: true },
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'input_audio', input_audio: { data: input.wav.toString('base64'), format: 'wav' } },
          ],
        }],
      }),
      redirect: 'error',
      signal: combinedSignal(input.signal),
    });
    if (!response.ok) {
      throw new Error(`OpenRouter transcription failed (${response.status}): ${await readErrorBody(response, key)}`);
    }
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return (data.choices?.[0]?.message?.content ?? '').trim();
  }

  throw new PolyError('invalid', `Unsupported cloud STT provider: ${String(input.provider)}`);
}

export interface CloudCleanupInput {
  provider: SpeechCleanupCloudProvider;
  model: string;
  baseUrl: string;
  apiKey: string | null;
  systemPrompt: string;
  userPrompt: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

export async function cleanupCloudLlm(input: CloudCleanupInput): Promise<string> {
  const model = input.model.trim() || DEFAULT_CLEANUP_MODELS[input.provider];
  const key = input.apiKey?.trim() || null;

  if (input.provider !== 'custom' && !key) {
    throw new PolyError('unavailable', `Add an API key for ${input.provider} in Settings › Voice.`);
  }
  if (input.provider === 'custom' && !model) {
    throw new PolyError('invalid', 'Enter a model name for your custom cleanup endpoint.');
  }

  const signal = combinedSignal(input.signal, input.timeoutMs);

  if (input.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key!,
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: input.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: input.userPrompt }] }],
        generationConfig: { temperature: 0 },
      }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      throw new Error(`Gemini cleanup failed (${response.status}): ${await readErrorBody(response, key)}`);
    }
    const data = (await response.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return (data.candidates?.[0]?.content?.parts ?? []).map(part => part.text ?? '').join('').trim();
  }

  if (input.provider === 'anthropic') {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key!,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        temperature: 0,
        system: input.systemPrompt,
        messages: [{ role: 'user', content: input.userPrompt }],
      }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      throw new Error(`Anthropic cleanup failed (${response.status}): ${await readErrorBody(response, key)}`);
    }
    const data = (await response.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    return (data.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('').trim();
  }

  // OpenAI-compatible chat completions: groq, openai, openrouter, custom.
  const endpoint = input.provider === 'groq'
    ? 'https://api.groq.com/openai/v1/chat/completions'
    : input.provider === 'openai'
      ? 'https://api.openai.com/v1/chat/completions'
      : input.provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1/chat/completions'
        : joinEndpoint(input.baseUrl, '/chat/completions');

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;

  const payload: Record<string, unknown> = {
    model,
    temperature: 0,
    messages: [
      { role: 'system', content: input.systemPrompt },
      { role: 'user', content: input.userPrompt },
    ],
  };
  if (input.provider === 'openrouter') {
    payload.provider = { zdr: true };
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    throw new Error(`${input.provider} cleanup failed (${response.status}): ${await readErrorBody(response, key)}`);
  }
  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return (data.choices?.[0]?.message?.content ?? '').trim();
}
