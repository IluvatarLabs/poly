import type { EventItem } from '../worker-types.ts';

declare module '../worker-types.ts' {
  interface EventItem { commandActions?: { type: string; path?: string }[] }
}
declare module '../turn.ts' {
  interface OpenStep { sourceReads?: string[] }
}

// Codex v2 CommandAction::Read is the CLI's own interpretation, never a shell parser in Poly.
// Keep presentation metadata separate from input: brief.ts serializes input for a switch.
export function codexSourceReads(item: EventItem): { sourceReads?: string[] } {
  const paths = Array.isArray(item.commandActions) ? item.commandActions
    .filter(action => action.type === 'read' && typeof action.path === 'string' && action.path)
    .map(action => action.path as string) : [];
  return paths.length ? { sourceReads: [...new Set(paths)] } : {};
}
