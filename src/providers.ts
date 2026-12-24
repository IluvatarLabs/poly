// Error categories, the agents Poly can run, and the two read-only probes: the model list and the plan usage each CLI
// reports. Logins are outside Poly: Poly signs in to nothing and reads no credential files. What a CLI itself says it
// runs on — including the account status, e-mail, organization/workspace, auth method, and login expiry returned by each
// CLI's own read-only status command or RPC — is passed along with its usage for the account detail popover and never
// persisted. Claude's probes load the user's user-level settings, as every chat does, with every hook and MCP server
// off; Codex's run on the user's config.toml with its hooks and `notify` off. A probe starts a CLI, sends no prompt,
// and runs only when the user asks or the page first shows. Codex's model list, where its configuration holds OpenRouter's
// table, also asks OpenRouter for its catalogue for Codex, with no key, as Codex itself would (`readFetchedList`).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import { findCommand, namedProgram, onPath, resolveBinary, searchBinary, NATIVE_NAMES } from './binaries.ts';
import { CODEX_COMPACT, CodexClient, codexConfigUserAgent, codexCredits, codexUsageWindows, enabledSkills } from './codex.ts';
import { AGENTS, PolyError, type Agent, type AgentInfo, type CustomAgent, type Diagnosis, type NativeAgent, type PlanUsage, type UsageAccount, type UsageAnswer } from './contract.ts';
import { claudeProvider } from './final-machines/permissions.ts';
import { readJson } from './log.ts';
import { fetchedLists, makerListFile, makerModels, matchAddress } from './final-machines/provider-catalogue.ts';
import { codexHome } from '../server/explorer.ts';
import { withTccTimeoutHint } from './tcc-check.ts';
import { POLY_VERSION } from './version.ts';
import type { AgentCommand } from './worker-types.ts';

/**
 * Active-session nesting variables Claude Code sets on processes it spawns: stripped when Poly launches Claude Code
 * so a Poly started inside a Claude Code terminal does not look like a nested child session. All other user
 * configuration variables (e.g. `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`, `ANTHROPIC_*`) are preserved untouched.
 */
const CLAUDE_NESTING_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PID',
  'CLAUDE_CODE_SHELL_PREFIX',
] as const;

export function cleanClaudeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of CLAUDE_NESTING_ENV) delete next[key];
  return next;
}

const execFileAsync = promisify(execFile);

const isNative = (agent: Agent): agent is NativeAgent => (AGENTS as readonly string[]).includes(agent);
/** Agents whose models and plan usage Poly can read directly from their CLI without starting a session. */
const hasDirectProbes = (agent: Agent): boolean => isNative(agent) || agent === 'antigravity';
/** Antigravity's binary: the user's configured program (Settings › Agents), else `agy` found on PATH / usual folders. */
const antigravityBinary = (): string | null => {
  const named = namedProgram('antigravity');
  return (named ? findCommand(named) ?? named : null) || findCommand('agy');
};

/**
 * The other agents offered, each run by its own installed command with the ACP Registry's arguments for it, under the
 * registry's id (each agent's `agent.json`). Antigravity CLI (`agy acp`) is offered first as a first-class ACP harness.
 * Hermes Agent is not in the registry and runs by its own documented `hermes acp`. Pi runs through its registry adapter,
 * `pi-acp`. `freeAllowance` marks, for Settings › Agents' search, each agent whose own documentation offers a free
 * allowance.
 *
 * `install`: the agent's own installer, one shell line, which Settings runs in a terminal tab at the user's click
 * (following Orca's setup terminal flow).
 *
 * `connect`: for an agent that carries providers of its own, the command its own documentation names to connect a
 * provider, which Settings runs in a terminal tab at the user's click as it runs `install`; the agent keeps what it is
 * given, and Poly writes none of its files; its line starts with the program Poly runs for the agent in place of its own
 * command (`connectLine`). `then`: what its documentation says to type once it runs. Omitted where the
 * agent's documentation names no command for connecting a provider (GitHub Copilot CLI uses `providers.json`,
 * `COPILOT_PROVIDER_*`, or `/model` inside a session; Junie uses `/account` inside a session, `--auth`, or environment
 * variables; siGit uses environment variables or `providers.toml` and ACP `authenticate`), and omitted for agents that
 * carry no providers of their own (Antigravity, Grok Build, Kiro, Devin).
 *
 * `freeModels`: the agent carries free models of its own: OpenCode's free models on its Zen list
 * (https://opencode.ai/docs/console/models) and Kilo's Auto Free through Kilo Gateway (https://kilo.ai/pricing).
 * Shown on the empty-agent onboarding view (`public/final-conversation/no-agent.js`).
 *
 * `settings`: where the agent's settings list (models, each model's effort values, its modes) is read before any of its
 * sessions runs (`src/acp-settings.ts`), after the protocol's `session/options`, which any agent advertising it gets:
 * `list`, the agent's own list command, RPC or session-free method, by its reader's name (`LISTS`); `probe`, a short
 * `session/new` read and left, only for an agent shown to list no session it opened and left unused, in its ACP
 * `session/list` and its own CLI's list both. An agent with neither shows the settings its last real session on the
 * machine reported (DeepSeek Harness, Hermes, Copilot, Junie, Devin, Autohand, siGit, an added agent). Added agents plug
 * in the same way. `split`: what its sessions' model labels put between the provider and the model where they name both
 * (`acp-settings.ts` `apart`); OpenCode's and Kilo's (` / `) and Pi's (`/`) follow from `list`.
 */
export interface HarnessSettings { list?: 'opencode' | 'kilo' | 'pi' | 'kiro'; probe?: true; split?: ' / ' | '/' }
/**
 * What an offered agent does over ACP beyond the protocol's own, each read from its own source or a probe of it:
 * - `modes`: for each Poly permission choice, the agent's own mode id that matches it (`AgentInfo.modes`), set through its
 *   mode selector as any pick is (`acp.ts` `modeFor`); `fullModes`, its mode ids that run without asking. An earlier
 *   version's table where its ids differ is in `Harness.modesBefore`, taken where a session offers its ids (`harnessModes`).
 * - `compact`: it runs `/compact` sent as a prompt though its `available_commands_update` leaves it out, so the `/` menu
 *   lists it (OpenCode 1.19.6 `acp/service.ts:570-585`, `session.summarize`; Kilo the same, `acp/service.ts:813`).
 * - `todos`: the name of its task-list tool, whose calls are the turn's plan as Claude's TodoWrite is (`todowrite`, OpenCode
 *   1.19.6 `tool/todo.ts`, input `{ todos: [{ content, status, priority }] }`; Kilo the same).
 * - `clientMcp: false`: it ignores the MCP servers a client gives its session (pi-acp: `mcpCapabilities` off, and its
 *   `session/new` drops `mcpServers`), so Message other chats and computer use cannot reach it.
 * - `resume`: its own terminal command resuming a session by id, `{session}` where the id goes.
 * - `fullEnv`: Full access as the agent's own permission configuration, given in its process's environment at launch (its
 *   ACP side has no mode or option for it): OpenCode's inline configuration, `{"permission":"allow"}`, which 2.x reads as
 *   `[{action:"*",resource:"*",effect:"allow"}]` after its agents' own rules (`packages/core/src/config/normalize.ts`,
 *   `config/plugin/agent.ts`; `OPENCODE_CONFIG_CONTENT`, `packages/cli/src/server-process.ts`) and 1.x as `{"*":"allow"}`,
 *   with 1.x's own `OPENCODE_PERMISSION` (`flag/flag.ts`, merged last, `config/config.ts`); Kilo's `KILO_PERMISSION`
 *   (`core/src/flag/flag.ts`), the rule its own `/auto-approve` writes (`kilocode/permission/allow-everything.ts`), for this
 *   process alone instead of every client. A change to or from it starts a new process on the same session.
 */
export type ModeTable = { read?: string; plan?: string; manual?: string; edits?: string; auto?: string; full?: string };
export interface HarnessAcp {
  modes?: ModeTable;
  fullModes?: string[];
  compact?: true;
  todos?: string;
  clientMcp?: false;
  resume?: string;
  fullEnv?: Record<string, string>;
}
/**
 * `cycle`: the setting the agent's own app cycles with ⇧Tab, which the message box's ⇧Tab cycles too; its mode where absent.
 * `modesBefore`: earlier versions' mode tables, newest first (`harnessModes`). `archived`: an archived program that installs
 * the same command, told apart by its `initialize` version's major number below `below` (`archivedAs`). `needs`: what the
 * agent's own package says it runs on, which its process does not say when it ends without answering (`AcpClient.initialize`).
 */
