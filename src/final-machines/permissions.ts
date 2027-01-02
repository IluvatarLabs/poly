// Default starting permissions for each CLI, read and written via each CLI's own configuration so that
// Settings › Agents › "New chats start with" updates the CLI itself, and chats set to "CLI settings" honor the CLI's
// native configuration. Claude Code: `permissions.defaultMode`
// in its settings files, read as Claude Code merges them, and written into the user's file as its own `/config` writes it
// (the whole file as JSON, two spaces, put in place at once). Codex: `approval_policy`, `sandbox_mode` and
// `approvals_reviewer`, read by its own `config/read` and written by its own `config/batchWrite` into the user's
// `config.toml`. Nothing else in either file is read or changed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexClient } from '../codex.ts';
import { PolyError } from '../contract.ts';
import { modeOf, writeFileAtomic } from '../log.ts';
import { codexApproveForMe, codexPlanEffort } from '../permission-modes.ts';
import { claudeHome, codexHome } from '../../server/explorer.ts';
import { object } from './mcp.ts';
import { askedFields, chosen, codexModel, filled, gatewayGroup, keyGroup, matchAddress, type ClaudeOption } from './provider-catalogue.ts';

/** Claude Code's modes (`sdk.d.ts`, `PermissionMode`) in its own words, as its status line names each. */
export const CLAUDE_MODES: Record<string, string> = {
  default: 'Default', acceptEdits: 'Accept edits', plan: 'Plan mode', auto: 'Auto mode', dontAsk: 'Don’t ask', bypassPermissions: 'Bypass permissions',
};
// Claude Code accepts bypass and auto as a default only from the user's or a managed settings file.
const USER_ONLY = new Set(['bypassPermissions', 'auto']);

/**
 * Codex's starting permissions as Poly's permissions menu names them (`src/codex.ts`, `permissions`, the values a chat's
 * choice sends): each a set of the three keys. Any other set is the Codex app's "Custom (config.toml)".
 */
export const CODEX_CHOICES: Record<string, { label: string; approval_policy: string; sandbox_mode: string; approvals_reviewer: string }> = {
  ask: { label: 'Ask for approval', approval_policy: 'on-request', sandbox_mode: 'workspace-write', approvals_reviewer: 'user' },
  auto: { label: 'Approve for me', approval_policy: 'on-request', sandbox_mode: 'workspace-write', approvals_reviewer: 'auto_review' },
  full: { label: 'Full access', approval_policy: 'never', sandbox_mode: 'danger-full-access', approvals_reviewer: 'user' },
  'read-only': { label: 'Read only', approval_policy: 'never', sandbox_mode: 'read-only', approvals_reviewer: 'user' },
};

/**
 * Antigravity CLI's starting permissions in `~/.gemini/antigravity-cli/settings.json` (per schema
 * `https://antigravity.google/schemas/v1/settings.json`): each choice maps 1:1 to `agy`'s own settings keys.
 * Any other combination of those keys is reported as "Custom (settings.json)".
 */
export const ANTIGRAVITY_CHOICES: Record<string, {
  label: string;
  agentMode: string;
  toolPermission: string;
  enableTerminalSandbox: boolean;
  allowNonWorkspaceAccess: boolean;
  artifactReviewPolicy?: string;
}> = {
  ask: { label: 'Ask for approval', agentMode: '', toolPermission: 'request-review', enableTerminalSandbox: false, allowNonWorkspaceAccess: false },
  'accept-edits': { label: 'Accept edits', agentMode: 'accept-edits', toolPermission: 'request-review', enableTerminalSandbox: false, allowNonWorkspaceAccess: false },
  auto: { label: 'Auto (sandboxed)', agentMode: 'auto', toolPermission: 'request-review', enableTerminalSandbox: true, allowNonWorkspaceAccess: false },
  plan: { label: 'Plan', agentMode: 'plan', toolPermission: 'request-review', enableTerminalSandbox: false, allowNonWorkspaceAccess: false },
  full: { label: 'Full access (Always proceed)', agentMode: 'accept-edits', toolPermission: 'always-proceed', enableTerminalSandbox: false, allowNonWorkspaceAccess: true, artifactReviewPolicy: 'always-proceed' },
};
const AGY_PERMISSION_KEYS = ['agentMode', 'toolPermission', 'enableTerminalSandbox', 'allowNonWorkspaceAccess', 'artifactReviewPolicy'] as const;

/** What a CLI starts with: `mode`, its own name for it (Claude's mode, Codex's or Antigravity's choice) or null where
 *  nothing is set; `label`, in its words; `file`, where it is set, for the person to open; plus any CLI-configured
 *  default model and effort (for inline default labels). */
export interface StartingPermissions {
  agent: 'claude' | 'codex' | 'antigravity';
  mode: string | null;
  label: string | null;
  file: string | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  /** Codex: the speed its config.toml sets for every model, `default` for a person who opted out of fast defaults. */
  defaultSpeed?: string | null;
  /** Codex: the effort plan mode runs at where none is chosen, as its terminal runs it (`codexPlanEffort`). */
  planEffort?: string | null;
  modelEfforts?: Record<string, string>;
  /** Claude Code: false where a settings file turns its auto mode off (`disableAutoMode`, top level or under `permissions`). */
  auto?: boolean;
  /** Claude Code: false where a settings file turns bypass permissions off (`permissions.disableBypassPermissionsMode`). */
  bypass?: boolean;
  /** Codex: whether its "Approve for me" is offered, its `guardian_approval` feature on (`experimentalFeature/list`); null not read. */
  approveForMe?: boolean | null;
  /** Codex: the person's own permission profiles (`permissionProfile/list`, its built-ins left out), in its order; null not read. */
  profiles?: { id: string; description: string | null; allowed: boolean }[] | null;
  /** Codex: whether its requirements allow each built-in profile (`:read-only`, `:workspace`, `:danger-full-access`); null not read. */
  builtins?: Record<string, boolean> | null;
}

const MANAGED = process.platform === 'darwin'
  ? '/Library/Application Support/ClaudeCode/managed-settings.json'
  : '/etc/claude-code/managed-settings.json';
