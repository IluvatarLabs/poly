// Shared native permission modes, menu items, and CLI default-permissions cache used by both `composer.js` and
// `model-picker.js` (`createModelControl`). Leaf module with zero imports so neither consumer introduces a cycle.

const enc = encodeURIComponent;

// Each agent's own permission modes, in its CLI's words and order. The chat's choice (`Selection.approval`, and `plan`
// for Claude's and Antigravity's Plan) has one meaning for every agent, each running it as its own CLI's mode
// (`src/permission-modes.ts`), so a switch carries it as the new agent's closest mode, never a more permissive one.
// `cli` names the mode the CLI's own settings start in (`default-permissions`' `mode`). Full access (`full`)
// is in every agent's menu; the first pick on this Mac asks once (`model-picker.js` `confirmFull`), as Codex does, and
// ⇧Tab reaches it only after that.
export const AGENT_MODES = {
  // Claude Code's, in its ⇧Tab order: "`default` (labeled Manual in the mode indicator), `acceptEdits`, and `plan`, then
  // `bypassPermissions` and `auto` where available" (code.claude.com/docs/en/interactive-mode); each line its
  // permission-modes page's "What runs without asking".
  claude: [
    { value: 'manual', cli: 'default', label: 'Manual', line: 'Reads files without asking; asks before edits and\u00a0commands' },
    { value: 'edits', cli: 'acceptEdits', label: 'Accept edits', line: 'Reads, file edits and common filesystem commands without\u00a0asking' },
    { value: 'plan', cli: 'plan', label: 'Plan', line: 'Reads and plans; changes nothing until you approve the\u00a0plan' },
    { value: 'full', cli: 'bypassPermissions', label: 'Bypass permissions', line: 'Everything without asking, with a few\u00a0exceptions' },
    { value: 'auto', cli: 'auto', label: 'Auto', line: 'Everything, with background safety\u00a0checks' },
  ],
  // Codex's `/permissions`, in its order and words (`tui/src/chatwidget/permissions_menu.rs` at `rust-v0.174.0`); the
  // person's own profiles follow (`permissionProfile/list`), then its Plan, a collaboration mode beside them.
  codex: [
    { value: 'edits', cli: 'ask', label: 'Ask for approval', line: 'Read and edit workspace files and run commands, with approval required for internet access or edits outside the\u00a0workspace' },
    { value: 'auto', cli: 'auto', label: 'Approve for me', line: 'Only ask for actions detected as potentially\u00a0unsafe' },
    { value: 'full', cli: 'full', label: 'Full Access', line: 'Use with caution: Codex can edit files outside this workspace and access the internet without\u00a0approval' },
    { value: 'manual', cli: 'read-only', label: 'Read Only', line: 'Read workspace files, with approval required for edits or internet\u00a0access' },
  ],
  // Antigravity's own modes, `default`, `accept-edits`, `auto` and `plan`, each in its own words (its `agy` binary 1.5.28);
  // Full access is its `--dangerously-skip-permissions`.
  antigravity: [
    { value: 'manual', label: 'Default', line: 'Standard\u00a0behavior' },
    { value: 'edits', label: 'Accept edits', line: 'Auto-approve file edits, prompt for\u00a0commands' },
    { value: 'auto', label: 'Auto', line: 'Auto-approve edits and safe commands, prompt on irreversible\u00a0actions' },
    { value: 'plan', label: 'Plan', line: 'Research and plan without making\u00a0changes' },
    { value: 'full', label: 'Full access', line: 'Auto-approve all tool permission requests without\u00a0prompting' },
  ],
};

export const CLI_SETTINGS = 'CLI settings';
// A choice carried into an ACP agent whose modes are its own (`acpCarried`), and Full access where it is that agent's
// launch setting (`launchFull`), in words of no one CLI's: those Claude Code's and Antigravity's share, and Full access.
export const CHOICE_WORD = { manual: 'Manual', edits: 'Accept edits', auto: 'Auto', full: 'Full access' };