interface Harness extends HarnessAcp {
  id: string; name: string; commands: string[]; args: string[]; install: string; connect?: { line: string; then?: string };
  signIn?: { line: string; remoteLine?: string; logout?: string; then?: string; fixed?: true }; freeAllowance?: true; freeModels?: true; settings?: HarnessSettings;
  cycle?: 'thought_level'; modesBefore?: ModeTable[]; archived?: { below: number; name: string }; needs?: string;
}
const HARNESSES: Harness[] = [
  // Its modes `default`, `accept-edits`, `auto` and `plan` (agy's `mode` option); Full access is its own launch flag,
  // `--dangerously-skip-permissions` (`acp.ts` `wantsFull`), not a mode.
  { id: 'antigravity', name: 'Antigravity', commands: ['agy'], args: ['acp'], install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', freeAllowance: true,
    signIn: { line: 'agy login', remoteLine: 'agy login --no-browser', logout: 'agy logout' },
    modes: { read: 'plan', plan: 'plan', manual: 'default', edits: 'accept-edits', auto: 'auto' }, resume: 'agy --resume {session}' },
  { id: 'opencode', name: 'OpenCode', commands: ['opencode', 'opencode2'], args: ['acp'], install: 'curl -fsSL https://opencode.ai/install | bash', freeAllowance: true, freeModels: true,
    connect: { line: 'opencode auth login' }, // https://opencode.ai/docs/cli/providers/
    settings: { list: 'opencode' }, // 1.x: `opencode models --verbose`, `opencode agent list` and its server; 2.x: its server alone (`acp-settings.ts` `LISTS`)
    // `build` and `plan` ("Plan mode. Disallows all edit tools.", its session's `mode` option, probe 2026-12-08).
    modes: { read: 'plan', plan: 'plan' }, compact: true, todos: 'todowrite', resume: 'opencode --session {session}',
    fullEnv: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}', OPENCODE_PERMISSION: '{"*":"allow"}' } },
  { id: 'dsh', name: 'DeepSeek Harness', commands: ['dsh'], args: ['--profile', 'acp'], install: 'npm install -g @deepseek-ai/dsh',
    connect: { line: 'dsh web' }, // https://github.com/deepseek-ai/dsh
    // Its package's `engines` `{ node: '>=24.9.0' }` (0.2.2-rc.5); on Node 22 or 20 it ends at once, saying nothing.
    needs: 'Node.js 24.9 or later' },
  { id: 'github-copilot-cli', name: 'GitHub Copilot CLI', commands: ['copilot'], args: ['--acp'], install: 'curl -fsSL https://gh.io/copilot-install | bash', freeAllowance: true,
    // Its Plan is "for creating and executing multi-step plans", so no Read only; running without asking is its `allow_all` option.
    signIn: { line: 'copilot login' }, modes: { plan: 'https://agentclientprotocol.com/protocol/session-modes#plan' },
    // Its ACP sessions are in its session history (`github/copilot-cli` changelog 1.0.107), which `--resume` opens
    // (docs.github.com, "Work with multiple sessions").
    resume: 'copilot --resume {session}' },
  // xAI's Grok Build (supersedes deprecated Cursor): its installer (https://docs.x.ai/build/overview), `grok agent stdio`
  // ("Run the agent over stdio", the ACP Registry's `grok-build`, answered `initialize` 2026-12-09), `grok login` ("Sign in",
  // https://docs.x.ai/build/cli/reference). Its settings: its last session's (no list command of its own verified yet).
  { id: 'grok', name: 'Grok Build', commands: ['grok'], args: ['agent', 'stdio'], install: 'curl -fsSL https://x.ai/cli/unified/install.sh | bash',
    // Sessions "work the same in the TUI, headless mode, and over ACP" (docs.grok.com/build/features/sessions).
    // Its session's `modes`: "Agent", "Plan", "Ask", none described (2.0.25).
    signIn: { line: 'grok login' }, modes: { plan: 'plan' }, resume: 'grok --resume {session}' },
  { id: 'pi-acp', name: 'Pi', commands: ['pi-acp'], args: [], install: 'npm install -g @earendil-works/pi-coding-agent pi-acp',
    // pi-acp's README ("Launch pi in a terminal for interactive login/setup"), and Pi's ("run /login inside Pi to connect a
    // subscription or API key"): https://github.com/svkozak/pi-acp, https://github.com/badlogic/pi-mono
    connect: { line: 'pi-acp --terminal-login', then: '/login' },
    // `pi --mode rpc --no-session`; a session pi-acp opens writes no session file and `session/list` stays empty (audit 2026-12-09).
    settings: { list: 'pi', probe: true },
    // Pi's own ⇧Tab cycles its thinking level (`app.thinking.cycle`, pi-coding-agent 1.8.0 `core/keybindings.ts`).
    cycle: 'thought_level', clientMcp: false,
    // pi-acp's session id is Pi's own (pi-acp `src/acp/session.ts`), which `pi --session` opens in the session's folder
    // (pi-coding-agent `cli/args.ts`, `main.ts`) once its first message is written.
    resume: 'pi --session {session}' },
  { id: 'hermes', name: 'Hermes Agent', commands: ['hermes'], args: ['acp'], install: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
    // No list command of its own (`hermes model` asks), and no probe: a session it opens and leaves unused is in its own
    // `hermes sessions list` (0.19.0, seen 2026-12-09), though not in its ACP `session/list`. Its last session's settings show.
    connect: { line: 'hermes model' }, // https://hermes-agent.nousresearch.com/docs/integrations/providers
    // 1.0.0's config option `edit_approval_policy` (probe 2026-12-08): `ask` "Default", `workspace_session` "Accept Edits",
    // `session` "Don't Ask", which Poly reads in place of its legacy `modes` (`acp.ts` `selectorsOf`). 0.19.0's legacy
    // `modes`: `default` "Ask before edits.", `accept_edits` "Auto-allow workspace and /tmp edits; still asks for sensitive
    // paths.", `dont_ask` "Auto-allow file edits for this session except sensitive paths."
    modes: { manual: 'ask', edits: 'workspace_session', auto: 'workspace_session', full: 'session' },
    modesBefore: [{ manual: 'default', edits: 'accept_edits', auto: 'accept_edits', full: 'dont_ask' }],
    fullModes: ['session', 'dont_ask'],
    // Its ACP session is one of `~/.hermes/state.db` under the same id (`acp_adapter/session.py`), which `--resume` opens.
    resume: 'hermes --resume {session}' },
  { id: 'kiro', name: 'Kiro CLI', commands: ['kiro-cli'], args: ['acp', '--agent-engine=v3'], install: 'curl -fsSL https://cli.kiro.dev/install | bash', freeAllowance: true,
    signIn: { line: 'kiro-cli login', remoteLine: 'kiro-cli login --use-device-flow', logout: 'kiro-cli logout' },
    // `kiro-cli chat --list-models --format json` (https://kiro.dev/docs/reference/cli-commands/; Orca `kiro-model-listing.ts`).
    settings: { list: 'kiro' } },
  { id: 'junie', name: 'Junie', commands: ['junie'], args: ['--acp=true'], install: 'curl -fsSL https://junie.jetbrains.com/install.sh | bash', freeAllowance: true,
    // Its `mode` option (26.12.2): Plan "prepares a plan and waits for your approval before implementing". Running without asking is
    // its Brave Mode, an option of its own.
    signIn: { line: 'junie', then: '/account' }, modes: { plan: 'plan' } },
  { id: 'kilo', name: 'Kilo', commands: ['kilo'], args: ['acp'], install: 'curl -fsSL https://kilo.ai/cli/install | bash', freeAllowance: true, freeModels: true,
    connect: { line: 'kilo auth login' }, // https://kilo.ai/docs/code-with-ai/platforms/cli-reference ("kilo auth login [url] log in to a provider")
    settings: { list: 'kilo' }, // `kilo models --verbose`, `kilo agent list` and its server (an OpenCode 1.x fork's same, `acp-settings.ts` `openCodeLike`)
    // `ask` "Get answers and explanations without making changes to the codebase." (every tool but reading denied,
    // `kilocode/agent/index.ts` `askGuard`) and `plan`, of `code`, `ask`, `debug`, `orchestrator`, `plan` (probe 2026-12-08).
    modes: { read: 'ask', plan: 'plan' }, compact: true, todos: 'todowrite', resume: 'kilo --session {session}',
    fullEnv: { KILO_PERMISSION: '{"*":"allow"}' } },
  { id: 'devin', name: 'Devin', commands: ['devin'], args: ['acp'], install: 'curl -fsSL https://cli.devin.ai/install.sh | bash', freeAllowance: true,
    // `ask` "Answer questions without code changes", `smart` "Auto-approve actions the model judges safe", `bypass` "Auto-approve all
    // tool calls unless your organization's policy requires approval" (3000.18.2).
    signIn: { line: 'devin auth login', remoteLine: 'devin auth login --force-manual-token-flow' },
    modes: { read: 'ask', plan: 'plan', auto: 'smart', full: 'bypass' }, fullModes: ['bypass'],
    // One sessions database for the CLI, its ACP side and Devin Desktop (docs.devin.ai/cli/changelog), opened by `--resume`.
    resume: 'devin --resume {session}' },
  { id: 'autohand', name: 'Autohand Code', commands: ['autohand'], args: ['--acp'], install: 'curl -fsSL https://autohand.ai/install.sh | bash', freeAllowance: true,
    connect: { line: 'autohand --setup' }, // https://github.com/autohandai/code-cli/blob/main/docs/guides/ACP.md
    // `default` "Ask before actions that need approval", `plan` "Inspect and plan without making changes", `yolo` "Auto-approve
    // actions without interruption" (0.9.16).
    modes: { read: 'plan', plan: 'plan', manual: 'default', full: 'yolo' }, fullModes: ['yolo'],
    // Its ACP session id is the saved session's own (`src/modes/acp/adapter.ts`), which `--resume` finds (`src/startup/resumeCommand.ts`).
    resume: 'autohand --resume {session}' },
  { id: 'sigit', name: 'siGit Code', commands: ['sigit'], args: [], install: 'npm install -g @getsigit/sigit', freeAllowance: true,
    // "Ask before running mutating tools", "Research only; no edits or commands", and Auto: "Run tools without asking, subject to
    // settings.toml rules" (1.7.12), which is Full access here.
    signIn: { line: 'sigit', then: '/login' }, modes: { read: 'permission-mode-plan', plan: 'permission-mode-plan', manual: 'permission-mode-manual', full: 'permission-mode-auto' },
    fullModes: ['permission-mode-auto'] },
  // Each of the agents below answered ACP `initialize` with these arguments (probes 2026-12-09). Multi-provider agents
  // carry `connect`; single-vendor agents carry `signIn`; a resume line only where its own docs or source show that its
  // ACP session is the CLI's own.
  // Moonshot's Kimi Code (github.com/MoonshotAI/kimi-code): its README's installer, `kimi acp` (ACP Registry `kimi-code`),
  // `kimi login` (its command reference). The archived Kimi CLI (MoonshotAI/kimi-cli, 1.x) installs the same `kimi`.
  { id: 'kimi-code', name: 'Kimi Code', commands: ['kimi'], args: ['acp'], install: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    // `plan` "Read-only planning; no tool execution", `default` "Manual approvals", `auto` "Run unattended, including sensitive
    // operations"; its `yolo` can still ask (2.10.2).
    // Resume line: its own on exit, "To resume this session: kimi -r session_…" (2.10.2).
    signIn: { line: 'kimi login' }, archived: { below: 2, name: 'Kimi CLI' }, resume: 'kimi -r {session}',
    modes: { read: 'plan', plan: 'plan', manual: 'default', full: 'auto' }, fullModes: ['auto'] },
  // Qwen Code (github.com/QwenLM/qwen-code): its README's standalone installer; the ACP Registry's `qwen-code` arguments; no
  // login command of its own: `qwen`, then `/auth` (qwenlm.github.io/qwen-code-docs, Authentication).
  { id: 'qwen-code', name: 'Qwen Code', commands: ['qwen'], args: ['--acp', '--experimental-skills'],
    install: 'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
    // `plan` "Analyze only, do not modify files or execute commands", `default` "Require approval for file edits or shell commands",
    // `auto-edit`, `auto` "LLM classifier auto-approves safe actions", `yolo` "Automatically approve all tools" (0.31.0).
    signIn: { line: 'qwen', then: '/auth', fixed: true },
    modes: { read: 'plan', plan: 'plan', manual: 'default', edits: 'auto-edit', auto: 'auto', full: 'yolo' }, fullModes: ['yolo'] },
  // MiniMax Code (github.com/MiniMax-AI/minimax-code): its README's installer, `mcode acp` (code.minimax.io, Integrations;
  // the registry's `code-acp` launcher runs the same), `mcode login --region global` (README: a Global account; its
  // `authMethods` puts `--region cn` first and omits `acp` separation, so `fixed` keeps the verified line).
  { id: 'minimax-code', name: 'MiniMax Code', commands: ['mcode', 'code-acp'], args: ['acp'], install: 'curl -fsSL https://filecdn.minimax.chat/public/install.sh | bash',
    // Its session's `modes`: `plan` "Research and prepare an implementation plan before making changes" (0.9.2). Running without
    // asking is its `permissionMode` option.
    signIn: { line: 'mcode login --region global', fixed: true }, modes: { plan: 'plan' } },
  // Qoder CLI (qoder.com/cli): `qoder --acp` (docs.qoder.com, ACP; `qodercli` is its npm package's program, `qoder` a
  // dispatcher that also opens the Qoder IDE, so `qodercli` first), `qoder login` (same page); a free plan (Pricing).
  { id: 'qoder', name: 'Qoder CLI', commands: ['qodercli', 'qoder'], args: ['--acp'], install: 'curl -fsSL https://qoder.com/install | bash', freeAllowance: true,
    signIn: { line: 'qoder login' } },
  // Qoder CLI CN (Alibaba Cloud's docs, Qoder CLI CN quick start): its installer, `qoderclicn login`; a free tier.
  { id: 'qoder-cn', name: 'Qoder CLI CN', commands: ['qoderclicn'], args: ['--acp'], install: 'curl -fsSL https://qoder.com.cn/install | bash', freeAllowance: true,
    signIn: { line: 'qoderclicn login' } },
  // Tencent's CodeBuddy Code (codebuddy.cn/docs/cli): its recommended npm install, `codebuddy --acp` (docs/cli/acp), its
  // login screen at first run or `/login`; a free plan (Tencent Cloud's CodeBuddy pricing).
  { id: 'codebuddy-code', name: 'CodeBuddy Code', commands: ['codebuddy'], args: ['--acp'], install: 'npm install -g @tencent-ai/codebuddy-code', freeAllowance: true,
    // Claude Code's names: `plan` "can analyze but not modify files or execute commands", `default` "Always Ask", `bypassPermissions`
    // "Skips all permission prompts"; `fullAccess` skips the checks too.
    signIn: { line: 'codebuddy', then: '/login' },
    modes: { read: 'plan', plan: 'plan', manual: 'default', edits: 'acceptEdits', auto: 'auto', full: 'bypassPermissions' }, fullModes: ['bypassPermissions', 'fullAccess'] },
  // Xiaomi's MiMo Code (github.com/XiaomiMiMo/MiMo-Code, an OpenCode fork): its README's installer, `mimo acp`, `mimo auth
  // login`. Not `freeModels`: its README's anonymous "MiMo Auto" is in no list of 0.1.18, whose default model refused a
  // turn with no key ("Invalid API Key", 2026-12-10). Its ACP session id is its own session's (`src/acp/agent.ts`; `mimo
  // session list` lists it so), which `mimo --session` continues. Its sessions' model labels name the provider as
  // models.dev does, a slash before the model ("Xiaomi/MiMo-V2.6-Pro" for `xiaomi/mimo-v2.6-pro`, 0.1.18). Modes: `build`/`plan`.
  { id: 'mimo-code', name: 'MiMo Code', commands: ['mimo'], args: ['acp'], install: 'curl -fsSL https://mimo.xiaomi.com/install | bash',
    connect: { line: 'mimo auth login' }, modes: { read: 'plan', plan: 'plan' }, resume: 'mimo --session {session}', settings: { split: '/' } },
  // Mistral Vibe (github.com/mistralai/mistral-vibe): its README's installer, its ACP program `vibe-acp` (docs/acp-setup.md),
  // `vibe-acp --setup` ("Sign in to Mistral or register an API key"); Vibe on Mistral's Free plan (mistral.ai/pricing).
  { id: 'mistral-vibe', name: 'Mistral Vibe', commands: ['vibe-acp'], args: [], install: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash', freeAllowance: true,
    // `ask` "Requires approval for tool executions", `accept-edits` "Auto-approves file edits only", `auto-approve` "Auto-approves all
    // tool executions" (3.2.8); no plan.
    signIn: { line: 'vibe-acp --setup' }, modes: { manual: 'ask', edits: 'accept-edits', full: 'auto-approve' }, fullModes: ['auto-approve'] },
  // goose (github.com/aaif-goose/goose): its README's installer, `goose acp` (goose-docs.ai, ACP), `goose configure`;
  // $10 of credits at first sign-in to Tetrate (goose-docs.ai, Providers).
  { id: 'goose', name: 'goose', commands: ['goose'], args: ['acp'], install: 'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash',
    // `approve` "Ask before every tool call", `smart_approve` "Ask only for sensitive tool calls", `auto` "Automatically approve tool
    // calls" (1.64.0), its own default; no plan.
    freeAllowance: true, connect: { line: 'goose configure' }, modes: { manual: 'approve', auto: 'smart_approve', full: 'auto' }, fullModes: ['auto'] },
  // Factory Droid (docs.factory.ai, CLI reference): its installer, `droid exec --output-format acp` (droid exec's
  // documented format; the registry's `acp-daemon` runs the same code), `droid` then `/login`.
  { id: 'factory-droid', name: 'Factory Droid', commands: ['droid'], args: ['exec', '--output-format', 'acp'], install: 'curl -fsSL https://app.factory.ai/cli | sh',
    signIn: { line: 'droid', then: '/login' } },
  // Augment's Auggie (docs.augmentcode.com/cli): its npm install (1.x), `auggie --acp`, `auggie auth login` (1.x's).
  { id: 'auggie', name: 'Auggie', commands: ['auggie'], args: ['--acp'], install: 'npm install -g @augmentcode/auggie',
    signIn: { line: 'auggie auth login' } },
  // Cline (docs.cline.bot, CLI): its npm install, `cline --acp`, `cline auth`; free models to any Cline account (Free models).
  { id: 'cline', name: 'Cline', commands: ['cline'], args: ['--acp'], install: 'npm install -g cline', freeAllowance: true, freeModels: true,
    connect: { line: 'cline auth' } },
  // Meta's Muse Code (dev.meta.ai/docs/muse-code): its installer, `muse acp` (on by default since 1.4.16, its changelog),
  // its sign-in at first run or `/login` (Auth).
  { id: 'muse-code', name: 'Muse Code', commands: ['muse'], args: ['acp'], install: 'curl -fsSL https://dev.meta.ai/install.sh | bash',
    // `promptUnmatched` "Ask for approval when no permission rule covers the action", `allowAll` "Run every action without asking for
    // approval" (1.5.4); no plan.
    signIn: { line: 'muse', then: '/login' }, modes: { manual: 'promptUnmatched', full: 'allowAll' }, fullModes: ['allowAll'] },
  // Command Code (commandcode.ai/docs): its quickstart's npm install, `cmd acp` and `command-code login` (docs/acp); its
  // own program name first, `cmd` being a name other programs have too; `fixed` prevents `authMethods` producing `acp login`.
  { id: 'command-code', name: 'Command Code', commands: ['command-code', 'cmd'], args: ['acp'], install: 'npm i -g command-code@latest',
    signIn: { line: 'command-code login', fixed: true } },
  // Poolside (github.com/poolsideai/pool): its README's installer, `pool acp`, `pool login`; Poolside Platform free (docs,
  // Quickstart).
  { id: 'poolside', name: 'Poolside', commands: ['pool'], args: ['acp'], install: 'curl -fsSL https://downloads.poolside.ai/pool/install.sh | sh', freeAllowance: true,
    signIn: { line: 'pool login' } },
  // OMP, oh-my-pi (omp.sh, a Pi fork): its README's installer, `omp acp` (omp.sh/docs/acp), `omp` then `/login` (or its
  // reported `omp acp --acp-terminal-auth`); modes `default`/`plan`.
  { id: 'omp', name: 'OMP', commands: ['omp'], args: ['acp'], install: 'curl -fsSL https://omp.sh/install | sh',
    // Resume line: its own on a stop, "[Recovery] … omp --resume <session>", the id its ACP session has (19.8.11).
    connect: { line: 'omp', then: '/login' }, modes: { read: 'plan', plan: 'plan' }, resume: 'omp --resume {session}' },
  // GitLab Duo CLI (docs.gitlab.com/user/gitlab_duo_cli): its install script, `duo acp` (an experiment), `duo` (its first
  // run's configuration screen saves a token, which its ACP side reads; else `glab auth login`).
  { id: 'gitlab-duo', name: 'GitLab Duo', commands: ['duo'], args: ['acp'],
    install: 'bash <(curl --fail --silent --show-error --location "https://gitlab.com/gitlab-org/editor-extensions/gitlab-lsp/-/raw/main/packages/cli/app/scripts/install_duo_cli.sh")',
    signIn: { line: 'duo' } },
  // Snowflake's Cortex Code (docs.snowflake.com, Cortex Code CLI and ACP): its installer, `cortex acp serve`, `cortex auth
  // login`; ACP sessions kept where the CLI's are, by the same id, which `cortex --resume` opens; `bypass` is Full access.
  { id: 'cortex-code', name: 'Cortex Code', commands: ['cortex'], args: ['acp', 'serve'], install: 'curl -LsS https://ai.snowflake.com/static/cc-scripts/install.sh | sh',
    signIn: { line: 'cortex auth login' }, modes: { read: 'plan', plan: 'plan', full: 'bypass' }, fullModes: ['bypass'], resume: 'cortex --resume {session}' },
  // Microsoft's Freehand (github.com/microsoft/FreeHand, MIT): its installer (`install.sh`, uv + Python 3.12),
  // `freehand acp` (docs/acp.md), `freehand login` (multi-provider). ACP sessions are normal `~/.freehand/sessions/<id>`
  // dirs opened by `--resume`. Exposes no ACP modes/models/configOptions and runs bash directly with no sandbox or approval prompt.
  { id: 'freehand', name: 'Freehand', commands: ['freehand'], args: ['acp'],
    install: 'curl -LsSf https://raw.githubusercontent.com/microsoft/FreeHand/main/install.sh | sh',
    connect: { line: 'freehand login' }, resume: 'freehand --resume {session}' },
  // NVIDIA NOCA agent (`github.com/NVIDIA/NOCA`, `agent/`, Apache-2.0): Python 3.12+ Planner -> Executor -> Assessor
  // computer-use agent CLI (`noca-agent`). Exposes no native ACP server, so `AcpClient` runs it through Poly's thin
  // stdio ACP bridge (`src/final-machines/noca-acp.ts`). Its `sequential`/`parallel` modes are concurrency settings
  // chosen via the Mode selector (not permission levels); Full access passes `--approve-tools`.
  { id: 'noca-agent', name: 'NOCA Agent', commands: ['noca-agent'], args: [],
    install: 'uv tool install "git+https://github.com/NVIDIA/NOCA.git#subdirectory=agent"',
    fullEnv: { NOCA_ACP_APPROVE_TOOLS: '1' }, clientMcp: false },
];
/** Where an offered agent's settings list is read before its sessions run (`Harness.settings`); none for any other. */
export function harnessSettings(id: string): HarnessSettings | null {
  return HARNESSES.find(harness => harness.id === id)?.settings ?? null;
}
/**
 * An offered agent's mode table for the mode ids its session offers (`offered`): its current one (`modes`), else the
 * newest earlier one (`modesBefore`) holding an offered id; its current one where none is known or none matches.
 */