const readJson = (file: string): Record<string, unknown> | null => {
  try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; }
  catch { return null; }
};
/** A CLI's settings file read whole to be changed and written back; one that is there and is not JSON is not written over. */
export function settingsToChange(file: string): Record<string, unknown> {
  const settings = readJson(file);
  if (!settings && fs.existsSync(file)) throw new PolyError('invalid', `${file} is not JSON Poly can change. Fix it in the editor first.`);
  return settings ?? {};
}
const modeIn = (settings: Record<string, unknown> | null): string | null => {
  const mode = (settings?.permissions as { defaultMode?: unknown } | undefined)?.defaultMode;
  return typeof mode === 'string' && Object.hasOwn(CLAUDE_MODES, mode) ? mode : null;
};
const KNOWN_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
/** Codex ReasoningEffort accepts any nonempty model-defined string (openai_models.rs). Its model list drives the menu. */
export function isEffort(agent: string, value: unknown): value is string {
  return typeof value === 'string' && (agent === 'codex' ? value.length > 0 : KNOWN_EFFORTS.has(value));
}

function normalizeEffort(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'extra high' || raw === 'extra-high' || raw === 'extra_high') return 'xhigh';
  if (raw === 'light') return 'low';
  return raw;
}

/** Claude Code's starting mode, model, and effort for a session in `cwd`: managed, then the folder's local and project
 *  files, then the user's, the first that sets each, bypass and auto taken only from the user's or a managed file. */
export function claudeStarting(cwd: string | null): StartingPermissions {
  const user = path.join(claudeHome(), 'settings.json');
  const layers: [string, boolean][] = [
    [MANAGED, true],
    ...(cwd ? [[path.join(cwd, '.claude', 'settings.local.json'), false], [path.join(cwd, '.claude', 'settings.json'), false]] as [string, boolean][] : []),
    [user, true],
  ];
  let mode: string | null = null;
  let file: string | null = null;
  const modelEfforts: Record<string, string> = {};
  const parsed = layers.map(([layerFile, any]) => ({ layerFile, any, settings: readJson(layerFile) }));
  for (const { layerFile, any, settings } of parsed) {
    if (!settings) continue;
    if (!mode) {
      const m = modeIn(settings);
      if (m && (any || !USER_ONLY.has(m))) { mode = m; file = layerFile; }
    }
  }
  // Claude Code's own order: its environment's model, else its settings' (`claude.ts`, `ownModel`).
  const first = (pick: (settings: Record<string, unknown>) => unknown) => parsed.map(({ settings }) => settings && pick(settings))
    .find((value): value is string => typeof value === 'string' && Boolean(value.trim()))?.trim();
  const envValue = (key: string): string | null => {
    for (const { settings } of parsed) {
      const env = settings && object(settings.env);
      if (env && Object.hasOwn(env, key)) return text(env[key]);
    }
    return text(process.env[key]);
  };
  const defaultModel = first(settings => object(settings.env).ANTHROPIC_MODEL) ?? (process.env.ANTHROPIC_MODEL || first(settings => settings.model) || null);
  const envEffort = normalizeEffort(envValue('CLAUDE_CODE_EFFORT_LEVEL'));
  const defaultEffort = envEffort && isEffort('claude', envEffort) ? envEffort : null;
  // Merge per-model effort overrides from lowest precedence (user) to highest (managed).
  for (let i = parsed.length - 1; i >= 0; i -= 1) {
    const ms = parsed[i].settings?.modelSettings;
    if (!ms || typeof ms !== 'object' || Array.isArray(ms)) continue;
    for (const [modelId, cfg] of Object.entries(ms as Record<string, unknown>)) {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const e = normalizeEffort((cfg as { effortLevel?: unknown }).effortLevel);
      if (e) modelEfforts[modelId] = e;
    }
  }
  // What Claude Code's own ⇧Tab may reach (code.claude.com/docs/en/permission-modes): auto mode and bypass permissions
  // unless a settings file turns them off. Any layer's "disable" counts, so that neither is offered where it may be off.
  const off = (pick: (settings: Record<string, unknown>) => unknown) => parsed.some(({ settings }) => settings && pick(settings) === 'disable');
  const permissionsOf = (settings: Record<string, unknown>) => object(settings.permissions);
  return {
    agent: 'claude',
    mode,
    label: mode ? CLAUDE_MODES[mode] : null,
    file: file ?? (fs.existsSync(user) ? user : null),
    defaultModel,
    // Claude Code runs a model at `CLAUDE_CODE_EFFORT_LEVEL`, else its `modelSettings` level, else the model's own:
    // 2.1.356 ignores top-level `effortLevel` for current models, so that key is not named as Default.
    defaultEffort,
    ...(Object.keys(modelEfforts).length ? { modelEfforts } : {}),
    auto: !off(settings => settings.disableAutoMode) && !off(settings => permissionsOf(settings).disableAutoMode),
    bypass: !off(settings => permissionsOf(settings).disableBypassPermissionsMode),
  };
}

/** Whether Claude Code's merged settings in `cwd` start in `bypassPermissions` (and do not disable bypass mode). */
export function claudeAllowsBypass(cwd: string | null): boolean {
  const start = claudeStarting(cwd);
  return start.mode === 'bypassPermissions' && start.bypass !== false;
}

/** Whether a Claude process started with `approval` in `cwd` needs `--allow-dangerously-skip-permissions`. */
export function claudeWantsBypass(approval: string, cwd: string | null): boolean {
  const start = claudeStarting(cwd);
  return start.bypass !== false && (approval === 'full' || (approval === 'cli' && start.mode === 'bypassPermissions'));
}

/**
 * Claude Code's starting mode written into the user's settings, as its `/config` writes the file: read whole, the one key
 * set (or taken out with `null`, the CLI's own default), written whole as JSON with two spaces through a file renamed into
 * place. A file that is not JSON is not written over. Bypass is offered by the page behind a confirmation, as Claude's app
 * offers it.
 */
export function writeClaudeStarting(mode: string | null): StartingPermissions {
  if (mode !== null && !Object.hasOwn(CLAUDE_MODES, mode)) throw new PolyError('invalid', 'Choose one of Claude Code’s permission modes.');
  const file = path.join(claudeHome(), 'settings.json');
  const settings = settingsToChange(file);
  const permissions = { ...object(settings.permissions) };
  if (mode === null) delete permissions.defaultMode; else permissions.defaultMode = mode;
  if (Object.keys(permissions).length) settings.permissions = permissions; else delete settings.permissions;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: modeOf(file) ?? 0o644 });
  return claudeStarting(null);
}

type ConfigRead = { config?: Record<string, unknown>; origins?: Record<string, { name?: { file?: string } } | null> };
/**
 * Live `model`, `effort`, and `serviceTier` defaults read from Codex's `config/read` (`model`,
 * `model_reasoning_effort`, `service_tier`). Returns `null` when `config` is absent.
 */
