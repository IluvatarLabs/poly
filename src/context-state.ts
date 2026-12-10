// Provider context readings (context-state.mjs). A reading is a snapshot of one request, never the outbound prompt or
// cumulative token use.
import type { Agent, ContextReading, Spend } from './contract.ts';
import type { ContextObservation, RunMetadata } from './worker-types.ts';

const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/** The reading a metadata message carries, or null. Codex's token usage gives only its last request's input. */
export function contextReading(provider: Agent, metadata: RunMetadata, observedAt: string): ContextObservation | null {
  const raw = metadata.contextUsage;
  if (raw) {
    const reading: ContextObservation = {
      used: tokenCount(raw.used),
      capacity: tokenCount(raw.capacity),
      // The CLI's own figure, as its adapter reported it: carried, never computed here.
      ...(typeof raw.percent === 'number' && Number.isFinite(raw.percent) ? { percent: raw.percent } : {}),
      ...(raw.sense === 'left' || raw.sense === 'used' ? { sense: raw.sense } : {}),
      ...(tokenCount(raw.lastRequestInput) !== null ? { lastRequestInput: raw.lastRequestInput } : {}),
      estimated: raw.estimated === true,
      // Passed on as reported, like the other fields; every adapter names its source.
      source: raw.source as string,
      windowKind: raw.windowKind || 'model',
      observedAt,
      model: raw.model || null,
      ...(tokenCount(raw.cacheTtlMs) !== null ? { cacheTtlMs: raw.cacheTtlMs } : {}),
    };
    return reading;
  }
  const usage = metadata.usage as { last?: { inputTokens?: unknown }; modelContextWindow?: unknown } | undefined;
  if (!usage) return null;
  if (provider === 'codex' && (usage.last || tokenCount(usage.modelContextWindow) !== null)) {
    return {
      used: null,
      capacity: tokenCount(usage.modelContextWindow),
      lastRequestInput: tokenCount(usage.last?.inputTokens),
      source: 'codex-token-usage',
      observedAt,
      note: 'Last request input is not the entire native context.',
    };
  }
  return null;
}

type ClaudeUsage = {
  input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null;
};

/** One main-agent Claude request's input, with the cache TTL that request reported. Null when a count is missing. */
export function claudeRequestContext(usage: ClaudeUsage | null | undefined): Omit<ContextObservation, 'observedAt'> | null {
  if (!usage) return null;
  const parts = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(tokenCount);
  if (parts.some(part => part === null)) return null;
  const created = usage.cache_creation;
  const cacheTtlMs = (created?.ephemeral_5m_input_tokens ?? 0) > 0 ? 300_000 : (created?.ephemeral_1h_input_tokens ?? 0) > 0 ? 3_600_000 : null;
  return {
    used: null,
    lastRequestInput: (parts as number[]).reduce((sum, part) => sum + part, 0),
    source: 'claude-last-request-input',
    estimated: false,
    windowKind: 'model',
    ...(cacheTtlMs ? { cacheTtlMs } : {}),
  } as Omit<ContextObservation, 'observedAt'>;
}

/**
 * An ACP agent's `usage_update` as the meter reads it: `used` of `size` tokens, the percentage used computed from them (the
 * protocol gives no figure of its own), and its cost where it sends one; null where it names no counts.
 */
export function acpContext(update: { used?: unknown; size?: unknown; cost?: unknown }): { context: ContextReading | null; spend: Spend | null } {
  const used = tokenCount(update.used);
  const size = tokenCount(update.size);
  const context = used !== null && size !== null
    ? { used, window: size, percent: size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : null, sense: size > 0 ? 'used' as const : null }
    : null;
  const cost = update.cost as { amount?: unknown; currency?: unknown } | null | undefined;
  const spend = typeof cost?.amount === 'number' && Number.isFinite(cost.amount) && typeof cost.currency === 'string'
    ? { cost: { amount: cost.amount, currency: cost.currency }, unpriced: null, tokens: null } : null;
  return { context, spend };
}
