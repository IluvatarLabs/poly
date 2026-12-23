// Customize: the CLIs' own skills, commands, sub-agents, hooks and instructions in one list for each agent, each
// opened in Poly's editor by its file, with skill toggling, Codex hook trust, and creating new items where each CLI
// looks for them. Storage is each CLI's own: Claude Code's under its home and the
// project's `.claude/`, read from its files; Codex's skills and hooks by its own `skills/list` and `hooks/list`, its
// sub-agents from each layer's `agents/` and `[agents.*]`, its instructions `AGENTS.md`. Nothing here holds a credential.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reviewCodexHooks, type CodexClient } from '../codex.ts';
import type { HookInventory } from '../contract.ts';
import { PolyError } from '../contract.ts';
import { modeOf, writeFileAtomic } from '../log.ts';
import { revealInFileManager } from '../platform/index.ts';
import { agentConfigFiles, antigravityCliHome, antigravityConfigHome, claudeHome, codexHome, kiloHome, opencodeHome, piHome } from '../../server/explorer.ts';
import { removePolySkill, writePolySkill } from './prompts.ts';

export type CustomKind = 'skill' | 'command' | 'agent' | 'hook' | 'instructions';
export type CustomLevel = 'user' | 'project' | 'local' | 'managed' | 'plugin';
export interface CustomItem {
  /** Claude Code, Codex, Antigravity, OpenCode, Kilo or Pi (`pi-acp`), by its agent id. */
  kind: CustomKind; agent: string; level: CustomLevel; name: string; description: string | null; path: string;
  /** Null where its CLI has no off: commands, sub-agents, instructions, hooks. */
  enabled: boolean | null;
  matcher?: string | null;
  /** A Codex hook's trust, as its `/hooks` page shows it; with its key and hash, which Trust writes. */
  trusted?: boolean | null; key?: string; hash?: string; pluginId?: string | null;
  trustStatus?: string; hookEnabled?: boolean; isManaged?: boolean;
}
export interface CustomizeInput { action?: string; item?: Partial<CustomItem>; enabled?: boolean; trusted?: boolean; text?: string; description?: string }