export interface CodexStartingSettings {
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
}

export function codexStartingSettings(config: Record<string, unknown> | null | undefined): CodexStartingSettings | null {
  if (!config || typeof config !== 'object') return null;
  const tier = text(config.service_tier);
  const serviceTier = (tier === 'fast' ? 'priority' : tier)
    ?? ((config.notice as { fast_default_opt_out?: unknown } | null | undefined)?.fast_default_opt_out === true ? 'default' : null);
  return { model: text(config.model), effort: text(config.model_reasoning_effort), serviceTier };
}

const CODEX_SANDBOX_MODE: Record<string, string> = {
  readOnly: 'read-only',
  'read-only': 'read-only',
  workspaceWrite: 'workspace-write',
  'workspace-write': 'workspace-write',
  dangerFullAccess: 'danger-full-access',
  'danger-full-access': 'danger-full-access',
};

/**
 * Codex's configured permission mode key from a merged `config/read` object, matching `codexStarting`:
 * `'ask' | 'auto' | 'full' | 'read-only' | <profileId> | 'Custom (config.toml)' | null` (unset).
 */
export function codexConfigMode(config: Record<string, unknown> | null | undefined): string | null {
  if (!config || typeof config !== 'object') return null;
  const profile = text(config.default_permissions);
  if (profile) {
    if (profile === ':read-only') return 'read-only';
    if (profile === ':danger-full-access') return 'full';
    if (profile === ':workspace') return config.approvals_reviewer === 'auto_review' ? 'auto' : 'ask';
    return profile;
  }
  const values = { approval_policy: config.approval_policy, sandbox_mode: config.sandbox_mode, approvals_reviewer: config.approvals_reviewer ?? 'user' };
  if (values.approval_policy === undefined && values.sandbox_mode === undefined) return null;
  const found = Object.entries(CODEX_CHOICES).find(([, choice]) => choice.approval_policy === values.approval_policy
    && choice.sandbox_mode === values.sandbox_mode && choice.approvals_reviewer === values.approvals_reviewer);
  return found ? found[0] : 'Custom (config.toml)';
}

/**
 * Maps Codex's resolved turn permissions (`{ permissions | sandboxPolicy, approvalPolicy, approvalsReviewer }`)
 * to Codex's mode key (`'ask' | 'auto' | 'full' | 'read-only' | <profileId> | 'Custom (config.toml)'`).
 */
export function codexModeOf(perms: { permissions?: unknown; sandboxPolicy?: unknown; approvalPolicy?: unknown; approvalsReviewer?: unknown } | null | undefined): string | null {
  if (!perms || typeof perms !== 'object') return null;
  const reviewer = typeof perms.approvalsReviewer === 'string' && perms.approvalsReviewer ? perms.approvalsReviewer : 'user';
  const profile = text(perms.permissions);
  if (profile) {
    if (profile === ':read-only') return 'read-only';
    if (profile === ':danger-full-access') return 'full';
    if (profile === ':workspace') return reviewer === 'auto_review' ? 'auto' : 'ask';
    return profile;
  }
  const rawSandbox = typeof perms.sandboxPolicy === 'string'
    ? perms.sandboxPolicy
    : perms.sandboxPolicy && typeof perms.sandboxPolicy === 'object'
      ? text((perms.sandboxPolicy as { type?: unknown }).type)
      : null;
  const sandboxMode = rawSandbox ? CODEX_SANDBOX_MODE[rawSandbox] ?? rawSandbox : undefined;
  const approvalPolicy = typeof perms.approvalPolicy === 'string' ? perms.approvalPolicy : undefined;
  if (sandboxMode === undefined && approvalPolicy === undefined) return null;
  const found = Object.entries(CODEX_CHOICES).find(([, choice]) => choice.approval_policy === approvalPolicy
    && choice.sandbox_mode === sandboxMode && choice.approvals_reviewer === reviewer);
  return found ? found[0] : 'Custom (config.toml)';
}

/** Codex's starting permissions for `cwd`, by its own `config/read` (every layer merged as Codex merges them). */
export async function codexStarting(client: CodexClient, cwd: string | null): Promise<StartingPermissions> {
  const read = await client.request<ConfigRead>('config/read', { includeLayers: false, ...(cwd ? { cwd } : {}) });
  const config = read.config ?? {};
  const defaultModel = text(config.model);
  const defaultEffort = text(config.model_reasoning_effort);
  // `fast` in config.toml is the tier Codex's own `model/list` calls `priority`, and asks the model for by that name.
  const tier = text(config.service_tier);
  const defaultSpeed = (tier === 'fast' ? 'priority' : tier) ?? ((config.notice as { fast_default_opt_out?: unknown } | null | undefined)?.fast_default_opt_out === true ? 'default' : null);
  const planEffort = await codexPlanEffort(client, config, defaultEffort);
  const offered = { approveForMe: await codexApproveForMe(client), ...await codexProfiles(client, cwd) };
  // A profile named by `default_permissions`, in the words Codex's `/permissions` gives it (`permissions_menu.rs`).
  const profile = text(config.default_permissions);
  if (profile) {
    const auto = config.approvals_reviewer === 'auto_review';
    const [mode, label] = profile === ':read-only' ? ['read-only', 'Read Only'] : profile === ':danger-full-access' ? ['full', 'Full Access']
      : profile === ':workspace' ? (auto ? ['auto', 'Approve for me'] : ['ask', 'Ask for approval']) : ['custom', profile];
    return { agent: 'codex', mode, label, file: read.origins?.default_permissions?.name?.file ?? null, defaultModel, defaultEffort, defaultSpeed, planEffort, ...offered };
  }
  const values = { approval_policy: config.approval_policy, sandbox_mode: config.sandbox_mode, approvals_reviewer: config.approvals_reviewer ?? 'user' };
  if (values.approval_policy === undefined && values.sandbox_mode === undefined) {
    return { agent: 'codex', mode: null, label: null, file: null, defaultModel, defaultEffort, defaultSpeed, planEffort, ...offered };
  }
  const found = Object.entries(CODEX_CHOICES).find(([, choice]) => choice.approval_policy === values.approval_policy
    && choice.sandbox_mode === values.sandbox_mode && choice.approvals_reviewer === values.approvals_reviewer);
  const file = read.origins?.approval_policy?.name?.file ?? read.origins?.sandbox_mode?.name?.file ?? null;
  return { agent: 'codex', mode: found ? found[0] : 'custom', label: found ? found[1].label : 'Custom (config.toml)', file, defaultModel, defaultEffort, defaultSpeed, planEffort, ...offered };
}

