# Settings, providers & extensions

Open Settings anytime with `⌘,` (**Poly › Settings…**). Use the search field at the top left to filter across all pages, or click the host filter button beside it to inspect and edit settings on a connected SSH host.

## Settings map

| Group | Page | What you configure there |
|---|---|---|
| **AI Capabilities** | **Agents** | Default agent/model/effort, native starting permissions, limit takeover order, third-party providers & API keys, visible models, sub-agent defaults, chat-to-chat messaging, custom ACP agents |
| **Set Up** | **General** | Send shortcut, follow-up behavior, side chat placement, plain text composer, file openers & auto save, storage inspection, dictation, scheduled tasks, Computer & Browser Use, optional local session-trace viewer (SITREP), Mac app preferences & updates |
| **Set Up** | **Extensions** | **MCP servers**, **Plugins**, **Customize** (skills, commands, sub-agents, hooks, instructions), and **Prompts** |
| **Interface** | **Appearance & Keys** | 88 light/dark themes, contrast & custom colors, chat width, Sidebar (Pinned style/layout/order, tags, worktree line), status bar items, fonts, notifications, and keyboard shortcuts |
| **Workflows** | **Git & Worktrees** | `/review` delivery, PR draft/merge defaults, diff settings, branch prefix, worktree root, auto-cleanup, and managed worktrees |
| **Workflows** | **Terminal** | Default shell, terminal placement, font, cursor, scrollback, Option as Meta, Copy on select, and OSC 52 clipboard |
| **Remote Hosts** | **SSH hosts** | Add, import, connect, disconnect, color-tag, and troubleshoot remote SSH machines |

## Configuring agents & native permissions

Every agent setting in Poly maps to the CLI's own native configuration:

- **New chats start with:** choose the default **Agent, model and effort**, plus each installed first-class CLI's native starting permission mode (**Claude permissions**, **Codex permissions**, **Antigravity permissions**). Changing a starting permission writes directly to that CLI's own config file (`~/.claude/settings.json`, `~/.codex/config.toml`, or `~/.gemini/antigravity-cli/settings.json`).
- **Allow choosing Full access:** off by default. Turning it on (after a confirmation prompt) reveals **Full access** in the composer's permissions menu without turning Full access on for any chat.
- **Per-agent controls:**
  - **Program (`Change…`):** override the binary path if a CLI is installed outside your login shell's `PATH`, or revert with **Use the one found**.
  - **Show in the model menu / `Edit models…`:** hide whole agents or untick individual models you do not use.
  - **Default model & effort:** fallback model and effort used when that agent takes over a conversation.
  - **Sub-agent default:** set native default model and effort for Claude Code and Codex sub-agents.
  - **Configuration (`Edit config`):** open the CLI's own config file in Poly (or reveal it in Finder).
- **Delete agent history when a chat is deleted:** off by default. When enabled, deleting a chat in Poly also removes its Claude Code, Codex, and Antigravity CLI sessions through each CLI's own mechanism.

## Third-party providers & multiple API keys

Poly lets you configure third-party model providers directly in each CLI's native settings — no Poly proxy and no Poly account.

### Claude Code providers

Open **Settings › Agents › Claude › Provider › Change…** to configure:

- **Claude account** (your normal `claude` sign-in)
- **Amazon Bedrock** (AWS region and profile)
- **Google Vertex AI** (Google Cloud project ID and region)
- **Built-in named providers:** Alibaba Model Studio, DeepSeek, Kimi, MiniMax, OpenCode Go, OpenRouter, Synthetic, Vercel AI Gateway, and Z.ai
- **LLM gateway:** any custom Anthropic-compatible Base URL, API key, and auth scheme (`Bearer` or `x-api-key`)

Settings are saved directly to `~/.claude/settings.json`. Before replacing or removing any existing custom values in your file, Poly lists every affected key and asks for confirmation. When you configure a named provider for Claude Code and Codex is also installed with support for that provider, Poly offers to add it to Codex in one step.

### Codex providers

Open **Settings › Agents › Codex › Provider** to keep **OpenAI**, switch among configured providers, or click **Add…** to add:

- **Built-in named providers:** Alibaba Model Studio, Cloudflare AI Gateway, DeepSeek, Kimi, MiniMax, OpenCode Go, OpenRouter, Vercel AI Gateway, and Z.ai
- **Custom providers:** define a `Provider id`, `Name`, `Base URL`, and `API key environment variable` written through Codex's native configuration API (`~/.codex/config.toml`).

