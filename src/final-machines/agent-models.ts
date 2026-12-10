// Turning OpenCode's models off or on (Settings' Manage models), as its own configuration does it: `"disabled": true`
// on the model (`providers.<provider>.models.<model>`) in its global configuration, which OpenCode 2.x reads from
// `$OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode` (`opencode.json`, then `opencode.jsonc`, the later file's word
// winning; `packages/core/src/config/discovery.ts`), and then lists the model no more (`GET /api/model`, probe of 2.5.1).
// Its server takes no such setting (its configuration route, `PATCH /api/experimental/config`, takes `shell`, `agents` and
// `experimental` alone), so the file is edited at the user's act as an editor would edit it: each member added or taken
// out, every other byte, comments included, as it was (`jsonc-edit.ts`). OpenCode 1.x and Kilo are not offered it.
import fs from 'node:fs';
import path from 'node:path';
import { majorVersion } from '../cli-server.ts';
import { PolyError } from '../contract.ts';
import { readAt, removeAt, setAt } from '../jsonc-edit.ts';
import { readJson, writeJson } from '../log.ts';
import { envOf, type AgentProgram } from './agent-keys.ts';

/** A model's own name and its provider's, as OpenCode's list named them when Poly turned it off (it lists it no more). */
export interface ModelName { name: string; providerName: string | null }
/**
 * OpenCode's models turned off in its global configuration (`provider/model`, as its model list names them), and where;
 * `names`: those of them Poly turned off, by the names its list gave them then (one turned off elsewhere has none).
 */
export interface AgentModelsView { agent: string; file: string; disabled: string[]; names: Record<string, ModelName> }
/**
 * What Poly keeps of its edits (the data folder's `agent-models.json`): by file, each object Poly made there (its keys from
 * the top, `providers` itself included), so that it alone is taken out once empty again; by model, the names of a model Poly
 * turned off.
 */
interface Kept { made: Record<string, string[][]>; names: Record<string, ModelName> }
function keptIn(record: string): Kept {
  const value = readJson(record) as Partial<Kept> | null;
  return { made: { ...value?.made }, names: { ...value?.names } };
}

/** Its global configuration's files, in the order OpenCode reads them, the last winning; the one Poly writes is the last there. */
function configFiles(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || process.env.HOME || '';
  const folder = env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  return ['opencode.json', 'opencode.jsonc'].map(name => path.join(folder, name));
}
const textOf = (file: string): string | null => {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new PolyError('unavailable', `Poly could not read OpenCode's ${file}: ${(error as Error).message}`);
  }
};
// Both of its keys for providers: 2.x's `providers`, and 1.x's `provider`, which 2.x still reads.
const ROOTS = ['provider', 'providers'];

async function program2(agent: AgentProgram): Promise<NodeJS.ProcessEnv> {
  const env = envOf(agent);
  if (agent.id !== 'opencode' || (await majorVersion(agent.command, env) ?? 0) < 2) {
    throw new PolyError('invalid', 'Turning a model off here works for OpenCode 2 and later.');
  }
  return env;
}

function view(env: NodeJS.ProcessEnv, names: Record<string, ModelName>): AgentModelsView {
  const files = configFiles(env);
  const off = new Map<string, boolean>();
  for (const file of files) {
    const text = textOf(file);
    if (text === null) continue;
    for (const root of ROOTS) {
      let providers: unknown;
      try { providers = readAt(text, [root]); } catch (error) {
        throw new PolyError('invalid', `OpenCode's ${file} could not be read as JSON with comments (${(error as Error).message}).`);
      }
      if (!providers || typeof providers !== 'object') continue;
      for (const [provider, entry] of Object.entries(providers as Record<string, { models?: Record<string, { disabled?: unknown }> }>)) {
        for (const [model, settings] of Object.entries(entry?.models ?? {})) {
          if (typeof settings?.disabled === 'boolean') off.set(`${provider}/${model}`, settings.disabled);
        }
      }
    }
  }
  const file = fs.existsSync(files[1]) ? files[1] : files[0];
  const disabled = [...off].filter(([, value]) => value).map(([model]) => model).sort();
  return { agent: 'opencode', file, disabled, names: Object.fromEntries(disabled.filter(model => names[model]).map(model => [model, names[model]])) };
}

