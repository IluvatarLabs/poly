// Continuing an ended Claude Code sub-agent as a session of its own via the CLI's own resume. Claude Code
// keeps a sub-agent's transcript beside its parent's, and `--resume` takes no sub-agent's id; what it takes is a session's
// id or a transcript's file (`--resume <file>.jsonl`, read in 2.1.335's own argument parser), which with `--fork-session`
// it reads and goes on from in a new session it writes itself. So the transcript is read by the Agent SDK's documented
// reader of raw entries (`sdk.d.ts`, `importSessionToStore`; `getSubagentMessages` gives the messages alone, without the
// entries that hold the sub-agent's system prompt, its tools' and its instructions' text, which a resume sends again as
// they were), and a copy of it goes in a file of Poly's, its entries marked as a session's rather than a sub-agent's, as
// the SDK's own `forkSession` marks them. The CLI's own files are read and left as they are.
// Not by the SDK's resume from a store (`Options.sessionStore`): that runs the CLI in a configuration folder of the SDK's
// making, into which it copies `.credentials.json` or the keychain entry (which Poly avoids), and leaves the user's
// plugins out of its settings (`sdk.mjs` 0.3.318, the store's materialization).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';

/** What a sub-agent ran as: its agent type (null for Claude Code's `fork`, which is no agent to name), what it was started to do, its model, effort and folder. */
export interface SubagentFacts { type: string | null; task: string | null; model: string | null; effort: string | null; folder: string | null }

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/**
 * The facts of the sub-agent `id` of `session`, a session of `folder`; with `target`, also a copy of its transcript there
 * as a session's. Right after its end its last entries may not be written yet, so one that does not read as ended (Claude
 * Code's own mark in its sidecar, else its last message a reply that calls no tool) is read again, for three seconds.
 */
export async function subagentTranscript(session: string, id: string, folder: string, target: string | null = null): Promise<SubagentFacts> {
  const { importSessionToStore } = await import('@anthropic-ai/claude-agent-sdk');
  const read = async (): Promise<SessionStoreEntry[]> => {
    const entries: SessionStoreEntry[] = [];
    await importSessionToStore(session, {
      append: async (key, batch) => { if (key.subpath?.split('/').at(-1) === `agent-${id}`) entries.push(...batch); },
      load: async () => null,
    }, { dir: folder });
    return entries;
  };
  const ended = (entries: SessionStoreEntry[]): boolean => {
    if (entries.findLast(entry => entry.type === 'agent_metadata')?.finished === true) return true;
    const last = entries.findLast(entry => entry.type === 'user' || entry.type === 'assistant');
    return last?.type === 'assistant' && (last.message as { stop_reason?: unknown } | undefined)?.stop_reason !== 'tool_use';
  };
  let entries = await read();
  for (let again = 0; target !== null && again < 10 && !ended(entries); again++) {
    await new Promise(resolve => setTimeout(resolve, 300));
    entries = await read();
  }
  const meta = entries.findLast(entry => entry.type === 'agent_metadata');
  const transcript = entries.filter(entry => entry.type !== 'agent_metadata');
  if (!transcript.length) throw new Error('Claude Code keeps no transcript of this sub-agent any more.');
  if (target !== null) {
    const own = randomUUID();
    const lines = transcript.map(entry => {
      const { agentId: _agent, teamName: _team, agentName: _name, sessionKind: _kind, slug: _slug, ...kept } = entry;
      return JSON.stringify({ ...kept, ...('sessionId' in kept ? { sessionId: own } : {}), ...('isSidechain' in kept ? { isSidechain: false } : {}) });
    });
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, `${lines.join('\n')}\n`, { mode: 0o600 });
  }
  const reply = transcript.findLast(entry => entry.type === 'assistant' && text((entry.message as { model?: unknown } | undefined)?.model) !== '<synthetic>');
  const type = text(meta?.agentType);
  const worktree = text(meta?.worktreePath);
  const cwd = worktree ?? text(transcript.findLast(entry => text(entry.cwd) !== null)?.cwd);
  return {
    type: type === 'fork' ? null : type,
    task: text(meta?.description),
    model: text(meta?.model) ?? text((reply?.message as { model?: unknown } | undefined)?.model),
    effort: text(reply?.effort),
    folder: cwd !== null && fs.existsSync(cwd) ? cwd : null,
  };
}
