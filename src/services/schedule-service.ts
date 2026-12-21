// Scheduled tasks service for `PolyEngine`: owns `Schedules` persistence/lifecycle, prompt-skill framing,
// run recovery, and archiving/unarchiving held schedules on chat metadata.
import path from 'node:path';
import type { Agent, ChatSummary, LogRecord, SendInput } from '../contract.ts';
import { harnessAcp } from '../providers.ts';
import { Schedules, scheduledResult, type ScheduleInput, type ScheduledTask } from '../schedules.ts';
import type { Turn } from '../turn.ts';
import type { ChatIndex } from './chat-index.ts';
import { invalid, type ChatEntry, type Meta, type Of, type SendAnswer } from './engine-types.ts';

export interface ScheduleServiceHost {
  root: string;
  entries: Map<string, ChatEntry>;
  isClosed: () => boolean;
  known: (agent: Agent) => boolean;
  entry: (chatId: string) => ChatEntry;
  projectOf: (entry: ChatEntry) => string;
  projectIsRemote: (projectId: string) => boolean;
  summary: (entry: ChatEntry) => ChatSummary;
  createChat: (projectId: string, options: { worktree: boolean }) => Promise<ChatSummary>;
  updateChat: (chatId: string, patch: { title: string }) => void;
  deliver: (chatId: string, input: SendInput, options: { wait: true }) => Promise<SendAnswer>;
  facts: (entry: ChatEntry) => LogRecord[];
  chatIndex: (entry: ChatEntry) => ChatIndex;
  setMeta: (entry: ChatEntry, patch: Partial<Meta>) => void;
  notice: (entry: ChatEntry, text: string) => void;
  markSummaryPending: (entry: ChatEntry) => void;
  onIndex: () => void;
}

export class ScheduleService {
  private readonly host: ScheduleServiceHost;
  private readonly inner: Schedules;

  constructor(host: ScheduleServiceHost) {
    this.host = host;
    this.inner = new Schedules(path.join(host.root, 'schedules.json'), {
      validate: input => {
        if (host.projectIsRemote(input.project)) throw invalid('Scheduled tasks use local projects.');
        if (!host.known(input.agent)) throw invalid('Choose an installed agent.');
        if (input.chatId && host.projectOf(host.entry(input.chatId)) !== input.project) throw invalid('Choose a chat in this project.');
        // Full access goes with a task only where it is the agent's launch setting (OpenCode's, Kilo's), as its mode control offers it.
        if (input.approval !== undefined && !harnessAcp(input.agent).fullEnv) throw invalid('Invalid scheduled task.');
      },
      launch: async (task, run, attach) => {
        if (host.isClosed()) throw new Error('Poly is shutting down.');
        const chat = task.chatId ? host.summary(host.entry(task.chatId)) : await host.createChat(task.project, { worktree: task.worktree });
        attach(chat.id);
        if (chat.archived) throw invalid('Unarchive the scheduled chat before running it.');
        if (!task.chatId) host.updateChat(chat.id, { title: task.name });
        const sent = await host.deliver(chat.id, {
          text: await this.scheduledText(task), requestId: run.id, agent: task.agent, model: task.model, effort: task.effort,
          ...(task.options ? { options: { ...task.options } } : {}), ...(task.approval ? { approval: task.approval } : {}),
        }, { wait: true });
        const end = host.facts(host.entry(chat.id)).findLast(record => record.type === 'turn-end' && record.turn === sent.turn);
        if (end?.type === 'turn-end') {
          this.inner.finish(run.id, end.status, end.error?.message ?? null, sent.turn, this.scheduleReply(host.entry(chat.id), sent.turn));
        }
        return { chatId: chat.id, turn: sent.turn };
      },
      recover: run => {
        const entry = run.chatId ? host.entries.get(run.chatId) : undefined;
        const records = entry ? host.facts(entry) : [];
        const sent = records.find((record): record is Of<'turn'> => record.type === 'turn' && record.requestId === run.id);
        let turn = run.turn ?? sent?.turn ?? null;
        // Stable continuation ids recover the link even if the app stopped before saving its dispatch receipt.
        for (const record of records) if (record.type === 'turn' && record.requestId === `resume:${turn}`) turn = record.turn;
        const end = records.findLast(record => record.type === 'turn-end' && record.turn === turn);
        const ended = end?.type === 'turn-end' && end.status === 'completed';
        return {
          turn, status: end?.type === 'turn-end' ? end.status : 'interrupted', endedAt: end?.at ?? new Date().toISOString(),
          // An Important updates run's decision, read from its answer; one cut short triggers a notification.
          ...(run.notifications === 'important' ? (ended && entry && turn ? scheduledResult(this.scheduleReply(entry, turn)) : { important: true, notificationMessage: null }) : {}),
          error: end?.type === 'turn-end' ? end.error?.message ?? null : 'Poly stopped before this scheduled dispatch was confirmed.',
        };
      },
      changed: () => {
        for (const entry of host.entries.values()) if (this.inner?.projection(entry.id)) host.markSummaryPending(entry);
        host.onIndex();
      },
    });
  }