/** The models OpenCode's global configuration turns off (`GET /api/agent-models/opencode`). */
export async function agentModels(agent: AgentProgram, record: string): Promise<AgentModelsView> {
  return view(await program2(agent), keptIn(record).names);
}

/** One model turned off or on (`provider/model`, as OpenCode's model list names it). */
export interface ModelChange { model: string; on: boolean }

/**
 * Turns models off or on in OpenCode's global configuration, at the user's act, all in one edit of each file, so that its
 * list never shows half of a Save. Off: `"disabled": true` on each in the last of its files there (a new `opencode.json`
 * where there is none), the objects on the way made where missing, and its names as `named` gives them kept. On: that
 * member taken out of every file of it that turns it off, and then each object above it that Poly made (`made` in
 * `record`) once it is left empty, `providers` itself included, so the file is again as it was byte for byte; an object
 * the user had, even an empty one, stays (an entry for a provider is enough to list it in OpenCode with no key, probe of
 * 2.5.1). Where a model is named twice, the last word stands. Nothing is written where a change or a file is refused.
 */
export async function setModels(agent: AgentProgram, changes: ModelChange[], record: string, named: (model: string) => ModelName | null): Promise<AgentModelsView> {
  const env = await program2(agent);
  const wanted = new Map<string, { provider: string; id: string; on: boolean }>();
  for (const { model, on } of changes) {
    const slash = model.indexOf('/');
    if (slash <= 0 || slash === model.length - 1 || model.length > 300 || /[\0-\x1f]/.test(model)) throw new PolyError('invalid', 'Choose a model.');
    wanted.delete(model);
    wanted.set(model, { provider: model.slice(0, slash), id: model.slice(slash + 1), on });
  }
  const kept = keptIn(record);
  const before = JSON.stringify(kept);
  const failed = (file: string, error: unknown) =>
    new PolyError('invalid', `OpenCode's ${file} could not be read as JSON with comments (${(error as Error).message}); it was left as it was.`);
  const target = view(env, kept.names).file;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((key, index) => key === b[index]);
  // Every file edited in memory first, so that one refused leaves them all as they were.
  const edits: { file: string; text: string }[] = [];
  for (const file of configFiles(env)) {
    const was = textOf(file);
    if (was === null && file !== target) continue;
    let text = was ?? '';
    let own = [...(kept.made[file] ?? [])];
    const ours = (keys: string[]) => own.some(item => same(item, keys));
    try {
      for (const { provider, id, on } of wanted.values()) {
        if (!on) continue;
        for (const root of ROOTS) {
          const keys = [root, provider, 'models', id, 'disabled'];
          if (readAt(text, keys) !== true) continue;
          text = removeAt(text, keys);
          // Up from the model's entry, each object Poly made and now empty goes, until one stays.
          for (let depth = keys.length - 1; depth > 0; depth -= 1) {
            const at = keys.slice(0, depth);
            const value = readAt(text, at);
            if (!ours(at) || !value || typeof value !== 'object' || Object.keys(value).length) break;
            text = removeAt(text, at);
          }
        }
      }
      if (file === target) {
        for (const { provider, id, on } of wanted.values()) {
          if (on) continue;
          const keys = ['providers', provider, 'models', id, 'disabled'];
          const edited = setAt(text, keys, true);
          text = edited.text;
          if (edited.created !== null) for (let depth = edited.created + 1; depth < keys.length; depth += 1) own.push(keys.slice(0, depth));
        }
      }
      // An object Poly made is Poly's to take out until it is gone.
      own = own.filter(keys => readAt(text, keys) !== undefined);
    } catch (error) { throw failed(file, error); }
    if (text !== (was ?? '')) edits.push({ file, text });
    if (own.length) kept.made[file] = own;
    else delete kept.made[file];
  }
  for (const { file, text } of edits) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); } catch (error) {
      throw new PolyError('unavailable', `Poly could not write OpenCode's ${file}: ${(error as Error).message}`);
    }
  }
  // A model's names kept from Poly's turning it off until it is on again.
  for (const [model, { on }] of wanted) {
    const names = on ? null : named(model);
    if (names) kept.names[model] = names;
    else if (on) delete kept.names[model];
  }
  const answer = view(env, kept.names);
  for (const model of Object.keys(kept.names)) if (!answer.disabled.includes(model)) delete kept.names[model];
  if (JSON.stringify(kept) !== before) writeJson(record, kept);
  return answer;
}