const read = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const json = (file: string): Record<string, unknown> | null => {
  const text = read(file);
  try { const value = text === null ? null : JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
};
/** A Markdown file's frontmatter, its top-level keys, each value read as YAML reads a scalar, as each CLI reads `name` and
 *  `description`: on the key's line, plain or quoted, its indented lines after it folded in; or a block (YAML 1.2 §8.1),
 *  `|` keeping its lines and `>` folding them, with its chomping (`-`, `+`) and indentation indicators. A key whose value
 *  is a list or a mapping is read as empty. */
function frontmatter(text: string | null): Record<string, string> {
  if (!text?.startsWith('---')) return {};
  const end = text.indexOf('\n---', 3);
  const lines = (end < 0 ? '' : text.slice(3, end)).split('\n').map(line => line.replace(/\r$/, ''));
  const found: Record<string, string> = {};
  for (let at = 0; at < lines.length; at++) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[at]);
    if (!match) continue;
    // The lines that belong to this key: each indented or empty, up to the next line that starts at the margin.
    const more: string[] = [];
    while (at + 1 < lines.length && (lines[at + 1].trim() === '' || /^\s/.test(lines[at + 1]))) more.push(lines[++at]);
    found[match[1]] = scalar(match[2].trim(), more);
  }
  return found;
}
// One value: `first`, what follows the key on its line, and `more`, its indented lines after it.
function scalar(first: string, more: string[]): string {
  const block = /^([|>])(?:([1-9])([-+])?|([-+])([1-9])?)?(?:\s+#.*)?$/.exec(first);
  if (block) {
    const chomp = block[3] || block[4] || '';
    const last = more.findLastIndex(line => line.trim() !== '');
    const body = more.slice(0, last + 1);
    const indent = Number(block[2] || block[5]) || (body.find(line => line.trim() !== '')?.match(/^ */)?.[0].length ?? 0);
    const kept = body.map(line => line.slice(Math.min(indent, line.match(/^ */)![0].length)));
    let value = '';
    if (block[1] === '|') value = kept.join('\n');
    else {
      // Folded: a break between two lines at the block's indentation is a space, one beside a more-indented line stays,
      // and each empty line between is a break of its own.
      let previous: 'plain' | 'indented' | null = null;
      let empty = 0;
      for (const line of kept) {
        if (line.trim() === '') { empty++; continue; }
        const indented = /^\s/.test(line);
        const folds = previous === 'plain' && !indented;
        value += previous === null ? '\n'.repeat(empty) : folds ? (empty ? '\n'.repeat(empty) : ' ') : '\n'.repeat(empty + 1);
        value += line;
        previous = indented ? 'indented' : 'plain';
        empty = 0;
      }
    }
    if (!value || chomp === '-') return value;
    return value + (chomp === '+' ? '\n'.repeat(more.length - last) : '\n');
  }
  // A list or a mapping under the key, not a value of its own.
  const firstMore = more.find(line => line.trim() !== '')?.trim() ?? '';
  if (!first && (/^-(\s|$)/.test(firstMore) || /^[^#'"][^:]*:(\s|$)/.test(firstMore))) return '';
  // Plain or quoted: the lines folded, each trimmed, a single break a space and each empty line a break; a comment
  // ends a plain value.
  const quote = first[0] === '"' || first[0] === "'" ? first[0] : '';
  const closed = quote === '"' ? /^"(?:[^"\\]|\\.)*"/ : /^'(?:[^']|'')*'/;
  const parts = [quote ? first : first.replace(/(^|\s+)#.*$/, '')];
  for (const line of more) {
    if (quote ? closed.test(parts.join(' ')) : line.trim().startsWith('#')) break;
    parts.push(quote ? line.trim() : line.trim().replace(/\s+#.*$/, ''));
  }
  let value = '';
  let empty = 0;
  for (const part of parts) {
    if (part === '') { empty++; continue; }
    value += value ? (empty ? '\n'.repeat(empty) : ' ') + part : part;
    empty = 0;
  }
  if (!quote) return value;
  const text = closed.exec(value)?.[0];
  if (!text) return value;
  if (quote === "'") return text.slice(1, -1).replaceAll("''", "'");
  try { return JSON.parse(text); } catch { return text.slice(1, -1); }
}
// Each entry of a folder, following symlinks to their targets (skills are commonly symlinked).
function entries(folder: string): { name: string; full: string; directory: boolean }[] {
  let names: string[];
  try { names = fs.readdirSync(folder); } catch { return []; }
  return names.filter(name => !name.startsWith('.')).sort().flatMap(name => {
    const full = path.join(folder, name);
    try { return [{ name, full, directory: fs.statSync(full).isDirectory() }]; } catch { return []; }
  });
}
const markdownIn = (folder: string, prefix = ''): { name: string; full: string }[] => entries(folder).flatMap(entry =>
  entry.directory ? markdownIn(entry.full, `${prefix}${entry.name}:`) : entry.name.endsWith('.md') ? [{ name: `${prefix}${entry.name.slice(0, -3)}`, full: entry.full }] : []);

/** Claude Code's `skillOverrides` as it merges its settings (local over project over user), for a skill's on or off. */
function claudeOverrides(project: string | null): Record<string, string> {
  const layers = [path.join(claudeHome(), 'settings.json'), ...(project ? [path.join(project, '.claude', 'settings.json'), path.join(project, '.claude', 'settings.local.json')] : [])];
  return Object.assign({}, ...layers.map(file => (json(file)?.skillOverrides ?? {}) as Record<string, string>));
}

function claudeItems(project: string | null): CustomItem[] {
  const home = claudeHome();
  const places: [CustomLevel, string][] = [['user', home], ...(project ? [['project', path.join(project, '.claude')]] as [CustomLevel, string][] : [])];
  const overrides = claudeOverrides(project);
  const items: CustomItem[] = [];
  for (const [level, root] of places) {
    for (const entry of entries(path.join(root, 'skills')).filter(entry => entry.directory)) {
      const file = path.join(entry.full, 'SKILL.md');
      const text = read(file);
      if (text === null) continue;
      const meta = frontmatter(text);
      const name = meta.name || entry.name;
      items.push({ kind: 'skill', agent: 'claude', level, name, description: meta.description || null, path: file, enabled: overrides[name] !== 'off' });
    }
    for (const command of markdownIn(path.join(root, 'commands'))) {
      items.push({ kind: 'command', agent: 'claude', level, name: `/${command.name}`, description: frontmatter(read(command.full)).description || null, path: command.full, enabled: null });
    }
    for (const agent of markdownIn(path.join(root, 'agents'))) {
      const meta = frontmatter(read(agent.full));
      items.push({ kind: 'agent', agent: 'claude', level, name: meta.name || agent.name, description: meta.description || null, path: agent.full, enabled: null });
    }
  }
  // Hooks: the `hooks` key of each settings file, one row a command (code.claude.com `docs/en/hooks`).
  const settings: [CustomLevel, string][] = [['user', path.join(home, 'settings.json')],
    ...(project ? [['project', path.join(project, '.claude', 'settings.json')], ['local', path.join(project, '.claude', 'settings.local.json')]] as [CustomLevel, string][] : [])];
  for (const [level, file] of settings) {
    const hooks = json(file)?.hooks;
    if (!hooks || typeof hooks !== 'object') continue;
    for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
      for (const group of Array.isArray(groups) ? groups as { matcher?: unknown; hooks?: unknown }[] : []) {
        for (const hook of Array.isArray(group?.hooks) ? group.hooks as { type?: unknown; command?: unknown; prompt?: unknown }[] : []) {
          const said = typeof hook?.command === 'string' ? hook.command : typeof hook?.prompt === 'string' ? hook.prompt : String(hook?.type ?? '');
          items.push({ kind: 'hook', agent: 'claude', level, name: event, description: said || null, path: file, enabled: null, matcher: typeof group.matcher === 'string' ? group.matcher : null });
        }
      }
    }
  }
  // Instructions (code.claude.com `docs/en/memory`): the user's and the project's, the files that are there.
  const instructions: [CustomLevel, string][] = [['user', path.join(home, 'CLAUDE.md')], ...markdownIn(path.join(home, 'rules')).map(rule => ['user', rule.full] as [CustomLevel, string]),
    ...(project ? [['project', path.join(project, 'CLAUDE.md')], ['project', path.join(project, '.claude', 'CLAUDE.md')],
      ...markdownIn(path.join(project, '.claude', 'rules')).map(rule => ['project', rule.full] as [CustomLevel, string]), ['local', path.join(project, 'CLAUDE.local.md')]] as [CustomLevel, string][] : [])];
  for (const [level, file] of instructions) {
    if (fs.existsSync(file)) items.push({ kind: 'instructions', agent: 'claude', level, name: path.relative(level === 'user' ? home : project!, file), description: null, path: file, enabled: null });
  }
  return items;
}

async function codexItems(client: CodexClient, project: string | null, cwd: string, approved?: HookInventory): Promise<{ items: CustomItem[]; warnings: string[] }> {
  const items: CustomItem[] = [];
  const warnings: string[] = [];
  const level = (scope: unknown): CustomLevel => (scope === 'repo' ? 'project' : scope === 'system' || scope === 'admin' ? 'managed' : scope === 'user' ? 'user' : 'plugin');
  const skills = await client.request<{ data: { skills: { name: string; description?: string; path?: string | null; scope?: string | null; enabled: boolean; pluginId?: string | null }[]; errors: { message: string }[] }[] }>('skills/list', { cwds: [cwd], forceReload: true });
  for (const entry of skills.data) {
    warnings.push(...entry.errors.map(error => error.message));
    for (const skill of entry.skills) {
      if (!skill.path) continue;
      items.push({ kind: 'skill', agent: 'codex', level: skill.pluginId ? 'plugin' : level(skill.scope), name: skill.name, description: skill.description || null, path: skill.path, enabled: skill.enabled });
    }
  }
  // Sub-agents: each layer's `agents/*.toml` and its `[agents.<name>]` (codex-rs `agent-roles/src/loader.rs`).
  const home = codexHome();
  const layers: [CustomLevel, string][] = [['user', home], ...(project ? [['project', path.join(project, '.codex')]] as [CustomLevel, string][] : [])];
  for (const [where, root] of layers) {
    for (const entry of entries(path.join(root, 'agents')).filter(entry => !entry.directory && entry.name.endsWith('.toml'))) {
      items.push({ kind: 'agent', agent: 'codex', level: where, name: entry.name.slice(0, -5), description: null, path: entry.full, enabled: null });
    }
  }
  try {
    const config = await client.request<{ config?: { agents?: Record<string, { description?: unknown } | null> }; origins?: Record<string, { name?: { file?: string } } | null> }>('config/read', { includeLayers: false, cwd });
    for (const [name, role] of Object.entries(config.config?.agents ?? {})) {
      if (!role || typeof role !== 'object' || items.some(item => item.kind === 'agent' && item.agent === 'codex' && item.name === name)) continue;
      const file = config.origins?.[`agents.${name}.description`]?.name?.file ?? path.join(home, 'config.toml');
      items.push({ kind: 'agent', agent: 'codex', level: file.startsWith(home) ? 'user' : 'project', name, description: typeof role.description === 'string' ? role.description : null, path: file, enabled: null });
    }
  } catch (error) { warnings.push((error as Error).message); }
  // Hooks by Codex's own `hooks/list`, with their trust, as its `/hooks` page lists them.
  try {
    const inventory = approved ?? await reviewCodexHooks(client, { cwds: [cwd] });
    for (const hook of inventory.data.flatMap(entry => entry.hooks)) {
      const level = hook.isManaged ? 'managed' : hook.pluginId ? 'plugin' : hook.sourcePath.startsWith(home) ? 'user' : 'project';
      items.push({ kind: 'hook', agent: 'codex', level, name: hook.eventName, pluginId: hook.pluginId,
        description: hook.command ?? ([hook.server, hook.tool].filter(Boolean).join(' ') || hook.handlerType), path: hook.sourcePath, enabled: null,
        matcher: typeof hook.matcher === 'string' ? hook.matcher : null, key: hook.key, hash: hook.currentHash,
        hookEnabled: hook.enabled, isManaged: hook.isManaged, trustStatus: hook.trustStatus,
        trusted: hook.enabled && !hook.isManaged ? hook.trustStatus === 'trusted' : null });
    }
    warnings.push(...inventory.data.flatMap(entry => [...entry.warnings, ...entry.errors.map(error => `${error.path}: ${error.message}`)]));
  } catch (error) { warnings.push((error as Error).message); }
  // Instructions: `AGENTS.md` and its override, in Codex's home and the project (codex-rs `core/src/project_doc.rs`).
  for (const [where, root] of [['user', home], ...(project ? [['project', project]] : [])] as [CustomLevel, string][]) {
    for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
      const file = path.join(root, name);
      if (fs.existsSync(file)) items.push({ kind: 'instructions', agent: 'codex', level: where, name, description: null, path: file, enabled: null });
    }
  }
  return { items, warnings };
}


/** Antigravity CLI's native skills, sub-agents, hooks, rules, and CLI settings (`~/.gemini/config/*`, `.agents/*`, `~/.gemini/antigravity-cli/settings.json`). */
function antigravityItems(project: string | null): CustomItem[] {
  const configHome = antigravityConfigHome();
  const cliHome = antigravityCliHome();
  const places: [CustomLevel, string][] = [['user', configHome], ...(project ? [['project', path.join(project, '.agents')]] as [CustomLevel, string][] : [])];
  const items: CustomItem[] = [];
  for (const [level, root] of places) {
    // Skills: `~/.gemini/config/skills/*/SKILL.md` and `<project>/.agents/skills/*/SKILL.md`.
    for (const entry of entries(path.join(root, 'skills')).filter(entry => entry.directory)) {
      const file = path.join(entry.full, 'SKILL.md');
      const text = read(file);
      if (text === null) continue;
      const meta = frontmatter(text);
      items.push({ kind: 'skill', agent: 'antigravity', level, name: meta.name || entry.name, description: meta.description || null, path: file, enabled: null });
    }
    // Sub-agents: `<root>/agents/*.md` and `<root>/agents/*/agent.md`.
    for (const entry of entries(path.join(root, 'agents'))) {
      if (entry.directory) {
        const file = path.join(entry.full, 'agent.md');
        const text = read(file);
        if (text === null) continue;
        const meta = frontmatter(text);
        items.push({ kind: 'agent', agent: 'antigravity', level, name: meta.name || entry.name, description: meta.description || null, path: file, enabled: null });
      } else if (entry.name.endsWith('.md')) {
        const meta = frontmatter(read(entry.full));
        items.push({ kind: 'agent', agent: 'antigravity', level, name: meta.name || entry.name.slice(0, -3), description: meta.description || null, path: entry.full, enabled: null });
      }
    }
    // Hooks: `<root>/hooks.json` (read-only view/open in editor). Each top-level key is a hook group mapping event names
    // to either flat handlers (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) or matcher groups (`PreToolUse`, `PostToolUse`).
    const hooksFile = path.join(root, 'hooks.json');
    const hooksDoc = json(hooksFile);
    if (hooksDoc) {
      for (const [hookName, rawSpec] of Object.entries(hooksDoc)) {
        if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) continue;
        const spec = rawSpec as Record<string, unknown>;
        for (const [event, list] of Object.entries(spec)) {
          if (event === 'enabled' || !Array.isArray(list)) continue;
          for (const entry of list as Record<string, unknown>[]) {
            if (!entry || typeof entry !== 'object') continue;
            if (Array.isArray(entry.hooks)) {
              for (const handler of entry.hooks as { type?: unknown; command?: unknown }[]) {
                const said = typeof handler?.command === 'string' ? handler.command : String(handler?.type ?? '');
                items.push({
                  kind: 'hook', agent: 'antigravity', level, name: `${hookName} · ${event}`, description: said || null,
                  path: hooksFile, enabled: null, matcher: typeof entry.matcher === 'string' ? entry.matcher : null,
                });
              }
            } else if (typeof entry.command === 'string' || typeof entry.type === 'string') {
              const said = typeof entry.command === 'string' ? entry.command : String(entry.type ?? '');
              items.push({
                kind: 'hook', agent: 'antigravity', level, name: `${hookName} · ${event}`, description: said || null,
                path: hooksFile, enabled: null, matcher: null,
              });
            }
          }
        }
      }
    }
  }
  // Instructions & settings: CLI `settings.json`, global/project `GEMINI.md`, global `AGENTS.md`, and `rules/*.md`.
  const settingsFile = path.join(cliHome, 'settings.json');
  if (fs.existsSync(settingsFile)) {
    items.push({ kind: 'instructions', agent: 'antigravity', level: 'user', name: 'settings.json', description: 'Antigravity CLI settings', path: settingsFile, enabled: null });
  }
  const instructions: [CustomLevel, string, string][] = [
    ['user', path.join(configHome, 'GEMINI.md'), 'GEMINI.md'],
    ['user', path.join(configHome, 'AGENTS.md'), 'AGENTS.md'],
    ...markdownIn(path.join(configHome, 'rules')).map(rule => ['user', rule.full, path.relative(configHome, rule.full)] as [CustomLevel, string, string]),
    ...(project ? [
      ['project', path.join(project, 'GEMINI.md'), 'GEMINI.md'],
      ...markdownIn(path.join(project, '.agents', 'rules')).map(rule => ['project', rule.full, path.relative(project, rule.full)] as [CustomLevel, string, string]),
    ] as [CustomLevel, string, string][] : []),
  ];
  for (const [level, file, label] of instructions) {
    if (fs.existsSync(file)) items.push({ kind: 'instructions', agent: 'antigravity', level, name: label, description: null, path: file, enabled: null });
  }
  return items;
}

// ---- OpenCode, Kilo and Pi: their own skills, commands, agents and instructions, where each looks for them -----------
// OpenCode 1.19.6: `{skill,skills}/**/SKILL.md`, `{command,commands}/**/*.md` and `{agent,agents}/**/*.md` in its global
// folder and a project's `.opencode/` (`skill/index.ts`, `config/command.ts`, `config/agent.ts`), its instructions
// `AGENTS.md` there and in the project; Kilo, its fork, the same in its own folder and `.kilo/`. (The `.claude/skills` and
// `.agents/skills` both also read are Claude Code's and Codex's, listed under those.) Pi: `skills/**/SKILL.md` and its
// prompt templates `prompts/*.md` (its commands) in its agent folder and a project's `.pi/` (pi-coding-agent
// `core/package-manager.ts`), its `AGENTS.md`. Each one's configuration file is listed with its instructions, as
// Antigravity's `settings.json` is. None of these has a skill switch or hooks of its own to list.
const OWN_ROOTS: Record<string, { home: () => string; project: string }> = {
  opencode: { home: opencodeHome, project: '.opencode' },
  kilo: { home: kiloHome, project: '.kilo' },
  'pi-acp': { home: piHome, project: '.pi' },
};
/** Files under `root` whose path from it matches `test`, at most `depth` folders down, links not followed. */
function walk(root: string, test: (relative: string) => boolean, depth = 4): string[] {
  const found: string[] = [];
  const visit = (dir: string, left: number) => {
    let list: fs.Dirent[];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of list) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && left > 0 && !entry.name.startsWith('.') && entry.name !== 'node_modules') visit(full, left - 1);
      else if (entry.isFile() && test(path.relative(root, full))) found.push(full);
    }
  };
  visit(root, depth);
  return found.sort();
}
function ownAgentItems(agent: string, project: string | null): CustomItem[] {
  const roots = OWN_ROOTS[agent];
  if (!roots) return [];
  const places: [CustomLevel, string][] = [['user', roots.home()], ...(project ? [['project', path.join(project, roots.project)]] as [CustomLevel, string][] : [])];
  const items: CustomItem[] = [];
  const md = (kind: CustomKind, level: CustomLevel, file: string, base: string) => {
    const meta = frontmatter(read(file));
    const name = kind === 'skill' ? meta.name || path.basename(path.dirname(file)) : meta.name || path.relative(base, file).replace(/\.md$/, '');
    items.push({ kind, agent, level, name, description: meta.description || null, path: file, enabled: null });
  };
  for (const [level, root] of places) {
    if (agent === 'pi-acp') {
      for (const file of walk(path.join(root, 'skills'), relative => path.basename(relative) === 'SKILL.md')) md('skill', level, file, root);
      for (const file of walk(path.join(root, 'prompts'), relative => relative.endsWith('.md'), 0)) md('command', level, file, path.join(root, 'prompts'));
      continue;
    }
    for (const folder of ['skill', 'skills']) for (const file of walk(path.join(root, folder), relative => path.basename(relative) === 'SKILL.md')) md('skill', level, file, root);
    for (const folder of ['command', 'commands']) for (const file of walk(path.join(root, folder), relative => relative.endsWith('.md'))) md('command', level, file, path.join(root, folder));
    for (const folder of ['agent', 'agents']) for (const file of walk(path.join(root, folder), relative => relative.endsWith('.md'))) md('agent', level, file, path.join(root, folder));
  }
  const instructions: [CustomLevel, string, string][] = [
    ['user', path.join(roots.home(), 'AGENTS.md'), 'AGENTS.md'],
    ...(project ? [['project', path.join(project, 'AGENTS.md'), 'AGENTS.md']] as [CustomLevel, string, string][] : []),
    ...agentConfigFiles(agent).map(file => ['user', file, path.basename(file)] as [CustomLevel, string, string]),
  ];
  for (const [level, file, label] of instructions) {
    if (fs.existsSync(file)) items.push({ kind: 'instructions', agent, level, name: label, description: null, path: file, enabled: null });
  }
  return items;
}

