// One turn's usage from the agents' own counters (the arithmetic of reference `src/ledger.ts:31-118`, task-ledger.mjs
// normalizeUsage). A value an agent did not report stays null, never zero.
import type { Agent, Usage } from './contract.ts';

const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'costUSD'] as const;
type Field = (typeof FIELDS)[number];
const numeric = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
export const unknownUsage = (): Usage => ({ input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, costUSD: null });
const known = (usage: Usage | null): Usage | null => (usage && FIELDS.some(field => usage[field] !== null) ? usage : null);

type RawUsage = Record<string, unknown> & {
  modelUsage?: Record<string, Record<string, unknown>>;
  pendingUsage?: Record<string, unknown>;
  total?: Record<string, unknown>;
  partial?: boolean;
};

/**
 * What the agent reported, as this turn's usage and its session's counters after it. `input` is what was read fresh,
 * without cache reads. `previous` is the session's counters before this turn: null for a new session (nothing yet), or
 * a reading with nulls where the earlier counters are unknown, which leaves those fields unknown.
 */
export function turnUsage(agent: Agent, raw: unknown, previous: Usage | null): { usage: Usage; totals: Usage | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const usage = raw as RawUsage;
  const tokens = unknownUsage();
  let totals: Usage | null = null;
  const models = usage.modelUsage && typeof usage.modelUsage === 'object' ? Object.values(usage.modelUsage) : [];
  // A missing earlier counter gives no baseline, and a counter that went down is a reset, not negative use.
  const sinceEarlier = (total: number | null, key: Field): number | null => {
    if (total === null || (previous && previous[key] == null)) return null;
    const delta = total - (previous?.[key] ?? 0);
    return delta >= 0 ? delta : null;
  };

  if (agent === 'claude' && models.some(model => numeric(model?.inputTokens) !== null || numeric(model?.outputTokens) !== null)) {
    // modelUsage is the session's cumulative counter across the whole query pipeline, including subagents and
    // compaction. It is preferred, and never added to the main loop's per-turn usage.
    const keys: Record<Field, string> = {
      input: 'inputTokens', output: 'outputTokens', cacheRead: 'cacheReadInputTokens', cacheWrite: 'cacheCreationInputTokens',
      reasoning: 'thinkingTokens', costUSD: 'costUSD',
    };
    const sums = unknownUsage();
    for (const field of FIELDS) {
      const values = models.map(model => numeric(model?.[keys[field]])).filter((value): value is number => value !== null);
      // A field some models left out cannot be differenced safely against an earlier total.
      let total = values.length === models.length ? values.reduce((sum, value) => sum + value, 0) : null;
      if (usage.pendingUsage && field !== 'costUSD') {
        const pending = numeric(usage.pendingUsage[keys[field]]);
        total = total !== null && pending !== null ? total + pending : null;
      }
      sums[field] = total;
      tokens[field] = sinceEarlier(total, field);
    }
    // Messages seen so far are a lower bound, not a total the next turn could start from.
    if (usage.pendingUsage) tokens.costUSD = null;
    else totals = sums;
  } else if (typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number') {
    // Claude's main-loop counts for this turn alone.
    tokens.input = numeric(usage.input_tokens);
    tokens.output = numeric(usage.output_tokens);
    tokens.cacheRead = numeric(usage.cache_read_input_tokens);
    tokens.cacheWrite = numeric(usage.cache_creation_input_tokens);
  } else if (usage.total && typeof usage.total === 'object') {
    // Codex's thread total, whose input includes the cache reads.
    const total = usage.total;
    totals = {
      input: numeric(total.inputTokens), output: numeric(total.outputTokens), cacheRead: numeric(total.cachedInputTokens),
      cacheWrite: numeric(total.cacheWriteInputTokens), reasoning: numeric(total.reasoningOutputTokens), costUSD: null,
    };
    const input = sinceEarlier(totals.input, 'input');
    const cacheRead = sinceEarlier(totals.cacheRead, 'cacheRead');
    tokens.input = input === null || cacheRead === null || input < cacheRead ? null : input - cacheRead;
    tokens.output = sinceEarlier(totals.output, 'output');
    tokens.cacheRead = cacheRead;
    tokens.cacheWrite = sinceEarlier(totals.cacheWrite, 'cacheWrite');
    tokens.reasoning = sinceEarlier(totals.reasoning, 'reasoning');
  } else if (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number') {
    // ACP `session/prompt` per-turn usage (e.g. Antigravity's `inputTokens`, `outputTokens`, `cachedReadTokens`, `thoughtTokens`).
    tokens.input = numeric(usage.inputTokens);
    tokens.output = numeric(usage.outputTokens);
    tokens.cacheRead = numeric(usage.cachedReadTokens);
    tokens.cacheWrite = numeric(usage.cachedWriteTokens);
    tokens.reasoning = numeric(usage.thoughtTokens);
  }
  return { usage: tokens, totals: known(totals) };
}
