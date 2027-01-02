// Deterministic filler/stutter cleanup, dictionary alias normalization, and opt-in AI dictation cleanup.
import { createHash } from 'node:crypto';
import { execFile, type ExecFileException } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { resolveBinary, withBinaryPath } from '../binaries.ts';
import { PolyError } from '../contract.ts';
import { readCodexConfigTables, readTriableKeyGroups } from '../final-machines/keys.ts';
import { claudeKeyHeld, claudeProvider } from '../final-machines/permissions.ts';
import { catalogueMakers, codexModel, isGatewayGroup, keyGroup, makerListFile, matchAddress, type Maker } from '../final-machines/provider-catalogue.ts';
import { endChild } from '../platform/index.ts';
import { knownEfforts, knownModels } from '../providers.ts';
import { cleanupCloudLlm, cleanupProviderLlm, DEFAULT_CLEANUP_MODELS, validateEndpointUrl, type SpeechKeyStore } from './cloud.ts';
import type {
  DictionaryEntry,
  SpeechCleanupCloudProvider,
  SpeechCleanupProvider,
  SpeechCleanupSettings,
  SpeechCleanupTarget,
  SpeechContext,
  SpeechKeyProvider,
  SpeechSettings,
} from './types.ts';

const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_FALLBACK_ATTEMPTS = 3;
const execFileAsync = promisify(execFile);

const UNIVERSAL_FILLERS = [
  'uh', 'uhm', 'umm', 'uhh', 'uhhh', 'ehh', 'ehm', 'ahm', 'hmm', 'hm', 'mmm', 'хм', 'ммм',
] as const;

const LANGUAGE_FILLERS: Readonly<Record<string, readonly string[]>> = {
  en: ['um', 'ah', 'eh'],
  de: ['äh', 'ähm'],
  fr: ['euh'],
};

// Legitimate consecutive repeated words that must not be collapsed as stutters.
const KEEP_DOUBLED_WORDS = new Set([
  'that', 'had', 'is', 'was', 'can', 'do', 'did', 'will', 'very', 'much',
  'really', 'so', 'too', 'no', 'yes', 'bye', 'ha', 'blah', 'more', 'far',
  'on', 'up', 'out', 'down', 'back', 'over',
]);

export const DEFAULT_CLEANUP_INSTRUCTIONS = [
  'Clean up this raw voice dictation into crisp, ready-to-send text.',
  'Rules:',
  '- Remove filler words, vocal hesitations (um, uh, hmm), stutters, and false starts.',
  '- Resolve spoken self-corrections (e.g. "actually", "wait no", "scratch that", or the specified correction cue) by keeping only the speaker\'s final intended meaning.',
  '- Fix punctuation, capitalization, numbers, and obvious phonetic or homophone transcription errors using <project_context>, <dictionary>, and surrounding <composer_before>/<composer_after> when provided.',
  '- Preserve the speaker\'s exact meaning, directness, tone, and profanity — never censor, soften, summarize, add commentary, or copy text from <composer_before>/<composer_after>.',
].join('\n');

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Deterministic filler & accidental stutter filter. Preserves the configured correction cue
 * and never breaks legitimate doubled words (e.g. "that that", "had had").
 */