/** The whole list for a folder (`cwd`, the project's primary, or the home folder where none: then there is no project level). */
export async function customizations(cwd: string, client: CodexClient | null, approved?: HookInventory): Promise<{ items: CustomItem[]; warnings: string[] }> {
  const project = path.resolve(cwd) === os.homedir() ? null : cwd;
  const claude = claudeItems(project);
  const antigravity = antigravityItems(project);
  const own = Object.keys(OWN_ROOTS).flatMap(agent => ownAgentItems(agent, project));
  if (!client) return { items: [...claude, ...antigravity, ...own], warnings: ['Codex is not installed, so its skills, sub-agents and hooks are not listed.'] };
  const codex = await codexItems(client, project, cwd, approved);
  return { items: [...claude, ...codex.items, ...antigravity, ...own], warnings: codex.warnings };
}

/** Claude Code's settings file written whole, as its own writer writes it: JSON with two spaces, renamed into place. */
function writeSettings(file: string, change: (settings: Record<string, unknown>) => void): void {
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const there = json(file);
    if (!there) throw new PolyError('invalid', `${file} is not JSON Poly can change. Fix it in the editor first.`);
    settings = there;
  }
  change(settings);
  replaceFile(file, `${JSON.stringify(settings, null, 2)}\n`);
}