export function harnessModes(id: string, offered: readonly string[] | undefined): ModeTable | undefined {
  const harness = HARNESSES.find(item => item.id === id);
  if (!harness?.modes) return undefined;
  const tables = [harness.modes, ...(harness.modesBefore ?? [])];
  const fits = offered ? tables.find(table => Object.values(table).some(value => offered.includes(value as string))) : undefined;
  return { ...(fits ?? harness.modes) };
}
/** The archived program's name where an offered agent's `initialize` version is that program's (`Harness.archived`), else null. */
export function archivedAs(id: string, version: string | undefined): string | null {
  const archived = HARNESSES.find(item => item.id === id)?.archived;
  const major = Number(/^v?(\d+)\./.exec(version ?? '')?.[1]);
  return archived && Number.isFinite(major) && major < archived.below ? archived.name : null;
}
/** What an offered agent's own package says it needs to run (`Harness.needs`), as a sentence naming it; else null. */
export function harnessNeeds(id: string): string | null {
  const harness = HARNESSES.find(item => item.id === id);
  return harness?.needs ? `${harness.name} needs ${harness.needs}.` : null;
}
/** What an offered agent does over ACP beyond the protocol (`HarnessAcp`); nothing for an added agent or a native one. */
export function harnessAcp(id: string): HarnessAcp {
  const harness = HARNESSES.find(item => item.id === id);
  if (!harness) return {};
  const { modes, fullModes, compact, todos, clientMcp, resume, fullEnv } = harness;
  return { ...(modes ? { modes: { ...modes } } : {}), ...(fullModes ? { fullModes: [...fullModes] } : {}), ...(compact ? { compact } : {}),
    ...(todos ? { todos } : {}), ...(clientMcp === false ? { clientMcp } : {}), ...(resume ? { resume } : {}), ...(fullEnv ? { fullEnv: { ...fullEnv } } : {}) };
}
/**
 * The agent's own plan or read-only mode where `options` pick it from its mode menu (`mode`, OpenCode's and Kilo's config
 * option, probe of 2.5.1 and 7.8.40; `modes` where an agent reports session modes) and its Full access is a launch setting
 * (`fullEnv`), else null: that configuration's allow-everything rule outranks the mode's own ban on edits, so the two are
 * never combined (`acp.ts` `wantsFull`, `log-derive.ts` `inPlace`, the engine's notice and chat-to-chat access).
 */
export function ownPlanPicked(id: string, options: Record<string, string> | undefined): string | null {
  const { modes, fullEnv } = harnessAcp(id);
  const picked = options?.mode ?? options?.modes;
  return fullEnv && modes && picked && (picked === modes.plan || picked === modes.read) ? picked : null;
}
/** Whether `command` is the program of an offered agent other than `id` (Kilo's sign-in naming `opencode`, its upstream's). */
export function othersProgram(id: string, command: string): boolean {
  return HARNESSES.some(harness => harness.id !== id && harness.commands.includes(command));
}
/** Whether an offered agent's verified `HARNESSES` sign-in overrides its reported `authMethods` (broken or wrong-region). */
export function fixedSignIn(id: string): boolean {
  return HARNESSES.find(harness => harness.id === id)?.signIn?.fixed === true;
}
/** Claude Code's and Codex's own installers and native account sign-in/out commands. */
const NATIVE_INSTALL: Record<string, string> = {
  claude: 'curl -fsSL https://claude.ai/install.sh | bash',
  codex: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
};
const NATIVE_SIGN_IN: Record<string, { line: string; remoteLine?: string; logout: string }> = {
  claude: { line: 'claude auth login', logout: 'claude auth logout' },
  codex: { line: 'codex login', remoteLine: 'codex login --device-auth', logout: 'codex logout' },
};

/** Two paths to one program: the same, or the same file once links are followed. */
const samePath = (a: string | null, b: string): boolean => {
  if (a === null) return false;
  if (a === b) return true;
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
};

/**
 * A connect line as it runs in the terminal tab. As its documentation writes it where the bare command on the login shell's
 * `PATH` is the program Poly runs for the agent; else, where it starts with the agent's own command, that program in its
 * place, so that the line runs it wherever it was found (DeepSeek Harness's `dsh`, found inside its desktop app, is on no
 * `PATH` until the app links it: `binaries.ts` `installFolders`) or the one the user named for the agent; in single quotes
 * where it is not all plain characters, as `remote.ts` `shellWord`.
 */