  start(): void { this.inner.start(); }
  close(): void { this.inner.close(); }
  snapshot() { return this.inner.snapshot(); }
  save(input: ScheduleInput, id?: string) { return this.inner.save(input, id); }
  pause(id: string, paused: boolean) { return this.inner.pause(id, paused); }
  remove(id: string) { return this.inner.remove(id); }
  run(id: string) { return this.inner.run(id); }
  projection(chatId: string) { return this.inner.projection(chatId); }
  runForTurn(chatId: string, turnId: string | null) { return this.inner.runForTurn(chatId, turnId); }
  follow(chatId: string, turnId: string, next: string) { this.inner.follow(chatId, turnId, next); }
  attention(chatId: string) { this.inner.attention(chatId); }

  /** Saves the chat's scheduled tasks into its meta while it is archived or deleted. */
  hold(entry: ChatEntry): void {
    const tasks = this.inner.snapshot().tasks.filter(task => task.chatId === entry.id);
    if (!tasks.length) return;
    for (const task of tasks) this.inner.remove(task.id);
    this.host.setMeta(entry, { heldSchedules: [...(entry.meta.heldSchedules ?? []), ...tasks] });
  }

  /** Restores scheduled tasks held by `hold` on unarchive or undo-delete. */
  release(entry: ChatEntry): void {
    const held = entry.meta.heldSchedules ?? [];
    if (!held.length) return;
    const left = held.filter(task => {
      try { this.inner.restore(task); return false; } catch (error) {
        this.host.notice(entry, `Poly could not put back the scheduled task "${task.name}": ${(error as Error).message}`);
        return true;
      }
    });
    this.host.setMeta(entry, { heldSchedules: left });
  }

  onTurnEnd(entry: ChatEntry, turn: string, outcome: ReturnType<Turn['end']> | null): void {
    if (!outcome) return;
    const record = this.host.facts(entry).find(item => item.type === 'turn' && item.turn === turn);
    const reply = this.scheduleReply(entry, turn);
    if (record?.type === 'turn' && record.requestId) this.inner.finish(record.requestId, outcome.status, outcome.error?.message ?? null, turn, reply);
    this.inner.completeTurn(entry.id, turn, outcome.status, outcome.error?.message ?? null, reply);
  }

  /**
   * What a scheduled run sends: the task's prompt; with Important updates, followed by the user's
   * Scheduled task updates prompt (Settings › Prompts), as the user's own command where the task's agent has its skill
   * (`/poly-scheduled` leading the message for Claude Code; `$poly-scheduled` after the prompt for Codex), else its words.
   */
  private async scheduledText(task: ScheduledTask): Promise<string> {
    if (task.notifications !== 'important') return task.prompt;
    const prompts = await import(new URL('../final-machines/prompts.ts', import.meta.url).href).catch(() => null) as {
      polyPrompts?: () => ({ id: string; on: boolean; text: string } & Partial<Record<'claude' | 'codex', boolean>>)[];
    } | null;
    let own: ({ id: string; on: boolean; text: string } & Partial<Record<'claude' | 'codex', boolean>>) | undefined;
    try { own = prompts?.polyPrompts?.().find(prompt => prompt.id === 'scheduled'); } catch { own = undefined; }
    if (!own?.on) return task.prompt;
    if (task.agent === 'claude' && own.claude) return `/poly-scheduled ${task.prompt}`;
    if (task.agent === 'codex' && own.codex) return `${task.prompt}\n\n$poly-scheduled`;
    return `${task.prompt}\n\n${own.text}`;
  }

  /** A scheduled run's answer, its last reply in its turn, for the decision an Important updates run ends with. */
  scheduleReply(entry: ChatEntry, turn: string): string | null {
    const index = this.host.chatIndex(entry);
    const reply = index.facts.findLast(record => record.type === 'message' && record.role === 'assistant' && record.turn === turn);
    return reply ? (index.one(reply.seq) as Of<'message'>).text : null;
  }
}
