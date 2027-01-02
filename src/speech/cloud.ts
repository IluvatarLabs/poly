// Opt-in BYOK cloud speech-to-text, cloud cleanup LLM calls, and mode-0600 speech API key store.
import fs from 'node:fs';
import path from 'node:path';
import { PolyError } from '../contract.ts';
import { writeFileAtomic } from '../log.ts';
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

export const DEFAULT_CLEANUP_MODELS: Record<SpeechCleanupCloudProvider, string> = {
  groq: 'llama-3.1-8b-instant',
  openai: 'gpt-4.1-nano',
  gemini: 'gemini-2.5-flash-lite',
  anthropic: 'claude-haiku-5-5',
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
  writeFileAtomic(filePath, payload, { mode: 0o600 });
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

interface Ask { what: string; url: string; key: string | null; headers?: Record<string, string>; signal: AbortSignal }

/** A POST to a provider; its refusal is thrown as `what`, the status and its own words, the key never among them. */
async function ask({ what, url, key, headers, signal }: Ask, body: BodyInit): Promise<Response> {
  const response = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal });
  if (!response.ok) throw new Error(`${what} failed (${response.status}): ${await readErrorBody(response, key)}`);
  return response;
}

async function askJson<T>(to: Ask, body: unknown): Promise<T> {
  return (await ask({ ...to, headers: { 'Content-Type': 'application/json', ...to.headers } }, JSON.stringify(body))).json() as Promise<T>;
}

/** An answer that ran out of room is no answer: its missing end would go unseen. */
const cutOff = (what: string) => new PolyError('unavailable', `${what} was cut off before its end.`);

/** Gemini's `generateContent`: the text of its first candidate. */
async function askGemini(to: Omit<Ask, 'url'>, model: string, body: unknown): Promise<string> {
  const data = await askJson<{ candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }> }>({
    ...to,
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: { 'x-goog-api-key': to.key! },
  }, body);
  if (data.candidates?.[0]?.finishReason === 'MAX_TOKENS') throw cutOff(to.what);
  return (data.candidates?.[0]?.content?.parts ?? []).map(part => part.text ?? '').join('').trim();
}

/** An OpenAI-compatible chat completion: the text of its first choice. */
async function askChat(to: Ask, body: unknown): Promise<string> {
  const data = await askJson<{ choices?: Array<{ finish_reason?: string; message?: { content?: string } }> }>({
    ...to, headers: to.key ? { Authorization: `Bearer ${to.key}` } : {},
  }, body);
  if (data.choices?.[0]?.finish_reason === 'length') throw cutOff(to.what);
  return (data.choices?.[0]?.message?.content ?? '').trim();
}

/** An OpenAI Responses API completion: its `output_text` or concatenated message text blocks. */
async function askResponses(to: Ask, body: unknown): Promise<string> {
  const data = await askJson<{
    status?: string;
    incomplete_details?: { reason?: string };
    output_text?: string;
    output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
  }>({
    ...to, headers: to.key ? { Authorization: `Bearer ${to.key}` } : {},
  }, body);
  if (data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens') throw cutOff(to.what);
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text.trim();
  const parts: string[] = [];
  for (const item of data.output ?? []) {
    for (const block of item.content ?? []) {
      if (typeof block.text === 'string' && block.text) parts.push(block.text);
    }
  }
  return parts.join('').trim();
}

function joinAnthropicMessages(baseUrl: string): string {
  const parsed = validateEndpointUrl(baseUrl);
  const clean = parsed.toString().replace(/\/+$/, '');
  if (clean.endsWith('/v1/messages')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/messages`;
  return `${clean}/v1/messages`;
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
}

async function transcribeOpenAiMultipart(
  endpoint: string,
  model: string,
  apiKey: string | null,
  input: CloudSttInput,
  signal: AbortSignal,
): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(input.wav)], { type: 'audio/wav' }), 'dictation.wav');
  if (model) form.append('model', model);
  if (input.language.trim()) form.append('language', input.language.trim().split(/[-_]/)[0]);
  const prompt = buildVocabularyPrompt(input.vocabulary, input.removeFillers);
  if (prompt) form.append('prompt', prompt);

  const response = await ask({
    what: `${input.provider} transcription`, url: endpoint, key: apiKey,
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal,
  }, form);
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
  const signal = AbortSignal.timeout(STT_TIMEOUT_MS);

  if (input.provider !== 'custom' && !key) {
    throw new PolyError('unavailable', `Add an API key for ${input.provider} in Settings › Voice.`);
  }

  if (input.provider === 'openai') {
    return transcribeOpenAiMultipart('https://api.openai.com/v1/audio/transcriptions', model, key, input, signal);
  }
  if (input.provider === 'groq') {
    return transcribeOpenAiMultipart('https://api.groq.com/openai/v1/audio/transcriptions', model, key, input, signal);
  }
  if (input.provider === 'aqua') {
    return transcribeOpenAiMultipart('https://api.aquavoice.com/v1/audio/transcriptions', model, key, input, signal);
  }
  if (input.provider === 'custom') {
    const endpoint = joinEndpoint(input.baseUrl, '/audio/transcriptions');
    return transcribeOpenAiMultipart(endpoint, model, key, input, signal);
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
    const response = await ask({
      what: 'Deepgram transcription', url: `https://api.deepgram.com/v1/listen?${params.toString()}`, key,
      headers: { Authorization: `Token ${key}`, 'Content-Type': 'audio/wav' }, signal,
    }, new Uint8Array(input.wav));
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

    return askGemini({ what: 'Gemini transcription', key, signal }, model, {
      contents: [{
        parts: [
          { text: prompt },
          { inline_data: { mime_type: 'audio/wav', data: input.wav.toString('base64') } },
        ],
      }],
      generationConfig: { temperature: 0 },
    });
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

    return askChat({ what: 'OpenRouter transcription', url: 'https://openrouter.ai/api/v1/chat/completions', key, signal }, {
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
    });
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

  if (input.provider === 'gemini') {
    const timeout = AbortSignal.timeout(input.timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    try {
      return await askGemini({ what: 'Gemini cleanup', key, signal }, model, {
        system_instruction: { parts: [{ text: input.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: input.userPrompt }] }],
        generationConfig: { temperature: 0 },
      });
    } catch (error) {
      throw new Error(scrubApiKey(error instanceof Error ? error.message : String(error), key));
    }
  }

  const baseUrl = input.provider === 'anthropic'
    ? 'https://api.anthropic.com'
    : input.provider === 'groq'
      ? 'https://api.groq.com/openai/v1'
      : input.provider === 'openai'
        ? 'https://api.openai.com/v1'
        : input.provider === 'openrouter'
          ? 'https://openrouter.ai/api/v1'
          : input.baseUrl;

  return cleanupProviderLlm({
    label: input.provider,
    protocol: input.provider === 'anthropic' ? 'anthropic' : 'openai',
    baseUrl,
    authScheme: input.provider === 'anthropic' ? 'x-api-key' : 'bearer',
    apiKey: key ?? '',
    allowKeyless: input.provider === 'custom',
    model,
    systemPrompt: input.systemPrompt,
    userPrompt: input.userPrompt,
    ...(input.provider === 'openrouter' ? { extraBody: { provider: { zdr: true } } } : {}),
    signal: input.signal,
    timeoutMs: input.timeoutMs,
  });
}