export function connectLine(line: string, commands: string[], program: string | null): string {
  const first = line.split(' ', 1)[0];
  if (!program || !commands.includes(first) || samePath(onPath(first), program)) return line;
  const word = /^[A-Za-z0-9@%_+=:,./-]+$/.test(program) ? program : `'${program.replace(/'/g, `'\\''`)}'`;
  return `${word}${line.slice(first.length)}`;
}

/**
 * The agents Poly can run: Claude and Codex, installed or not; each offered agent, installed or not, one not found with
 * `installed` false and `command` null, for Settings › Agents to list; and the user's own, added by command in Settings,
 * as Zed's custom agent servers are. `command` is the program the worker starts with `args`: the one the user named for
 * the agent, else the one found on the login shell's `PATH` or in the usual program folders; null where there is none.
 * `found` is what the search alone finds; an added agent has its own command and neither `found` nor a preset installer.
 */
export function agentInfos(custom: CustomAgent[]): AgentInfo[] {
  const natives = AGENTS.map((id): AgentInfo => {
    const command = resolveBinary(id);
    const auth = NATIVE_SIGN_IN[id];
    const signIn = auth ? {
      command: connectLine(auth.line, [id], command),
      ...(auth.remoteLine ? { remoteCommand: connectLine(auth.remoteLine, [id], command) } : {}),
      logout: connectLine(auth.logout, [id], command),
      label: 'Sign in',
    } : null;
    return { id, name: NATIVE_NAMES[id], kind: 'native', installed: command !== null, command, args: [], custom: false, install: NATIVE_INSTALL[id] ?? null, connect: null, ...(signIn ? { signIn } : {}), freeAllowance: false, freeModels: false, found: searchBinary(id), cycle: 'mode' };
  });
  const offered = HARNESSES.map((harness): AgentInfo => {
    const found = harness.commands.map(name => findCommand(name)).find(program => program !== null) ?? null;
    const command = namedProgram(harness.id) ?? found;
    const { modes, fullModes, resume, clientMcp, fullEnv } = harnessAcp(harness.id);
    const fallback = harness.signIn ?? harness.connect;
    return {
      id: harness.id, name: harness.name, kind: 'acp', installed: command !== null, command, args: [...harness.args], custom: false,
      install: harness.install, connect: harness.connect ? { line: connectLine(harness.connect.line, harness.commands, command), then: harness.connect.then ?? null } : null,
      ...(fallback ? { signIn: {
        command: connectLine(fallback.line, harness.commands, command),
        ...(harness.signIn?.remoteLine ? { remoteCommand: connectLine(harness.signIn.remoteLine, harness.commands, command) } : {}),
        ...(harness.signIn?.logout ? { logout: connectLine(harness.signIn.logout, harness.commands, command) } : {}),
        label: 'Sign in',
        ...(fallback.then ? { then: fallback.then } : {}),
      } } : {}),
      freeAllowance: harness.freeAllowance === true, freeModels: harness.freeModels === true, found, cycle: harness.cycle ?? 'mode',
      ...(modes ? { modes } : {}), ...(fullModes ? { fullModes } : {}),
      // Its resume line runs the program Poly runs for it, as its connect line does.
      ...(resume ? { resume: connectLine(resume, harness.commands, command) } : {}), ...(clientMcp === false ? { clientMcp } : {}),
      // Full access as a launch setting of its own: Antigravity's flag (`acp.ts` `wantsFull`), OpenCode's and Kilo's `fullEnv`.
      ...(fullEnv || harness.id === 'antigravity' ? { fullLaunch: true as const } : {}), ...(harness.needs ? { needs: harness.needs } : {}),
    };
  });
  const own = custom.map((agent): AgentInfo => {
    const command = findCommand(agent.command);
    return { id: agent.id, name: agent.name, kind: 'acp', installed: command !== null, command, args: [...agent.args], custom: true, install: null, connect: null, freeAllowance: false, freeModels: false, found: null, cycle: 'mode' };
  });
  return [...natives, ...offered, ...own];
}

// Freehand's ACP server (`acp.py`) collapses every non-cancelled turn failure into this single generic sentence; strip
// it before matching quota/rate-limit rules so ordinary Freehand errors do not trigger bogus limit takeovers.
const FREEHAND_COLLAPSED_ERROR = /The Freehand turn failed or reached a usage limit\.?/gi;

// The first category whose words appear in the error decides; anything else is an execution error.
const ERROR_CATEGORIES: [string, RegExp][] = [
  // The CLI's own words that its session is gone, archived, or open in another client (following T3 Code and the Codex
  // TUI's `unarchive_prompt.rs`), read before "not found" names a missing install. Poly's own refusal to ask an ACP agent
  // that offers neither `session/load` nor `session/resume` to open an earlier session (`acp.ts` `runAcp`) is gone too:
  // reached only for a session recorded before that was noted on it, or a live process `give` ended (`unresumable`).
  // Gone too, for this chat: a session whose reasoning OpenAI will not read for the account signed in now
  // (`invalid_encrypted_content`), and a Codex thread it cannot take back to before an edited message (`codex.ts`,
  // `thread/revert`), which every later turn would ask again.
  ['session-gone', /invalid_encrypted_content|encrypted content [^\n]*could not be verified|could not take the thread back|No conversation found with session ID|No message found with message\.uuid|no rollout found for thread id|thread not found|Session not found[:.]|Failed to rebuild agent:|session is not resumable:|cannot resume its earlier session/i],
  ['session-archived', /session [^\n]{0,120}is archived|thread [^\n]{0,120}is archived/i],
  // Codex; Freehand "Session is running in another Freehand process", Kimi "This session is in use by another Kimi Code CLI
  // instance", Mistral Vibe "This session is open in another Vibe window".
  ['session-busy', /already has an active writer|\bsession is (?:running in|in use by|open in) another\b/i],
  // An empty pay-per-token balance is a limit too, matching each catalogue maker's documented error messages as well as
  // Anthropic's and OpenAI's (`provider-catalogue.json`): DeepSeek's and MiniMax's "insufficient balance", MiniMax's
  // "insufficient credit", Kimi's "balance is insufficient", Anthropic's "credit balance is too low", HTTP "402 Payment
  // Required", and Alibaba Cloud's `Arrearage` / "please make sure your account is in good standing".
  ['quota', /usage.?limit|rate.?limit|hit.*limit|limit.*reset|out of.*usage|quota|429|RESOURCE_EXHAUSTED|credits?.*(?:exhaust|deplet)|UsageLimitExceeded|insufficient (?:account )?(?:balance|credit)|balance (?:is )?(?:insufficient|too low|exhausted|empty)|\b402 Payment Required\b|Arrearage|please make sure your account is in good standing/i],
  // Transient provider capacity/overload refusals (Codex `serverOverloaded` / "at capacity", Anthropic `overloaded_error`):
  // distinct from quota exhaustion so a temporary capacity spike is not treated as an exhausted plan.
  ['overloaded', /\bserverOverloaded\b|\bserver_overloaded\b|\bat capacity\b|\boverloaded(?:_error)?\b/i],
  // A program that is not there, in the words the CLIs and the SDK give it ("Claude Code executable not found at", "Codex's
  // CLI was not found", "command not found"); never a provider's "404 Not Found" or "model not found", which stay errors.
  ['installation', /ENOENT|\b(?:executable|binary|CLI|command)\b[^\n]{0,60}\b(?:not|could not be) found|not installed|Cannot find package/i],
  ['permission', /permission|approv|denied|sandbox|EACCES|EPERM/i],
  ['interrupted', /abort|cancel|stopped|interrupt/i],
  ['protocol', /protocol|JSON|without complet|oversized|invalid.*event|unexpected.*event/i],
];

export function classifyError(error: unknown): string {
  let text: string;
  if (typeof error === 'string') {
    text = error;
  } else {
    const shape = error as { code?: unknown; message?: unknown; data?: unknown } | null;
    text = [shape?.code || '', shape?.message || '', JSON.stringify(shape?.data || error || {})].join(' ');
  }
  const normalized = text.replace(FREEHAND_COLLAPSED_ERROR, ' ');
  return ERROR_CATEGORIES.find(([, words]) => words.test(normalized))?.[0] ?? 'execution';
}

/**
 * Guided diagnostics: deterministic local rules over the visible error and details. Each category has weighted signals;
 * the most specific match wins (earlier wins ties), otherwise `unknown`. Does not query external status pages.
 */
const DIAGNOSES: [Diagnosis, [RegExp, number][]][] = [
  ['sandbox_approval', [
    [/\bsandbox\b[^\n]{0,80}\b(?:blocked|denied|not permitted|permission denied)\b|blocked by (?:sandbox|policy)/i, 150], [/operation not permitted/i, 60],
    [/approval required|missing approval|requires approval/i, 140],
  ]],
  ['auth', [
    [/\b401\b|unauthori[sz]ed|invalid authentication credentials/i, 130], [/(?:expired|invalid)\s+(?:(?:access|refresh|id)\s+)?token|token\s+(?:has\s+)?expired|invalid_api_key|MISSING_CREDENTIAL|INVALID_CREDENTIAL/i, 140],
    [/failed refresh|refresh token|sign in/i, 120], [/account mismatch|wrong account/i, 120],
    // The provider's words for a wrong key, which siGit, DeepSeek Harness and Mistral Vibe pass on without its 401.
    [/\b(?:incorrect|invalid) api key\b/i, 130],
    // ACP's own refusal for want of a sign-in (`RequestError.authRequired`, code -32000, "Authentication required").
    [/\bauthentication required\b|\bauth_required\b|\bunauthenticated\b|\bnot (?:authenticated|signed in|logged in)\b/i, 130],
  ]],
  ['permissions', [
    [/\b403\b|forbidden/i, 130], [/rbac|missing workspace access/i, 140], [/permission denied/i, 120], [/access denied/i, 120], [/not allowed|requires[^\n]{0,80}access/i, 110],
  ]],
  ['network', [
    [/enotfound|getaddrinfo/i, 140], [/\bdns\b/i, 60], [/timed? out|timeout|deadline has elapsed/i, 110], [/econnreset|econnrefused|enetunreach|os error 51/i, 140],
    [/network error|network is unreachable|network unreachable|fetch failed/i, 80], [/certificate/i, 120], [/blocked host/i, 110], [/proxy|vpn/i, 60],
  ]],
  ['quota_rate_limit', [
    [/\b429\b|too many requests/i, 130],
    [/rate limit|rate_limit|rate-limit/i, 120],
    [/\bserverOverloaded\b|\bserver_overloaded\b|\bat capacity\b|\boverloaded(?:_error)?\b/i, 115],
    [/quota|usage limit|limit exceeded/i, 110],
  ]],
  ['workspace_setup', [
    [/missing repo|repository [^\n]{0,120}not found|not a git repository/i, 120], [/missing dependency|module not found|command not found/i, 120],
    [/unsupported environment|config [^\n]{0,120}missing|enoent/i, 80],
  ]],
];
export function diagnose(message: string, details: string | null = null): Diagnosis {
  const text = [message, details ?? ''].map(part => part.slice(0, 32_768)).join('\n').replace(FREEHAND_COLLAPSED_ERROR, ' ');
  let found: { category: Diagnosis; specificity: number } | null = null;
  for (const [category, signals] of DIAGNOSES) {
    for (const [pattern, specificity] of signals) if (pattern.test(text) && (!found || specificity > found.specificity)) found = { category, specificity };
  }
  return found?.category ?? 'unknown';
}

/**
 * The SDK probes' launch options: the user's user-level settings, the level every chat also loads (`src/claude.ts`,
 * `launchOptions`), so that a provider, a key command or a narrowed model list named there is what the reading reports;
 * no project's own, so that what it shows does not change with the project that asked; every hook off, no MCP server, and
 * no prompt (`askClaude`).
 */
// `settingsDelivery: 'argv'`, the `--settings` flag any Claude Code takes; `'initialize'` needs 2.1.327 or newer (`sdk.d.ts`).
const PROBE: Partial<Options> = { settingSources: ['user'], settings: { disableAllHooks: true }, settingsDelivery: 'argv', mcpServers: {}, strictMcpConfig: true, disallowedTools: ['mcp__*'] };

/** A plan-usage window in the contract's one shape for the page (`PlanUsage`): `used` a percentage from 0 to 100. */
type UsageWindow = PlanUsage['windows'][number];

/** Codex's rate-limit snapshot as the probe reads it (`v2/account.rs:694-707`): its two windows and its credits. */
type CodexWindow = { usedPercent?: unknown; windowDurationMins?: number; resetsAt?: unknown };
interface CodexSnapshot { primary?: CodexWindow | null; secondary?: CodexWindow | null; credits?: Parameters<typeof codexCredits>[0] }

/**
 * Claude's own name for each plan-usage window, by its key, and the model it is for (null where it is for none): the one
 * table a Refresh and a live reading both name windows from.
 */
const CLAUDE_WINDOWS: Record<string, { name: string; scope: string | null }> = {
  five_hour: { name: '5-hour', scope: null },
  seven_day: { name: 'Weekly', scope: null },
  // The seven-day window for OAuth apps (`sdk.d.ts:4479-4486`).
  seven_day_oauth_apps: { name: 'Weekly · OAuth apps', scope: null },
  seven_day_opus: { name: 'Weekly · Opus', scope: 'opus' },
  seven_day_sonnet: { name: 'Weekly · Sonnet', scope: 'sonnet' },
};
/** A Claude window's name and model by its key; a key the table does not have is named by itself. */
export function claudeWindow(key: string): { name: string; scope: string | null } {
  return Object.hasOwn(CLAUDE_WINDOWS, key) ? { ...CLAUDE_WINDOWS[key] } : { name: key, scope: null };
}

type ClaudePeriod = { utilization?: unknown; resets_at?: string | null; display_name?: unknown };
/**
 * Claude's 5-hour and weekly windows, including model-scoped weekly ones; `utilization` is "Percentage of the window
 * used, 0-100" (`sdk.d.ts:4461`).
 */
function claudeUsageWindows(limits: (Record<string, ClaudePeriod | undefined> & { model_scoped?: ClaudePeriod[] }) | null | undefined): UsageWindow[] {
  const rows: { name: string; scope: string | null; period?: ClaudePeriod }[] = Object.keys(CLAUDE_WINDOWS).map(key => ({ ...claudeWindow(key), period: limits?.[key] }));
  for (const period of Array.isArray(limits?.model_scoped) ? limits.model_scoped : []) {
    if (period?.display_name) rows.push({ name: `Weekly · ${String(period.display_name)}`, scope: String(period.display_name).toLowerCase(), period });
  }
  return rows.filter(row => typeof row.period?.utilization === 'number').map(({ name, scope, period }) => ({
    name, used: period?.utilization as number, resetsAt: period?.resets_at || null, status: null, scope,
  }));
}

/** What Refresh answers: the reading, in the shape a turn's `usage` event carries, or why there is none (in `src/contract.ts`). */
export type { UsageAnswer };

/** Claude's extra usage where it is turned on, as given (`sdk.d.ts:4520-4526`: in minor units of `currency`, `:6639-6641`). */
function claudeExtra(extra: { is_enabled?: unknown; monthly_limit?: unknown; used_credits?: unknown; utilization?: unknown; currency?: unknown } | null | undefined): PlanUsage['extra'] | undefined {
  if (extra?.is_enabled !== true) return undefined;
  const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return { used: count(extra.used_credits), limit: count(extra.monthly_limit), currency: typeof extra.currency === 'string' ? extra.currency : null, utilization: count(extra.utilization) };
}

/** Claude Code's report of its credential from `initialize`'s `account` (`sdk.d.ts:23-32`). */
interface ClaudeCredential { apiProvider?: string; tokenSource?: string; apiKeySource?: string; email?: string; organization?: string }
interface ClaudeAuthStatus {
  loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown; email?: unknown;
  orgName?: unknown; subscriptionType?: unknown; planTier?: unknown; loginExpiresAt?: unknown;
}
/** The providers Claude Code names (`sdk.d.ts:32`), as display labels; any other except `firstParty` is shown as given. */
const CLAUDE_PROVIDERS: Record<string, string> = {
  bedrock: 'Amazon Bedrock', vertex: 'Google Cloud Agent Platform', foundry: 'Microsoft Foundry', anthropicAws: 'Claude Platform on AWS', gateway: 'Claude apps gateway',
};
/** The key sources that are a key (`sdk.d.ts:6312-6316`): not `none`, which a claude.ai sign-in, a token or a cloud provider gives. */
const CLAUDE_KEYS = ['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key'];
const capitalised = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
const cleanText = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const distinctOrg = (org: string | undefined, email: string | undefined): string | undefined => {
  if (!org) return undefined;
  if (!email) return org;
  const orgLow = org.toLowerCase();
  const emailLow = email.toLowerCase();
  if (orgLow === emailLow || orgLow === `${emailLow}'s organization` || orgLow === `${emailLow}\u2019s organization`) return undefined;
  return org;
};
function formatClaudeTier(planTier: unknown, subscriptionType: string | null, runsOn: string | undefined): string | undefined {
  const raw = cleanText(planTier);
  if (!raw) return undefined;
  const formatted = raw.split(/[_\s-]+/).filter(Boolean)
    .map(part => (/^\d+x$/i.test(part) ? part.toLowerCase() : capitalised(part)))
    .join(' ');
  if (!formatted) return undefined;
  const norm = (text: string) => text.toLowerCase().replace(/^claude\s+/, '').trim();
  if (subscriptionType && norm(formatted) === norm(subscriptionType)) return undefined;
  if (runsOn && norm(formatted) === norm(runsOn)) return undefined;
  return formatted;
}
function formatClaudeAuthMethod(raw: unknown, statusApiProvider: unknown, credential: ClaudeCredential): string | undefined {
  const method = cleanText(raw);
  const low = method?.toLowerCase();
  if (method && low !== 'none' && low !== 'third_party') {
    const map: Record<string, string> = {
      'claude.ai': 'claude.ai',
      api_key: 'API key',
      apikey: 'API key',
      oauth_token: 'Auth token',
      auth_token: 'Auth token',
      console: 'Anthropic Console',
      bedrock: 'Amazon Bedrock',
      vertex: 'Google Cloud Agent Platform',
      foundry: 'Microsoft Foundry',
    };
    return map[low!] ?? method;
  }
  const apiProvider = cleanText(statusApiProvider) ?? credential.apiProvider;
  if (apiProvider && apiProvider !== 'firstParty') return CLAUDE_PROVIDERS[apiProvider] ?? apiProvider;
  if (credential.tokenSource === 'ANTHROPIC_AUTH_TOKEN') return 'Auth token';
  if (credential.apiKeySource && CLAUDE_KEYS.includes(credential.apiKeySource)) return 'API key';
  return undefined;
}
async function readClaudeAuthStatus(bin: string, workspace: string): Promise<ClaudeAuthStatus | null> {
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync(bin, ['auth', 'status', '--json'], { cwd: workspace, env: cleanClaudeEnv(), timeout: 5_000, maxBuffer: 64 * 1024 }));
  } catch (error) {
    const out = (error as { stdout?: unknown }).stdout;
    stdout = typeof out === 'string' ? out : '';
  }
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const parse = (text: string): ClaudeAuthStatus | null => {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as ClaudeAuthStatus : null;
    } catch { return null; }
  };
  const direct = parse(trimmed);
  if (direct) return direct;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return start >= 0 && end > start ? parse(trimmed.slice(start, end + 1)) : null;
}
function buildClaudeAccount(
  status: ClaudeAuthStatus | null,
  credential: ClaudeCredential,
  plan: string | null,
  runsOn: string | undefined,
  hasQuota: boolean,
): UsageAccount | undefined {
  const email = cleanText(status?.email) ?? cleanText(credential.email);
  const org = distinctOrg(cleanText(status?.orgName) ?? cleanText(credential.organization), email);
  const tier = formatClaudeTier(status?.planTier, plan, runsOn);
  const authMethod = formatClaudeAuthMethod(status?.authMethod, status?.apiProvider, credential);
  const expiresRaw = cleanText(status?.loginExpiresAt);
  const expiresAt = expiresRaw && Number.isFinite(Date.parse(expiresRaw)) ? expiresRaw : undefined;
  const hasAny = status !== null || Boolean(email || org || tier || authMethod || expiresAt);
  if (!hasAny) return undefined;
  const loggedIn = typeof status?.loggedIn === 'boolean' ? status.loggedIn : Boolean(email || runsOn || hasQuota);
  return {
    loggedIn,
    ...(email ? { email } : {}),
    ...(org ? { org } : {}),
    ...(tier ? { tier } : {}),
    ...(authMethod ? { authMethod } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

/**
 * What Claude runs on, in one or two words, the first that applies: its provider, a token, a key, or its plan
 * (`subscription_type`, "'pro', 'max', 'team', 'enterprise') or null for API key / 3P provider sessions", `sdk.d.ts:4449-4450`);
 * else nothing.
 */
function claudeRunsOn(credential: ClaudeCredential, plan: string | null): string | undefined {
  // A maker of the catalogue by its name, where Claude Code's address is one, as Codex's heading names its maker.
  const maker = claudeProvider().named;
  if (maker) return maker.makerName;
  const provider = credential.apiProvider;
  if (provider && provider !== 'firstParty') return CLAUDE_PROVIDERS[provider] ?? provider;
  if (credential.tokenSource === 'ANTHROPIC_AUTH_TOKEN') return 'Auth token';
  if (credential.apiKeySource && CLAUDE_KEYS.includes(credential.apiKeySource)) return 'API key';
  return plan ? `Claude ${capitalised(plan)}` : undefined;
}

/**
 * Codex's own names for a ChatGPT plan, as its `/status` shows them (`tui/src/subscription.rs:12-39`, the `Status` labels,
 * at `rust-v0.167.0`), by the plan's word on the wire (`protocol/src/account.rs:9-49`, lower case). A word the table does
 * not have is shown with its first letter capitalised.
 */
const CODEX_PLANS: Record<string, string> = {
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro 200', prolite: 'Pro 100', promax: 'Pro 500', team: 'Business',
  self_serve_business_usage_based: 'Business', business: 'Enterprise', self_serve_business_prolite: 'Business Premium',
  enterprise_cbp_automation: 'Enterprise (Automation)', enterprise: 'Enterprise', ent26: 'Enterprise', enterprise_cbp_usage_based: 'Enterprise',
  edu: 'Edu', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro', sci: 'Academic Researchers', sci_plus: 'Academic Researchers Plus', unknown: 'Unknown',
};
/** Codex's account from `account/read` (`v2/account.rs:18-51`), including CLI-reported email and workspace name. */
interface CodexAccount { type: string | null; plan: string | null; requiresOpenaiAuth: boolean | null; email: string | null; workspace: string | null }
/** Codex's provider: `config/read`'s `model_provider` with no `cwd`, and that provider's own `name` where its config defines it. */
interface CodexProvider { id: string | null; name: string | null }
/**
 * What Codex runs on: a provider its config defines, by its own name; else its account, as `/status` names it
 * (`tui/src/status/card.rs:763-773`); else nothing.
 */
function codexRunsOn(provider: CodexProvider | null, account: CodexAccount | null): string | undefined {
  if (provider?.name) return provider.name;
  switch (account?.type) {
    case 'chatgpt': return account.plan ? `ChatGPT ${CODEX_PLANS[account.plan] ?? capitalised(account.plan)}` : 'ChatGPT';
    case 'apiKey': return 'API key';
    case 'amazonBedrock': return 'Amazon Bedrock';
    case 'gcp': return 'Google Vertex AI';
    default: return undefined;
  }
}

/** What a probe read: the reading's parts, why there is no window, what the CLI says it runs on, and CLI-reported account info. */
interface Read {
  windows: UsageWindow[]; reason: string; extra?: PlanUsage['extra']; credits?: PlanUsage['credits'];
  runsOn?: string; offPlan?: boolean; plan?: string; errorKind?: 'unreachable' | 'account'; detail?: string;
  account?: UsageAccount;
}

/**
 * Plain user-facing wording for failed plan-usage reads across Codex, Claude and Antigravity, keeping the raw CLI error
 * in `detail` for its tooltip and distinguishing unreachable/transport failures from account refusals ("Not available
 * for this account").
 */
const USAGE_AGENT_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const usageAgentName = (provider: Agent): string => USAGE_AGENT_NAMES[provider] ?? capitalised(provider);
const unreachableUsageMessage = (provider: Agent): string => `Couldn't reach ${usageAgentName(provider)}'s usage.`;
const USAGE_TRANSPORT_ERROR = /error sending request|fetch failed|network|econnrefused|econnreset|enotfound|enetunreach|etimedout|getaddrinfo|timed?\s*out|\babort(?:ed)?\b|\bproxy\b|\b5\d\d\b|deadline_exceeded|\bunavailable\b|\bserverOverloaded\b|\bserver_overloaded\b|\bat capacity\b|\boverloaded(?:_error)?\b/i;
const USAGE_ACCOUNT_REFUSAL = /\bnot available for this account\b|only available for chatgpt|chatgpt account required|requires a chatgpt|\bno subscription\b|\bnot eligible\b|\bunauthenticated\b|\bunauthorized\b|\bauthentication required\b|\bnot logged in\b|\bsign in\b|\blogin required\b|\breauthenticate\b|\bpermission_denied\b|\b401\b|\b403\b/i;
function usageFailure(provider: Agent, raw: string, account = false): Pick<Read, 'reason' | 'errorKind' | 'detail'> {
  const detail = raw.trim();
  if (account || (!USAGE_TRANSPORT_ERROR.test(detail) && USAGE_ACCOUNT_REFUSAL.test(detail))) {
    return { reason: 'Not available for this account', errorKind: 'account', ...(detail ? { detail } : {}) };
  }
  return { reason: unreachableUsageMessage(provider), errorKind: 'unreachable', ...(detail ? { detail } : {}) };
}

/** Each agent's last probe of its plan usage, or the one under way. */
const usageRead = new Map<Agent, Promise<UsageAnswer>>();
const noReading = (reason: string): Promise<UsageAnswer> => Promise.resolve({ available: false, reason, reading: null });

/**
 * Plan usage windows for one agent, as its probe last read them. The probe starts the CLI, so it runs only with
 * `refresh` (a manual Refresh) or `first`: otherwise nothing is started, and before a first reading the answer says
 * there is none (live sessions' own readings reach the page as `usage` events, in the same shape). Unreadable usage
 * says why. An ACP agent reports none, since the protocol has no usage-limit signal. `first` reads, as `refresh` does,
 * only where no reading of that agent has been made in this run of the engine; else it answers the one there is. With
 * the reading come what the CLI says it runs on and whether it is off a plan.
 */
export function invalidateCodexModels(): void { modelLists.delete('codex'); }
/** Clears cached model/usage probes after Settings changes an agent's executable path. */
export function invalidateAgentProbes(agent?: Agent): void {
  if (agent) { modelLists.delete(agent); usageRead.delete(agent); }
  else { modelLists.clear(); usageRead.clear(); }
}
export function providerUsage(provider: Agent, { workspace = os.homedir(), refresh = false, first = false }: { workspace?: string; refresh?: boolean; first?: boolean } = {}): Promise<UsageAnswer> {
  if (!hasDirectProbes(provider)) return noReading('This agent does not report plan usage.');
  const known = usageRead.get(provider);
  if (!refresh && !(first && !known)) return known ?? noReading('No reading yet.');
  const promise = (isNative(provider) ? readUsage(provider, resolveBinary(provider), workspace) : readAntigravityUsage(antigravityBinary(), workspace))
    .then(({ windows, reason, extra, credits, runsOn, offPlan, plan, errorKind, detail, account }): UsageAnswer => ({
      ...(windows.length || extra || credits
        ? { available: true, reason: null, reading: { at: new Date().toISOString(), windows, ...(extra ? { extra } : {}), ...(credits ? { credits } : {}) } }
        : { available: false, reason, reading: null, ...(errorKind ? { errorKind } : {}), ...(detail ? { detail } : {}) }),
      ...(runsOn ? { runsOn } : {}),
      ...(offPlan ? { offPlan: true } : {}),
      ...(plan ? { plan } : {}),
      ...(account ? { account } : {}),
    }))
    .catch((error): UsageAnswer => ({
      available: false, reading: null, ...usageFailure(provider, (error as Error)?.message || 'Usage could not be read.'),
    }));
  usageRead.set(provider, promise);
  // Transient unreachable reads stay in `usageRead` only while in flight so a later reload (`first=1`) can retry cleanly.
  promise.then(answer => { if (answer.errorKind === 'unreachable' && usageRead.get(provider) === promise) usageRead.delete(provider); });
  return promise;
}

const AGY_LEVEL_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const AGY_LEVEL_SUFFIX = /^(.*)-(low|medium|high|xhigh|max)$/;

async function readAntigravityAccount(bin: string, workspace: string): Promise<UsageAccount | undefined> {
  try {
    const { stdout } = await execFileAsync(bin, ['login', '--status'], { cwd: workspace, timeout: 5_000, maxBuffer: 32 * 1024 });
    // agy 1.6.3's forms: "Signed in as <email> (<method>).", "Signed in as <email>.", "Signed in via <method> (<detail>).", "Signed in."
    const match = /Signed in as\s+([^\s(]+?)\.?(?:\s*\(([^)]+)\))?\.?\s*$/im.exec(stdout);
    const via = /Signed in via\s+([^(\n]*[^(\n\s.])/i.exec(stdout);
    if (match || via) {
      const email = cleanText(match?.[1]);
      const authMethod = cleanText(match ? match[2] : via![1]);
      return { loggedIn: true, ...(email ? { email } : {}), ...(authMethod ? { authMethod } : {}) };
    }
    if (/not signed in|signed out|logged out/i.test(stdout)) return { loggedIn: false };
    return { loggedIn: true };
  } catch (error) {
    const shape = error as { stdout?: unknown; stderr?: unknown; message?: unknown; killed?: unknown; signal?: unknown };
    const combined = [shape.stdout, shape.stderr, shape.message].filter(part => typeof part === 'string').join('\n');
    if (!shape.killed && !shape.signal && /\b(?:not signed in|signed out|logged out|unauthenticated)\b/i.test(combined)) {
      return { loggedIn: false };
    }
    return undefined;
  }
}

/**
 * Antigravity's plan usage from its native `agy usage --json` subcommand (zero turns, zero tokens, empty
 * conversation_id). Parses `command.data.groups` buckets, skips disabled (unmetered) buckets, drops 1970 placeholder
 * reset timestamps, and scopes Gemini vs third-party pools to match model selection. Runs `agy login --status` in
 * parallel to capture CLI-reported account email and auth method.
 */
async function readAntigravityUsage(bin: string | null, workspace: string): Promise<Read> {
  if (!bin) return { windows: [], reason: 'Install the Antigravity CLI first.' };
  const accountPromise = readAntigravityAccount(bin, workspace);
  let stdout = '';
  let execError: (Error & { stdout?: unknown; stderr?: unknown }) | null = null;
  try {
    ({ stdout } = await execFileAsync(bin, ['usage', '--json'], { cwd: workspace, timeout: 20_000, maxBuffer: 512 * 1024 }));
  } catch (error) {
    execError = error as Error & { stdout?: unknown; stderr?: unknown };
    stdout = typeof execError.stdout === 'string' ? execError.stdout : '';
  }
  const account = await accountPromise;
  const envelopes: Record<string, unknown>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) envelopes.push(parsed as Record<string, unknown>);
    } catch { /* Ignore non-JSON log lines. */ }
  }
  const errorLine = envelopes.find(item => item.status === 'ERROR' && typeof item.error === 'string');
  if (errorLine) {
    const fail = usageFailure('antigravity', String(errorLine.error));
    if (account?.loggedIn === false && fail.errorKind === 'account') {
      return { windows: [], reason: 'Signed out', errorKind: 'account', ...(fail.detail ? { detail: fail.detail } : {}), account };
    }
    return { windows: [], ...fail, ...(account ? { account } : {}) };
  }
  if (execError) {
    const stderr = typeof execError.stderr === 'string' ? execError.stderr.trim() : '';
    const fail = usageFailure('antigravity', stderr || execError.message || 'Usage could not be read.');
    if (account?.loggedIn === false && fail.errorKind === 'account') {
      return { windows: [], reason: 'Signed out', errorKind: 'account', ...(fail.detail ? { detail: fail.detail } : {}), account };
    }
    return { windows: [], ...fail, ...(account ? { account } : {}) };
  }
  const envelope = envelopes.find(item => item.status === 'SUCCESS' && (item.command as { name?: unknown } | undefined)?.name === 'usage');
  if (!envelope) {
    if (account?.loggedIn === false) return { windows: [], reason: 'Signed out', errorKind: 'account', account };
    return { windows: [], reason: 'Not reported', ...(account ? { account } : {}) };
  }
  // Safety check (Orca `didRunModelTurn`): never treat a billed turn response as a quota envelope.
  if ((typeof envelope.num_turns === 'number' && envelope.num_turns > 0) || (typeof envelope.conversation_id === 'string' && envelope.conversation_id)) {
    return { windows: [], ...usageFailure('antigravity', 'Antigravity returned a turn response instead of usage.'), ...(account ? { account } : {}) };
  }
  const data = (envelope.command as { data?: { groups?: unknown } }).data;
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const windows: UsageWindow[] = [];
  const windowLabel = (window: unknown, name: unknown): string => {
    if (window === '5h') return '5-hour';
    if (window === 'weekly') return 'Weekly';
    const raw = typeof name === 'string' ? name.replace(/\s+Limit\s+Remaining$/i, '').trim() : '';
    return raw || String(window || 'Limit');
  };
  const groupPrefix = (groupName: string, bucketId: string): { label: string; scope: string | null } => {
    if (bucketId.startsWith('gemini-') || /\bgemini\b/i.test(groupName)) return { label: 'Gemini', scope: 'gemini,orchestrator' };
    if (bucketId.startsWith('3p-') || /\bclaude\b/i.test(groupName)) return { label: 'Claude & GPT', scope: 'claude,gpt' };
    return { label: groupName, scope: null };
  };
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const g = group as { name?: unknown; buckets?: unknown };
    const groupName = typeof g.name === 'string' && g.name ? g.name : '';
    const buckets = Array.isArray(g.buckets) ? [...g.buckets] : [];
    const rank = (b: unknown) => {
      const w = (b as { window?: unknown } | null)?.window;
      return w === '5h' ? 0 : w === 'weekly' ? 1 : 2;
    };
    buckets.sort((a, b) => rank(a) - rank(b));
    for (const raw of buckets) {
      if (!raw || typeof raw !== 'object') continue;
      const bucket = raw as { id?: unknown; name?: unknown; window?: unknown; remaining_fraction?: unknown; reset_time?: unknown; disabled?: unknown };
      if (bucket.disabled === true || typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) continue;
      const id = typeof bucket.id === 'string' ? bucket.id : '';
      const used = Math.min(100, Math.max(0, Math.round((1 - bucket.remaining_fraction) * 100)));
      const resetRaw = typeof bucket.reset_time === 'string' ? bucket.reset_time : '';
      const resetMs = resetRaw ? Date.parse(resetRaw) : NaN;
      // Unstarted quota pools carry the Unix epoch (`1970-01-01T00:00:00Z`), which is not a real reset time.
      const resetsAt = Number.isFinite(resetMs) && resetMs > 0 ? resetRaw : null;
      const { label, scope } = groupPrefix(groupName, id);
      const win = windowLabel(bucket.window, bucket.name);
      windows.push({ name: label ? `${label} · ${win}` : win, used, resetsAt, status: null, scope });
    }
  }
  if (!windows.length && account?.loggedIn === false) return { windows: [], reason: 'Signed out', errorKind: 'account', account };
  const validAccount = windows.length > 0 && account?.loggedIn === false ? undefined : account;
  return { windows, reason: 'Not reported', ...(validAccount ? { account: validAccount } : {}) };
}

/**
 * Antigravity's models from `agy models` (tab-separated `<id>\t<Display Name>` lines), collapsed into the same model
 * families and thinking levels that `agy acp`'s `configOptions` (`model` + `thought_level`) accept (matching Orca's
 * `parseAgyModelListing` / `antigravityModelChoices`).
 */
async function readAntigravityModels(bin: string | null, workspace: string): Promise<Record<string, unknown>> {
  if (!bin) throw new PolyError('not-installed', "Antigravity's CLI was not found. Install it, or configure its path in Settings › Agents.");
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(bin, ['models'], { cwd: workspace, timeout: 15_000, maxBuffer: 512 * 1024 }));
  } catch (error) {
    // Not signed in (agy 1.5: "Error: Please sign in to view available models. Launch the CLI without arguments to sign
    // in."): no models, a sign-in to make in its own words, not a failure of the request.
    const said = [(error as { stdout?: unknown }).stdout, (error as { stderr?: unknown }).stderr].filter(text => typeof text === 'string').join('\n');
    const words = said.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^Fetching\b/i.test(line)).map(line => line.replace(/^Error:\s*/, '')).join(' ');
    if (words && diagnose(words) === 'auth') return { models: [], source: 'provider', manualSelection: false, signedIn: false, error: words };
    throw error;
  }
  const raw: { id: string; name: string }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.split('\t').map(part => part.trim());
    if (parts.length === 2 && parts[0] && parts[1]) raw.push({ id: parts[0], name: parts[1] });
  }
  const exactIds = new Set(raw.map(item => item.id));
  const familyVariants = new Map<string, { label: string; levels: Set<string>; firstLevel: string }>();
  for (const item of raw) {
    const match = AGY_LEVEL_SUFFIX.exec(item.id);
    if (!match) continue;
    const [, family, level] = match;
    if (exactIds.has(family)) continue;
    const entry = familyVariants.get(family) ?? { label: item.name.replace(/\s*\([^()]+\)$/, ''), levels: new Set<string>(), firstLevel: level };
    entry.levels.add(level);
    familyVariants.set(family, entry);
  }
  const seen = new Set<string>();
  const models: Record<string, unknown>[] = [];
  for (const item of raw) {
    const match = AGY_LEVEL_SUFFIX.exec(item.id);
    const family = match?.[1];
    const group = family ? familyVariants.get(family) : undefined;
    if (family && group && group.levels.size > 1) {
      if (seen.has(family)) continue;
      seen.add(family);
      const supportedEffortLevels = AGY_LEVEL_ORDER.filter(level => group.levels.has(level));
      models.push({
        id: family, value: family, model: family, displayName: group.label, supportedEffortLevels,
        ...(models.length === 0 ? { isDefault: true } : {}),
      });
    } else if (!seen.has(item.id)) {
      seen.add(item.id);
      models.push({ id: item.id, value: item.id, model: item.id, displayName: item.name, ...(models.length === 0 ? { isDefault: true } : {}) });
    }
  }
  return { models, source: 'provider', manualSelection: false };
}