export function removeFillers(text: string, language?: string, correctionCue?: string): string {
  if (!text) return '';
  const baseLang = language?.trim().split(/[-_]/, 1)[0]?.toLowerCase() ?? '';
  // When language is auto-detect (''), include English fillers alongside universal fillers.
  const langWords = baseLang ? (LANGUAGE_FILLERS[baseLang] ?? []) : LANGUAGE_FILLERS.en;
  const words = [...UNIVERSAL_FILLERS, ...langWords];

  const cuePattern = correctionCue?.trim()
    ? correctionCue.trim().split(/\s+/).map(escapeRegex).join('\\s+')
    : '';

  const fillerWords = words.map(escapeRegex).join('|');
  const fillerRegex = new RegExp(
    `(?<![\\p{L}\\p{N}_])(${cuePattern || '(?!)'})(?![\\p{L}\\p{N}_])|,\\s*(?:${fillerWords})(?![\\p{L}\\p{N}_])(?:\\s*,|(?=\\s*[.!?]|$))|(?<![\\p{L}\\p{N}_])(?:${fillerWords})(?![\\p{L}\\p{N}_])[,;:]?`,
    'giu',
  );

  let out = text.replace(fillerRegex, (_match, cue: string | undefined) => cue ?? '');

  // Collapse immediate accidental stutter repeats like "I I think", "the the", "we—we", "to, to".
  const cueLower = correctionCue?.trim().toLowerCase() ?? '';
  out = out.replace(
    /(?<![\p{L}\p{N}_])([\p{L}][\p{L}'-]*)(?:[ \t]*[,—–][ \t]*|[ \t]+)\1(?![\p{L}\p{N}_])/giu,
    (match, word: string) => {
      const lower = word.toLowerCase();
      if (KEEP_DOUBLED_WORDS.has(lower) || (cueLower && cueLower.includes(lower))) {
        return match;
      }
      return word;
    },
  );

  // Tidy punctuation/whitespace artifacts left behind after stripping fillers.
  out = out
    .replace(/^\s*[,;:]+\s*/g, '')
    .replace(/([.!?]\s+)[,;:]+\s*/g, '$1')
    .replace(/,\s*,+/g, ',')
    .replace(/[^\S\r\n]+([,.;:!?])/g, '$1')
    .replace(/[^\S\r\n]{2,}/g, ' ')
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, '$1')
    .trim();

  // Restore sentence-initial capitalization if the input started capitalized and a leading filler was stripped.
  if (out && /^\p{Lu}/u.test(text.trimStart()) && /^\p{Ll}/u.test(out)) {
    out = out[0].toUpperCase() + out.slice(1);
  }
  return out;
}

/** Applies case-insensitive whole-word dictionary alias replacements (`aliases` -> canonical `term`). */
export function applyDictionaryAliases(text: string, dictionary: readonly DictionaryEntry[]): string {
  if (!text || !dictionary.length) return text;

  const lookup = new Map<string, string>();
  const aliases: string[] = [];
  for (const entry of dictionary) {
    const term = entry.term.trim();
    if (!term || !entry.aliases?.length) continue;
    for (const rawAlias of entry.aliases) {
      const alias = rawAlias.trim();
      const lower = alias.toLowerCase();
      if (!alias || lower === term.toLowerCase() || lookup.has(lower)) continue;
      lookup.set(lower, term);
      aliases.push(alias);
    }
  }
  if (!aliases.length) return text;

  // Match longer aliases first in a single pass so multi-word phrases win and aliases never cascade.
  aliases.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${aliases.map(escapeRegex).join('|')})(?![\\p{L}\\p{N}_])`,
    'giu',
  );
  return text.replace(pattern, match => lookup.get(match.toLowerCase()) ?? match);
}

function buildCleanupUserPrompt(
  rawText: string,
  settings: SpeechSettings,
  context?: SpeechContext,
): string {
  const sections: string[] = [];

  if (settings.includeProjectContext && context) {
    const ctxLines: string[] = [];
    if (context.projectName?.trim()) ctxLines.push(`Project: ${context.projectName.trim()}`);
    if (context.files?.length) {
      ctxLines.push(`Relevant files: ${context.files.slice(0, 40).join(', ')}`);
    }
    if (ctxLines.length) {
      sections.push(`<project_context>\n${ctxLines.join('\n')}\n</project_context>`);
    }
    if (context.draftBefore?.trim()) {
      sections.push(`<composer_before>\n${context.draftBefore.slice(-600)}\n</composer_before>`);
    }
    if (context.draftSelection?.trim()) {
      sections.push(`<composer_selection>\n${context.draftSelection.slice(0, 600)}\n</composer_selection>`);
    }
    if (context.draftAfter?.trim()) {
      sections.push(`<composer_after>\n${context.draftAfter.slice(0, 600)}\n</composer_after>`);
    }
  }

  if (settings.dictionary.length > 0) {
    const terms = settings.dictionary
      .map(entry => {
        const aliases = entry.aliases?.filter(Boolean) ?? [];
        return aliases.length ? `${entry.term} (aliases: ${aliases.join(', ')})` : entry.term;
      })
      .slice(0, 80);
    sections.push(`<dictionary>\n${terms.join('\n')}\n</dictionary>`);
  }

  if (settings.cleanup.correctionCue.trim()) {
    sections.push(`<correction_cue>${settings.cleanup.correctionCue.trim()}</correction_cue>`);
  }

  sections.push(`<dictation>\n${rawText}\n</dictation>`, MARKS);
  return sections.join('\n\n');
}

// What an agent says beside the words (a remark on its task, a refusal) must never land in the message: only what stands
// between these marks is taken, and an answer without exactly one pair is no clean-up (the words go in as spoken).
const MARKS = 'Write the result between <cleaned> and </cleaned>, and nothing in it that already stands in <composer_before> or <composer_after>.';
function cleanedWords(answer: string): string {
  const [, words, ...more] = answer.split(/<\/?cleaned>/);
  if (words === undefined || more.length !== 1 || !/<cleaned>[^]*<\/cleaned>/.test(answer)) throw new Error('it did not return your words');
  return sanitizeCleanedOutput(words);
}

function sanitizeCleanedOutput(raw: string): string {
  let text = raw.trim();
  // Strip outer markdown code fence only if the whole response was wrapped in one.
  const fence = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/.exec(text);
  if (fence) text = fence[1].trim();
  return text;
}

// The words are often a question or an order: an agent that is not told its part answers them.
const PART = 'You are a text filter for voice dictation. Each message holds, in <dictation>, words a person spoke to someone else. Never answer them: give those words back, changed as follows.';
const instructionsOf = ({ cleanup }: SpeechSettings): string => [PART, cleanup.instructions.trim() || DEFAULT_CLEANUP_INSTRUCTIONS, MARKS].join('\n\n');

const start = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env, timeout = 0) =>
  execFileAsync(command, args, { cwd, env, maxBuffer: MAX_OUTPUT_BYTES, killSignal: 'SIGKILL', timeout });

// ---- Provider discovery (Settings › Providers + installed CLIs) ----------------------------------------------------

interface ResolvedProviderTarget {
  id: `provider:${string}`;
  label: string;
  protocol: 'anthropic' | 'openai' | 'openai-responses' | 'gemini';
  baseUrl: string;
  authScheme: 'bearer' | 'x-api-key';
  apiKey: string;
  defaultModel: string;
  models: string[];
  extraBody?: Record<string, unknown>;
}

const AGENT_PROVIDER_MAP: Readonly<Record<string, { makerId: string; optionId: string }>> = {
  deepseek: { makerId: 'deepseek', optionId: 'api' },
  openrouter: { makerId: 'openrouter', optionId: 'gateway' },
  'zai-coding-plan': { makerId: 'zai', optionId: 'coding-plan' },
  zai: { makerId: 'zai', optionId: 'coding-plan' },
  'opencode-go': { makerId: 'opencode-go', optionId: 'go' },
  'minimax-coding-plan': { makerId: 'minimax', optionId: 'm-plan' },
  minimax: { makerId: 'minimax', optionId: 'm-plan' },
  'alibaba-coding-plan': { makerId: 'alibaba', optionId: 'coding-plan' },
  alibaba: { makerId: 'alibaba', optionId: 'pay-as-you-go' },
  'qwen-token-plan': { makerId: 'alibaba', optionId: 'token-plan' },
  'kimi-code-plan-global': { makerId: 'kimi', optionId: 'code-256k' },
  'kimi-coding': { makerId: 'kimi', optionId: 'code-256k' },
  moonshotai: { makerId: 'kimi', optionId: 'platform' },
  synthetic: { makerId: 'synthetic', optionId: 'api' },
};

const DIRECT_AGENT_PROVIDERS: Readonly<Record<string, Omit<ResolvedProviderTarget, 'apiKey'>>> = {
  openai: {
    id: 'provider:openai', label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1',
    authScheme: 'bearer', defaultModel: DEFAULT_CLEANUP_MODELS.openai, models: [DEFAULT_CLEANUP_MODELS.openai, 'gpt-4.1-mini'],
  },
  anthropic: {
    id: 'provider:anthropic', label: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com',
    authScheme: 'x-api-key', defaultModel: DEFAULT_CLEANUP_MODELS.anthropic, models: [DEFAULT_CLEANUP_MODELS.anthropic],
  },
  groq: {
    id: 'provider:groq', label: 'Groq', protocol: 'openai', baseUrl: 'https://api.groq.com/openai/v1',
    authScheme: 'bearer', defaultModel: DEFAULT_CLEANUP_MODELS.groq, models: [DEFAULT_CLEANUP_MODELS.groq],
  },
  google: {
    id: 'provider:gemini', label: 'Google Gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com',
    authScheme: 'bearer', defaultModel: DEFAULT_CLEANUP_MODELS.gemini, models: [DEFAULT_CLEANUP_MODELS.gemini, 'gemini-2.5-flash'],
  },
  gemini: {
    id: 'provider:gemini', label: 'Google Gemini', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com',
    authScheme: 'bearer', defaultModel: DEFAULT_CLEANUP_MODELS.gemini, models: [DEFAULT_CLEANUP_MODELS.gemini, 'gemini-2.5-flash'],
  },
};

const OPENROUTER_SUGGESTED_MODELS = [
  'google/gemini-2.5-flash-lite',
  'openai/gpt-4.1-nano',
  'anthropic/claude-haiku-5-5',
  'meta-llama/llama-3.1-8b-instant',
];

const stripContextSuffix = (model: string): string => model.replace(/\[1m\]$/i, '').trim();
const urlSuffix = (url: string): string => createHash('sha256').update(url.replace(/\/+$/, '')).digest('hex').slice(0, 6);

function canonicalMakerTargetId(makerId: string, optionId: string, hasTemplateFields: boolean, filledUrl?: string | null): `provider:${string}` {
  let base: string = makerId;
  if (makerId === 'alibaba') {
    base = optionId === 'token-plan' ? 'alibaba-token-plan' : optionId === 'coding-plan' ? 'alibaba-coding-plan' : 'alibaba';
  } else if (makerId === 'kimi') {
    base = optionId === 'platform' ? 'kimi' : 'kimi-code';
  }
  if (hasTemplateFields && filledUrl) return `provider:${base}-${urlSuffix(filledUrl)}`;
  return `provider:${base}`;
}

function makerTargetLabel(maker: Maker, optionId: string, hasTemplateFields: boolean, filledUrl?: string | null): string {
  let label = maker.name;
  if (maker.id === 'alibaba') {
    if (optionId === 'token-plan') label = `${maker.name} (Token Plan)`;
    else if (optionId === 'coding-plan') label = `${maker.name} (Coding Plan)`;
  } else if (maker.id === 'kimi') {
    label = optionId === 'platform' ? 'Kimi Open Platform' : 'Kimi Code';
  }
  if (hasTemplateFields && filledUrl) {
    try {
      const parsed = new URL(filledUrl);
      const seg = parsed.pathname.split('/').filter(Boolean).slice(-2).join('/');
      if (seg) return `${label} (${seg})`;
      if (parsed.host) return `${label} (${parsed.host})`;
    } catch { /* ignore */ }
  }
  return label;
}

function buildMakerTarget(
  maker: Maker,
  optionId: string,
  apiKey: string,
  filledUrl?: string | null,
): ResolvedProviderTarget | null {
  if (maker.id === 'openrouter') {
    return {
      id: 'provider:openrouter',
      label: maker.name,
      protocol: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      authScheme: 'bearer',
      apiKey,
      defaultModel: 'google/gemini-2.5-flash-lite',
      models: [...OPENROUTER_SUGGESTED_MODELS],
      extraBody: { provider: { zdr: true } },
    };
  }

  const claudeOpt = maker.claude?.find(opt => opt.id === optionId)
    ?? (maker.id === 'kimi' && optionId.startsWith('code') ? maker.claude?.find(opt => opt.id.startsWith('code')) : undefined)
    ?? (maker.claude?.length === 1 ? maker.claude[0] : undefined);
  const codexOpt = maker.codex?.find(opt => opt.id === optionId)
    ?? (maker.id === 'kimi' && optionId.startsWith('code') ? maker.codex?.find(opt => opt.id.startsWith('code')) : undefined)
    ?? (maker.codex?.length === 1 ? maker.codex[0] : undefined);

  const hasTemplateFields = Boolean(claudeOpt?.ask?.length || codexOpt?.ask?.length);
  const id = canonicalMakerTargetId(maker.id, optionId, hasTemplateFields, filledUrl);
  const label = makerTargetLabel(maker, optionId, hasTemplateFields, filledUrl);

  const collectModels = (rawList: Array<string | undefined | null>): string[] => {
    const out: string[] = [];
    for (const raw of rawList) {
      const clean = raw ? stripContextSuffix(raw) : '';
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  };

  // Prefer Anthropic Messages endpoint when the maker documents a clean non-template Claude URL,
  // except China Kimi Code where the Codex endpoint is api.kimi.com. Populate models ONLY from that protocol's option.
  const claudeUrl = claudeOpt?.env.ANTHROPIC_BASE_URL;
  if (claudeOpt && claudeUrl && !claudeUrl.includes('{') && !(maker.id === 'kimi' && optionId === 'code-china')) {
    const models = collectModels([
      claudeOpt.env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
      claudeOpt.env.ANTHROPIC_MODEL,
      claudeOpt.env.ANTHROPIC_DEFAULT_SONNET_MODEL,
      claudeOpt.env.ANTHROPIC_DEFAULT_OPUS_MODEL,
    ]);
    const defaultModel = stripContextSuffix(
      claudeOpt.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
      || claudeOpt.env.ANTHROPIC_MODEL
      || models[0]
      || (maker.id === 'vercel' ? 'claude-haiku-5-5' : ''),
    );
    if (defaultModel && !models.includes(defaultModel)) models.unshift(defaultModel);
    return {
      id,
      label,
      protocol: 'anthropic',
      baseUrl: claudeUrl,
      authScheme: claudeOpt.keyIn === 'ANTHROPIC_API_KEY' ? 'x-api-key' : 'bearer',
      apiKey,
      defaultModel,
      models,
    };
  }

  const rawCodexUrl = filledUrl || codexOpt?.provider.base_url || '';
  if (codexOpt && rawCodexUrl && !rawCodexUrl.includes('{')) {
    const models = collectModels([
      typeof codexOpt.config?.model === 'string' ? codexOpt.config.model : '',
      ...(codexOpt.modelCatalog?.models ?? []).map(entry => entry.slug),
    ]);
    const defaultModel = stripContextSuffix(
      models.find(m => /flash|mini|nano|small|haiku|fast/i.test(m))
      || (typeof codexOpt.config?.model === 'string' ? codexOpt.config.model : '')
      || models[0]
      || '',
    );
    if (defaultModel && !models.includes(defaultModel)) models.unshift(defaultModel);
    return {
      id,
      label,
      protocol: codexOpt.provider.wire_api === 'chat' ? 'openai' : 'openai-responses',
      baseUrl: rawCodexUrl,
      authScheme: 'bearer',
      apiKey,
      defaultModel,
      models,
    };
  }

  return null;
}

function gatewaySlug(url: string): { id: `provider:${string}`; host: string } {
  let host = 'gateway';
  try { host = new URL(url).host || host; } catch { /* fallback */ }
  const cleanHost = host.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 48);
  return { id: `provider:gateway-${cleanHost}-${urlSuffix(url)}`, host };
}

/** Discovers all configured cleanup providers from Poly's existing Settings › Providers & CLI settings (never reads auth.json/keychain/.env). */
function discoverProviderTargets(dataDir: string): ResolvedProviderTarget[] {
  const byId = new Map<string, ResolvedProviderTarget>();
  const addTarget = (target: ResolvedProviderTarget | null) => {
    if (!target || !target.apiKey.trim() || !target.baseUrl.trim()) return;
    if (byId.has(target.id)) return;
    try { validateEndpointUrl(target.baseUrl); } catch { return; }
    byId.set(target.id, target);
  };

  const makers = catalogueMakers();
  const findMaker = (id: string) => makers.find(m => m.id === id) ?? null;
  const { triable, refused } = readTriableKeyGroups(dataDir);

  // 1. Active Claude Code gateway/named provider in ~/.claude/settings.json.
  try {
    const held = claudeKeyHeld();
    const prov = claudeProvider();
    if (held && prov.kind === 'gateway' && prov.baseUrl) {
      const apiKey = refused[held.group]?.has(held.key) ? (triable[held.group] ?? held.key) : held.key;
      if (held.maker && held.option) {
        const maker = findMaker(held.maker);
        if (maker) addTarget(buildMakerTarget(maker, held.option, apiKey, prov.baseUrl));
      } else {
        const { id, host } = gatewaySlug(prov.baseUrl);
        addTarget({
          id,
          label: `Claude Gateway (${host})`,
          protocol: 'anthropic',
          baseUrl: prov.baseUrl,
          authScheme: prov.credential === 'ANTHROPIC_API_KEY' ? 'x-api-key' : 'bearer',
          apiKey,
          defaultModel: 'claude-haiku-5-5',
          models: ['claude-haiku-5-5'],
        });
      }
    }
  } catch { /* ignore unreadable Claude settings */ }

  // 2. Codex config.toml `model_providers` tables with `experimental_bearer_token`.
  const codexCfg = readCodexConfigTables();
  for (const [tableId, table] of Object.entries(codexCfg.tables)) {
    const rawKey = table.experimental_bearer_token;
    const rawUrl = table.base_url;
    if (typeof rawKey !== 'string' || !rawKey.trim() || typeof rawUrl !== 'string' || !rawUrl.trim()) continue;
    if (table.env_key !== undefined || table.auth !== undefined) continue;
    const found = matchAddress('codex', rawUrl);
    if (found && found.option.provider.id === tableId) {
      const group = keyGroup(found.maker.id, found.option, rawUrl);
      const trimmedKey = rawKey.trim();
      const apiKey = refused[group]?.has(trimmedKey) ? (triable[group] ?? trimmedKey) : trimmedKey;
      const maker = findMaker(found.maker.id);
      if (maker) addTarget(buildMakerTarget(maker, found.option.id, apiKey, rawUrl));
    } else {
      const cleanId = tableId.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 64);
      const displayName = typeof table.name === 'string' && table.name.trim() ? table.name.trim() : tableId;
      const defaultModel = codexCfg.defaultProvider === tableId && codexCfg.defaultModel ? codexCfg.defaultModel : '';
      addTarget({
        id: `provider:codex-${cleanId}`,
        label: `${displayName} (Codex)`,
        protocol: table.wire_api === 'chat' ? 'openai' : 'openai-responses',
        baseUrl: rawUrl.trim(),
        authScheme: 'bearer',
        apiKey: rawKey.trim(),
        defaultModel,
        models: defaultModel ? [defaultModel] : [],
      });
    }
  }

  // 3. Saved keys in Poly's `provider-keys.json` (Settings › Providers, even when not currently active on Claude/Codex).
  for (const [groupName, apiKey] of Object.entries(triable)) {
    if (!apiKey) continue;

    if (isGatewayGroup(groupName)) {
      const url = groupName.slice('claude-gateway '.length).trim();
      if (!url) continue;
      const { id, host } = gatewaySlug(url);
      addTarget({
        id,
        label: `Claude Gateway (${host})`,
        protocol: 'anthropic',
        baseUrl: url,
        authScheme: 'bearer',
        apiKey,
        defaultModel: 'claude-haiku-5-5',
        models: ['claude-haiku-5-5'],
      });
      continue;
    }

    if (groupName.startsWith('provider:')) {
      const agentProv = groupName.slice('provider:'.length);
      const direct = DIRECT_AGENT_PROVIDERS[agentProv];
      if (direct) {
        addTarget({ ...direct, models: [...direct.models], apiKey });
        continue;
      }
      const mapped = AGENT_PROVIDER_MAP[agentProv];
      if (!mapped) continue;
      const maker = findMaker(mapped.makerId);
      if (maker) addTarget(buildMakerTarget(maker, mapped.optionId, apiKey));
      continue;
    }

    // Standard catalogue group: `<makerId> <keyPage>` or `<makerId> <keyPage> <filledUrl>`
    const parts = groupName.split(' ');
    const makerId = parts[0];
    const keyPage = parts[1] ?? '';
    const filledUrl = parts[2] ?? null;
    const maker = findMaker(makerId);
    if (!maker) continue;
    const claudeOpt = maker.claude?.find(opt => opt.keyPage === keyPage);
    const codexOpt = maker.codex?.find(opt => opt.keyPage === keyPage);
    const optionId = claudeOpt?.id ?? codexOpt?.id ?? maker.claude?.[0]?.id ?? maker.codex?.[0]?.id;
    if (!optionId) continue;
    addTarget(buildMakerTarget(maker, optionId, apiKey, filledUrl));
  }

  return [...byId.values()];
}

/** Reuses a Settings › Providers key for Voice's Cloud BYOK cleanup when speech-keys.json has no separate key. */
export function providerKeyForCloud(dataDir: string, provider: SpeechCleanupCloudProvider): string | null {
  if (provider === 'custom') return null;
  const { triable } = readTriableKeyGroups(dataDir);
  if (provider === 'openrouter') {
    const target = discoverProviderTargets(dataDir).find(item => item.id === 'provider:openrouter');
    return target?.apiKey ?? triable['openrouter https://openrouter.ai/keys'] ?? triable['provider:openrouter'] ?? null;
  }
  if (triable[`provider:${provider}`]) return triable[`provider:${provider}`];
  if (provider === 'gemini') return triable['provider:google'] ?? null;
  return null;
}

/** Picks a fast/mini/spark Codex model from Codex's live model list when no explicit cleanup model is set and Codex runs on OpenAI. */
export function fastCodexModel(): string {
  const defaultProv = readCodexConfigTables().defaultProvider;
  if (defaultProv && defaultProv !== 'openai') return '';
  const nativeModels = knownModels('codex').filter(id => codexModel(id).provider === null);
  if (!nativeModels.length) return '';
  for (const pattern of [/spark/i, /\bnano\b|-nano/i, /\bmini\b|-mini/i, /flash|fast/i]) {
    const hit = nativeModels.find(id => pattern.test(id));
    if (hit) return hit;
  }
  return '';
}

function codexCleanupEffort(model: string): string {
  const efforts = knownEfforts('codex', model || null);
  if (!efforts?.length || efforts.includes('low')) return 'low';
  for (const pref of ['minimal', 'none', 'medium', 'high']) {
    if (efforts.includes(pref)) return pref;
  }
  return efforts[0];
}

/** Resolves the configured model override for a cleanup provider, preserving backward compat with `cleanup.model`. */
export function cleanupModelFor(cleanup: SpeechCleanupSettings, provider: SpeechCleanupProvider): string {
  const fromMap = cleanup.models?.[provider];
  if (typeof fromMap === 'string' && fromMap.trim()) return fromMap.trim();
  if (provider === cleanup.provider && typeof cleanup.model === 'string' && cleanup.model.trim()) {
    return cleanup.model.trim();
  }
  return '';
}

function isRunnableBinary(agent: 'claude' | 'codex', override?: string): boolean {
  const bin = resolveBinary(agent, override);
  if (!bin) return false;
  try {
    fs.accessSync(bin, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Public (key-free) list of all cleanup targets for Settings › Voice and `/api/speech/status`. */
export function listCleanupTargets(
  dataDir: string,
  settings: SpeechSettings,
  keys: SpeechKeyStore,
  programs?: Record<string, string>,
): SpeechCleanupTarget[] {
  const claudeInstalled = isRunnableBinary('claude', programs?.claude);
  const codexInstalled = isRunnableBinary('codex', programs?.codex);
  const codexFast = fastCodexModel();

  const targets: SpeechCleanupTarget[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      source: 'cli',
      defaultModel: 'haiku',
      models: knownModels('claude'),
      available: claudeInstalled,
      installed: claudeInstalled,
    },
    {
      id: 'codex',
      label: 'Codex',
      source: 'cli',
      defaultModel: codexFast,
      models: knownModels('codex'),
      available: codexInstalled,
      installed: codexInstalled,
    },
  ];

  for (const provider of discoverProviderTargets(dataDir)) {
    const hasModel = Boolean(cleanupModelFor(settings.cleanup, provider.id) || provider.defaultModel);
    targets.push({
      id: provider.id,
      label: provider.label,
      source: 'providers',
      protocol: provider.protocol,
      defaultModel: provider.defaultModel,
      models: [...provider.models],
      available: hasModel,
      hasKey: true,
    });
  }

  const cProv = settings.cleanup.cloudProvider;
  const keyProv: SpeechKeyProvider = cProv === 'custom' ? 'custom-cleanup' : cProv;
  const hasCloudKey = Boolean(keys.get(keyProv) ?? providerKeyForCloud(dataDir, cProv));
  const cloudAvailable = cProv === 'custom'
    ? Boolean(settings.cleanup.cloudBaseUrl.trim() && cleanupModelFor(settings.cleanup, 'cloud'))
    : hasCloudKey;

  targets.push({
    id: 'cloud',
    label: 'Cloud / Local API',
    source: 'cloud',
    defaultModel: '',
    models: [],
    available: cloudAvailable,
    hasKey: hasCloudKey,
  });

  targets.push({
    id: 'command',
    label: 'Custom command',
    source: 'command',
    defaultModel: '',
    models: [],
    available: Boolean(settings.cleanup.customCommand.trim()),
  });

  return targets;
}

/**
 * Claude Code for one cleanup, its message still to come on its input. Started as a recording starts, it is ready when the
 * words are: starting it is most of a cleanup's time. Unused, it ends after 10 minutes. Null where it is not the cleanup
 * in use or not installed.
 */
export function startClaude(settings: SpeechSettings, programs?: Record<string, string>): ReturnType<typeof start> | null {
  const { cleanup } = settings;
  if (!cleanup.enabled || cleanup.provider !== 'claude') return null;
  const bin = resolveBinary('claude', programs?.claude);
  if (!bin) return null;
  const model = cleanupModelFor(cleanup, 'claude') || 'haiku';
  if (model.startsWith('-')) return null;
  // Without the person's CLAUDE.md, memory and hooks: they are for their work, and Haiku answers by them.
  const env: NodeJS.ProcessEnv = { ...withBinaryPath(bin, process.env), CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  delete env.CLAUDECODE;
  const run = start(bin, [
    '-p',
    '--tools', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--settings', '{"disableAllHooks":true}',
    '--no-session-persistence',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--verbose',
    '--system-prompt', instructionsOf(settings),
    '--model', model,
  ], os.tmpdir(), env, 600_000);
  run.catch(() => { /* told where it is used (`spawnWithStdin`) */ });
  return run;
}

async function spawnWithStdin(
  command: string,
  args: string[],
  options: {
    stdin: string;
    cwd: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs: number;
    /** The command, started ahead (`startClaude`). */
    run?: ReturnType<typeof start>;
  },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  if (options.signal?.aborted) throw new PolyError('cancelled', 'Dictation cleanup skipped.');
  // A timeout or Skip ends the command with its descendants (a shell's children, an agent CLI's tool servers).
  let ended: 'timeout' | 'skip' | null = null;
  const run = options.run ?? start(command, args, options.cwd, options.env);
  const end = (why: 'timeout' | 'skip') => {
    if (ended) return;
    ended = why;
    void endChild(run.child);
  };
  const timer = setTimeout(() => end('timeout'), options.timeoutMs);
  const onSkip = () => end('skip');
  options.signal?.addEventListener('abort', onSkip, { once: true });
  run.child.stdin?.on('error', () => { /* child may exit before reading stdin */ });
  run.child.stdin?.end(options.stdin);
  try {
    const output = await run;
    options.signal?.throwIfAborted();
    return { ...output, code: 0 };
  } catch (error) {
    if (ended === 'skip') throw new PolyError('cancelled', 'Dictation cleanup skipped.');
    if (ended === 'timeout') throw new Error(`Cleanup timed out after ${Math.round(options.timeoutMs / 1000)}s.`);
    const e = error as ExecFileException;
    if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('Cleanup output exceeded maximum allowed size (256 KiB).');
    if (typeof e.code === 'number' || e.signal) return { stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? ''), code: typeof e.code === 'number' ? e.code : null };
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onSkip);
  }
}

export interface AiCleanupOptions {
  dataDir: string;
  programs?: Record<string, string>;
  order?: string[];
  ready?: ReturnType<typeof startClaude>;
}

export interface AiCleanupResult {
  text: string;
  provider: SpeechCleanupProvider;
  label: string;
  usedFallback: boolean;
  warning?: string;
}

function targetLabelOf(
  targetId: SpeechCleanupProvider,
  providerMap: ReadonlyMap<string, ResolvedProviderTarget>,
): string {
  if (targetId === 'claude') return 'Claude Code';
  if (targetId === 'codex') return 'Codex';
  if (targetId === 'cloud') return 'Cloud API';
  if (targetId === 'command') return 'Custom command';
  return providerMap.get(targetId)?.label ?? targetId.replace(/^provider:/, '');
}

function buildFallbackChain(
  settings: SpeechSettings,
  providerTargets: readonly ResolvedProviderTarget[],
  programs?: Record<string, string>,
  order?: string[],
): SpeechCleanupProvider[] {
  const { cleanup } = settings;
  const primary = cleanup.provider;
  const fallback = cleanup.fallback ?? 'takeover';
  const chain: SpeechCleanupProvider[] = [primary];
  const pushUnique = (id: SpeechCleanupProvider) => {
    if (!chain.includes(id)) chain.push(id);
  };

  if (fallback === 'none') return chain;

  if (Array.isArray(fallback)) {
    for (const id of fallback) pushUnique(id);
    return chain;
  }

  // Default ('takeover'): cleanup-capable installed CLIs in takeover order, then configured Settings › Providers targets.
  const cliOrder: ('claude' | 'codex')[] = [];
  for (const agent of order ?? []) {
    if ((agent === 'claude' || agent === 'codex') && !cliOrder.includes(agent)) cliOrder.push(agent);
  }
  for (const cli of ['claude', 'codex'] as const) {
    if (!cliOrder.includes(cli)) cliOrder.push(cli);
  }
  for (const cli of cliOrder) {
    if (isRunnableBinary(cli, programs?.[cli])) pushUnique(cli);
  }
  for (const target of providerTargets) {
    pushUnique(target.id);
  }
  return chain;
}

function isTargetViable(
  targetId: SpeechCleanupProvider,
  settings: SpeechSettings,
  keys: SpeechKeyStore,
  dataDir: string,
  providerMap: ReadonlyMap<string, ResolvedProviderTarget>,
  programs?: Record<string, string>,
): boolean {
  if (targetId === 'claude') return isRunnableBinary('claude', programs?.claude);
  if (targetId === 'codex') return isRunnableBinary('codex', programs?.codex);
  if (targetId.startsWith('provider:')) {
    const provider = providerMap.get(targetId);
    return Boolean(provider && (cleanupModelFor(settings.cleanup, provider.id) || provider.defaultModel));
  }
  if (targetId === 'cloud') {
    const cProv = settings.cleanup.cloudProvider;
    if (cProv === 'custom') {
      return Boolean(settings.cleanup.cloudBaseUrl.trim() && cleanupModelFor(settings.cleanup, 'cloud'));
    }
    return Boolean(keys.get(cProv) ?? providerKeyForCloud(dataDir, cProv));
  }
  if (targetId === 'command') return Boolean(settings.cleanup.customCommand.trim());
  return false;
}

async function runSingleCleanup(
  targetId: SpeechCleanupProvider,
  rawText: string,
  settings: SpeechSettings,
  context: SpeechContext | undefined,
  keys: SpeechKeyStore,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  instructions: string,
  userPrompt: string,
  providerMap: ReadonlyMap<string, ResolvedProviderTarget>,
  options: AiCleanupOptions,
): Promise<string> {
  const { cleanup } = settings;
  const model = cleanupModelFor(cleanup, targetId);
  if (model.startsWith('-')) {
    throw new PolyError('invalid', 'Cleanup model name cannot start with "-".');
  }

  if (targetId === 'claude') {
    const run = options.ready ?? startClaude({ ...settings, cleanup: { ...cleanup, enabled: true, provider: 'claude', model } }, options.programs);
    if (!run) throw new PolyError('not-installed', 'Claude CLI not found on PATH.');
    type Answer = { type?: string; is_error?: boolean; result?: string };
    // Taken as it is given: Claude Code then still runs its closing hooks, and ends by itself.
    const given = new Promise<Answer>(resolve => {
      readline.createInterface({ input: run.child.stdout! }).on('line', line => {
        if (!line.startsWith('{') || !line.includes('"type":"result"')) return;
        let message: Answer;
        try { message = JSON.parse(line) as Answer; } catch { return; }
        if (message?.type === 'result') resolve(message);
      });
    });
    const ended = spawnWithStdin('claude', [], {
      stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content: userPrompt } })}\n`,
      cwd: os.tmpdir(),
      signal,
      timeoutMs,
      run,
    });
    ended.catch(() => { /* a stop after the answer */ });
    const answer = await Promise.race([given, ended.then(() => null)]);
    const res = answer && !answer.is_error ? { code: 0, stderr: '' } : await ended;
    if (res.code !== 0 || answer?.is_error) {
      const stdoutErr = String(answer?.result ?? '').trim();
      const stderrErr = res.stderr
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !/^CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS\b/.test(line))
        .join(' ');
      const detail = (stdoutErr || stderrErr || res.stderr.trim()).slice(0, 240);
      throw new Error(detail || `Claude cleanup exited with status ${res.code}.`);
    }
    const cleaned = cleanedWords(String(answer?.result ?? ''));
    if (!cleaned) throw new Error('Claude cleanup returned empty output.');
    return cleaned;
  }

  if (targetId === 'codex') {
    const bin = resolveBinary('codex', options.programs?.codex);
    if (!bin) throw new PolyError('not-installed', 'Codex CLI not found on PATH.');
    const chosenModel = model || fastCodexModel();
    const { model: realModel, provider: codexProv } = codexModel(chosenModel || null);
    const effort = codexCleanupEffort(chosenModel);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poly-cleanup-'));
    try { fs.chmodSync(tmpDir, 0o700); } catch { /* mkdtempSync already uses 0700 on POSIX */ }
    const tmpOut = path.join(tmpDir, 'out.txt');
    const args = [
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox', 'read-only',
      '--no-subagents',
      '-c', 'web_search="disabled"',
      '-c', 'features.connectors=false',
      '-c', 'features.plugins=false',
      '-c', 'features.apps=false',
      '-c', 'mcp_servers={}',
      '-c', `model_reasoning_effort=${JSON.stringify(effort)}`,
      ...(codexProv
        ? ['-c', `model_provider=${JSON.stringify(codexProv)}`]
        : (realModel ? ['-c', 'model_provider="openai"'] : [])),
      ...(codexProv && fs.existsSync(makerListFile(codexProv)) ? ['-c', `model_catalog_json=${JSON.stringify(makerListFile(codexProv))}`] : []),
      '-o', tmpOut,
      ...(realModel ? ['-m', realModel] : []),
      '-',
    ];
    const prompt = `${instructions}\n\n${userPrompt}`;
    try {
      const res = await spawnWithStdin(bin, args, {
        stdin: prompt,
        cwd: tmpDir,
        env: withBinaryPath(bin, process.env),
        signal,
        timeoutMs,
      });
      if (res.code !== 0) {
        throw new Error(res.stderr.trim().slice(0, 240) || `Codex cleanup exited with status ${res.code}.`);
      }
      let outText = '';
      try {
        outText = fs.readFileSync(tmpOut, 'utf8');
      } catch {
        outText = res.stdout;
      }
      const cleaned = cleanedWords(outText);
      if (!cleaned) throw new Error('Codex cleanup returned empty output.');
      return cleaned;
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  if (targetId.startsWith('provider:')) {
    const provider = providerMap.get(targetId);
    if (!provider) {
      throw new PolyError('unavailable', `Cleanup provider "${targetId}" is not configured in Settings › Providers.`);
    }
    const effectiveModel = model || provider.defaultModel;
    const cleaned = cleanedWords(await cleanupProviderLlm({
      label: provider.label,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      authScheme: provider.authScheme,
      apiKey: provider.apiKey,
      model: effectiveModel,
      systemPrompt: instructions,
      userPrompt,
      extraBody: provider.extraBody,
      signal,
      timeoutMs,
    }));
    if (!cleaned) throw new Error(`${provider.label} cleanup returned empty output.`);
    return cleaned;
  }

  if (targetId === 'cloud') {
    const keyProvider: SpeechKeyProvider = cleanup.cloudProvider === 'custom' ? 'custom-cleanup' : cleanup.cloudProvider;
    const apiKey = keys.get(keyProvider) ?? providerKeyForCloud(options.dataDir, cleanup.cloudProvider);
    const cleaned = cleanedWords(await cleanupCloudLlm({
      provider: cleanup.cloudProvider,
      model,
      baseUrl: cleanup.cloudBaseUrl,
      apiKey,
      systemPrompt: instructions,
      userPrompt,
      signal,
      timeoutMs,
    }));
    if (!cleaned) throw new Error('Cloud cleanup returned empty output.');
    return cleaned;
  }

  if (targetId === 'command') {
    const cmd = cleanup.customCommand.trim();
    if (!cmd) throw new PolyError('invalid', 'Enter a cleanup command in Settings › Voice.');
    const payload = JSON.stringify({
      text: rawText,
      rawText,
      context: context ?? null,
    });
    const res = await spawnWithStdin('/bin/sh', ['-c', cmd], {
      stdin: payload,
      cwd: os.tmpdir(),
      signal,
      timeoutMs,
    });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim().slice(0, 240) || `Cleanup command exited with status ${res.code}.`);
    }
    const cleaned = sanitizeCleanedOutput(res.stdout);
    if (!cleaned) throw new Error('Cleanup command returned empty output.');
    return cleaned;
  }

  throw new PolyError('invalid', `Unsupported cleanup provider: ${String(targetId)}`);
}