export interface ProviderCleanupInput {
  label: string;
  protocol: 'anthropic' | 'openai' | 'openai-responses' | 'gemini';
  baseUrl: string;
  authScheme: 'bearer' | 'x-api-key';
  apiKey: string;
  allowKeyless?: boolean;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  extraBody?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs: number;
}

/** Direct HTTPS cleanup call against a provider configured in Settings › Providers (Anthropic, OpenAI Chat/Responses, or Gemini). */
export async function cleanupProviderLlm(input: ProviderCleanupInput): Promise<string> {
  const key = input.apiKey.trim();
  const model = input.model.trim();
  if (!key && !input.allowKeyless) throw new PolyError('unavailable', `No API key configured for ${input.label}.`);
  if (!model) throw new PolyError('invalid', `Choose a model for ${input.label} in Settings › Voice.`);

  const timeout = AbortSignal.timeout(input.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;

  try {
    if (input.protocol === 'gemini') {
      return await askGemini({ what: `${input.label} cleanup`, key: key || null, signal }, model, {
        system_instruction: { parts: [{ text: input.systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: input.userPrompt }] }],
        generationConfig: { temperature: 0 },
      });
    }

    if (input.protocol === 'anthropic') {
      const endpoint = joinAnthropicMessages(input.baseUrl);
      const headers: Record<string, string> = {
        'anthropic-version': '2023-06-01',
        ...(key ? (input.authScheme === 'x-api-key' ? { 'x-api-key': key } : { Authorization: `Bearer ${key}` }) : {}),
      };
      const isDirectAnthropic = /^https:\/\/api\.anthropic\.com\b/i.test(endpoint);
      const cleanModel = model.replace(/\[1m\]$/i, '');
      const data = await askJson<{ stop_reason?: string; content?: Array<{ type?: string; text?: string }> }>({
        what: `${input.label} cleanup`, url: endpoint, key: key || null, headers, signal,
      }, {
        model: cleanModel,
        max_tokens: isDirectAnthropic ? 16_000 : 4096,
        ...(isDirectAnthropic && cleanModel === DEFAULT_CLEANUP_MODELS.anthropic ? { output_config: { effort: 'low' } } : {}),
        system: input.systemPrompt,
        messages: [{ role: 'user', content: input.userPrompt }],
        ...(input.extraBody ?? {}),
      });
      if (data.stop_reason === 'max_tokens') throw cutOff(`${input.label} cleanup`);
      return (data.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('').trim();
    }

    if (input.protocol === 'openai-responses') {
      const endpoint = joinEndpoint(input.baseUrl, '/responses');
      return await askResponses({ what: `${input.label} cleanup`, url: endpoint, key: key || null, signal }, {
        model,
        instructions: input.systemPrompt,
        input: input.userPrompt,
        ...(input.extraBody ?? {}),
      });
    }

    const endpoint = joinEndpoint(input.baseUrl, '/chat/completions');
    return await askChat({ what: `${input.label} cleanup`, url: endpoint, key: key || null, signal }, {
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: input.systemPrompt },
        { role: 'user', content: input.userPrompt },
      ],
      ...(input.extraBody ?? {}),
    });
  } catch (error) {
    if (error instanceof PolyError) throw error;
    throw new Error(scrubApiKey(error instanceof Error ? error.message : String(error), key || null));
  }
}