/**
 * Codex's permission profiles as its `/permissions` lists them (`permissionProfile/list`, by pages of 100 as its discovery
 * asks, `tui/src/permission_discovery.rs`): the person's own (its ids that do not begin with `:`), after its built-ins, each
 * with its description and whether its requirements allow it; and whether they allow each built-in (`builtins`), which
 * its menu greys out where not ("Disabled by requirements"). Null where Codex cannot list them.
 */
async function codexProfiles(client: CodexClient, cwd: string | null): Promise<Pick<StartingPermissions, 'profiles' | 'builtins'>> {
  try {
    const profiles: { id: string; description: string | null; allowed: boolean }[] = [];
    const builtins: Record<string, boolean> = {};
    for (const item of await client.list<{ id?: unknown; description?: unknown; allowed?: unknown }>('permissionProfile/list', cwd ? { cwd } : {})) {
      if (typeof item.id !== 'string' || !item.id) continue;
      if (item.id.startsWith(':')) builtins[item.id] = item.allowed !== false;
      else profiles.push({ id: item.id, description: typeof item.description === 'string' && item.description.trim() ? item.description.trim() : null, allowed: item.allowed !== false });
    }
    return { profiles, builtins };
  } catch {
    return { profiles: null, builtins: null };
  }
}

/** Codex's starting permissions written into the user's `config.toml` by its own `config/batchWrite`, the three keys
 *  together (each taken out with `null`, Codex's own default), clearing `default_permissions` if set so it does not shadow them. */
export async function writeCodexStarting(client: CodexClient, choice: string | null): Promise<StartingPermissions> {
  if (choice !== null && !Object.hasOwn(CODEX_CHOICES, choice)) throw new PolyError('invalid', 'Choose one of Codex’s permission settings.');
  const set = choice === null ? null : CODEX_CHOICES[choice];
  const current = await client.request<ConfigRead>('config/read', { includeLayers: false }).catch(() => null);
  const clearProfile = current?.config?.default_permissions !== undefined && current.config.default_permissions !== null;
  await client.request('config/batchWrite', {
    edits: [
      ...(['approval_policy', 'sandbox_mode', 'approvals_reviewer'] as const).map(key => ({ keyPath: key, value: set ? set[key] : null, mergeStrategy: 'replace' })),
      ...(clearProfile ? [{ keyPath: 'default_permissions', value: null, mergeStrategy: 'replace' }] : []),
    ],
    reloadUserConfig: true,
  });
  return codexStarting(client, null);
}

const antigravitySettingsFile = () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');

/** Antigravity CLI's own permission settings as they stand, word for word: it reads them as its process starts. */
export const antigravityPermissions = (): string => JSON.stringify(AGY_PERMISSION_KEYS.map(key => readJson(antigravitySettingsFile())?.[key] ?? null));

/** Antigravity CLI's starting permissions, model, and effort from `~/.gemini/antigravity-cli/settings.json`. */
export function antigravityStarting(): StartingPermissions {
  const file = antigravitySettingsFile();
  const settings = readJson(file);
  const rawModel = text(settings?.model);
  let defaultModel: string | null = rawModel;
  let defaultEffort: string | null = null;
  if (rawModel) {
    const match = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(rawModel);
    if (match && match[1].trim()) {
      const parsed = normalizeEffort(match[2]);
      if (parsed && KNOWN_EFFORTS.has(parsed)) {
        defaultModel = match[1].trim();
        defaultEffort = parsed;
      }
    }
  }
  if (!settings || !AGY_PERMISSION_KEYS.some(key => Object.hasOwn(settings, key))) {
    return { agent: 'antigravity', mode: null, label: null, file: fs.existsSync(file) ? file : null, defaultModel, defaultEffort };
  }
  const rawAgentMode = settings.agentMode === 'default' ? '' : (settings.agentMode ?? '');
  const found = Object.entries(ANTIGRAVITY_CHOICES).find(([, choice]) =>
    rawAgentMode === choice.agentMode
    && (settings.toolPermission ?? 'request-review') === choice.toolPermission
    && (settings.enableTerminalSandbox ?? false) === choice.enableTerminalSandbox
    && (settings.allowNonWorkspaceAccess ?? false) === choice.allowNonWorkspaceAccess
    && (choice.artifactReviewPolicy === undefined
      ? settings.artifactReviewPolicy === undefined
      : settings.artifactReviewPolicy === choice.artifactReviewPolicy));
  return { agent: 'antigravity', mode: found ? found[0] : 'custom', label: found ? found[1].label : 'Custom (settings.json)', file, defaultModel, defaultEffort };
}

/**
 * Antigravity's current CLI default value for an ACP selector (`mode`, `model`, `thought_level`) read live from
 * `~/.gemini/antigravity-cli/settings.json`, matched against the session's offered options (`src/acp.ts`).
 */
export function antigravityCliDefault(
  selector: { category?: string | null; options: { value: string; name?: string }[] },
): string | undefined {
  const start = antigravityStarting();
  const find = (wanted: string | null | undefined): string | undefined => {
    if (!wanted) return undefined;
    const low = wanted.toLowerCase();
    return selector.options.find(opt => opt.value === wanted || opt.value.toLowerCase() === low || opt.name?.toLowerCase() === low)?.value;
  };
  if (selector.category === 'mode') {
    if (start.mode === 'custom') {
      const raw = text(readJson(antigravitySettingsFile())?.agentMode);
      return find(raw === '' || !raw ? 'default' : raw);
    }
    const mode = start.mode === 'accept-edits' || start.mode === 'auto' || start.mode === 'plan' ? start.mode
      : start.mode === 'full' ? 'accept-edits' : 'default';
    return find(mode);
  }
  if (selector.category === 'model') return find(start.defaultModel);
  if (selector.category === 'thought_level') return find(start.defaultEffort);
  return undefined;
}

/**
 * Antigravity CLI's starting permissions written atomically into `~/.gemini/antigravity-cli/settings.json`, preserving
 * all other keys and file permissions (`0600` for a new file). Passing `null` removes the permission keys so `agy`'s
 * own defaults apply. A file that is not valid JSON is never overwritten.
 */
