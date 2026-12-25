// Deterministic filler/stutter cleanup, dictionary alias normalization, and opt-in AI dictation cleanup.
import { execFile, type ExecFileException } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { resolveBinary, withBinaryPath } from '../binaries.ts';
import { endChild } from '../platform/index.ts';
import { PolyError } from '../contract.ts';
import { cleanupCloudLlm, type SpeechKeyStore } from './cloud.ts';
import type { DictionaryEntry, SpeechContext, SpeechKeyProvider, SpeechSettings } from './types.ts';

const MAX_OUTPUT_BYTES = 256 * 1024;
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
    '--model', cleanup.model.trim() || 'haiku',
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

/** Runs opt-in AI dictation cleanup using the configured provider (`claude` | `codex` | `cloud` | `command`). */
export async function runAiCleanup(
  rawText: string,
  settings: SpeechSettings,
  context: SpeechContext | undefined,
  keys: SpeechKeyStore,
  signal: AbortSignal | undefined,
  programs?: Record<string, string>,
  ready?: ReturnType<typeof startClaude>,
): Promise<string> {
  const { cleanup } = settings;
  const model = cleanup.model.trim();
  if (model.startsWith('-')) {
    throw new PolyError('invalid', 'Cleanup model name cannot start with "-".');
  }
  const timeoutMs = Math.max(3, Math.min(120, Math.round(cleanup.timeoutSec || 15))) * 1000;
  const instructions = instructionsOf(settings);
  const userPrompt = buildCleanupUserPrompt(rawText, settings, context);

  if (cleanup.provider === 'claude') {
    const run = ready ?? startClaude(settings, programs);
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

  if (cleanup.provider === 'codex') {
    const bin = resolveBinary('codex', programs?.codex);
    if (!bin) throw new PolyError('not-installed', 'Codex CLI not found on PATH.');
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
      '-o', tmpOut,
      ...(model ? ['-m', model] : []),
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

  if (cleanup.provider === 'cloud') {
    const keyProvider: SpeechKeyProvider = cleanup.cloudProvider === 'custom' ? 'custom-cleanup' : cleanup.cloudProvider;
    const cleaned = cleanedWords(await cleanupCloudLlm({
      provider: cleanup.cloudProvider,
      model,
      baseUrl: cleanup.cloudBaseUrl,
      apiKey: keys.get(keyProvider),
      systemPrompt: instructions,
      userPrompt,
      signal,
      timeoutMs,
    }));
    if (!cleaned) throw new Error('Cloud cleanup returned empty output.');
    return cleaned;
  }

  if (cleanup.provider === 'command') {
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

  throw new PolyError('invalid', `Unsupported cleanup provider: ${String(cleanup.provider)}`);
}