/** A file written whole and renamed into place, keeping the mode it had (a settings file holding a key is 0600: `permissions.ts`). */
function replaceFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, text, { mode: modeOf(file) });
}

// A new file's location, where its CLI looks for one of its kind, and what it starts with: the
// frontmatter the CLI requires, else nothing.
function placeFor(item: Partial<CustomItem>, project: string | null): { file: string; text: string } {
  const name = String(item.name ?? '').replace(/^\//, '').trim();
  if (item.kind !== 'instructions' && !/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) throw new PolyError('invalid', 'Name it with letters, digits, dots, dashes or underscores.');
  const projectLevel = item.level === 'project' || item.level === 'local';
  if (projectLevel && !project) throw new PolyError('invalid', 'Choose a project to make it in.');
  const claudeRoot = projectLevel ? path.join(project!, '.claude') : claudeHome();
  const head = (extra = '') => `---\nname: ${name}\ndescription: ""\n${extra}---\n\n`;
  if (item.agent === 'claude') {
    if (item.kind === 'skill') return { file: path.join(claudeRoot, 'skills', name, 'SKILL.md'), text: head() };
    if (item.kind === 'command') return { file: path.join(claudeRoot, 'commands', `${name}.md`), text: '' };
    if (item.kind === 'agent') return { file: path.join(claudeRoot, 'agents', `${name}.md`), text: head() };
    if (item.kind === 'instructions') return { file: item.level === 'local' ? path.join(project!, 'CLAUDE.local.md') : projectLevel ? path.join(project!, 'CLAUDE.md') : path.join(claudeHome(), 'CLAUDE.md'), text: '' };
  }
  if (item.agent === 'codex') {
    const codexRoot = projectLevel ? path.join(project!, '.codex') : codexHome();
    if (item.kind === 'skill') return { file: path.join(projectLevel ? path.join(project!, '.agents') : path.join(os.homedir(), '.agents'), 'skills', name, 'SKILL.md'), text: head() };
    if (item.kind === 'agent') return { file: path.join(codexRoot, 'agents', `${name}.toml`), text: '' };
    if (item.kind === 'instructions') return { file: path.join(projectLevel ? project! : codexHome(), 'AGENTS.md'), text: '' };
  }
  if (item.agent === 'antigravity') {
    const agyRoot = projectLevel ? path.join(project!, '.agents') : antigravityConfigHome();
    if (item.kind === 'skill') return { file: path.join(agyRoot, 'skills', name, 'SKILL.md'), text: head() };
    if (item.kind === 'agent') return { file: path.join(agyRoot, 'agents', `${name}.md`), text: head('model: inherit\n') };
    if (item.kind === 'instructions') return { file: path.join(projectLevel ? project! : antigravityConfigHome(), 'GEMINI.md'), text: '' };
  }
  const roots = item.agent ? OWN_ROOTS[item.agent] : undefined;
  if (roots) {
    // Where each looks, with the frontmatter its own loader reads (`name`, `description`): OpenCode's and Kilo's plural
    // folders, which their own docs use; Pi's `skills/<name>/SKILL.md` and `prompts/<name>.md`.
    const root = projectLevel ? path.join(project!, roots.project) : roots.home();
    if (item.kind === 'skill') return { file: path.join(root, 'skills', name, 'SKILL.md'), text: head() };
    if (item.kind === 'command') return { file: path.join(root, item.agent === 'pi-acp' ? 'prompts' : 'commands', `${name}.md`), text: `---\ndescription: ""\n---\n\n` };
    if (item.kind === 'agent' && item.agent !== 'pi-acp') return { file: path.join(root, 'agents', `${name}.md`), text: `---\ndescription: ""\nmode: subagent\n---\n\n` };
    if (item.kind === 'instructions') return { file: path.join(projectLevel ? project! : roots.home(), 'AGENTS.md'), text: '' };
  }
  throw new PolyError('invalid', 'Its CLI keeps no file of that kind to make here.');
}

/**
 * Customize's acts. `toggle`: a skill on or off by its CLI's own means: Codex's `skills/config/write`; Claude's
 * `skillOverrides` ("off", or the key taken away for on), in the project's `.claude/settings.local.json` with a project
 * and else the user's settings, as Claude Code's `/skills` writes it. `trust`: a Codex hook trusted, as its `/hooks` page
 * trusts one (`config/batchWrite` of `hooks.state.<key>.trusted_hash`, `tui/src/hooks_rpc.rs`). `create`: a new file
 * where its CLI looks for one, refused where one is there, answered with its `path`. `write`: a skill's `SKILL.md`
 * written whole; a user skill named `poly-<id>` is one of Poly's prompts, written user-invoked only with its
 * description and text (`writePolySkill`), and `remove` takes one away (`removePolySkill`). `reveal`: a listed file shown
 * in the Finder, as the Skills page's Reveal does. Each answers the list again.
 */
export async function customize(cwd: string, client: CodexClient | null, input: CustomizeInput): Promise<unknown> {
  const project = path.resolve(cwd) === os.homedir() ? null : cwd;
  const action = input?.action ?? 'list';
  if (action === 'list') return customizations(cwd, client);
  const item = input.item ?? {};
  if (action === 'trust') {
    if (!client) throw new PolyError('not-installed', 'Codex is not installed.');
    if (input.trusted !== true || item.kind !== 'hook' || item.agent !== 'codex' || !item.key || !item.hash) {
      throw new PolyError('invalid', 'Select a Codex hook to trust.');
    }
    const approved = await reviewCodexHooks(client, { cwds: [cwd] }, [{ key: item.key, currentHash: item.hash }]);
    return customizations(cwd, client, approved);
  }
  const listed = (await customizations(cwd, client)).items;
  if (action === 'toggle') {
    if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose on or off.');
    const skill = listed.find(row => row.kind === 'skill' && row.agent === item.agent && row.path === item.path);
    if (!skill) throw new PolyError('not-found', 'That skill is no longer listed. Refresh the list.');
    if (skill.agent === 'codex') {
      if (!client) throw new PolyError('not-installed', 'Codex is not installed.');
      await client.request('skills/config/write', { ...(skill.name.includes(':') ? { name: skill.name } : { path: skill.path }), enabled: input.enabled });
    } else if (skill.agent === 'claude') {
      writeSettings(project ? path.join(project, '.claude', 'settings.local.json') : path.join(claudeHome(), 'settings.json'), settings => {
        const overrides = { ...((settings.skillOverrides ?? {}) as Record<string, string>) };
        if (input.enabled) delete overrides[skill.name]; else overrides[skill.name] = 'off';
        if (Object.keys(overrides).length) settings.skillOverrides = overrides; else delete settings.skillOverrides;
      });
    } else {
      throw new PolyError('invalid', 'Antigravity skills are added or removed rather than toggled.');
    }
  } else if (action === 'create') {
    const { file, text } = placeFor(item, project);
    if (fs.existsSync(file)) throw new PolyError('invalid', `${file} is there already.`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { flag: 'wx' });
    return { ...(await customizations(cwd, client)), path: file };
  } else if (action === 'reveal') {
    const listedItem = listed.find(row => row.path === item.path);
    if (!listedItem) throw new PolyError('not-found', 'That file is no longer listed. Refresh the list.');
    await revealInFileManager(listedItem.path);
  } else if (action === 'remove') {
    if (item.agent === 'antigravity') {
      if (item.kind !== 'skill' && item.kind !== 'agent') throw new PolyError('invalid', 'Only an Antigravity skill or sub-agent can be removed here.');
      const matched = item.path
        ? listed.find(row => row.agent === 'antigravity' && row.kind === item.kind && row.path === item.path)
        : listed.find(row => row.agent === 'antigravity' && row.kind === item.kind && row.level === (item.level ?? 'user') && row.name === item.name);
      const target = matched?.path ?? placeFor(item, project).file;
      const roots = [antigravityConfigHome(), ...(project ? [path.join(project, '.agents')] : [])].map(root => path.resolve(root, item.kind === 'skill' ? 'skills' : 'agents'));
      const resolved = path.resolve(target);
      if (!roots.some(root => resolved.startsWith(`${root}${path.sep}`))) throw new PolyError('invalid', 'That file is outside Antigravity’s skills and agents folders.');
      if (fs.existsSync(resolved)) {
        if (item.kind === 'skill') {
          if (path.basename(resolved) !== 'SKILL.md' || !roots.includes(path.dirname(path.dirname(resolved)))) {
            throw new PolyError('invalid', 'Select a standalone Antigravity skill to remove.');
          }
          fs.rmSync(path.dirname(resolved), { recursive: true, force: true });
        } else if (path.basename(resolved) === 'agent.md') {
          if (!roots.includes(path.dirname(path.dirname(resolved)))) throw new PolyError('invalid', 'Select a standalone Antigravity sub-agent to remove.');
          fs.rmSync(path.dirname(resolved), { recursive: true, force: true });
        } else {
          if (!roots.includes(path.dirname(resolved))) throw new PolyError('invalid', 'Select a standalone Antigravity sub-agent to remove.');
          fs.unlinkSync(resolved);
        }
      }
    } else {
      if (item.kind !== 'skill' || (item.agent !== 'claude' && item.agent !== 'codex')) throw new PolyError('invalid', 'Only a prompt’s skill is removed here.');
      removePolySkill(item.agent, String(item.name ?? ''));
    }
  } else if (action === 'write' && item.kind === 'skill' && /^poly-/.test(String(item.name ?? '')) && (item.level ?? 'user') === 'user' && (item.agent === 'claude' || item.agent === 'codex')) {
    const file = writePolySkill(item.agent, String(item.name), { description: input.description, text: input.text });
    return { ...(await customizations(cwd, client)), path: file };
  } else if (action === 'write') {
    const allowedKind = item.kind === 'skill' || (item.agent === 'antigravity' && item.kind === 'agent');
    if (!allowedKind || typeof input.text !== 'string' || input.text.length > 200_000) throw new PolyError('invalid', 'Send a skill or sub-agent and its text.');
    const existingAgyAgent = item.agent === 'antigravity' && item.kind === 'agent' && item.path
      ? listed.find(row => row.agent === 'antigravity' && row.kind === 'agent' && row.path === item.path)?.path
      : undefined;
    const file = existingAgyAgent ?? placeFor(item, project).file;
    replaceFile(file, input.text);
    return { ...(await customizations(cwd, client)), path: file };
  } else {
    throw new PolyError('invalid', 'Customize lists, toggles, trusts, creates, writes, removes and reveals.');
  }
  return customizations(cwd, client);
}