export function writeAntigravityStarting(choice: string | null): StartingPermissions {
  if (choice !== null && !Object.hasOwn(ANTIGRAVITY_CHOICES, choice)) throw new PolyError('invalid', 'Choose one of Antigravity’s permission settings.');
  const file = antigravitySettingsFile();
  const settings = settingsToChange(file);
  for (const key of AGY_PERMISSION_KEYS) delete settings[key];
  if (choice !== null) {
    const picked = ANTIGRAVITY_CHOICES[choice];
    settings.agentMode = picked.agentMode;
    settings.toolPermission = picked.toolPermission;
    settings.enableTerminalSandbox = picked.enableTerminalSandbox;
    settings.allowNonWorkspaceAccess = picked.allowNonWorkspaceAccess;
    if (picked.artifactReviewPolicy !== undefined) settings.artifactReviewPolicy = picked.artifactReviewPolicy;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: modeOf(file) ?? 0o600 });
  return antigravityStarting();
}

/**
 * Reads the provider Claude Code is configured for and writes provider configuration into its user
 * settings, where its own setup writes it: `/setup-bedrock` and `/setup-vertex` save "to the `env` block of your user
 * settings file" (code.claude.com `docs/en/amazon-bedrock`, `google-vertex-ai`), and a gateway is "the `env` block of a
 * settings file" with `ANTHROPIC_BASE_URL` and a credential variable (`docs/en/llm-gateway-connect`, "Set in a settings
 * file"). Read as Claude Code reads it: the user settings' `env` over the environment Poly starts it with (the login
 * shell's), since "the settings-file value applies". Its precedence (`docs/en/authentication`, "Authentication
 * precedence"): a cloud provider when `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX` is set; else
 * `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `apiKeyHelper`; else the claude.ai sign-in. `ANTHROPIC_BASE_URL` alone
 * "doesn't replace the subscription … a saved claude.ai login remains the active credential" (`docs/en/llm-gateway`), so
 * such a gateway is said to receive the sign-in (`credential: null`). Only the names of credential variables are read
 * out; a value never leaves this file.
 */
export interface ClaudeProvider {
  kind: 'account' | 'bedrock' | 'vertex' | 'gateway';
  /** A gateway that is a maker's address in the catalogue (`provider-catalogue.ts`): the maker and option, by id and name,
   *  and what the option asked, read back from the address. */
  named: { maker: string; makerName: string; option: string; optionLabel: string; fields: Record<string, string> } | null;
  baseUrl: string | null;
  /** The credential Claude Code sends to a gateway: the variable that holds it, `apiKeyHelper`, or null for the sign-in. */
  credential: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY' | 'apiKeyHelper' | null;
  /** Bedrock's `AWS_REGION` and `AWS_PROFILE`; Vertex's `CLOUD_ML_REGION` and `ANTHROPIC_VERTEX_PROJECT_ID`. */
  region: string | null; profile: string | null; project: string | null;
  /** Where the provider is set: Claude Code's user settings, or the environment it is started with. */
  source: 'settings' | 'environment' | null;
  file: string;
}
const truthy = (value: unknown) => typeof value === 'string' && /^(1|true|yes)$/i.test(value.trim());
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const userSettings = () => path.join(claudeHome(), 'settings.json');
export function claudeProvider(environment: NodeJS.ProcessEnv = process.env): ClaudeProvider {
  const file = userSettings();
  const read = readJson(file);
  const own = (read?.env && typeof read.env === 'object' ? read.env : {}) as Record<string, unknown>;
  const value = (key: string) => (Object.hasOwn(own, key) ? own[key] : environment[key]);
  const from = (...keys: string[]): ClaudeProvider['source'] => (keys.some(key => Object.hasOwn(own, key) && own[key] !== '') ? 'settings' : 'environment');
  const base = { named: null, baseUrl: null, credential: null, region: null, profile: null, project: null, file };
  if (truthy(value('CLAUDE_CODE_USE_BEDROCK'))) return { ...base, kind: 'bedrock', region: text(value('AWS_REGION')), profile: text(value('AWS_PROFILE')), source: from('CLAUDE_CODE_USE_BEDROCK') };
  if (truthy(value('CLAUDE_CODE_USE_VERTEX'))) return { ...base, kind: 'vertex', region: text(value('CLOUD_ML_REGION')), project: text(value('ANTHROPIC_VERTEX_PROJECT_ID')), source: from('CLAUDE_CODE_USE_VERTEX') };
  const credential: ClaudeProvider['credential'] = text(value('ANTHROPIC_AUTH_TOKEN')) ? 'ANTHROPIC_AUTH_TOKEN' : text(value('ANTHROPIC_API_KEY')) ? 'ANTHROPIC_API_KEY'
    : text(read?.apiKeyHelper) ? 'apiKeyHelper' : null;
  const baseUrl = text(value('ANTHROPIC_BASE_URL'));
  if (baseUrl) {
    const found = matchAddress('claude', baseUrl, { ...environment, ...own });
    const named = found && { maker: found.maker.id, makerName: found.maker.name, option: found.option.id, optionLabel: found.option.label, fields: found.fields };
    return { ...base, kind: 'gateway', named, baseUrl, credential, source: from('ANTHROPIC_BASE_URL') };
  }
  return { ...base, kind: 'account', credential, source: null };
}
/** The provider as one string for the engine to compare launches by (`src/engine.ts`, `providerKey`): no credential's value. */
export const claudeProviderKey = (): string => {
  const { kind, baseUrl, credential, region, profile, project } = claudeProvider();
  return JSON.stringify([kind, baseUrl, credential, region, profile, project]);
};
/** What a Claude Code turn runs on, kept on its record for the next turn to compare (`log-derive.ts` `sessionFor`): null for
 *  the CLI's own account, whatever key or sign-in it uses; else its kind and its address alone, so that a change of region,
 *  profile, project or key scheme is no change of provider, as `main` resumed across one. */
export const claudeTurnProvider = (): string | null => {
  const { kind, baseUrl } = claudeProvider();
  return kind === 'account' ? null : JSON.stringify([kind, baseUrl]);
};

/** What Settings › Agents asks for each provider; `key` and `scheme` a gateway's (the Claude app's "Gateway API key" and
 *  "Gateway auth scheme": Bearer, its default, or x-api-key). An empty `key` keeps the credential saved with that scheme
 *  for the person's own gateway, never a maker's.
 *  `named`: a maker of the catalogue by its id and option, its key, and what the option asks (`fields`); an empty `key`
 *  keeps the one saved for that same address. */
