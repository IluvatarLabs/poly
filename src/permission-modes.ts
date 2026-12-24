// A chat's permission choice (`Selection.approval`, with `plan`) as each agent's own mode, by its CLI's own means. One
// choice means the same across agents, so that a switch carries it as the new agent's closest mode and never a more
// permissive one, with nothing to translate. A chat saved before
// these read Poly's older ladder, which `settled` takes in where the log is read, the log itself left as it is.
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Access, Agent, Approval, Selection } from './contract.ts';

/** What a turn names of its permissions, as the workers take them (`WorkerConfig.mode`, `.approvalPolicy`, `.plan`). */
export interface PermissionTurn { mode: Access; approvalPolicy: Approval | string; plan?: boolean }

const PROFILE = 'profile:';
/** One of the person's own Codex permission profiles, by its id (`permissionProfile/list`); null for any other choice. */
export const profileOf = (approval: string | null | undefined): string | null =>
  (typeof approval === 'string' && approval.startsWith(PROFILE) && approval.length > PROFILE.length ? approval.slice(PROFILE.length) : null);

/** A choice the engine takes: one of the five, or a profile id of at most 200 characters with no control character. */
export function isApproval(value: unknown): value is Approval {
  if (value === 'cli' || value === 'manual' || value === 'edits' || value === 'auto' || value === 'full') return true;
  const id = profileOf(value as string);
  return id !== null && id.length <= 200 && !/[\u0000-\u001f\u007f]/.test(id);
}

/**
 * A choice as saved before each agent's own modes: `ask`, Poly's "Ask for approval", was Claude Code's `default` and
 * Antigravity's `default` (now `manual`), and Codex's workspace sandbox with on-request approval (now `edits`, which
 * Codex calls "Ask for approval"). Any other choice is as saved.
 */
export const levelOf = (agent: Agent, approval: string): Approval => (approval === 'ask' ? (agent === 'codex' ? 'edits' : 'manual') : approval as Approval);

/**
 * A selection as the engine and the page read it: its older `ask` as `levelOf` gives it, and its older Read only (`access`
 * `read`) as the agent's own nearest for Claude, Codex and Antigravity: Codex's Read Only (`manual`); Claude's plan mode,
 * which Read only always was (`plan`, the choice under it kept, as Read only kept it), and Antigravity's, which ran it as
 * plan mode too. Another ACP agent keeps `read` so its own read-only mode (`HarnessAcp.modes.read`, e.g. Kilo's `ask`) runs.
 */
export function settled<T extends Pick<Selection, 'agent' | 'access' | 'approval' | 'plan'>>(selection: T): T {
  const approval = levelOf(selection.agent, selection.approval);
  if (selection.access !== 'read') return approval === selection.approval ? selection : { ...selection, approval };
  if (selection.agent === 'codex') return { ...selection, access: 'edit', approval: 'manual' };
  if (selection.agent === 'claude' || selection.agent === 'antigravity') return { ...selection, access: 'edit', approval, plan: true };
  return approval === selection.approval ? selection : { ...selection, approval };
}

/**
 * A choice a switch carries to another agent: as it is, save Plan from an agent whose Plan is its mode (Claude,
 * Antigravity: nothing runs that the plan has not been approved for) into Codex, whose Plan is a collaboration mode with
 * its permission profile still in force (`codexPermissions`). There it is Plan over Read Only, never the choice under it,
 * which that Plan held back. Likewise, leaving an agent whose own plan/read-only mode was picked from its mode menu
 * (`fromOwnPlan`: OpenCode `plan`, Kilo `ask`/`plan`, whose `options` do not travel) carries Plan over Manual/Read Only
 * (`plan: true, approval: 'manual'`) so the switch can never become more permissive. `from` is the agent the chat leaves.
 */
export function carried<T extends Pick<Selection, 'agent' | 'approval' | 'plan'>>(from: Agent, selection: T, fromOwnPlan = false): T {
  if (from === selection.agent) return selection;
  if (fromOwnPlan) return { ...selection, plan: true, approval: 'manual' };
  return from !== 'codex' && selection.agent === 'codex' && selection.plan === true && selection.approval !== 'manual'
    ? { ...selection, approval: 'manual' } : selection;
}

/**
 * A turn's choice as one of the five or a profile, its older `ask` and Read only taken in as `settled` takes them (an older
 * Read only reaches here only from a record of what a session held, `WorkerConfig.held`; Claude and Antigravity read it
 * as plan mode before this).
 */
const levelFor = (agent: Agent, turn: PermissionTurn): Approval => (turn.mode === 'read' ? 'manual' : levelOf(agent, turn.approvalPolicy));

const CLAUDE: Record<string, PermissionMode> = { manual: 'default', edits: 'acceptEdits', auto: 'auto', full: 'bypassPermissions' };
/**
 * Claude Code's own permission mode for a turn (`sdk.d.ts`, `PermissionMode`): `plan` while plan mode is chosen (or an
 * older Read only); none for CLI settings, so that Claude Code starts in its own; a Codex profile of the person's as
 * `default` (Manual), the closest that is never more permissive.
 */