/**
 * What Claude Code answers in `cwd` started with no prompt, so that it takes control requests alone (`PROBE`, and
 * `options` over it): `ask`'s own answer, the process ended with it, or cut after `ms` (null for no limit).
 */
export async function askClaude<T>(bin: string, cwd: string, ask: (claude: Query) => Promise<T>, ms: number | null = 6000, options: Partial<Options> = {}): Promise<T> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const controller = new AbortController();
  const silent = (async function* () {
    await new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
  })() as AsyncIterable<never>;
  const claude = query({ prompt: silent, options: { cwd, pathToClaudeCodeExecutable: bin, ...PROBE, ...options, env: cleanClaudeEnv(), abortController: controller } });
  const timeout = ms === null ? undefined : setTimeout(() => controller.abort(), ms);
  try {
    return await ask(claude);
  } catch (error) {
    throw controller.signal.aborted ? await withTccTimeoutHint(error, cwd) : error;
  } finally {
    clearTimeout(timeout);
    controller.abort();
    claude.close();
  }
}

/** Claude's `get_usage` answer, the fields read (`sdk.d.ts:4433-4527`). */
interface ClaudeUsage {
  subscription_type?: unknown; rate_limits_available?: unknown;
  rate_limits?: (Parameters<typeof claudeUsageWindows>[0] & { extra_usage?: Parameters<typeof claudeExtra>[0] }) | null;
}