export interface ClaudeProviderChoice {
  kind: ClaudeProvider['kind'] | 'named';
  region?: string | null; profile?: string | null; project?: string | null;
  baseUrl?: string | null; key?: string | null; scheme?: 'bearer' | 'x-api-key';
  maker?: string; option?: string; fields?: Record<string, string>;
}
// Every provider switch Anthropic's page lists (`docs/en/env-vars`, the `CLAUDE_CODE_USE_*` rows; the CLI's own endpoint
// table names the same six), each turning on a provider other than Anthropic's API.
const PROVIDER_SWITCHES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE'];
// The keys this choice owns in the user settings' `env`: each provider's switch and a gateway's address and credential.
// A region, a profile or a project left from an earlier choice stays: it does nothing without its provider's switch, and
// the person may have set it for something else.
const SWITCHES = [...PROVIDER_SWITCHES, 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];
const line = (value: unknown, what: string, max = 1000): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max || /[\r\n\0]/.test(value)) throw new PolyError('invalid', `${what} is one line of text.`);
  return value.trim() || null;
};
/**
 * The provider written into Claude Code's user settings as its own setup writes it: the file read whole, the `env` keys
 * of the choice set and the other providers' switches taken out, written whole as JSON with two spaces through a file
 * renamed into place (as `writeClaudeStarting`). A value in the user settings' `env` replaces the same variable exported
 * in the shell, and an empty one cancels a shell's provider switch (`docs/en/settings-reference`, "How `env` values
 * interact with your shell"). A gateway is never written without its credential: Claude Code would send the person's
 * claude.ai sign-in to it (`docs/en/llm-gateway`, "Subscriptions and gateways"); its credential variable that it does not
 * use and every provider switch are written empty, and the person's own custom headers and `apiKeyHelper` stay with their
 * gateway. A maker of the catalogue is written as its page writes it (its `env`, the key in the variable the
 * page names), with each of the four things a request takes from elsewhere pinned to the maker's own: the `x-api-key`
 * and `Authorization` headers (its key in both credential variables, or, keyed by `ANTHROPIC_API_KEY`, the token
 * empty), the extra headers (`ANTHROPIC_CUSTOM_HEADERS` empty) and where the request goes (its address, every provider
 * switch empty); so no key saved by `/login`, sign-in, helper, header or switch of the user's has a slot to fill,
 * and the user's `apiKeyHelper` is cleared (below). A
 * project's or a managed settings file outranks the user's and follows Claude Code's own layering.
 * Removed on change: where the file's address is a maker's, every name that
 * maker's entry writes; and always the providers' switches. Nothing is recorded and nothing is put back;
 * before a Save the page names every value of the person's own it replaces or takes out (`claudeProviderChanges`).
 */