export const fullAccessConfirmed = store => store.get('full-access-confirmed', false) === true;

// An ACP agent's own plan or read-only mode picked from its mode menu (`options.mode`, else `options.modes`), given its
// `AgentInfo.modes`; else null. Where its Full access is a launch setting (`AgentInfo.fullLaunch`), the engine starts it
// without that setting while one is picked and says so, the choice kept for the next mode (`src/providers.ts`
// `ownPlanPicked`, whose rule this mirrors, as `AgentInfo` carries no field for it).
export function ownPlanPicked(modes, options) {
  const picked = options?.mode ?? options?.modes;
  return modes && picked && (picked === modes.plan || picked === modes.read) ? picked : null;
}

// A Codex permission profile of the person's own (`Selection.approval` `profile:<id>`), by its id; else null.
export const profileId = approval => (typeof approval === 'string' && approval.startsWith('profile:') ? approval.slice(8) : null);

// Whether plan mode is the agent's mode (Claude's and Antigravity's Plan), not Codex's collaboration mode beside its permissions.
export const planIsMode = agent => agent !== 'codex';

export const isNativePermissionAgent = agent => Boolean(agent && Object.hasOwn(AGENT_MODES, agent));

export const isCliFull = info => Boolean(info && (info.mode === 'full' || info.mode === 'bypassPermissions'));

/**
 * The agent's own mode a choice gives it (`AGENT_MODES` row), null for CLI settings: plan mode where it is the agent's
 * mode; a Codex profile its own row; a Codex profile for another agent as its Manual or Default, as the engine runs it;
 * Approve for me where Codex does not offer it (`cli.approveForMe` false) as its Ask for approval, as the engine gives
 * it (`permission-modes.ts` `codexPermissions`).
 */
export function modeRow(agent, sel, cli = null) {
  const rows = AGENT_MODES[agent];
  if (!rows || !sel) return null;
  if (sel.plan && planIsMode(agent)) return rows.find(row => row.value === 'plan');
  const profile = profileId(sel.approval);
  if (profile) return agent === 'codex' ? { value: sel.approval, label: profile, line: '' } : rows.find(row => row.value === 'manual');
  const value = agent === 'codex' && sel.approval === 'auto' && cli?.approveForMe === false ? 'edits' : sel.approval;
  return rows.find(row => row.value === value) || null;
}

// The control's word: the mode's, else the CLI's own starting mode in its words, "(CLI)" after it, else "CLI settings".
export function chosenWord(agent, sel, cli) {
  const row = modeRow(agent, sel, cli);
  if (row) return row.label;
  const own = cli?.mode ? AGENT_MODES[agent]?.find(item => item.cli === cli.mode)?.label : null;
  return own || cli?.label ? `${own || cli.label} (CLI)` : CLI_SETTINGS;
}

// Claude Code's mode its live session reports (`ChatState.agents[agent].mode`) in its words.
export const reportedWord = mode => AGENT_MODES.claude.find(row => row.cli === mode)?.label || (mode === 'dontAsk' ? 'Don’t ask' : mode);

/**
 * The modes an agent offers now, in its order: Full access where offered (`fullShown`: always in the menu, by ⇧Tab once
 * turned on here, `confirmFull`); Claude's Bypass permissions also where its settings do not turn it off, and its Auto where the model supports it (Claude Code's own test,
 * `supportsAutoMode`) and its settings do not turn it off; Codex's Approve for me where its `guardian_approval` feature
 * is on, as its `/permissions` lists it. The chat's own choice is always listed.
 */
export function offeredModes(agent, sel, { cli, fullShown, autoModel }) {
  const current = modeRow(agent, sel, cli)?.value;
  return (AGENT_MODES[agent] || []).filter(row => {
    if (row.value === current) return true;
    if (row.value === 'full') return fullShown && !(agent === 'claude' && cli?.bypass === false);
    if (row.value === 'auto' && agent === 'claude') return autoModel === true && cli?.auto !== false;
    if (row.value === 'auto' && agent === 'codex') return cli?.approveForMe !== false;
    return true;
  });
}