// The windows the CLI reports, what more it reports of its plan, and what it says it runs on; where there are no windows, why.
async function readUsage(provider: NativeAgent, bin: string | null, workspace: string): Promise<Read> {
  if (!bin) return { windows: [], reason: 'Install the provider CLI first.' };
  if (provider === 'claude') {
    const authStatusPromise = readClaudeAuthStatus(bin, workspace);
    return askClaude(bin, workspace, async (stream): Promise<Read> => {
      // Claude Code's report of its credential comes with its initialize reply, with no prompt sent (`sdk.d.ts:4809-4820`).
      const credential: ClaudeCredential = await stream.initializationResult().then(({ account }) => ({
        ...(typeof account?.apiProvider === 'string' ? { apiProvider: account.apiProvider } : {}),
        ...(typeof account?.tokenSource === 'string' ? { tokenSource: account.tokenSource } : {}),
        ...(typeof account?.apiKeySource === 'string' ? { apiKeySource: account.apiKeySource } : {}),
        ...(typeof account?.email === 'string' ? { email: account.email } : {}),
        ...(typeof account?.organization === 'string' ? { organization: account.organization } : {}),
      }), () => ({}));
      // Claude Code exposes plan usage only through an experimental SDK call; its absence means "not reported".
      const read = (stream as unknown as { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (options: { skipBehaviors: boolean }) => Promise<ClaudeUsage> }).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof read !== 'function') {
        const status = await authStatusPromise;
        const runsOn = claudeRunsOn(credential, null);
        const account = buildClaudeAccount(status, credential, null, runsOn, false);
        if (account?.loggedIn === false) return { windows: [], reason: 'Signed out', errorKind: 'account', ...(runsOn ? { runsOn } : {}), account };
        return { windows: [], reason: 'This Claude Code version does not report plan usage.', runsOn, ...(account ? { account } : {}) };
      }
      const [result, status] = await Promise.all([read.call(stream, { skipBehaviors: true }), authStatusPromise]);
      const limits = result?.rate_limits_available ? result.rate_limits ?? null : null;
      const plan = typeof result?.subscription_type === 'string' && result.subscription_type ? result.subscription_type : null;
      const runsOn = claudeRunsOn(credential, plan);
      // Set to a maker's plan (Z.AI Coding Plan, `makerPlan`), as the engine's `Spend.plan` says it: a plan, never pay per token.
      const named = claudeProvider().named;
      const { makerPlan } = await import('./acp-settings.ts');
      const makerOn = named ? makerPlan(named.maker, named.option) : null;
      const offPlan = result?.rate_limits_available === false && plan === null && runsOn !== undefined && makerOn === null;
      const windows = limits ? claudeUsageWindows(limits) : [];
      const extra = claudeExtra(limits?.extra_usage);
      const account = buildClaudeAccount(status, credential, plan, runsOn, Boolean(windows.length || extra));
      if (account?.loggedIn === false && !windows.length && !extra) {
        return { windows: [], reason: 'Signed out', errorKind: 'account', ...(runsOn ? { runsOn } : {}), account };
      }
      // When plan rate limits apply (`rate_limits_available`) yet the endpoint returned no data, report unreachable.
      if (!windows.length && !extra && result?.rate_limits_available === true) {
        return { windows: [], ...usageFailure('claude', 'Claude Code returned no usage data.'), runsOn, ...(account ? { account } : {}) };
      }
      return {
        windows, extra, reason: 'Not reported',
        runsOn,
        // Off a plan where plan limits do not apply, Claude Code names no plan and names what it runs on instead: an
        // API key, a token, a cloud provider, or a gateway (`sdk.d.ts:4449-4454`). Naming none means there is no sign-in
        // (`tokenSource` "none" on `firstParty`), which is not paying per token: its answer carries its reason, as one
        // with no reading does. A plan whose limits could not be read is still a plan.
        offPlan,
        ...(makerOn ? { plan: makerOn } : {}),
        ...(account ? { account } : {}),
      };
    }, 10_000).catch(async (error): Promise<Read> => {
      if ((await authStatusPromise.catch(() => null))?.loggedIn !== false) throw error;
      return { windows: [], reason: 'Signed out', errorKind: 'account', account: { loggedIn: false } };
    });
  }
  const client = new CodexClient({ bin, cwd: workspace, isolated: true });
  try {
    await client.initialize();
    // Codex's own report of its sign-in and its provider, beside its limits, on the same app-server, as its `/status`
    // reads them; `config/read` with no `cwd`, so that no project's own layers decide it (`v2/config.rs:390-397`).
    const [limits, account, config] = await Promise.allSettled([
      client.request<{ rateLimits?: CodexSnapshot | null }>('account/rateLimits/read', {}, 5000),
      client.request<{ account?: { type?: unknown; planType?: unknown; email?: unknown; workspaceName?: unknown } | null; requiresOpenaiAuth?: unknown }>('account/read', {}, 5000)
        .then(({ account: found, requiresOpenaiAuth }): CodexAccount => ({
          type: typeof found?.type === 'string' ? found.type : null, plan: typeof found?.planType === 'string' ? found.planType : null,
          requiresOpenaiAuth: typeof requiresOpenaiAuth === 'boolean' ? requiresOpenaiAuth : null,
          email: cleanText(found?.email) ?? null,
          workspace: cleanText(found?.workspaceName) ?? null,
        })),
      client.request<{ config?: { model_provider?: unknown; model_providers?: Record<string, { name?: unknown; base_url?: unknown; env_key?: unknown; experimental_bearer_token?: unknown } | null> | null } }>('config/read', { includeLayers: false }, 5000)
        .then(({ config: read }): CodexProvider => {
          const id = typeof read?.model_provider === 'string' ? read.model_provider : null;
          const defined = id ? read?.model_providers?.[id] : null;
          // One saved by its maker's name (its key in its table, none in a shell variable) is said by that name, as its row in
          // Settings says it (`pages.js` `byName`).
          const maker = defined?.experimental_bearer_token && !defined.env_key ? matchAddress('codex', defined.base_url)?.maker.name : null;
          return { id, name: defined ? maker || (typeof defined.name === 'string' && defined.name ? defined.name : id) : null };
        }),
    ]);
    const known = account.status === 'fulfilled' ? account.value : null;
    const providerInfo = config.status === 'fulfilled' ? config.value : null;
    const snapshot = limits.status === 'fulfilled' ? limits.value.rateLimits ?? null : null;
    const windows = codexUsageWindows(snapshot);
    const credits = codexCredits(snapshot?.credits);
    const runsOn = codexRunsOn(providerInfo, known);
    const codexAuthMethod = known?.type === 'chatgpt' ? 'ChatGPT'
      : known?.type === 'apiKey' ? 'API key'
      : known?.type === 'amazonBedrock' ? 'Amazon Bedrock'
      : known?.type === 'gcp' ? 'Google Vertex AI'
      : (providerInfo?.name || undefined);
    const email = known?.email ?? undefined;
    const org = distinctOrg(known?.workspace ?? undefined, email);
    const usageAccount: UsageAccount | undefined = (known !== null || Boolean(providerInfo?.name))
      ? {
        loggedIn: Boolean(known?.type) || known?.requiresOpenaiAuth === false,
        ...(email ? { email } : {}),
        ...(org ? { org } : {}),
        ...(codexAuthMethod ? { authMethod: codexAuthMethod } : {}),
      }
      : undefined;
    if (known !== null && !known.type && known.requiresOpenaiAuth !== false && !windows.length && !credits) {
      return { windows: [], reason: 'Signed out', errorKind: 'account', account: { loggedIn: false }, runsOn, offPlan: false };
    }
    // Codex refuses its limits to an account that is not a ChatGPT one (`account_processor.rs`,
    // `get_account_rate_limits_response`), which its own `/status` says in these words (`tui/src/status/card.rs`,
    // `rate_limit_lines`); network/transport failures become a plain unreachable line with the raw error in `detail`;
    // a fulfilled empty snapshot is "Not reported".
    const failure = limits.status === 'fulfilled'
      ? { reason: 'Not reported' }
      : usageFailure('codex', (limits.reason as Error)?.message || 'Usage could not be read.', Boolean(known && known.type !== 'chatgpt'));
    return {
      windows, credits,
      ...failure,
      runsOn,
      // Off a plan where Codex's account is not a ChatGPT one: an API key, a cloud provider, or no account at all on a
      // provider that needs no OpenAI sign-in (`requiresOpenaiAuth` false). No account where an OpenAI sign-in is needed
      // means no sign-in, not a key.
      offPlan: known !== null && (known.type ? known.type !== 'chatgpt' : known.requiresOpenaiAuth === false),
      ...(usageAccount ? { account: usageAccount } : {}),
    };
  } finally {
    client.close();
  }
}

