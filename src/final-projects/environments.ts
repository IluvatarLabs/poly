import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { PolyError, type ProjectAction } from '../contract.ts';
import { writeJson } from '../log.ts';
import { cleanupShell } from '../platform/index.ts';

export interface Environment { name: string; setup: string; cleanup: string; actions: ProjectAction[] }
const invalid = (message: string) => new PolyError('invalid', message);
export function checkEnvironment(value: unknown): Environment {
  const e = value as Environment;
  if (!e || typeof e.name !== 'string' || !e.name.trim() || e.name.length > 100) throw invalid('Name the environment (up to 100 characters).');
  for (const script of [e.setup, e.cleanup]) if (typeof script !== 'string' || script.length > 10_000) throw invalid('Scripts must be text of at most 10,000 characters.');
  if (!Array.isArray(e.actions) || e.actions.length > 50 || e.actions.some(a => !a || typeof a.id !== 'string' || typeof a.name !== 'string' || !a.name.trim() || typeof a.command !== 'string' || !a.command.trim())) throw invalid('Each action needs an id, name and command.');
  return { name: e.name.trim(), setup: e.setup, cleanup: e.cleanup, actions: e.actions };
}
export function environmentFile(folder: string): string {
  const dir = path.join(folder, '.codex');
  if (fs.existsSync(dir) && fs.realpathSync(dir) !== dir) throw invalid('The environment folder must not be a symbolic link.');
  const file = path.join(dir, 'poly-environment.json');
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw invalid('The environment file must not be a symbolic link.');
  return file;
}
export function readEnvironment(folder: string): Environment | null {
  const file = environmentFile(folder);
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof value.inherit === 'string') {
      const selected = listEnvironments(folder).find(e => e.key === value.inherit);
      if (!selected) throw invalid('The selected environment is no longer available. Choose another environment.');
      return selected.environment;
    }
    return checkEnvironment(value);
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export function saveEnvironment(folder: string, value: unknown): Environment {
  const environment = checkEnvironment(value);
  const file = environmentFile(folder);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const library = path.join(path.dirname(file), 'poly-environments');
  if (fs.existsSync(library) && fs.lstatSync(library).isSymbolicLink()) throw invalid('The environment library must not be a symbolic link.');
  fs.mkdirSync(library, { recursive: true });
  const named = path.join(library, `${encodeURIComponent(environment.name)}.json`);
  if (fs.existsSync(named) && fs.lstatSync(named).isSymbolicLink()) throw invalid('The environment must not be a symbolic link.');
  writeJson(named, environment);
  writeJson(file, environment);
  return environment;
}
export function listEnvironments(folder: string): { key: string; source: string; environment: Environment }[] {
  const result: ReturnType<typeof listEnvironments> = [];
  for (let source = folder; source !== path.dirname(source); source = path.dirname(source)) {
    const library = path.join(path.dirname(environmentFile(source)), 'poly-environments');
    if (!fs.existsSync(library)) continue;
    if (fs.lstatSync(library).isSymbolicLink()) throw invalid('The environment library must not be a symbolic link.');
    for (const name of fs.readdirSync(library)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(library, name);
      if (!fs.lstatSync(file).isFile()) continue;
      result.push({ key: path.relative(folder, file), source, environment: checkEnvironment(JSON.parse(fs.readFileSync(file, 'utf8'))) });
    }
  }
  return result;
}
export function selectEnvironment(folder: string, key: string): Environment {
  const item = listEnvironments(folder).find(e => e.key === key);
  if (!item) throw invalid('Choose an available environment.');
  const file = environmentFile(folder);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, { inherit: key });
  return item.environment;
}
export async function cleanupEnvironment(folder: string, checkout: string): Promise<void> {
  const script = readEnvironment(folder)?.cleanup;
  if (!script?.trim()) return;
  const shell = cleanupShell();
  await new Promise<void>((resolve, reject) => {
    execFile(shell.program, shell.argsFor(script), { cwd: checkout, timeout: 300_000, maxBuffer: 1024 * 1024,
      env: { ...process.env, CODEX_SOURCE_TREE_PATH: folder, CODEX_WORKTREE_PATH: checkout } }, (error, stdout, stderr) => {
      // A refusal in words, as every other "worktree kept" is (409), not a fault of the engine's (500).
      if (error) reject(new PolyError('unavailable', `Cleanup failed; worktree kept. ${stderr || stdout || error.message}`));
      else resolve();
    });
  });
}
