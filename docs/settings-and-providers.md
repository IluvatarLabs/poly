# Settings, providers & extensions

Open Settings anytime with `⌘,` (**Poly › Settings…**). Use the search field at the top left to filter across all pages, or click the host filter button beside it to inspect and edit settings on a connected SSH host.

## Settings map

| Group | Page | What you configure there |
|---|---|---|
| **AI Capabilities** | **Agents** | Default agent/model/effort, native starting permissions, limit takeover order, per-agent providers & models, sub-agent defaults, chat-to-chat messaging, custom ACP agents |
| **AI Capabilities** | **Providers** | Unified overview of connected providers across Claude Code, Codex, OpenCode, Kilo, and Pi, with saved key management and one-click setup |
| **Set Up** | **General** | Send shortcut, follow-up behavior, side chat placement, **Split opens**, plain text composer, file openers & auto save, storage inspection, scheduled tasks, Computer & Browser Use, optional local session-trace viewer (SITREP), Mac app preferences & updates |
| **Set Up** | **Voice** | Microphone, Auto/Hold/Toggle shortcut, local Metal GPU speech models (`transcribe-cpp` GGUF + Silero VAD), Apple Speech fallback, BYOK cloud STT & custom commands, filler stripping, personal dictionary, active project context, opt-in AI cleanup (Claude/Codex/Cloud/custom), and inline **Test dictation** |
| **Set Up** | **Extensions** | **MCP servers**, **Plugins**, **Customize** (skills, commands, sub-agents, hooks, instructions), and **Prompts** |
| **Interface** | **Appearance** | 88 light/dark themes, contrast & custom colors, **Mark agents by** (*Logo*, *Color*, *Tag* or *None*), chat style & width, Sidebar (Pinned style/grouping/order, tags, worktree line), status bar items, fonts, CSS snippets, and notifications |
| **Interface** | **Keyboard Shortcuts** | Categorized shortcut list, search by name or keys, live Shortcut Recorder with **Press** and **Long press** (hold) triggers, conflict reassignment, and per-command or global reset |
| **Workflows** | **Git & Worktrees** | `/review` delivery, PR draft/merge defaults, diff settings, branch prefix, worktree root, auto-cleanup, and managed worktrees |
| **Workflows** | **Terminal** | Default shell, terminal placement, font, cursor, scrollback, Option as Meta, Copy on select, and OSC 52 clipboard |
| **Remote Hosts** | **SSH hosts** | Add, import, connect, disconnect, color-tag, and troubleshoot remote SSH machines |
| **Remote Hosts** | **Remote Access** | Pair a phone or browser, manage devices and enable phone notifications |

## Use Poly from a phone

A paired browser can use your chats, project files and chat terminals, staying confined to each project's folder (Mac-only settings, credentials, Computer Use and standalone host terminals are not exposed to paired sessions). Only pair devices you trust. Keep Poly running on the Mac.

1. Open **Settings › Remote Access** on your Mac and turn on **Enable Remote Access**.
2. Choose **Tailscale** for HTTPS with both devices on your tailnet, or configure your own HTTPS tunnel pointing to `127.0.0.1`.
3. Click **Show QR code** and scan it, or open the pairing address and enter the fallback code. Each code works once and expires after ten minutes.
4. Confirm that the 6-digit verification code shown on the new device matches the code shown in **Settings › Remote Access** on your Mac, then click **Approve** on your Mac to complete pairing.
5. For optional lock-screen alerts (requires HTTPS on every device), turn on **Phone push notifications** in **Settings › Remote Access** on your Mac, then open **Settings › Remote Access** on the paired device and turn on **Phone notifications**. On iPhone, also add Poly to the Home Screen and open it from there.

Use **Revoke** under **Paired devices** to disconnect a device. Turning off Remote Access stops the listener for everyone.

## Configuring agents, permissions & plan approvals

Poly uses the same agent defaults, model visibility, custom agents and takeover order on your Mac and SSH machines. Changes apply to disconnected machines when they reconnect. Existing chats keep their selections.

**Credentials belong to each machine.** In **Agents** or **Providers**, choose the machine where the CLI runs before signing in or changing a key. If a model needs a provider on that machine, use **Set up…** there. Changing the default model leaves your keys in place. Native permissions, sub-agent defaults and CLI configuration files stay on the selected machine.

