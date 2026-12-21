// Shared stdio JSON-RPC 2.0 MCP server helper for Poly's standalone Node MCP bridges
// (`chats-mcp.ts`, `cua-mcp.ts`, `noca-mcp.ts`). Zero network imports; line-delimited stdio only.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpStdioOptions {
  name: string;
  version: string;
  tools: readonly unknown[] | (() => readonly unknown[]);
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export const textResult = (words: string, isError = false): Record<string, unknown> => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: 'text', text: words }],
});

/** True when `import.meta.url` is the executed entry module (resolving symlinks such as snapshot `current` links). */
export function isMainModule(metaUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

function writeJsonRpc(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
}

export function serveMcpStdio(options: McpStdioOptions): void {
  const handle = async (msg: JsonRpcRequest): Promise<void> => {
    const { id, method } = msg;
    if (!method || id === undefined) return;
    if (method === 'initialize') {
      const asked = msg.params?.protocolVersion;
      writeJsonRpc({
        id,
        result: {
          protocolVersion: typeof asked === 'string' && asked ? asked : '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: options.name, version: options.version },
        },
      });
      return;
    }
    if (method === 'ping') {
      writeJsonRpc({ id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      const tools = typeof options.tools === 'function' ? options.tools() : options.tools;
      writeJsonRpc({ id, result: { tools } });
      return;
    }
    if (method === 'tools/call') {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const raw = msg.params?.arguments;
      const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      writeJsonRpc({ id, result: await options.callTool(name, args) });
      return;
    }
    writeJsonRpc({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  };

  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeJsonRpc({ id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      writeJsonRpc({ id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const req = parsed as JsonRpcRequest;
    void handle(req).catch(error => {
      if (req.id !== undefined) {
        writeJsonRpc({
          id: req.id,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    });
  });
}