### ACP agents with their own providers

For agents that manage providers internally (such as OpenCode, DeepSeek Harness `dsh`, Kilo, Pi, Hermes Agent, and Autohand Code), click **Provider › Set up…** under the agent's section. Poly shows the agent's own login/setup command (such as `dsh web` for DeepSeek Harness) and runs it in a terminal tab so the agent stores your key itself.

### Multiple API keys with automatic fallback

When you add more than one API key for the same provider in a provider dialog, Poly stores the ordered key list locally in `~/.poly/provider-keys.json` (mode `0600`) and writes the active key into the CLI's native configuration.

- Reorder, rename, switch, or remove keys directly in the provider dialog.
- If a turn fails because the active key hit a rate limit, empty balance (`429` / `402`), or key refusal (`401` / `403`), Poly swaps to the next key in your priority order and continues the turn automatically.
- Keys are never sent to the UI, logs, events, or chat transcripts.

*Cost note:* Poly is free. Some providers pay Poly when a person signs up through its link, and the app says so wherever a link is Poly's; a person's own key for the same provider works as any other.

## Extensions: MCP servers, Plugins, Customize, and Prompts

Open **Settings › Extensions** to manage each CLI's native extensions across **Claude**, **Codex**, and **Antigravity**:

- **MCP servers:** inspect configured `STDIO` and `HTTP` servers (filtered by project or user scope), add or edit servers, toggle them where supported, and remove them via each CLI's native config.
- **Plugins:** browse marketplaces, add/update/remove marketplaces, and install, enable/disable, share, or uninstall plugins per CLI.
- **Customize:** view, search, create, and edit **Skills**, **Commands**, **Sub-agents**, **Hooks**, and **Instructions** across user, project, local, and plugin levels (also reachable via `⌘K` → `Customize`).
- **Prompts:** toggle or customize the text of Poly's built-in action prompts — **Continue**, **Fix worktree setup**, **Review a pull request**, **Fix failing checks**, and opt-in **Scheduled task updates**. Custom prompts are stored natively as user-invoked skills (`/poly-<id>` in Claude Code and `$poly-<id>` in Codex).

## Appearance, notifications, and Mac app preferences

- **Themes & colors (`Settings › Appearance & Keys`):** pick **System**, **Light**, or **Dark** mode across **88 built-in themes** (32 light, 56 dark), toggle **Increase contrast** or **Translucent sidebar**, open **Colors › Customize…** to override accent, background, text, and contrast per mode, adjust **Reduce motion**, and customize **UI font**, **Content font**, **Code font**, and font sizes in half-pixel steps: **UI font size**, **Chat font size** (the conversation's text alone; the UI font size's until set) and **Code font size**.
- **Notifications (`Settings › Appearance & Keys › Notifications`):** check macOS notification permission, choose when turn-finished alerts fire (**When a turn ends**: *Never*, *When Poly is not in front*, *Always*), toggle **Permission notifications** and **Question notifications**, and pick or test a built-in or custom notification sound (Mac app).
- **Mac app & General preferences (`Settings › General`):**
  - **Confirm before closing a window:** *Always*, *Close shortcut only*, or *Never*.
  - **Show in menu bar:** monochrome Poly menu-bar icon (on by default) with live Needs You / Running / Computer Use indicators and a dynamic menu to jump straight to waiting, running, or recent chats, start a new chat, open Search/Usage/Settings, check for updates, or quit.
  - **Hide Dock icon when window is closed:** keeps Poly in the menu bar when you close the main window without cluttering the Dock or `⌘Tab` (requires **Show in menu bar**).
  - **Launch at login:** automatically start Poly when you sign in to macOS (native macOS Login Items).
  - **Dock icon:** *Poly*, *Light*, or *Dark*.
  - **Search from anywhere with ⌥K:** opt-in global macOS hotkey to open Poly's Command Menu from any app.
  - **Keep the Mac awake while an agent works:** uses macOS `caffeinate` while turns are running.
  - **Update automatically:** Sparkle 2 background downloads installed on Quit (release builds).
  - **Storage (`Inspect…`):** inspect disk usage across chats, archives, worktrees, and caches.
  - **SITREP (optional local session-trace viewer):** configure the URL of a local SITREP session-trace viewer server if you run one, enabling one-click links to open chat traces in your browser.

---

See also: [Computer & browser use](computer-use.md) · [Shortcuts & troubleshooting](shortcuts-and-troubleshooting.md)
