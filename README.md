<h1 align="center">
  <img src="macos/Poly/Assets.xcassets/AppIcon.appiconset/icon_128x128@2x.png" alt="" width="96" /><br />
  Poly
</h1>

<p align="center">One native Mac app for Claude Code, Codex, Antigravity, and any ACP coding agent, with one conversation that moves seamlessly between them.</p>

<p align="center">
  <a href="https://github.com/IluvatarLabs/poly/releases/latest"><strong>Download Poly for Mac</strong></a> ·
  <a href="docs/getting-started.md">Docs</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="#build-from-source">Build from source</a>
</p>

<p align="center">
  <img src="docs/images/poly-hero-dark.png" alt="Poly in dark mode showing a live mid-conversation handoff from Claude Code to Codex alongside the Changes panel and project sidebar (demo content)" width="960" /><br />
  <sub>Poly in dark mode showing a live mid-conversation handoff from Claude Code to Codex alongside the Changes panel and project sidebar <em>(demo content)</em>.</sub>
</p>

## Why Poly

- **The best harness switch in the world.** Switch between Claude Code, Codex, Antigravity, or any ACP agent mid-conversation — manually or automatically at a usage limit — with an editable handoff brief showing exactly what the next agent receives.
- **The cleanest 1:1 native CLI runner in the world.** Runs your installed CLIs directly with your own settings, hooks, MCP servers, and sign-ins; adds zero prompts, tools, or hidden context outside a switch, with no Poly account required.
- **The best native Mac IDE built around agent chat.** Split panes, terminals, file tree and editor, Git diffs and pull requests, worktrees, SSH remotes, and opt-in background Computer Use in one native macOS app.

## Install

### Prebuilt Mac app

1. Download `Poly-<version>.zip` from the [latest release](https://github.com/IluvatarLabs/poly/releases/latest).
2. Unzip it and move **Poly** into your **Applications** folder so automatic updates can run.
3. Open **Poly**, add a project folder (`⌘O`), and start a chat (`⌘N`).

Poly uses the coding agents already installed and signed in on your Mac. There is no Poly account. If no agent is installed yet, Poly lists installers you can run in one click in a terminal tab.

### Build from source

Requires Xcode (built with Xcode 27.2) and Node.js 26.7 or later:

```sh
git clone https://github.com/IluvatarLabs/poly.git
cd poly
npm ci
xcodebuild -project macos/Poly.xcodeproj -scheme Poly -destination 'platform=macOS' -derivedDataPath macos/.build build
open macos/.build/Build/Products/Debug/Poly.app
```

A source build runs the engine from its checkout using the `node` on your login shell's `PATH`. The Mac app talks to its engine over pipes and opens no network ports by default; when **Settings › Remote Access** is turned on, the engine opens an authenticated loopback HTTP+SSE listener on `127.0.0.1` for paired devices. OpenCode and Kilo briefly run password-protected servers on `127.0.0.1` for settings and key management. Poly stores its data in `~/.poly` (set `POLY_DATA` to use another folder).

To run the browser backup instead of the Mac app (after `npm ci`):

```sh
npm start
```

Open the tokenized localhost URL printed at startup (`http://127.0.0.1:4680/?token=…`; set `POLY_PORT` to use another port).

To run the repository checks before opening a pull request:

```sh
npm ci --prefix ui
npm run typecheck && npm run typecheck:ui && npm run build:ui && npm run check:tokens
find public -name '*.js' -print0 | xargs -0 -n 1 node --check
xcrun swift-format lint --strict --recursive macos/Poly macos/PolyCUA
```

## See it in action

<p align="center">
  <img src="docs/images/poly-workspace-light.png" alt="Poly in light mode with a split pane showing the conversation beside the built-in TypeScript code editor and Files tree (demo content)" width="960" /><br />
  <sub>Poly in light mode with a split pane showing the conversation beside the built-in TypeScript code editor and Files tree <em>(demo content)</em>.</sub>
</p>

1. Start a refactor in **Claude Code** inside a project worktree.
2. Mid-task — either by choice (`⌃⇧M`) or when Claude Code hits a usage limit — pick **Codex** in the model menu.
3. Switching is quiet: press **Return** to continue right away, or open the **Brief** tab in the right panel (or click the context indicator in the status bar) to review or edit the exact context Codex will receive — recent messages, work done, Git state, and your own notes.
4. Codex picks up the work in the same thread and working tree without repeating what is already done.

Outside a switch, continuing with the same agent sends nothing extra — your CLI gets your message 1:1.

## What Poly can do

- **[Getting started](docs/getting-started.md):** install Poly, use your existing CLIs 1:1, open projects, and import prior CLI sessions from History.
- **[Switching agents & handoff briefs](docs/switching-agents.md):** manual and automatic limit handoffs, editable briefs and chat notes, side-by-side agent compare (`/compare`), side chats, forks, rewind, chat-to-chat messages, and Claude Code Remote Control.
- **[Workspace & IDE](docs/workspace.md):** split panes and tabs, integrated terminals, file tree, code editor, Markdown Preview/Live editing, folder tabs, in-app browser tabs, Git diffs, GitHub/GitLab pull requests and CI checks, Git worktrees, ports, scheduled tasks, dictation, and SSH remotes with zero port forwarding.
- **[Settings, providers & extensions](docs/settings-and-providers.md):** native starting permissions, unified **Providers** management and third-party model providers (Bedrock, Vertex, OpenRouter, DeepSeek, Kimi, MiniMax, Alibaba Model Studio, and custom gateways) with multi-key fallback, MCP servers, plugins, skills/hooks/commands, and 88 light and dark themes.
- **[Computer & browser use](docs/computer-use.md):** opt-in background macOS automation over a local Unix socket, a Live Viewer with **Pause** / **Take Over** / **Esc** kill switch, a default deny-list for credential managers and Poly itself, plus browser automation presets.
- **[Shortcuts & troubleshooting](docs/shortcuts-and-troubleshooting.md):** full keyboard shortcut reference, built-in slash commands, log locations, and common fixes.

## Requirements & limits

- **macOS 26 or later** on Apple silicon for the native Mac app.
- **At least one coding agent**, installed and signed in: [Claude Code](https://code.claude.com/docs), [Codex](https://github.com/openai/codex), Antigravity, or any of 30+ built-in [Agent Client Protocol](https://agentclientprotocol.com) agents — including OpenCode, Freehand, GitHub Copilot CLI, Kilo, Pi, Hermes Agent, Kiro CLI, Grok Build, DeepSeek Harness, Cline, goose, and Devin (see [Getting started](docs/getting-started.md) for the full list).
- **Git** for worktrees and Changes; `gh` or `glab` for GitHub pull requests and GitLab merge requests.
- **Xcode** and **Node.js 26.7+** if building from source or running `npm start`.
- **Platform limits:** the native desktop app is built for macOS on Apple silicon only; there is no native Windows or Linux app yet. The `npm start` browser backup runs locally on Node.js 26.7+ without Mac-only features such as browser tabs, native Computer Use, or automatic updates.

## Updates

Release builds of Poly check for updates automatically via Sparkle 2 (at launch and daily). Once an update is downloaded, click **Restart to Update** in the status bar, **Poly** menu, or menu bar to install immediately, or let it install automatically when you quit. Turn off **Settings › General › Update automatically** to be asked first, or check manually with **Poly › Check for Updates…**.

## Cost

Poly is free. Some providers pay Poly when a person signs up through its link, and the app says so wherever a link is Poly's; a person's own key for the same provider works as any other.

## Licence

Poly is open source under the [Apache License 2.0](LICENSE). Third-party code and colour themes keep their own licences, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