// Codex's built-in profile under each of its modes (`permission-modes.ts` `codexPermissions`).
const CODEX_BUILTIN = { manual: ':read-only', edits: ':workspace', auto: ':workspace', full: ':danger-full-access' };

/**
 * The permissions menu for an agent with Poly's own controls (Claude, Codex, Antigravity): CLI settings first, which gives
 * nothing, then the agent's own modes in its words and order (`offeredModes`), then Codex's own profiles (a disallowed
 * one shown as Codex shows it) and its Plan. `pick(patch)` saves a choice: a mode clears plan where plan is a mode.
 */
export function permissionItems(agent, sel, { cli, agentName, fullShown, autoModel, pick }) {
  const row = modeRow(agent, sel, cli);
  const cliLine = cli?.label || cli?.mode ? `Your ${agentName} settings: ${chosenWord(agent, { approval: 'cli' }, cli).replace(/ \(CLI\)$/, '')}` : `Uses your own ${agentName} settings`;
  const items = [{ label: CLI_SETTINGS, detail: cliLine, checked: !row, run: () => pick({ approval: 'cli', ...(planIsMode(agent) ? { plan: false } : {}) }) }];
  for (const mode of offeredModes(agent, sel, { cli, fullShown, autoModel })) {
    // A built-in Codex's requirements do not allow, greyed out as its `/permissions` shows it (`permission_discovery.rs`).
    const barred = agent === 'codex' && cli?.builtins?.[CODEX_BUILTIN[mode.value]] === false && row?.value !== mode.value;
    items.push({
      label: mode.label, detail: mode.line, checked: row?.value === mode.value,
      ...(barred ? { disabled: true, title: 'Disabled by requirements' } : {}),
      run: () => pick(mode.value === 'plan' ? { plan: true } : { approval: mode.value, ...(planIsMode(agent) ? { plan: false } : {}) }),
    });
  }
  if (agent === 'codex') {
    const own = Array.isArray(cli?.profiles) ? cli.profiles : [];
    const chosen = profileId(sel.approval);
    // The chat's own profile where Codex no longer lists it: shown as its `/permissions` shows one, current and unavailable;
    // where Codex's list is not read, current.
    const unlisted = chosen && !own.some(item => item.id === chosen);
    const read = Array.isArray(cli?.profiles);
    const listed = unlisted ? [...own, { id: chosen, description: 'Current permission profile', allowed: !read, gone: read }] : own;
    for (const profile of listed) {
      items.push({
        label: profile.id, detail: profile.description || 'Configured permission profile', checked: chosen === profile.id,
        disabled: !profile.allowed, title: profile.allowed ? null : profile.gone ? 'Not available on this server' : 'Disabled by requirements',
        run: () => pick({ approval: `profile:${profile.id}` }),
      });
    }
    items.push('-', { label: 'Plan', checked: Boolean(sel.plan), run: () => pick({ plan: !sel.plan }) });
  }
  return items;
}

/**
 * ⇧Tab's next mode, in the agent's own order (`offeredModes`, profiles left out), from the mode in force: the one its live
 * session reports (`inForce`, Claude Code's), else the chat's choice, else under CLI settings the mode they start in; as
 * Claude Code's own ⇧Tab cycles from the mode it is in. Codex's ⇧Tab is its Plan, not this. Null where none.
 */
export function nextMode(agent, sel, { cli, fullShown, autoModel, inForce }) {
  const rows = offeredModes(agent, sel, { cli, fullShown, autoModel });
  if (!rows.length) return null;
  // Claude Code with no starting mode set starts in its `default` (Manual).
  const starts = cli?.mode || (agent === 'claude' ? 'default' : null);
  const now = (inForce && rows.find(row => row.cli === inForce)?.value) || modeRow(agent, sel, cli)?.value || rows.find(row => row.cli && row.cli === starts)?.value;
  const next = rows[(rows.findIndex(row => row.value === now) + 1) % rows.length];
  return { row: next, patch: next.value === 'plan' ? { plan: true } : { approval: next.value, plan: false } };
}