/** Runs opt-in AI dictation cleanup using the configured primary provider with ordered fallback. */
export async function runAiCleanup(
  rawText: string,
  settings: SpeechSettings,
  context: SpeechContext | undefined,
  keys: SpeechKeyStore,
  signal: AbortSignal | undefined,
  options: AiCleanupOptions,
): Promise<AiCleanupResult> {
  const { cleanup } = settings;
  const timeoutMs = Math.max(3, Math.min(120, Math.round(cleanup.timeoutSec || 15))) * 1000;
  const instructions = instructionsOf(settings);
  const userPrompt = buildCleanupUserPrompt(rawText, settings, context);

  const providerTargets = discoverProviderTargets(options.dataDir);
  const providerMap = new Map(providerTargets.map(item => [item.id, item]));
  const rawChain = buildFallbackChain(settings, providerTargets, options.programs, options.order);

  // Always keep primary at index 0; skip unconfigured/uninstalled backups immediately with zero delay.
  const attempts: SpeechCleanupProvider[] = [rawChain[0]];
  for (let i = 1; i < rawChain.length && attempts.length < MAX_FALLBACK_ATTEMPTS; i += 1) {
    const candidate = rawChain[i];
    if (isTargetViable(candidate, settings, keys, options.dataDir, providerMap, options.programs)) {
      attempts.push(candidate);
    }
  }

  const totalBudgetMs = attempts.length > 1 ? Math.min(120_000, Math.max(timeoutMs * 2, 25_000)) : timeoutMs;
  const deadline = performance.now() + totalBudgetMs;

  let ready = options.ready ?? null;
  const consumeReady = (targetId: SpeechCleanupProvider): ReturnType<typeof startClaude> => {
    if (targetId === 'claude' && ready) {
      const taken = ready;
      ready = null;
      return taken;
    }
    return null;
  };

  let primaryError: Error | null = null;
  let primaryLabel = targetLabelOf(attempts[0], providerMap);
  let lastError: Error | null = null;

  try {
    for (let i = 0; i < attempts.length; i += 1) {
      if (signal?.aborted) throw new PolyError('cancelled', 'Dictation cleanup skipped.');
      const targetId = attempts[i];
      const label = targetLabelOf(targetId, providerMap);
      const remainingMs = Math.round(deadline - performance.now());
      if (i > 0 && remainingMs < 2_500) break;
      const attemptTimeoutMs = i === 0 ? timeoutMs : Math.min(timeoutMs, remainingMs);

      try {
        const text = await runSingleCleanup(
          targetId,
          rawText,
          settings,
          context,
          keys,
          signal,
          attemptTimeoutMs,
          instructions,
          userPrompt,
          providerMap,
          { ...options, ready: consumeReady(targetId) },
        );
        const usedFallback = i > 0;
        const primaryReason = primaryError?.message?.slice(0, 120) || 'failed';
        return {
          text,
          provider: targetId,
          label,
          usedFallback,
          ...(usedFallback ? { warning: `Primary cleanup (${primaryLabel}) failed (${primaryReason}) — used ${label}.` } : {}),
        };
      } catch (error) {
        if (signal?.aborted || (error instanceof PolyError && error.code === 'cancelled')) {
          throw error;
        }
        const err = error instanceof Error ? error : new Error(String(error));
        if (i === 0) primaryError = err;
        lastError = err;
      }
    }
    throw primaryError ?? lastError ?? new Error('AI cleanup failed.');
  } finally {
    if (ready) {
      const leftover = ready;
      ready = null;
      void endChild(leftover.child);
    }
  }
}