/**
 * The commands Poly never forwards to an agent, whatever its list holds: `/model`, `/config`, and `/autocompact`.
 */
const NEVER = ['model', 'config', 'autocompact'];
/**
 * An agent's command list as the `/` menu offers it: excludes `/model`, `/config`, and `/autocompact` by name or alias.
 * Applied uniformly to every agent's list.
 */
export function offered(list: AgentCommand[], extra: readonly string[] = []): AgentCommand[] {
  const blocked = extra.length ? [...NEVER, ...extra] : NEVER;
  return list.filter(command => ![command.name, ...command.aliases].some(name => blocked.includes(name.toLowerCase().replace(/^\//, ''))));
}

/**
 * Codex's commands for a chat's folder: its own `/compact` where the chat has a Codex thread (`thread`), then each
 * skill Codex lists as enabled for that folder, by its short description, else its description (`v2/plugin.rs:471-489`).
 * Read from a Codex process started with the user's hooks and `notify` off (reaching no model), and closed when it
 * answers; nothing is cached here (the engine keeps each chat's list). Each skill is marked `skill` so the composer
 * also lists it under `$`, where `$name` goes in the message text and Codex reads it as the skill
 * (`skills/src/selection.rs`, `collect_explicit_skill_mentions`).
 */
export async function codexCommands({ workspace, thread }: { workspace: string; thread: boolean }): Promise<AgentCommand[]> {
  const bin = resolveBinary('codex');
  if (!bin) throw new Error("Codex's CLI was not found. Install it, or set POLY_CODEX_BIN to its path.");
  const client = new CodexClient({ bin, cwd: workspace, isolated: true });
  try {
    await client.initialize();
    const skills = (await enabledSkills(client, workspace)).map((skill): AgentCommand => ({
      name: skill.name, description: skill.interface?.shortDescription || skill.shortDescription || skill.description || '', hint: '', aliases: [], skill: true,
    }));
    return offered([...(thread ? [CODEX_COMPACT] : []), ...skills]);
  } finally {
    client.close();
  }
}

/**
 * Claude Code's own `/` list for a folder before a chat's Claude process has run there, read via `supportedCommands()`
 * (an initialize request, no model request), with the folder's own settings so its project commands and skills are
 * listed, and with MCP servers and hooks off like every probe. Cached per folder while Poly runs; a chat's own process
 * replaces it with its own list once it starts (`src/engine.ts`, `commands`).
 */
const claudeLists = new Map<string, Promise<AgentCommand[]>>();
export function claudeCommandsIn(workspace: string): Promise<AgentCommand[]> {
  const known = claudeLists.get(workspace);
  if (known) return known;
  const read = (async () => {
    const bin = resolveBinary('claude');
    if (!bin) throw new PolyError('not-installed', "Claude Code's CLI was not found. Install it, or set POLY_CLAUDE_BIN to its path.");
    const { claudeCommands } = await import('./claude.ts');
    return claudeCommands(await askClaude(bin, workspace, claude => claude.supportedCommands(), 6000, { settingSources: ['user', 'project', 'local'] }), []);
  })();
  claudeLists.set(workspace, read);
  read.catch(() => { if (claudeLists.get(workspace) === read) claudeLists.delete(workspace); });
  return read;
}

/** Each agent's model list, read once while Poly runs, or the read under way. */
const modelLists = new Map<Agent, Promise<Record<string, unknown>>>();
/**
 * What an agent's list was read under, so that a provider saved in Settings › Agents is followed by the list at the next
 * request: Claude Code's user settings' provider and model variables (`env`, no key's value), where a maker's page names
 * its models (`permissions.ts` `writeClaudeProvider`, run in the reader); Codex's `config.toml` as it stands, whose maker
 * tables add their models (`makerModels`).
 */
const modelListKeys = new Map<Agent, string>();
function modelListKey(provider: Agent): string {
  if (provider === 'codex') {
    try { const { mtimeMs, size } = fs.statSync(path.join(codexHome(), 'config.toml')); return `${mtimeMs}:${size}`; } catch { return ''; }
  }
  if (provider !== 'claude') return '';
  try {
    const file = path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')), 'settings.json');
    const env = (JSON.parse(fs.readFileSync(file, 'utf8')) as { env?: Record<string, unknown> } | null)?.env;
    return JSON.stringify(Object.entries(env && typeof env === 'object' ? env : {})
      .filter(([key]) => /^(?:ANTHROPIC_BASE_URL|ANTHROPIC_MODEL|ANTHROPIC_DEFAULT_[A-Z]+_MODEL|CLAUDE_CODE_USE_[A-Z]+)$/.test(key)).sort());
  } catch { return ''; }
}

/**
 * The models an agent offers: read once for each agent while Poly runs, in the folder of the first request, and again
 * with `refresh`. A list that could not be read, or a gateway's within it (`unread`), is read again at the next request.
 * An ACP agent's models come from its session (`ChatState.selectors`), so its list here is empty.
 */
export function listModels(provider: Agent, options: { workspace?: string; refresh?: boolean } = {}): Promise<Record<string, unknown>> {
  if (!hasDirectProbes(provider)) return Promise.resolve({ models: [], source: 'provider' });
  const known = modelLists.get(provider);
  const key = modelListKey(provider);
  if (known && !options.refresh && modelListKeys.get(provider) === key) return known;
  modelListKeys.set(provider, key);
  const workspace = options.workspace || os.homedir();
  const promise = isNative(provider)
    ? readModels(provider, resolveBinary(provider), workspace, Boolean(options.refresh))
    : readAntigravityModels(antigravityBinary(), workspace);
  modelLists.set(provider, promise);
  promise.then(list => {
    if (modelLists.get(provider) !== promise) return;
    readLists.set(provider, Array.isArray(list.models) ? list.models as ListedModel[] : []);
    if (Array.isArray(list.unread) && list.unread.length) modelLists.delete(provider);
  }, () => { if (modelLists.get(provider) === promise) modelLists.delete(provider); });
  return promise;
}

/** Each agent's models as its last read list gave them; none until one was read. */
interface ListedModel {
  id?: unknown; model?: unknown; value?: unknown; resolvedModel?: unknown;
  supportedEffortLevels?: string[]; supportedReasoningEfforts?: { reasoningEffort: string }[];
}
const readLists = new Map<Agent, ListedModel[]>();
/** Their names, for a limit's offer of another model. */
export function knownModels(provider: Agent): string[] {
  return (readLists.get(provider) ?? []).flatMap(model => (typeof (model.id ?? model.model) === 'string' ? [String(model.id ?? model.model)] : []));
}
/** The effort levels one of them takes, read as the page reads its row (`model-picker.js` `modelEfforts`); null where it is not known. */
export function knownEfforts(provider: Agent, model: string): string[] | null {
  const row = readLists.get(provider)?.find(item => [item.id, item.model, item.value, item.resolvedModel].includes(model));
  return row ? row.supportedEffortLevels ?? row.supportedReasoningEfforts?.map(item => item.reasoningEffort) ?? [] : null;
}

/** Claude Code's model classes, each one's model set by `ANTHROPIC_DEFAULT_<CLASS>_MODEL` on a gateway. */
const CLAUDE_TIERS = ['opus', 'sonnet', 'haiku', 'fable'];
/**
 * The model classes Claude Code lists that the maker it runs on does not serve: where its settings name a maker of the
 * catalogue (`claudeProvider().named`) and map one class or more to the maker's own models (each maker's page,
 * `provider-catalogue.json`), every class left unmapped, which Claude Code would send under Anthropic's own name (the
 * Fable class, added to Claude Code after most makers' pages were written, sends `claude-fable-5-2` to Z.ai). A gateway that maps none
 * serves Claude Code's own names (OpenRouter, Vercel): nothing is left out there. Mappings are the settings' own; none is made.
 */
function unmappedTiers(): Set<string> {
  const provider = claudeProvider();
  if (provider.kind !== 'gateway' || !provider.named) return new Set();
  let settings: unknown = null;
  try { settings = readJson(provider.file); } catch { return new Set(); }
  const own = (settings && typeof settings === 'object' && 'env' in settings && settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>;
  const set = (tier: string) => {
    const name = `ANTHROPIC_DEFAULT_${tier.toUpperCase()}_MODEL`;
    const value = Object.hasOwn(own, name) ? own[name] : process.env[name];
    return typeof value === 'string' && value.trim() !== '';
  };
  const mapped = CLAUDE_TIERS.filter(set);
  return new Set(mapped.length ? CLAUDE_TIERS.filter(tier => !mapped.includes(tier)) : []);
}

async function readModels(provider: NativeAgent, bin: string | null, workspace: string, refresh = false): Promise<Record<string, unknown>> {
  // An agent whose CLI is not found is refused as a turn on it is (`engine.ts`, 'not-installed'), in the same words: its
  // models are never read from the SDK's own bundled program, which another machine's install leaves out (`remote.ts`).
  if (!bin) throw new PolyError('not-installed', `${NATIVE_NAMES[provider]}'s CLI was not found. Install it, or set POLY_${provider.toUpperCase()}_BIN to its path.`);
  if (provider === 'claude') {
    const models = await askClaude(bin, workspace, claude => claude.supportedModels());
    const unserved = unmappedTiers();
    return {
      models: models.filter(model => !unserved.has(model.value.replace(/\[1m\]$/i, '').toLowerCase())).map(model => ({ ...model, id: model.value, model: model.value })),
      source: 'provider', manualSelection: true,
    };
  }
  const client = new CodexClient({ bin, cwd: workspace, isolated: true });
  let models: unknown[];
  let config: Record<string, unknown>;
  let version: string | null;
  try {
    await client.initialize();
    models = await client.list('model/list', { includeHidden: false });
    ({ config = {} } = await client.request<{ config?: Record<string, unknown> }>('config/read', { includeLayers: false, cwd: workspace }));
    // Codex's version, as its own user agent gives it ("poly/0.174.0 (Mac OS …)"), for a gateway's catalogue.
    version = /^[^/\s]+\/(\d+\.\d+\.\d+)/.exec(codexConfigUserAgent(client))?.[1] ?? null;
  } finally {
    client.close();
  }
  // Codex's own list, then each maker its configuration defines, its models under its name (`makerModels`); a gateway's
  // own catalogue as read now (`readFetchedList`), or, where it could not be read, why (`unread`): its page's model alone
  // is listed then, and any other is still a model ID away.
  const fetched = new Map<string, Record<string, unknown>[]>();
  const unread: { provider: string; providerName: string; error: string }[] = [];
  await Promise.all(fetchedLists(config).map(gateway => readFetchedList(gateway, bin, workspace, version, refresh).then(
    rows => { fetched.set(gateway.id, rows); },
    (error: Error) => { unread.push({ provider: gateway.id, providerName: gateway.name, error: error.message }); })));
  return { models: [...models, ...makerModels(config, fetched)], source: 'provider', ...(unread.length ? { unread } : {}) };
}

/** Each reading's own file beside the list (`readFetchedList`), so that two readings under way never share one. */
let readings = 0;
/** Cached gateway catalogues for Codex, keyed by `<gateway.id>\0<version>`, and any fetch currently in flight. */
const fetchedRows = new Map<string, Record<string, unknown>[]>();
const fetchedReads = new Map<string, Promise<Record<string, unknown>[]>>();
/**
 * A gateway's own catalogue for Codex (`fetchedLists`: OpenRouter's), which Codex asks for itself (`GET <base_url>/models
 * ?client_version=`, codex-rs `models-manager`) and cannot take: OpenRouter gives Codex's catalogue only to a client named
 * as Codex (`originator`), and at 8 MB, over the 1 MiB Codex takes from that request. Poly makes the same request (Codex's
 * version, named as Codex's) with no key, since OpenRouter gives it to anyone, and with no other data. Codex then lists it
 * itself, in a process of its own given it as its catalogue (`-c model_catalog_json`, a file Codex reads at any size), and
 * only a catalogue Codex could list becomes the provider's list (`makerListFile`), with which a chat on the provider starts
 * (`engine.ts`): one Codex cannot read never stops such a chat. Written only when it changed. Its rows are Codex's own, as
 * its `model/list` gives them for that catalogue, cached per gateway and Codex version (deduplicated while in flight; kept
 * if a later refresh fails while offline so the catalogue is not wiped). A failure with no cached rows says why, in
 * OpenRouter's or Codex's words.
 */
async function readFetchedList(gateway: { id: string; name: string; url: string }, bin: string, workspace: string, version: string | null, refresh = false): Promise<Record<string, unknown>[]> {
  if (!version) throw new Error('Codex did not say its version, for which the catalogue is asked.');
  const target = makerListFile(gateway.id);
  const key = `${gateway.id}\0${gateway.url}\0${version}`;
  const cached = fetchedRows.get(key);
  if (!refresh && cached && fs.existsSync(target)) return cached;
  const running = fetchedReads.get(key);
  if (running) return running;
  const read = (async (): Promise<Record<string, unknown>[]> => {
    let answer: Response;
    try {
      answer = await fetch(`${gateway.url}?client_version=${encodeURIComponent(version)}`, {
        headers: { originator: 'codex_cli_rs', 'user-agent': `Poly/${POLY_VERSION}` }, signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      // Node's own words ("fetch failed") with the cause's ("ECONNREFUSED").
      const cause = (error as { cause?: { code?: string; message?: string } }).cause;
      throw new Error(`${gateway.name} could not be reached: ${(error as Error).message}${cause?.code || cause?.message ? ` (${cause.code || cause.message})` : ''}.`);
    }
    if (!answer.ok) throw new Error(`${gateway.name} answered HTTP ${answer.status}.`);
    const text = await answer.text();
    const next = `${target}.${process.pid}-${++readings}.reading`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(next, text);
    try {
      const client = new CodexClient({ bin, cwd: workspace, isolated: true, settings: [`model_catalog_json=${JSON.stringify(next)}`] });
      let rows: Record<string, unknown>[];
      try {
        await client.initialize();
        rows = await client.list('model/list', { includeHidden: false });
      } finally {
        client.close();
      }
      if (!rows.length) throw new Error(`Codex lists no model of ${gateway.name}'s catalogue.`);
      let same = false;
      try { same = fs.readFileSync(target, 'utf8') === text; } catch { /* None yet. */ }
      if (same) fs.rmSync(next, { force: true });
      else fs.renameSync(next, target);
      fetchedRows.set(key, rows);
      return rows;
    } catch (error) {
      fs.rmSync(next, { force: true });
      throw error;
    }
  })().catch(error => {
    const kept = fetchedRows.get(key);
    if (kept && fs.existsSync(target)) return kept;
    throw error;
  }).finally(() => {
    if (fetchedReads.get(key) === read) fetchedReads.delete(key);
  });
  fetchedReads.set(key, read);
  return read;
}