/**
 * What a CLI's own settings say (`GET /api/agents/:agent/default-permissions`, or Settings' `cli-permissions` after it
 * writes them): the mode they start in and its words, defaults, and what decides the modes offered (`offeredModes`); a
 * field an answer leaves out is kept from before (`prev`). Null where it says nothing.
 */
export function cliEntry(answer, prev = null) {
  const kept = name => (answer?.[name] !== undefined ? answer[name] : prev?.[name] ?? null);
  const efforts = kept('modelEfforts');
  const entry = {
    mode: answer?.mode ?? null, label: answer?.label ?? null, defaultModel: kept('defaultModel') || null, defaultEffort: kept('defaultEffort') || null,
    defaultSpeed: kept('defaultSpeed') || null, planEffort: kept('planEffort') || null,
    modelEfforts: efforts && typeof efforts === 'object' && Object.keys(efforts).length ? efforts : null,
    auto: kept('auto'), bypass: kept('bypass'), approveForMe: kept('approveForMe'), profiles: Array.isArray(kept('profiles')) ? kept('profiles') : null,
    builtins: kept('builtins') && typeof kept('builtins') === 'object' ? kept('builtins') : null,
  };
  return Object.values(entry).some(value => value !== null) ? entry : null;
}

// ---- Shared CLI default-permissions fetch & cache -------------------------------------------------------------------
// Cached per `(connection, agent, project)`—including user-level defaults when no project is open—so switching chats or
// opening Compare slots within a project avoids redundant fetches. Transient failures are not cached as null so renders
// retry cleanly, and Settings › Agents updates propagate immediately via `cli-permissions`.
const cliModes = new Map();
const cliLatest = new Map();
const cliPending = new Set();
const cliListeners = new Set();
let cliSubscribed = false;

function notifyCliListeners() {
  for (const fn of cliListeners) {
    try { fn(); } catch (error) { console.error(error); }
  }
}

export function onCliPermissions(fn) {
  cliListeners.add(fn);
  return () => { cliListeners.delete(fn); };
}

function ensureCliSubscribed(poly) {
  if (cliSubscribed || typeof poly?.on !== 'function') return;
  cliSubscribed = true;
  poly.on('cli-permissions', event => {
    if (!event?.agent) return;
    const conn = event.connection || 'local';
    const baseKey = `${conn}:${event.agent}`;
    const prevLatest = cliLatest.get(baseKey);
    const merge = prev => cliEntry(event, prev);
    cliLatest.set(baseKey, merge(prevLatest));
    const prefix = `${baseKey}:`;
    for (const key of [...cliModes.keys()]) {
      if (key.startsWith(prefix)) cliModes.set(key, merge(cliModes.get(key)));
    }
    notifyCliListeners();
  });
}

export function getCliPermissions(poly, agent, { connection = null, projectId = null } = {}) {
  if (!isNativePermissionAgent(agent)) return null;
  ensureCliSubscribed(poly);
  const conn = connection || 'local';
  const key = `${conn}:${agent}:${projectId || ''}`;
  if (!cliModes.has(key) && !cliPending.has(key) && typeof poly?.get === 'function') {
    cliPending.add(key);
    const params = new URLSearchParams();
    if (projectId) params.set('projectId', projectId);
    else if (connection) params.set('connection', connection);
    const query = params.toString() ? `?${params}` : '';
    poly.get(`/api/agents/${enc(agent)}/default-permissions${query}`)
      .then(
        answer => {
          cliPending.delete(key);
          cliModes.set(key, cliEntry(answer));
          notifyCliListeners();
        },
        () => { cliPending.delete(key); },
      );
  }
  if (cliModes.has(key)) return cliModes.get(key);
  return cliLatest.has(`${conn}:${agent}`) ? cliLatest.get(`${conn}:${agent}`) : null;
}
