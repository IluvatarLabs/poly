// Poly's own MCP servers (Message other chats, `chats-mcp.ts`; computer use, `cua-mcp.ts`; NOCA controllers,
// `noca-mcp.ts`) for the ACP agents a person switched them on for. An ACP agent takes a client's MCP servers in its
// session's `mcpServers` (the protocol's `session-setup.mdx`: every agent takes stdio ones), so the switch is kept
// here, in the data folder's `acp-mcp.json` (`{ chats: [...], cua: [...], 'noca-controllers': [...] }`), and each
// session it opens or loads is given the server (`acp.ts` `runAcp`, `src/engine.ts` `spawn`). Nothing of it reaches an
// agent the person did not switch it on for, nor any agent's own files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeJson } from '../log.ts';

export type AcpMcpKind = 'chats' | 'cua' | 'noca-controllers';

/** The data folder's file, as the engine finds its data folder (`server/main.ts`, `server/stdio.ts`). */
const file = (): string => path.join(path.resolve(process.env.POLY_DATA || path.join(os.homedir(), '.poly')), 'acp-mcp.json');

/** The switches as kept, an id list for each kind; a file of another shape is read as none switched on. */
function read(): Record<AcpMcpKind, string[]> {
  let saved: unknown = null;
  try { saved = readJson(file()); } catch { saved = null; }
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  const kept = saved && typeof saved === 'object' ? saved as Record<string, unknown> : {};
  return { chats: list(kept.chats), cua: list(kept.cua), 'noca-controllers': list(kept['noca-controllers']) };
}

/** The ACP agents that have the server switched on. */
export function acpMcpAgents(kind: AcpMcpKind): string[] {
  return read()[kind];
}

/** Whether the ACP agent has the server switched on. */
export function acpMcpOn(kind: AcpMcpKind, agent: string): boolean {
  return read()[kind].includes(agent);
}

/** Switches the server on or off for the ACP agent: its next session (or the next its next process loads) takes it. */
export function setAcpMcp(kind: AcpMcpKind, agent: string, on: boolean): void {
  const all = read();
  const rest = all[kind].filter(item => item !== agent);
  all[kind] = on ? [...rest, agent] : rest;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  writeJson(file(), all);
}
