# Getting started

Poly is a native Mac IDE built around your existing coding agent CLIs. It runs each CLI 1:1 with your own settings, hooks, MCP servers, and sign-ins, and lets a single conversation move cleanly between agents.

## Install Poly

### Prebuilt Mac app

1. Download `Poly-<version>.zip` from the [latest release](https://github.com/IluvatarLabs/poly/releases/latest).
2. Unzip it and move **Poly** into your **Applications** folder so automatic Sparkle updates work.
3. Open **Poly**.

Release builds bundle their own Node.js runtime inside `Poly.app` and check for updates automatically via Sparkle 2 (**Poly › Check for Updates…**).

### Build from source or run in a browser

See [Build from source](../README.md#build-from-source) for building with Xcode and Node.js 26.7+, or running the tokenized localhost browser backup via `npm start`.

## Install or connect a coding agent

Poly requires no Poly account and no Poly login. It runs whichever coding agent CLIs are already installed and signed in on your Mac:

- **First-class agents:** [Claude Code](https://code.claude.com/docs), [Codex](https://github.com/openai/codex), and **Antigravity** (`agy acp`), with full model lists, effort selectors, and plan-usage readings.
- **Built-in ACP recipes:** OpenCode, DeepSeek Harness (`dsh --profile acp`), GitHub Copilot CLI, Cursor, Pi, Hermes Agent, Kiro CLI, Junie, Kilo, Devin, Autohand Code, and siGit Code.
- **Any custom ACP agent:** add any [Agent Client Protocol](https://agentclientprotocol.com) command under **Settings › Agents › Add an agent…**.

If no agent is installed when you open a project, the new-chat view lists popular agents (including ones with free models such as OpenCode and Kilo) with one-click **Install** buttons that run each agent's official installer in a visible terminal tab. You can also click **Choose a provider…** to run Claude Code with a third-party API key and no subscription.

Sign in to each CLI through its own terminal login command (`claude`, `codex`, `agy`, and so on). Poly never reads credential files, keychains, or `.env` files to sign in on your behalf.

## Add a project and start your first chat

1. Press `⌘O` (**File › Open Folder…**) or drag a folder onto Poly's Dock icon to add a project.
   - The sidebar's **+** opens the add menu: **Open Folder…**, **New Project…** and **Clone Repository…** for this Mac and for each connected machine, then **Import Projects…**.
   - To start a brand-new project, choose **New Project…** (also **File › New Project…**): Poly makes the folder and runs `git init` in it.
   - To clone a GitHub repository (`gh repo list` / `gh repo clone`) or any Git URL (`git clone`) directly into a new project, choose **Clone Repository…**.
   - To add several repositories at once, choose **File › Import Projects…**.
2. Press `⌘N` (**File › New Chat**) to start a chat in the current project.
   - Need a quick chat outside any repository? Press `⌥⌘O` (**File › New Standalone Chat**). Standalone chats start in `~` by default (configurable in **Settings › General › General chat folder**).
3. In the composer, pick your **agent, model, and reasoning effort** (`⌃⇧M` or click the model picker) and choose whether the chat runs directly in the **local folder** or in an isolated **Git worktree**.
4. Type your prompt and press **Return** (configure `Enter` vs. `⌘ + Enter` in **Settings › General › Send shortcut**).

### Sending messages while an agent is working

While a turn is running, sending another message either **steers** the active turn or **queues** a follow-up for when the turn finishes:

- Choose your default in **Settings › General › Follow-up behavior** (**Steer** or **Queue**).
- Press `Tab` in the message box to switch between steering and queuing for that single message.
- Press `⇧←` in an empty message box to pull the last queued message back for editing.

## Open existing CLI sessions

Choose **View › History** (or run `History` from `⌘K`) to browse your existing Claude Code, Codex, Antigravity, and ACP harness sessions (including OpenCode, Kilo, and DeepSeek Harness `dsh` when they expose ACP session listing). Opening a session lets you inspect its transcript or continue it in Poly without modifying or deleting the CLI's own session files.

## Next steps

- [Switching agents & handoff briefs](switching-agents.md)
- [Workspace: panes, terminals, files, Git, worktrees & SSH](workspace.md)
- [Settings, providers & extensions](settings-and-providers.md)
- [Computer & browser use](computer-use.md)
- [Shortcuts & troubleshooting](shortcuts-and-troubleshooting.md)
