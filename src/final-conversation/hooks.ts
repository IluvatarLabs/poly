import type { ConversationHook } from '../contract.ts';

/** The kinds of end Claude Code gives its `reason` for (2.1.356's frame docs: "ignore reason beside an unknown kind"). */
const PROMPT_ENDS = new Set(['blocked_by_hook', 'stopped_by_hook', 'dropped_by_hook', 'not_passed_on', 'no_verdict']);
export const BLOCKED = 'UserPromptSubmit operation blocked by hook:\n';
/** What Claude Code writes before the message a line of its own quotes. */
export const ORIGINAL_PROMPT = 'Original prompt: ';
/**
 * How Claude Code says a message ended before the model was asked: `prompt_submit_outcome`, whose `prompt_kept` alone says
 * whether the message stays in the session, for the model to read on the next turn (its docs: "Do not infer it from
 * kind"). A Claude Code before it (2.1.250), and a forked slash command, say a refusal by the line's own words.
 */
function promptEnd(run: Record<string, unknown>): { status: 'blocked' | 'stopped'; reason: string } | null {
  if (run.subtype !== 'informational') return null;
  const end = run.prompt_submit_outcome as { kind?: unknown; prompt_kept?: unknown; reason?: unknown } | undefined;
  if (typeof end?.prompt_kept === 'boolean') {
    return { status: end.prompt_kept ? 'stopped' : 'blocked', reason: PROMPT_ENDS.has(String(end.kind)) && typeof end.reason === 'string' ? end.reason : '' };
  }
  const said = typeof run.content === 'string' ? run.content : '';
  return said.startsWith(BLOCKED) ? { status: 'blocked', reason: said.slice(BLOCKED.length).split(`\n${ORIGINAL_PROMPT}`)[0].trim() } : null;
}

/** What a `UserPromptSubmit` run that refused its message said, by exit code 2 or `{"decision":"block"}` (its docs, "Hooks"); null where it did not. */
function refusal(run: Record<string, unknown>): string | null {
  if (run.exit_code === 2) return String(run.stderr ?? '').trim();
  try {
    const answer = JSON.parse(String(run.stdout ?? '')) as { decision?: unknown; reason?: unknown } | null;
    return answer?.decision === 'block' ? String(answer.reason ?? '') : null;
  } catch { return null; }
}

/**
 * Only reported hook completions; missing values remain unknown. `output` is what a person is shown of the run, and no
 * more: Codex hook runs keep their warning, feedback, error and stop entries, excluding `context` entries intended only
 * for the model (`HookOutputEntryKind`, `protocol/src/protocol.rs`). A Codex run's `statusMessage` is the text Codex shows
 * while it runs and never after (`tui/src/history_cell/hook_cell.rs`), so it is kept apart, not as output. Claude
 * Code's `hook_response` carries no kinds: on `success` its output is what the hook gave Claude (`additionalContext` and
 * the like), so only an `error` or `cancelled` run's output is kept. A message a hook refused or stopped is told by Claude
 * Code's own line about it (`promptEnd`); the run that refused it is `blocked` too (`refusal`), for a Claude Code that has no
 * such line (2.1.110; `claude.ts`, `unsaid`).
 */
export function conversationHook(value: unknown, agent: 'codex' | 'claude'): ConversationHook | null {
  if (!value || typeof value !== 'object') return null;
  const run = value as Record<string, unknown>;
  const string = (name: string) => typeof run[name] === 'string' ? run[name] as string : '';
  const id = string(agent === 'codex' ? 'id' : 'hook_id');
  const end = agent === 'claude' ? promptEnd(run) : null;
  if (end) return { id: string('uuid'), event: 'UserPromptSubmit', name: 'UserPromptSubmit', status: end.status, output: end.reason };
  if (!id) return null;
  if (agent === 'claude') {
    if (run.subtype !== 'hook_response') return null;
    const refused = string('hook_event') === 'UserPromptSubmit' ? refusal(run) : null;
    if (refused !== null) return { id, event: string('hook_event'), name: string('hook_name'), status: 'blocked', output: refused };
    const status = string('outcome') || 'unknown';
    return { id, event: string('hook_event'), name: string('hook_name'), status,
      output: status === 'success' ? '' : [string('stdout'), string('stderr'), string('output')].filter((text, index, all) => text && all.indexOf(text) === index).join('\n') };
  }
  const entries = Array.isArray(run.entries) ? run.entries as { kind?: unknown; text?: unknown }[] : [];
  const statusMessage = string('statusMessage').trim();
  return { id, event: string('eventName'), name: string('handlerType'), status: string('status') || 'unknown', source: string('source'),
    output: entries.filter(entry => typeof entry.text === 'string' && entry.kind !== 'context').map(entry => `${typeof entry.kind === 'string' ? entry.kind + ': ' : ''}${entry.text}`).join('\n'),
    ...(statusMessage ? { statusMessage } : {}) };
}