export function claudeMode(turn: PermissionTurn): PermissionMode | null {
  if (turn.plan || turn.mode === 'read') return 'plan';
  const level = levelFor('claude', turn);
  return level === 'cli' ? null : CLAUDE[level] ?? 'default';
}

/** Claude Code's mode a selection gives its session (`claudeMode`); null for CLI settings. */
export const givenClaudeMode = (selection: Pick<Selection, 'access' | 'approval' | 'plan'>): PermissionMode | null =>
  claudeMode({ mode: selection.access, approvalPolicy: selection.approval, plan: selection.plan === true });

/**
 * Codex's own permission profile, approval and reviewer, each as its `/permissions` sends them by `thread/settings/update`
 * (`tui/src/chatwidget/permissions_menu.rs`, `open_permission_profiles_popup`; `tui/src/app/config_persistence.rs`,
 * `select_permission_profile`, at `rust-v0.174.0`): Read Only `:read-only` and Ask for approval `:workspace` with
 * on-request approval (so Codex asks for what its sandbox blocks); Approve for me the same with Codex's own auto-review
 * reviewer; Full Access `:danger-full-access` with approval `never`; the person's own profile by its id alone, approval and
 * reviewer left as the thread holds them, as the TUI sends one. `:workspace` is built from the person's own
 * `[sandbox_workspace_write]` (its network access and writable roots, `core/src/config/permissions.rs`); none for CLI settings.
 */
export function codexPermissions(turn: PermissionTurn, approveForMe = true): Record<string, string> {
  const chosen = levelFor('codex', turn);
  // Approve for me where Codex's `guardian_approval` is off: its Ask for approval, as its `/permissions` refuses Approve
  // for me then ("Approve for me is unavailable", `permissions_menu.rs`); the choice carried from another agent's Auto.
  const level = chosen === 'auto' && !approveForMe ? 'edits' : chosen;
  if (level === 'cli') return {};
  const own = profileOf(level);
  if (own) return { permissions: own };
  const [permissions, approvalPolicy, approvalsReviewer] = level === 'full' ? [':danger-full-access', 'never', 'user']
    : level === 'auto' ? [':workspace', 'on-request', 'auto_review']
      : level === 'edits' ? [':workspace', 'on-request', 'user'] : [':read-only', 'on-request', 'user'];
  return { permissions, approvalPolicy, approvalsReviewer };
}

/**
 * Whether Codex offers "Approve for me": its `/permissions` lists it, and takes it, only with its `guardian_approval`
 * feature on (`tui/src/chatwidget/permission_popups.rs`, `permissions_menu.rs`), as `experimentalFeature/list` reports it
 * (`v2/experimental_feature.rs`, paged); null where Codex cannot say (an older Codex without the request).
 */
export async function codexApproveForMe(client: { request(method: string, params: unknown): Promise<unknown> }): Promise<boolean | null> {
  try {
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const answer = await client.request('experimentalFeature/list', { limit: 200, ...(cursor ? { cursor } : {}) }) as
        { data?: { name?: string; enabled?: boolean }[]; nextCursor?: string | null } | null;
      const found = (answer?.data ?? []).find(feature => feature.name === 'guardian_approval');
      if (found) return found.enabled === true;
      cursor = answer?.nextCursor ?? null;
      if (!cursor) return null;
    }
  } catch { /* An older Codex without the request. */ }
  return null;
}

/**
 * The effort Codex's plan mode runs at where none is chosen, as its terminal sets it: `ultra` where the thread's own is
 * (`tui/src/chatwidget/session_flow.rs`), else config.toml's `plan_mode_reasoning_effort`, else the Plan mode's own in
 * `collaborationMode/list` (`tui/src/chatwidget/settings.rs`, `set_collaboration_mask`); null where Codex cannot say.
 */
export async function codexPlanEffort(client: { request(method: string, params: unknown): Promise<unknown> }, config: { plan_mode_reasoning_effort?: unknown } | null, own: string | null): Promise<string | null> {
  if (own === 'ultra') return own;
  if (typeof config?.plan_mode_reasoning_effort === 'string') return config.plan_mode_reasoning_effort;
  try {
    const { data } = await client.request('collaborationMode/list', {}) as { data?: { mode?: string | null; reasoning_effort?: string | null }[] };
    return data?.find(each => each.mode === 'plan')?.reasoning_effort ?? null;
  } catch { return null; }
}

/**
 * Antigravity's own `mode` (its ACP session modes `default`, `accept-edits`, `auto` and `plan`, as `agy --help` and its
 * changelog name them) for a turn; null keeps the session's own, for CLI settings and for Full access, which is its
 * `--dangerously-skip-permissions` at launch (`acp.ts`, `isAntigravityFull`). A Codex profile is its `default`.
 */
export function antigravityMode(turn: PermissionTurn): string | null {
  if (turn.plan || turn.mode === 'read') return 'plan';
  const level = levelFor('antigravity', turn);
  return level === 'edits' ? 'accept-edits' : level === 'auto' ? 'auto' : level === 'cli' || level === 'full' ? null : 'default';
}

/** Whether a turn is Full access for Antigravity: chosen, and neither plan mode nor an older Read only over it. */
export const antigravityFull = (turn: PermissionTurn): boolean => turn.mode !== 'read' && turn.plan !== true && levelFor('antigravity', turn) === 'full';