function planClaudeProvider(choice: ClaudeProviderChoice): { file: string; settings: Record<string, unknown>; changes: ClaudeProviderChanges } {
  if (!choice || typeof choice !== 'object' || !['account', 'bedrock', 'vertex', 'gateway', 'named'].includes(choice.kind)) {
    throw new PolyError('invalid', 'Choose your Claude account, Amazon Bedrock, Google Vertex AI, a provider or a gateway.');
  }
  const file = userSettings();
  const settings = settingsToChange(file);
  const was = object(settings.env);
  const helper = text(settings.apiKeyHelper);
  const env = { ...was };
  const before = { token: text(env.ANTHROPIC_AUTH_TOKEN), apiKey: text(env.ANTHROPIC_API_KEY), baseUrl: text(env.ANTHROPIC_BASE_URL) };
  const now = matchAddress('claude', env.ANTHROPIC_BASE_URL, was);
  for (const key of now ? makerNames(now.option) : []) delete env[key];
  for (const key of SWITCHES) delete env[key];
  const set = (key: string, value: string | null) => { if (value) env[key] = value; else delete env[key]; };
  // A gateway's or a maker's credential: the key in the variable it uses; the other written empty, or, for a maker keyed by
  // `ANTHROPIC_AUTH_TOKEN`, its key too, so that `x-api-key` holds it and not a key `/login` saved. And no provider switch.
  const pin = (used: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY', key: string, both: boolean) => {
    env[used] = key;
    env[used === 'ANTHROPIC_AUTH_TOKEN' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'] = both && used === 'ANTHROPIC_AUTH_TOKEN' ? key : '';
    for (const name of PROVIDER_SWITCHES) env[name] = '';
  };
  if (choice.kind === 'bedrock') {
    env.CLAUDE_CODE_USE_BEDROCK = '1';
    // Mantle is no provider of its own but Bedrock's companion (Claude Code's "Bedrock + Mantle"): the person's stays.
    if (text(was.CLAUDE_CODE_USE_MANTLE)) env.CLAUDE_CODE_USE_MANTLE = was.CLAUDE_CODE_USE_MANTLE;
    set('AWS_REGION', line(choice.region, 'The AWS region', 100));
    set('AWS_PROFILE', line(choice.profile, 'The AWS profile', 200));
  } else if (choice.kind === 'vertex') {
    const project = line(choice.project, 'The project ID', 200);
    if (!project) throw new PolyError('invalid', 'Google Vertex AI needs your Google Cloud project ID.');
    env.CLAUDE_CODE_USE_VERTEX = '1';
    env.ANTHROPIC_VERTEX_PROJECT_ID = project;
    set('CLOUD_ML_REGION', line(choice.region, 'The region', 100));
  } else if (choice.kind === 'gateway') {
    const baseUrl = line(choice.baseUrl, 'The gateway address');
    if (!baseUrl || !/^https?:\/\/[^\s/]+\S*$/.test(baseUrl)) throw new PolyError('invalid', 'The gateway address is an http or https URL.');
    const scheme = choice.scheme === 'x-api-key' ? 'x-api-key' : 'bearer';
    // A key left empty keeps the one saved with that scheme for the person's own gateway, its address changed or not;
    // never a maker's, whose key goes to its own address alone.
    const key = line(choice.key, 'The gateway key', 10_000) ?? (now ? null : scheme === 'bearer' ? before.token : before.apiKey);
    if (!key) throw new PolyError('invalid', 'A gateway needs its key. Without one, Claude Code would send your Claude sign-in to the gateway.');
    env.ANTHROPIC_BASE_URL = baseUrl;
    pin(scheme === 'bearer' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY', key, false);
  } else if (choice.kind === 'named') {
    const { maker, option } = chosen('claude', choice.maker, choice.option);
    const fields = askedFields(option, choice.fields);
    const values = Object.fromEntries(Object.entries(option.env).map(([key, value]) => [key, filled(value, fields)]));
    // A key left empty keeps the one saved for this same address: keyed by `ANTHROPIC_AUTH_TOKEN`, the token, else the key
    // Poly pinned beside it.
    const key = line(choice.key, 'The API key', 10_000)
      ?? (before.baseUrl === values.ANTHROPIC_BASE_URL ? (option.keyIn === 'ANTHROPIC_AUTH_TOKEN' ? before.token ?? before.apiKey : before.apiKey) : null);
    if (!key) throw new PolyError('invalid', `Enter your ${maker.name} API key.`);
    Object.assign(env, values);
    pin(option.keyIn, key, true);
    env.ANTHROPIC_CUSTOM_HEADERS = '';
  }
  if (Object.keys(env).length) settings.env = env; else delete settings.env;
  // Clear any user `apiKeyHelper` when switching to a catalogue provider: in a terminal Claude Code prompts before using
  // `ANTHROPIC_API_KEY`, defaults to No, and falls back to sending the helper's key to the provider; a settings file cannot
  // blank a helper the way it can an env variable.
  if (choice.kind === 'named') delete settings.apiKeyHelper;
  // What of the person's own this Save replaces or takes out: a value the file holds that is not what the entry of the
  // maker the file now points at writes under that name (its values). Not the providers' switches, which are the choice
  // itself, nor what the dialog asks for and shows (a cloud's region, profile, project; a gateway's address). The outgoing provider's own key
  // is said in words (`key`) where the Save loses it, unless the person typed its replacement for the same address: a
  // maker's, in the variable its page names, and in the other where Poly pinned the same key; a gateway's, the token,
  // else the key, as `claudeProvider` reads it. Any other credential is the person's own, named by its variable like
  // every other value. The person's own gateway, left for another choice, is one thing to them: its address and its
  // key. A value written empty is taken out.
  const makers = (name: string, value: unknown) => Boolean(now) && Object.hasOwn(now!.option.env, name) && filled(now!.option.env[name], now!.fields) === value;
  const asked = choice.kind === 'bedrock' ? ['AWS_REGION', 'AWS_PROFILE'] : choice.kind === 'vertex' ? ['ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION']
    : choice.kind === 'gateway' ? ['ANTHROPIC_BASE_URL'] : [];
  const saved = !before.baseUrl ? null : now ? text(was[now.option.keyIn]) : before.token ?? before.apiKey;
  const theirs = saved ? ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].filter(name => text(was[name]) === saved) : [];
  const moved = before.baseUrl !== null && text(env.ANTHROPIC_BASE_URL) !== before.baseUrl;
  const left = moved && !now && choice.kind !== 'gateway';
  const mine = Object.keys(was).filter(name => text(was[name]) && !makers(name, was[name])
    && !['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', ...asked, ...theirs, ...(left ? ['ANTHROPIC_BASE_URL'] : [])].includes(name));
  const gone = (name: string) => !Object.hasOwn(env, name) || env[name] === '';
  const typed = line(choice.key, 'The key', 10_000) !== null;
  const lost = saved !== null && saved !== env.ANTHROPIC_AUTH_TOKEN && saved !== env.ANTHROPIC_API_KEY && (moved || !typed);
  const changes: ClaudeProviderChanges = {
    replaces: mine.filter(name => !gone(name) && env[name] !== was[name]),
    removes: [...mine.filter(gone), ...(helper && !text(settings.apiKeyHelper) ? ['apiKeyHelper'] : [])],
    key: now ? (lost ? `your ${now.maker.name} key` : null)
      : left ? `your gateway at ${hostOf(before.baseUrl!)}${lost ? ' and its key' : ''}`
        : lost ? `your key for ${hostOf(before.baseUrl!)}` : null,
  };
  return { file, settings, changes };
}
const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url; } };
/** The names (never a value) of what of the person's own a Save of this choice would replace or take out; `key`, the
 *  outgoing provider's own key that it loses, in words ("your Z.ai key", "your gateway at gateway.example.com and its
 *  key", "your key for gateway.example.com"). */
export interface ClaudeProviderChanges { replaces: string[]; removes: string[]; key: string | null }
export const claudeProviderChanges = (choice: ClaudeProviderChoice): ClaudeProviderChanges => planClaudeProvider(choice).changes;
// Every name a maker's entry writes but what goes at every change (`SWITCHES`: the address, both credential variables,
// the provider switches): its `env` and the custom headers written empty.
const makerNames = (option: ClaudeOption): string[] => [...Object.keys(option.env), 'ANTHROPIC_CUSTOM_HEADERS'];

export function writeClaudeProvider(choice: ClaudeProviderChoice): ClaudeProvider {
  const { file, settings } = planClaudeProvider(choice);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A file that holds a gateway's or a maker's key is the person's alone; one that was there keeps its own mode otherwise.
  // A temporary that failed to take its place holds the key: `writeFileAtomic` removes it.
  const kept = modeOf(file) ?? 0o600;
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: choice.kind === 'gateway' || choice.kind === 'named' ? kept & 0o700 : kept });
  return claudeProvider();
}

/**
 * The key Claude Code's user settings hold for the provider they name (`keys.ts`): a maker's, in the variable its page
 * names, or the person's own gateway's, in the variable its scheme uses; with whose keys it is (`keyGroup`). Only a key
 * in the settings' `env` itself, where Poly's Save or the person put it: one exported in the shell is not read, nor
 * `auth.json`, a keychain or a `.env`. Null for the account, Bedrock and Vertex, and where no key is there. Its value
 * never leaves the engine. `maker` and `option`: the maker's entry it is, by id.
 */
export function claudeKeyHeld(): { group: string; key: string; maker: string | null; option: string | null } | null {
  const own = claudeProvider();
  if (own.kind !== 'gateway' || own.source !== 'settings' || !own.baseUrl) return null;
  const env = (readJson(userSettings())?.env ?? {}) as Record<string, unknown>;
  const found = matchAddress('claude', env.ANTHROPIC_BASE_URL, env);
  const key = found ? text(env[found.option.keyIn]) : text(env.ANTHROPIC_AUTH_TOKEN) ?? text(env.ANTHROPIC_API_KEY);
  if (!key) return null;
  return { group: found ? keyGroup(found.maker.id, found.option, own.baseUrl) : gatewayGroup(own.baseUrl), key, maker: found?.maker.id ?? null, option: found?.option.id ?? null };
}
/**
 * Another of a provider's kept keys put in Claude Code's user settings where its Save put the one in use (`keys.ts`): each
 * of the two credential variables that holds one of `listed` (the provider's keys as Poly keeps them) takes `key`, so a
 * maker keyed by `ANTHROPIC_AUTH_TOKEN` has it in both, as Save pins it, and nothing else in the file changes. Written
 * whole as `writeClaudeProvider` writes it. A variable holding a key Poly does not keep is never written over: false, and
 * nothing written.
 */
