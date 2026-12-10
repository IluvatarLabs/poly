// Chat-to-chat messages, switched on or off per CLI (Settings, Agents): the Poly chats MCP server
// (`chats-mcp.ts`) in the CLI's own MCP settings, written and removed by the CLI's own means as the computer-use presets
// are (`cua.ts`, `applyPresetToHarness`: `claude mcp add-json` and `remove` at the user's level, Codex's
// `config/batchWrite`, `agy mcp add` and `remove`); for any other agent, which speaks ACP, in its sessions' own
// `mcpServers`, the switch kept in the data folder (`acp-mcp.ts`). Nothing of it reaches a CLI the person did not switch it
// on for.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexHome } from '../../server/explorer.ts';
import { PolyError } from '../contract.ts';
import { harnessAcp } from '../providers.ts';
import type { AcpMcpServer } from '../worker-types.ts';
import { acpMcpAgents, acpMcpOn, setAcpMcp } from './acp-mcp.ts';
import { parse as parseToml } from 'smol-toml';
import { MCP_NODE, applyPresetToHarness, readCodexState } from './cua.ts';
import type { CodexRunner, IntegrationInput, IntegrationPrograms } from './integrations.ts';
import { claudeJsonFile, readAntigravityMcpServers, readClaudeMcpServers } from './mcp.ts';

export const CHATS_SERVER = 'poly-chats';

/** The server's script, through the snapshot's `current` link where the engine runs from one, as `cua.ts` gives `poly-cua`. */
const CHATS_MCP_SCRIPT = (() => {
  const own = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'chats-mcp.ts');
  const root = path.resolve(path.dirname(own), '..', '..');
  const current = path.join(path.dirname(root), 'current');
  try {
    return fs.realpathSync(current) === fs.realpathSync(root) ? path.join(current, path.relative(root, own)) : own;
  } catch {
    return own;
  }
})();

const SPEC = {
  serverName: CHATS_SERVER,
  // Codex passes a server few of its own variables unless its entry names them; Claude Code and Antigravity pass all.
  mcpConfig: { command: MCP_NODE, args: [CHATS_MCP_SCRIPT], env_vars: ['POLY_CHAT', 'POLY_MAILBOX'] },
};

/**
 * For each CLI: whether the server is in its MCP settings and on; null where the CLI is not installed or could not be read.
 * Each ACP agent switched on is there too, true (one absent is off).
 */
export type ChatsState = Record<'claude' | 'codex' | 'antigravity', boolean | null> & Record<string, boolean | null>;

/** The server as an ACP session is given it (`mcpServers`), speaking for the chat `chat` (its id and token) into `mailbox`. */
export function chatsServer(chat: string, mailbox: string): AcpMcpServer {
  return { name: CHATS_SERVER, command: SPEC.mcpConfig.command, args: [...SPEC.mcpConfig.args], env: [{ name: 'POLY_CHAT', value: chat }, { name: 'POLY_MAILBOX', value: mailbox }] };
}

async function chatsState(cwd: string, programs: IntegrationPrograms, withCodex?: CodexRunner): Promise<ChatsState> {
  const on = (servers: { name: string; enabled?: boolean }[]) => servers.some(server => server.name === CHATS_SERVER && server.enabled !== false);
  const codex = await readCodexState(programs.codex, cwd, withCodex);
  const codexServers = codex.config?.config.mcp_servers;
  const entry = codexServers && typeof codexServers === 'object' ? (codexServers as Record<string, unknown>)[CHATS_SERVER] : undefined;
  return {
    claude: programs.claude ? on(readClaudeMcpServers(cwd).servers) : null,
    codex: codex.config ? Boolean(entry && typeof entry === 'object' && (entry as { enabled?: unknown }).enabled !== false) : null,
    antigravity: programs.antigravity ? on(readAntigravityMcpServers().servers) : null,
    ...Object.fromEntries(acpMcpAgents('chats').map(agent => [agent, true])),
  };
}

export async function chatsAction(cwd: string, input: IntegrationInput, programs: IntegrationPrograms, withCodex?: CodexRunner): Promise<ChatsState> {
  if (input.action === 'list') return chatsState(cwd, programs, withCodex);
  if (input.action !== 'set') throw new PolyError('invalid', 'Choose list or set.');
  if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose on or off.');
  const agent = input.agent as string | undefined;
  if (agent === 'claude' || agent === 'codex' || agent === 'antigravity') await applyPresetToHarness(agent, SPEC, input.enabled, cwd, programs, withCodex);
  else if (typeof agent === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(agent) && agent !== 'all') {
    // Pi takes no MCP server from a client (pi-acp: `mcpCapabilities` off, its `session/new` drops `mcpServers`).
    if (input.enabled && harnessAcp(agent).clientMcp === false) throw new PolyError('invalid', 'Pi takes no MCP servers from Poly, so it cannot message other chats.');
    setAcpMcp('chats', agent, input.enabled);
  } else throw new PolyError('invalid', 'Choose an agent.');
  return chatsState(cwd, programs, withCodex);
}

/** A file's stamp, its inode, size and time, by `stat` alone; `-` where it is not there. */
function stamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return '-';
  }
}

/** Each answer of `chatsOn`, by its CLI and folder, with the stamps of the files it was read from. */
const switchReads = new Map<string, { stamps: string; on: boolean }>();

/**
 * Whether the CLI an agent runs has the Poly chats server switched on, read from that CLI's own settings as `chatsState`
 * reads them, at the moment a chat's process starts (`src/engine.ts`, `spawn`) and at each request it makes
 * (`mailbox-service.ts`): Claude Code's servers for the folder (its user and local entries in `.claude.json`, the
 * project's `.mcp.json`); Codex's `config.toml` in its home, where `config/batchWrite` writes the entry; Antigravity's
 * `mcp_config.json`. Each is read again only once a file's stamp changes. Any other agent's, its switch in the data
 * folder (`acp-mcp.ts`), off for one that takes no client's MCP servers (Pi). A file that cannot be read is off.
 */
export function chatsOn(agent: string, cwd: string): boolean {
  if (agent !== 'claude' && agent !== 'codex' && agent !== 'antigravity') return harnessAcp(agent).clientMcp !== false && acpMcpOn('chats', agent);
  const project = path.resolve(cwd) === path.resolve(os.homedir()) ? null : cwd;
  const files = agent === 'claude' ? [claudeJsonFile(), ...(project ? [path.join(project, '.mcp.json')] : [])]
    : agent === 'codex' ? [path.join(codexHome(), 'config.toml')]
      : agent === 'antigravity' ? [path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json')]
        : [];
  if (!files.length) return false;
  const key = `${agent}\0${agent === 'claude' ? cwd : ''}`;
  const stamps = files.map(stamp).join(' ');
  const kept = switchReads.get(key);
  if (kept?.stamps === stamps) return kept.on;
  const named = (servers: { name: string; enabled?: boolean }[]) => servers.some(server => server.name === CHATS_SERVER && server.enabled !== false);
  let on = false;
  try {
    if (agent === 'claude') on = named(readClaudeMcpServers(cwd).servers);
    else if (agent === 'antigravity') on = named(readAntigravityMcpServers().servers);
    else {
      const servers = parseToml(fs.readFileSync(files[0], 'utf8')).mcp_servers;
      const entry = servers && typeof servers === 'object' ? (servers as Record<string, unknown>)[CHATS_SERVER] : undefined;
      on = Boolean(entry && typeof entry === 'object' && (entry as { enabled?: unknown }).enabled !== false);
    }
  } catch {
    on = false;
  }
  switchReads.set(key, { stamps, on });
  return on;
}