- **New chats start with:** choose the default **Agent, model and effort**, plus each installed first-class CLI's native starting permission mode (**Claude permissions**, **Codex permissions**, **Antigravity permissions**). Changing a starting permission writes directly to that CLI's own config file (`~/.claude/settings.json`, `~/.codex/config.toml`, or `~/.gemini/antigravity-cli/settings.json`).
- **Native permissions & Full access:** each CLI shows its own native permission modes and `⇧Tab` cycle in the composer. **Full access** (Claude's **Bypass permissions**, Codex's **Full Access**, Antigravity's **Full access**, and supported ACP agents including OpenCode and Kilo when not in Plan or Ask mode) is listed directly in the composer permissions menu and asks for a one-time confirmation the first time you turn it on, after which `⇧Tab` can also cycle into it.
- **Plan approvals:** plan approval cards present each CLI's own choices with number-key shortcuts — including Codex's **Yes, clear context and implement** option to start implementing a plan in a fresh thread.
- **Per-agent controls:**
  - **Program (`Change…`):** override the binary path if a CLI is installed outside your login shell's `PATH`, or revert with **Use the one found**.
  - **Show in the model menu / `Manage models…`:** hide whole agents or untick individual models you do not use. For OpenCode 2.x the same action also changes OpenCode’s own configuration on the selected machine.
  - **Default model & effort:** model and effort used for new chats, switches, and takeovers; an effort can be set while the model stays the CLI's default. A new chat takes the model and effort **New chats start with** names, else these.
  - **Sub-agent model & effort:** set native default model and effort for Claude Code and Codex sub-agents.
  - **Configuration (`Edit config`):** open the CLI's own config file in Poly (or reveal it in Finder).
- **Delete agent history with chats:** off by default. When enabled, deleting a chat in Poly also removes its Claude Code, Codex, and Antigravity CLI sessions through each CLI's own mechanism.

## Third-party providers & multiple API keys

Poly lets you configure third-party model providers directly in each CLI's native settings — no Poly proxy and no Poly account.

### Unified Providers overview (`Settings › Providers`)

Open **Settings › Providers** for a provider-first view across **Claude Code**, **Codex**, **OpenCode**, **Kilo**, and **Pi**:

- See every provider you have keys for or are signed in to, along with which agents use each provider and any free no-key providers.
- Click **Set up…** beside any compatible agent to connect that provider in one step, **Change key…** to add, switch, or reorder saved API keys, or **Add a provider…** to search and add a new provider across every agent that supports it.

### Claude Code providers

Open **Settings › Agents › Claude › Provider › Change…** to configure:

- **Claude account** (your normal `claude` sign-in)
- **Amazon Bedrock** (AWS region and profile)
- **Google Vertex AI** (Google Cloud project ID and region)
- **Built-in named providers:** Alibaba Model Studio, DeepSeek, Kimi, MiniMax M Plan, OpenCode Go, OpenRouter, Synthetic, Vercel AI Gateway, and Z.AI Coding Plan
- **LLM gateway:** any custom Anthropic-compatible Base URL, API key, and auth scheme (`Bearer` or `x-api-key`)

Settings are saved directly to `~/.claude/settings.json`. Before replacing or removing any existing custom values in your file, Poly lists every affected key and asks for confirmation. When you configure a named provider for Claude Code and Codex is also installed with support for that provider, Poly offers to add it to Codex in one step.

### Codex providers

Open **Settings › Agents › Codex › Provider** to keep **OpenAI**, switch among configured providers, or click **Add…** to add:

- **Built-in named providers:** Alibaba Model Studio, Cloudflare AI Gateway, DeepSeek, Kimi, MiniMax M Plan, OpenCode Go, OpenRouter, Vercel AI Gateway, and Z.AI Coding Plan
- **Custom providers:** define a `Provider id`, `Name`, `Base URL`, and `API key environment variable` written through Codex's native configuration API (`~/.codex/config.toml`).
- When **OpenRouter** is configured for Codex, Poly lists OpenRouter's Codex model catalog natively in Codex's model menu.

### ACP agents with their own providers

- **OpenCode, Kilo, and Pi:** paste API keys directly in Poly, manage multiple keys with automatic fallback, and add or remove providers from **Settings › Agents**, **Settings › Providers**, or the composer's model menu — saved through each agent's own login mechanism.
- **Other multi-provider ACP agents** (such as DeepSeek Harness, Hermes Agent, Autohand Code, MiMo Code, goose, Cline, and OMP): click **Set up…** under the agent's section in **Settings › Agents** to run the agent's own login command in a terminal tab so the agent stores your credentials itself.

### Multiple API keys with automatic fallback

When you add more than one API key for the same provider in a provider dialog, Poly stores the ordered key list locally in `~/.poly/provider-keys.json` (mode `0600`) and writes the active key into the CLI's native configuration.

- Reorder, rename, switch, or remove keys directly in the provider dialog.
- If a turn fails because the active key hit a rate limit, empty balance (`429` / `402`), or key refusal (`401` / `403`), Poly swaps to the next key in your priority order and continues the turn automatically.
- Keys are never sent to the UI, logs, events, or chat transcripts.

*Cost note:* Poly is free. Some providers pay Poly when a person signs up through its link, and the app says so wherever a link is Poly's; a person's own key for the same provider works as any other.

## Extensions: MCP servers, Plugins, Customize, and Prompts

Open **Settings › Extensions** to manage each CLI's native extensions across **Claude**, **Codex**, and **Antigravity** (plus **OpenCode**, **Kilo**, and **Pi** in **MCP servers** and **Plugins** when installed):

- **MCP servers:** inspect configured `STDIO` and `HTTP` servers (filtered by project or user scope), add or edit servers, toggle them where supported, and remove them via each CLI's native config.
- **Plugins:** browse marketplaces, add/update/remove marketplaces, and install, enable/disable, share, or uninstall plugins per CLI.
- **Customize** (also available from `⌘K`) lets you search skills, commands, sub-agents, hooks and instructions, create new ones, switch items on and off, and click any name to open its file in the editor.
  - When a Codex plugin changes, open **Review hooks** in the chat. Check the plugin and command, then choose **Allow selected**. For local projects you can also open **Customize → Hooks**, select the project and click **Trust**. Each approval applies to the version you reviewed.
- **Prompts:** toggle or customize the text of Poly's built-in action prompts — **Continue**, **Fix worktree setup**, **Review a pull request**, **Fix failing checks**, and opt-in **Scheduled task updates**. Custom prompts are stored natively as user-invoked skills (`/poly-<id>` in Claude Code and `$poly-<id>` in Codex).

## Appearance, notifications, and Mac app preferences

- **Themes, sidebar & colors (`Settings › Appearance`):** pick **System**, **Light**, or **Dark** mode across **88 built-in themes** (32 light, 56 dark), toggle **Increase contrast** or **Translucent sidebar**, open **Colors › Customize…** to override accent, background, text, and contrast per mode, choose **Mark agents by** (*Logo*, *Color*, *Tag* or *None*), configure **Sidebar tags** (*Off*, *Compact*, or *Full*) and **Show tag bar**, adjust **Reduce motion**, and customize **UI font**, **Content font**, **Code font**, and font sizes in half-pixel steps: **UI font size**, **Chat font size** (the conversation's text alone; the UI font size's until set) and **Code font size**.
- **Notifications (`Settings › Appearance › Notifications`):** check macOS notification permission, choose when turn-finished alerts fire (**When a turn ends**: *Never*, *When Poly is not in front*, *Always*), toggle **Permission notifications** and **Question notifications**, and pick or test a built-in or custom notification sound (Mac app).
- **Mac app & General preferences (`Settings › General`):**
  - **Split opens:** choose what a pane's **Split** button opens by default (*New terminal* unless changed, or *New chat*, *New side chat*, *New browser tab*, *New file*, *Open file…*, or *Show the menu*).
  - **Open files in & File viewers by type:** set a default external editor or per-extension viewer defaults (for example, opening `.html` files in a **Browser tab (in Poly)** or **Default browser**, or `.md` in **Preview**, **Live preview**, **Side by side**, or **Source**). Right-click any file to open it in another view once without changing your defaults.
  - **Confirm before closing a window:** *Always*, *Close shortcut only*, or *Never*.
  - **Show in menu bar:** monochrome Poly menu-bar icon (on by default) with live Needs You / Running / Computer Use indicators and a dynamic menu to jump straight to waiting, running, or recent chats, start a new chat, open Search/Usage/Settings, check for updates, or quit.
  - **Hide Dock icon when window is closed:** keeps Poly in the menu bar when you close the main window without cluttering the Dock or `⌘Tab` (requires **Show in menu bar**).
  - **Launch at login:** automatically start Poly when you sign in to macOS (native macOS Login Items).
  - **Dock icon:** *Poly*, *Light*, or *Dark*.
  - **Search from anywhere with ⌥K:** opt-in global macOS hotkey to open Poly's Command Menu from any app.
  - **Keep Mac awake while agents work:** uses macOS `caffeinate` while turns are running.
  - **Update automatically:** Sparkle 2 background downloads; once ready, click **Restart to Update** in the status bar, **Poly** menu, or menu bar to install immediately, or let it install when you quit (release builds).
  - **Storage (`Inspect…`):** inspect disk usage across chats, archives, worktrees, and caches.
  - **SITREP (optional local session-trace viewer):** configure the URL of a local SITREP session-trace viewer server if you run one, enabling one-click links to open chat traces in your browser.

---

See also: [Computer & browser use](computer-use.md) · [Shortcuts & troubleshooting](shortcuts-and-troubleshooting.md)