export function swapClaudeKey(listed: string[], key: string): boolean {
  const file = userSettings();
  const settings = readJson(file);
  if (!settings) return false;
  const env = { ...object(settings.env) };
  const slots = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].filter(name => typeof env[name] === 'string' && listed.includes(env[name] as string));
  if (!slots.length) return false;
  if (slots.every(name => env[name] === key)) return true;
  for (const name of slots) env[name] = key;
  writeFileAtomic(file, `${JSON.stringify({ ...settings, env }, null, 2)}\n`, { mode: (modeOf(file) ?? 0o600) & 0o700 });
  return true;
}

/** User-level native configuration file path for each first-class CLI harness (Settings › Agents edit link). */
export function cliConfigPath(agent: 'claude' | 'codex' | 'antigravity'): string {
  if (agent === 'claude') return path.join(claudeHome(), 'settings.json');
  if (agent === 'codex') return path.join(codexHome(), 'config.toml');
  if (agent === 'antigravity') return antigravitySettingsFile();
  throw new PolyError('invalid', 'Choose Claude Code, Codex or Antigravity.');
}

/**
 * Native sub-agent default model and reasoning effort for Claude Code (`env.CLAUDE_CODE_SUBAGENT_MODEL` and
 * `env.CLAUDE_CODE_SUBAGENT_EFFORT` in `~/.claude/settings.json`) and Codex (`agents.default_subagent_model` and
 * `agents.default_subagent_reasoning_effort` via `config/read` + `config/batchWrite`). Zero prompt injection: primary
 * sessions stay on the user's chosen model while spawned sub-agents follow each CLI's own native config keys.
 */
export interface SubagentDefaults {
  agent: 'claude' | 'codex';
  model: string | null;
  effort: string | null;
  file: string | null;
}

function normalizeSubagentInput(agent: SubagentDefaults['agent'], next: { model: string | null; effort: string | null }): { model: string | null; effort: string | null } {
  if (!next || typeof next !== 'object') throw new PolyError('invalid', 'Send sub-agent default model and effort.');
  const model = line(next.model, 'The sub-agent default model', 200);
  const effort = line(next.effort, 'The sub-agent default effort', 200);
  if (effort !== null && !isEffort(agent, effort)) {
    throw new PolyError('invalid', 'Choose a supported reasoning effort, or null for the CLI default.');
  }
  return { model, effort };
}

/** Reads Claude Code's native sub-agent model and effort overrides from `~/.claude/settings.json`'s `env` block. */
export function claudeSubagentDefaults(): SubagentDefaults {
  const file = userSettings();
  const env = object(readJson(file)?.env);
  return {
    agent: 'claude',
    model: text(env.CLAUDE_CODE_SUBAGENT_MODEL),
    effort: text(env.CLAUDE_CODE_SUBAGENT_EFFORT),
    file: fs.existsSync(file) ? file : null,
  };
}

/**
 * Atomically updates `env.CLAUDE_CODE_SUBAGENT_MODEL` and `env.CLAUDE_CODE_SUBAGENT_EFFORT` in `~/.claude/settings.json`
 * (deleting each key when null, removing `env` if left empty, preserving all other keys and file permissions; never
 * touching `CLAUDE_CODE_EFFORT_LEVEL`).
 */
export function writeClaudeSubagentDefaults(next: { model: string | null; effort: string | null }): SubagentDefaults {
  const { model, effort } = normalizeSubagentInput('claude', next);
  const file = userSettings();
  const settings = settingsToChange(file);
  const env = { ...object(settings.env) };
  if (model === null) delete env.CLAUDE_CODE_SUBAGENT_MODEL; else env.CLAUDE_CODE_SUBAGENT_MODEL = model;
  if (effort === null) delete env.CLAUDE_CODE_SUBAGENT_EFFORT; else env.CLAUDE_CODE_SUBAGENT_EFFORT = effort;
  if (Object.keys(env).length) settings.env = env; else delete settings.env;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: modeOf(file) ?? 0o644 });
  return claudeSubagentDefaults();
}

/** Reads Codex's native `[agents].default_subagent_model` and `default_subagent_reasoning_effort` via `config/read`. */
export async function codexSubagentDefaults(client: CodexClient, cwd: string | null): Promise<SubagentDefaults> {
  const read = await client.request<ConfigRead>('config/read', { includeLayers: false, ...(cwd ? { cwd } : {}) });
  const agents = object(read.config?.agents);
  const fallback = cliConfigPath('codex');
  const file = read.origins?.['agents.default_subagent_model']?.name?.file
    ?? read.origins?.['agents.default_subagent_reasoning_effort']?.name?.file
    ?? (fs.existsSync(fallback) ? fallback : null);
  return {
    agent: 'codex',
    model: text(agents.default_subagent_model),
    effort: text(agents.default_subagent_reasoning_effort),
    file,
  };
}

/** Writes Codex's native `[agents].default_subagent_model` and `default_subagent_reasoning_effort` via `config/batchWrite`. */
export async function writeCodexSubagentDefaults(client: CodexClient, next: { model: string | null; effort: string | null }): Promise<SubagentDefaults> {
  const { model, effort } = normalizeSubagentInput('codex', next);
  // Codex's `[agents]` takes a model and no provider: a maker's model, Poly's joined id (`codexModel`), is no model Codex's
  // configuration knows, and never reaches its file.
  if (codexModel(model).provider) throw new PolyError('invalid', 'A sub-agent default is one of Codex’s own models.');
  await client.request('config/batchWrite', {
    edits: [
      { keyPath: 'agents.default_subagent_model', value: model, mergeStrategy: 'replace' },
      { keyPath: 'agents.default_subagent_reasoning_effort', value: effort, mergeStrategy: 'replace' },
    ],
    reloadUserConfig: true,
  });
  return codexSubagentDefaults(client, null);
}
