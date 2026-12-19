import type { ConversationHook } from '../contract.ts';

/**
 * Only reported hook completions; missing values remain unknown. `output` is what a person is shown of the run, and no
 * more: Codex hook runs keep their warning, feedback, error and stop entries, excluding `context` entries intended only
 * for the model (`HookOutputEntryKind`, `protocol/src/protocol.rs`). A Codex run's `statusMessage` is the text Codex shows
 * while it runs and never after (`tui/src/history_cell/hook_cell.rs`), so it is kept apart, not as output. Claude
 * Code's `hook_response` carries no kinds: on `success` its output is what the hook gave Claude (`additionalContext` and
 * the like), so only an `error` or `cancelled` run's output is kept.
 */
export function conversationHook(value: unknown, agent: 'codex' | 'claude'): ConversationHook | null {
  if (!value || typeof value !== 'object') return null;
  const run = value as Record<string, unknown>;
  const string = (name: string) => typeof run[name] === 'string' ? run[name] as string : '';
  const id = string(agent === 'codex' ? 'id' : 'hook_id');
  if (!id) return null;
  if (agent === 'claude') {
    if (run.subtype !== 'hook_response') return null;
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
