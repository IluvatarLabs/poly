import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Orca ssh-config-parser/ssh-config-include-expander: list concrete Host aliases,
// expand Include, and let OpenSSH resolve the chosen alias, not a second SSH client.
export async function discoverHosts(): Promise<{ hosts: string[]; warnings: string[] }> {
  const hosts = new Set<string>(), warnings = new Set<string>(), visited = new Set<string>();
  const words = (line: string): string[] => {
    const tokens: string[] = []; let word = '', quoted = false;
    for (let at = 0; at < line.length; at++) {
      const char = line[at];
      if (char === '\\' && line[at + 1] === '"') { word += '"'; at++; }
      else if (char === '"') quoted = !quoted;
      else if (char === '#' && !quoted) break;
      else if (/\s/.test(char) && !quoted) { if (word) tokens.push(word); word = ''; }
      else word += char;
    }
    if (word) tokens.push(word);
    return tokens;
  };
  const read = async (file: string, root: string): Promise<void> => {
    let real: string;
    try { real = await fs.realpath(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (visited.has(real)) return;
    visited.add(real);
    if ((await fs.stat(real)).size > 1024 * 1024) throw new Error(`SSH configuration exceeds 1 MiB: ${file}`);
    for (const line of (await fs.readFile(real, 'utf8')).split(/\r?\n/)) {
      const directive = /^\s*([^=\s#]+)(?:\s*=\s*|\s+)(.*)$/.exec(line);
      if (!directive) continue;
      const key = directive[1].toLowerCase(), values = words(directive[2]);
      if (key === 'host') for (const name of values) {
        if (name && !/[!*?\s\0]/.test(name) && !name.startsWith('-')) hosts.add(name);
      }
      if (key !== 'include') continue;
      for (let pattern of values) {
        pattern = pattern.replace(/^~(?=\/|$)/, os.homedir()).replace(/\$\{([^}]+)\}/g, (_, name: string) => process.env[name] ?? `\${${name}}`);
        if (/%|\$\{/.test(pattern) || pattern.startsWith('~')) {
          warnings.add(`An Include needs host-dependent or unavailable expansion: ${pattern}`); continue;
        }
        for await (const included of fs.glob(path.resolve(root, pattern))) await read(included, root);
      }
    }
  };
  await read(path.join(os.homedir(), '.ssh/config'), path.join(os.homedir(), '.ssh'));
  await read('/etc/ssh/ssh_config', '/etc/ssh');
  return { hosts: [...hosts].sort((a, b) => a.localeCompare(b)), warnings: [...warnings] };
}
