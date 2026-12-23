# Computer & browser use

Computer & Browser Use in Poly is **strictly opt-in**. Nothing runs in the background, no helper launches, and no computer-use tool is exposed to any agent until you enable it in **Settings › General › Computer & Browser Use**.

Native macOS desktop Computer Use requires the Mac app (`Poly.app`); it is not available in the browser backup (`npm start`) or on remote SSH hosts. On Linux, Windows, and connected remote SSH machines, **Settings › General › Computer & Browser Use** offers cross-OS presets including **NOCA CLI** and **NOCA Controllers MCP**.

## How Poly Native macOS CUA works

**Poly Native macOS CUA** works with Claude Code, Codex, and Antigravity:

1. When you turn **Poly Native macOS CUA** on, Poly configures it in each chosen agent's native MCP settings and launches its bundled helper app (**PolyCUA**) as a standalone background accessory with no Dock icon and no window.
2. The helper communicates exclusively over a private local Unix domain socket (`~/Library/Caches/Poly/cua.sock`, mode `0600`) authenticated with a per-launch token — **zero network ports are opened**.
3. Enabled agents can inspect running desktop apps (including attached sheets and macOS file open/save dialogs), take compact screen and accessibility snapshots (with window targeting, query filtering, and subtree drill-down), click, double-click, right-click, press buttons directly, fill fields, drag, type, send keyboard shortcuts, scroll, wait for UI changes, and launch apps in the background — without stealing your cursor or active window focus. For macOS file dialogs or stubborn windows that ignore background events, Poly briefly brings the target window forward, delivers the click or keystroke safely, and immediately restores your cursor and active app.
4. Dangerous system shortcuts — Quit, Log Out, Lock Screen, Force Quit, and Empty Trash — are blocked automatically.
5. The helper quits automatically as soon as you turn **Poly Native macOS CUA** off for every agent, or whenever you quit Poly.

## Grant macOS permissions

macOS lists the two permissions under different entries: **Accessibility** belongs to the helper app (**PolyCUA**), while **Screen Recording** belongs to the host app (**Poly**):

1. In **Settings › General › Computer & Browser Use**, turn on **Poly Native macOS CUA** for your chosen agent(s).
2. Under **Permissions & live viewer**, click **Open Settings** on each card to open the matching macOS **System Settings › Privacy & Security** pane:
   - In **Accessibility**, turn on **PolyCUA**.
   - In **Screen Recording**, turn on **Poly** (takes effect within seconds without restarting Poly).
3. Verify both permissions show **Granted** (or click the refresh button to re-check).

## Live CUA Viewer & human controls

When an agent starts a Computer Use session, the **Live CUA Viewer** tab opens automatically beside the active chat — never covering another chat and never stealing focus (and if you close it, it stays closed for the rest of that session). You can also open it anytime from the status bar's CUA indicator, the viewer button on a computer-use step, **Settings › General › Computer & Browser Use › Open Live Viewer**, or `⌘K` → `Open Live CUA Viewer`.

While a session is active, the viewer displays the live state (**Active**, **Paused**, **Human takeover**, **Stopped**, or **Idle**), target app, last action, and latest scaled preview frame (updating only while active and visible so idle CPU stays at zero):

- **Pause / Resume:** temporarily pause agent desktop actions and resume when ready.
- **Take Over / Resume Agent:** pause automation so you can handle a sign-in, MFA prompt, or CAPTCHA yourself, then click **Resume Agent** to hand control back.
- **Stop (`Esc`)** immediately halts desktop actions. The status bar shows **CUA · Stopped**. **Continue when it resets** leaves desktop actions stopped. Click **Resume Agent** or send a new message to allow actions again. Use **Pause** or **Take Over** to keep actions blocked across messages.

## Built-in safety deny-list

Poly's computer-use helper enforces a built-in deny-list and refuses to inspect or send input to:

- **Poly and PolyCUA themselves** — an agent can never read Poly's window, approve its own prompts, or override your kill switch.
- **Credential managers & system security apps** — Keychain Access, Apple Passwords, 1Password, Bitwarden, KeePassXC, Dashlane, LastPass, NordPass, Proton Pass, System Settings / System Preferences, and macOS authentication or authorization prompts.
- **Terminal password prompts** — Apple Terminal and iTerm2 whenever macOS Secure Input is active or a `password:`, `passphrase`, `sudo`, Keychain, Touch ID, PIN, or authentication prompt is visible.

## Browser automation & companion presets

In addition to **Poly Native macOS CUA**, **Settings › General › Computer & Browser Use** checks local prerequisites and provides opt-in controls for browser and desktop tools:

- **Claude in Chrome:** toggles Claude Code's native Chrome integration setting (matching `/chrome`).
- **Codex Browser Use / Codex Computer Use:** toggles Codex's native policy switches when supported by your installed Codex CLI.
- **Lightpanda MCP:** fast, lightweight headless browser over stdio MCP (`lightpanda mcp`, installable via `brew install lightpanda-io/browser/lightpanda` from a terminal tab) with no Chrome overhead.
- **Chrome DevTools (Live Chrome):** per-agent MCP preset connecting to your live authenticated Google Chrome (144+) via `--autoConnect`.
- **Playwright MCP (Headless):** per-agent MCP preset launching an isolated headless Chrome with its own clean profile per chat (no sign-ins kept).
- **agent-browser** (`npm install -g agent-browser`) and **Playwright CLI** (`npm install -g @playwright/cli`): CLI browser automation tools that Poly detects and can install in a terminal tab.
- **NOCA (VM & Multi-OS CUA):** detects the `noca` CLI, offers a one-click terminal installer on macOS and Linux, and toggles NOCA's native agent skill (`noca agent-skill install|uninstall`) for Claude Code and Codex.
- **NOCA Controllers MCP:** per-agent stdio MCP bridge (`noca-controllers`) connecting Claude Code, Codex, and Antigravity directly to standalone NOCA HTTPS controllers (Computer `:8000`, Browser `:8001`, Terminal `:8002`) on Linux, Windows, macOS, or remote SSH hosts without Docker. Configure `NOCA_SERVICE_AUTH_TOKEN_FILE` (and optional `NOCA_SERVICE_TLS_CA_FILE`, `NOCA_SERVICE_HOST`, or per-service `NOCA_*_URL` variables) in the agent's environment.
- **Peekaboo MCP:** per-agent MCP preset for Peekaboo desktop capture and background input (macOS only).

---

See also: [Settings, providers & extensions](settings-and-providers.md) · [Shortcuts & troubleshooting](shortcuts-and-troubleshooting.md)
