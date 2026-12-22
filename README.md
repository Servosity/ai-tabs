# ai-tabs

An Electron-based tab manager for AI coding-agent terminals — [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://github.com/openai/codex), and [Gemini CLI](https://github.com/google-gemini/gemini-cli). Each project gets its own tab with a full xterm.js terminal that auto-launches your agent of choice — so you can run multiple agent sessions side by side.

## Features

- **Project launcher** — Landing page shows all project folders as a card grid. Click to open a terminal running your default agent in a new tab.
- **Multi-agent** — Pick Claude Code, Codex CLI, or Gemini CLI per project, or launch a plain terminal. Switch a project's default agent from the launcher.
- **Favorites bar** — Star projects to pin them to a quick-launch bar at the top. Favorited projects auto-open in background tabs on launch.
- **Categories** — Organize projects into named groups. Create, assign, and delete categories from an inline picker.
- **Full terminal** — xterm.js with WebGL rendering, Unicode 11, clickable links, auto-copy on select, right-click paste.
- **Tab drag & drop** — Reorder tabs by dragging within the tab bar. Drag a tab off the bar to spawn a new window (Chrome-style), and drop it onto another window to merge it back.
- **Multi-window** — Each window has its own tab bar and tabs. Drag tabs between windows freely.
- **Idle detection** — Tab flashes amber and the taskbar icon blinks when an agent finishes a task in a background tab.
- **Status line** — Per-tab bar (DNA from [claude-code-statusline](https://github.com/servosity/claude-code-statusline)) showing model, project folder, git branch, a window-scaled context-usage gradient bar, session token in/out counts, and active time. Full stats for Claude Code and Codex CLI (parsed from their session transcripts); other agents get folder/branch/elapsed. Toggle it in Settings → Behavior. Custom agents in `data/agents.json` can set `"statusline": "claude"` or `"codex"` to reuse a parser (e.g. for a wrapper around one of those CLIs).

  **Session cost and exact context window (Claude Code):** cost is computed by Claude Code itself and only exposed through its `statusLine` hook. ai-tabs wires this automatically: Claude launches get `--settings <generated file>` pointing CC's statusLine at the bundled forwarder (`scripts/statusline-forward.js`), which POSTs the hook's JSON to the local server. This is per-tab only — your global `~/.claude/settings.json` is never touched, and claude outside ai-tabs keeps whatever statusline you configured. Besides cost, the hook feeds the bar the exact context-window size, the model display name, and the exact transcript path (making stats accurate when two tabs run Claude in the same folder). Disable via the "Cost hook" toggle in Settings → Behavior. Note that inside ai-tabs tabs the injected hook replaces Claude Code's own in-terminal statusline — the tab bar is the status display.

  To get cost for Claude sessions running *outside* ai-tabs tabs too (matched to a tab by folder), you can instead set the forwarder globally in `~/.claude/settings.json`:

  ```json
  {
    "statusLine": {
      "type": "command",
      "command": "node \"C:\\path\\to\\ai-tabs\\scripts\\statusline-forward.js\""
    }
  }
  ```
- **Keyboard shortcuts** — `Ctrl+T` new tab, `Ctrl+W` close tab, `Ctrl+Tab` / `Ctrl+Shift+Tab` cycle tabs, `Ctrl+V` paste, `Shift+Enter` newline. Every other binding (agent launch, permission modes, custom commands) is editable in the hotkeys panel on the landing page.

## Requirements

| | Windows | macOS | Linux |
|---|---|---|---|
| **OS** | Windows 10+ | macOS 12+ | Any modern distro |
| **Node.js** | 22.12+ ([nodejs.org](https://nodejs.org)) | 22.12+ ([nodejs.org](https://nodejs.org)) | 22.12+ ([nodejs.org](https://nodejs.org)) |
| **C++ build tools** (node-pty is compiled on install) | Visual Studio Build Tools with the "Desktop development with C++" workload | `xcode-select --install` | `build-essential` and `python3` (or your distro's equivalent) |
| **Git** | [Git for Windows](https://git-scm.com/download/win) | Xcode CLI tools or `brew install git` | `apt install git` / `dnf install git` |
| **An agent CLI** | `npm i -g @anthropic-ai/claude-code` (or Codex CLI / Gemini CLI) | same | same |

## Installation

### Windows

**GUI installer** — download the latest `ai-tabs-setup-<version>.exe` from [Releases](https://github.com/Servosity/ai-tabs/releases/latest) and run it. Checks prerequisites, installs dependencies, creates shortcuts.

**One-liner** (PowerShell):
```powershell
irm https://github.com/Servosity/ai-tabs/releases/latest/download/install.ps1 | iex
```

### macOS

**GUI installer** — download the latest `ai-tabs-<version>-macos.pkg` from [Releases](https://github.com/Servosity/ai-tabs/releases/latest) and open it. Installs to `~/.local/share/ai-tabs`, creates an app in ~/Applications, and a CLI command.

**One-liner** (Terminal):
```bash
curl -fsSL https://github.com/Servosity/ai-tabs/releases/latest/download/install.sh | bash
```

### Linux

**One-liner** (Terminal):
```bash
curl -fsSL https://github.com/Servosity/ai-tabs/releases/latest/download/install.sh | bash
```

Installs to `~/.local/share/ai-tabs`, creates a `.desktop` entry for application menus, and an `ai-tabs` symlink in `~/.local/bin/`.

### Manual (all platforms)

```bash
git clone https://github.com/servosity/ai-tabs.git
cd ai-tabs
npm install
```

## Configuration

Set these environment variables before starting, or accept the defaults:

| Variable | Default | Description |
|---|---|---|
| `PROJECTS_ROOTS` | *(unset)* | Semicolon-separated list of folders whose subfolders are launchable projects, e.g. `C:\Users\me\Work;C:\Users\me\Personal`. Each folder becomes a labelled group on the landing page (label = folder name). Only a seed: once `projectRoots` is set in `data/settings.json` (Settings → Project folders), that list wins. |
| `PROJECTS_ROOT` | `~/Documents/Projects` | Legacy single folder containing your project directories; equivalent to a one-entry `PROJECTS_ROOTS`. |
| `AI_TABS_SHELL` | *(auto-detected)* | Override the shell binary used for terminals. Auto-detection finds Git Bash on Windows, or uses `$SHELL` on macOS/Linux. (`CC_TABS_SHELL` still works as a legacy alias.) |
| `AI_TABS_DEBUG` | *(off)* | Set to `1` to enable verbose debug logging to `data/debug.log` — useful when reporting a bug. (`CC_TABS_DEBUG` still works as a legacy alias; `"debug": true` in `data/settings.json` does the same without an env var.) |

## Usage

### Start ai-tabs

```bash
npm start          # the Electron app (branded ai-tabs.exe on Windows)
./ai-tabs.sh       # macOS / Linux alternative: server + browser UI, no Electron
```

`npm start` launches the Electron app window on every OS. On Windows it runs
the renamed `ai-tabs.exe` so the taskbar shows ai-tabs; elsewhere it runs the
stock Electron binary. The app starts its local server automatically (port 25283) as a
detached process, so the server survives app restarts. Click any project card to open a terminal running its default agent
in a new tab.

Open **Settings → Default session permissions** to choose the starting
permission profile for new Claude Code, Codex CLI, and Gemini CLI tabs. Changes
apply only to tabs opened afterward. Defaults remain Claude Manual, Codex Ask
for approval (`workspace-write` with on-request approvals), and Gemini Default.
The configured modifier-click launch gesture takes precedence: it starts the
selected agent in its explicit bypass mode instead of using this setting.

Dangerous permission profiles display a warning. Switching permissions during a
session remains the responsibility of each agent CLI.

> You can also open **http://localhost:25283** in a browser to reach the same
> UI — this is the path phones and tablets on your LAN use.

### Quick launch

- **Windows:** Double-click the desktop shortcut, or run `ai-tabs.cmd`
- **macOS:** Open ai-tabs from Launchpad/Spotlight, or run `ai-tabs` in Terminal
- **Linux:** Launch from application menu, or run `ai-tabs` in a terminal

### Remote access (phones / tablets)

To reach ai-tabs from another device, open **Settings** in the app and set a
password under **Remote access**. Until a password is set, remote browsers are
blocked. You can optionally set a **Remote hostname** (e.g. a Tailscale or DDNS
name) that the landing page will show as a bookmarkable URL.

⚠️ Remote access is not yet hardened — see [Security](#security). Keep it behind
Tailscale or a VPN; don't expose it to the public internet.

### Native desktop remote mode

The desktop app itself can connect to an ai-tabs server running on another
machine — no browser, no local server. Sessions run on the server and keep
running when the client app closes.

**Connect:** launching ai-tabs opens a **server picker** listing the local
server plus every remote server you've added. Choose **Add server**, enter the
server's address (e.g. `192.168.1.20:25283`) and its remote-access password,
and the app validates the connection, saves it, and opens a window bound to
that server. Inside a running window, **Settings → Remote access** shows which
server you're connected to with a **Switch server…** button that reopens the
picker. Saved servers live in `servers.json` in the client's Electron user-data
directory (`%APPDATA%\ai-tabs` on Windows, `~/Library/Application Support/ai-tabs`
on macOS, `~/.config/ai-tabs` on Linux), so they survive reinstalls.

The address field also takes a machine name (e.g. `my-desktop`); it is resolved
to an IP to connect, because of the Host-header rule below, and the name is
kept on the entry so the server can be found again when that IP changes.

**When a server's IP changes:** each row in the picker has **✎** to edit it
(name, address, or password — leave the password blank to keep the stored one)
and **⟳** to re-find it. **⟳ Rescan addresses** in the header does every saved
server at once. A rescan tries three things, cheapest first:

1. The entry's saved **machine name**, through the OS resolver — hosts file,
   mDNS, LLMNR/NetBIOS, or a VPN's resolver. Addresses on one of *this*
   machine's own subnets are tried before any other, so a name that also
   resolves to a Tailscale address still connects over the LAN.
2. The address already saved — this is what reports "still current".
3. A sweep of this machine's own subnets for the entry's port. A plain TCP
   connect narrows it to the hosts that are listening, those are identified as
   ai-tabs through the unauthenticated `/api/auth-status`, and only then is the
   stored password tried. This is what finds a server that was saved as a bare
   IP, with no name to resolve.

The new address is saved only once it answers with the stored password, so a
rescan that reaches nothing leaves the entry exactly as it was. If the sweep
turns up more than one ai-tabs server that accepts the password, the picker
lists them instead of guessing. An address already used by another entry is
never taken.

**Saving while the server is off:** a save normally has to pass a health check
first, but the usual reason to edit an entry is that it is unreachable — so a
failed check offers **Save without checking**, which stores the entry exactly
as typed.

### Shared tabs

Several people can work on one server at once, from the desktop app or a
browser. Every connected desktop app shows every session; a browser lists them
on `/mobile.html`. Who types is decided **per tab**:

- The person who opens a tab drives it. Everyone else attached to that tab sees
  it live, at the driver's terminal size, under a bar that says who is driving.
- **Take this tab** on that bar makes you the driver. Keystrokes and resizes
  from anyone who isn't driving are dropped by the server.
- Typing into a tab nobody drives makes you its driver. When the driver
  disconnects, the tab is released after a few seconds.
- Closing a tab you drive ends its session for everyone. Closing one someone
  else drives only closes it for you; the session keeps running.
- Names are self-declared per device: a browser asks once, and the desktop app
  uses your OS user name. You can change yours under **Settings → Remote access → Your name**.
  There is one shared password, so a name is a label, not a login.

Local automation (`POST /api/sessions/:id/input` from localhost) types into any
tab. A remote caller to that endpoint can only type into a tab nobody drives.

The controller slot still exists, but it no longer locks anyone out. It only
decides which desktop app receives an unaddressed open-tab request. It also
decides whose quit shuts the server down: quitting the server machine's GUI
when no other client is connected stops the server and its sessions. Quitting
while another client is connected hands the slot over instead.

**Use the server's IP address.** The server only accepts hostnames it owns
(its own IPs plus loopback), so connecting by a DNS or Tailscale name is
rejected with 403 unless that name is listed in the **server's**
`data/settings.json`:

```json
{ "extraAllowedHosts": ["my-desktop.tail1234.ts.net"] }
```

Restart the server after editing (the allowlist is read at startup).

If the server is unreachable or the password is wrong, the server picker shows the error in red, letting you try another server or fix the connection. Transient failures never silently switch to local mode — you control when to disconnect.

⚠️ Security: traffic is plain HTTP and the password is stored in plaintext in
the client's `data/settings.json` — use remote mode only over a trusted LAN,
Tailscale, or VPN (see [Security](#security)).

## Recovery

ai-tabs brings itself back without an outside helper. The server owns the terminals and outlives the window, so most failures cost nothing:

- **The window dies** (a crash, a kill): the server reopens it about ten seconds later and the new window attaches to the sessions, which never stopped. At most three reopens an hour. A window you close or quit is not reopened.
- **The server dies, or the machine restarts**: the open tabs are saved in `data/tabs.json` as they change, in a way that survives the power going out (the list before the newest is kept too, as `tabs.json.prev`). The next server reopens each agent tab that can resume its own session (Claude Code today), with its title, pin, mute and order. An agent that was working is told to check where it left off and keep going; one that was waiting just reopens. A window whose server died starts it again by itself. After a restart of the machine ai-tabs has to be started for this to happen (the installer's "start on login" shortcut does that).
- **The server is slow to start** (a busy machine just after signing in): the app waits for as long as it takes and carries on the moment the server answers. After a few seconds it shows a small "Starting server..." window; after a minute that window says why the server is not up and offers Quit, while the app keeps trying. A server process that dies while starting is started again. How long each start took, and every failed one, is in `data/crash.log`.
- **An update is installed** (the version in `package.json` differs from the one running): ai-tabs restarts itself onto it once every tab is a resumable agent waiting for you, nothing has been typed or drawn for a moment, and the install finished two minutes ago. A plain shell, another agent, or an agent in the middle of something holds the restart back.
- **A session nobody is looking at** (its window crashed, a laptop slept) is kept for `sessions.retentionHours` in `data/settings.json` (12 by default) and never ended while no desktop app is connected. Closing a tab or a window still ends its sessions at once.

Plain shells and agents with no resume support are not reopened. A deliberate quit reopens nothing. What happened and why is in `data/crash.log` (crashes, reopens, restores, what a waiting update is waiting for); main-process crash dumps are under the app's `Crashpad` folder.

`GET /api/version` returns a `capabilities` array naming what the running server does by itself: `attention-manager`, `relaunch-window`, `restore-tabs`, `apply-update`. `GET /api/tabs` shows the saved list. `POST /api/open-tab` accepts `agent` with `resume` (that agent's own session id) and an optional one-line `prompt`, and opens a normal agent tab on that session.

Every tab's `CC_TABS_WINDOW_ID` names the tab itself (`tab-<id>`), not the window it started in. A script in that tab sends it back as `windowId`, and the new tab opens in whatever window the calling tab is in at that moment, even after it was dragged to another window. A numeric `sessionId` naming a live tab works the same way; a non-numeric one (an orchestrator's UUID) is ignored for routing.

### Letting another program decide which tabs flash

By default a tab flashes for every finished turn, question, plan and permission prompt. A program on the same machine can take that decision over:

- `POST /api/attention/renew` takes over for 30 seconds and returns every tab that wants attention: why, and the end of the agent's last message. `boot` changes when the server restarts, and `seq` starts over then. Call it every few seconds to stay in charge.
- `POST /api/attention/tabs/:id` with `{ "seq": <from renew>, "flash": true|false }` starts or clears that tab's flash. It is refused (409) if the tab has asked for something else since.
- `POST /api/attention/release` hands the decision back. So does not renewing. Whatever was not decided flashes then.
- `POST /api/sessions/:id/focus` brings a session's tab to the front.

Agents that ai-tabs has no hooks for keep flashing by themselves. `attention-manager` in `capabilities` says the server has this.

## Port

ai-tabs runs on port **25283** ("CLAUD" on a phone keypad). Change it in `server.js` if needed.

## How it works

- **Electron** provides the native window shell with a custom tab bar (`BaseWindow` + `WebContentsView`)
- **Express** serves the project launcher and API endpoints (projects, favorites, categories)
- **WebSocket** connects each tab to a **node-pty** pseudoterminal
- An agent registry (`lib/agents.js`) maps each project to a launch command — Claude Code, Codex CLI, Gemini CLI, or a plain shell
- Shell auto-detection picks the right backend per platform (Git Bash on Windows via winpty, default `$SHELL` on macOS/Linux)
- **xterm.js** with WebGL, Unicode 11, and web-links addons renders terminals
- Tab drag-off uses `showInactive()` to spawn windows without stealing pointer capture, with `setBounds` caching to prevent resize drift on Windows
- Favorites and categories persist to `data/favorites.json` and `data/categories.json`

## Security

ai-tabs runs a local server (port 25283) that exposes a control API and a
WebSocket. A few things worth knowing:

- **Cross-site protection.** As of this version, the server validates the
  `Origin` header on WebSocket connections and the `Host` header on all HTTP
  requests. This blocks malicious websites from reaching the local server
  through your browser (cross-site WebSocket hijacking and DNS-rebinding
  attacks). Connections from other websites are rejected.
- **LAN / phone access still works.** The server binds to all interfaces, and
  the allowlist includes your machine's own IPv4 LAN/Tailscale addresses, so
  accessing ai-tabs from another device on your network is unaffected.
- **Restart after an IP change.** The allowlist is computed once at startup. If
  your machine's IP address changes (DHCP renewal, joining Tailscale after
  launch), restart ai-tabs so it picks up the new address.
- **Launch links only work from ai-tabs itself.** The app page acts on its
  query string (`?cwd=`, `?agent=`), so the server refuses such loads when the
  browser reports another website started the navigation, and refuses to be
  framed. The open-tab API's `command` is kept server-side, keyed by a random
  request id, never carried in a URL.
- **The local control API trusts local processes.** Requests from `localhost`
  skip the password, and `POST /api/sessions/:id/input` types into any live
  terminal. Anything that can reach localhost — another local user, or a
  reverse proxy / tunnel you point at port 25283 — can drive your shells.
- **Remote access is not yet hardened.** The optional remote-access password
  (12+ characters) is sent over plain HTTP, and rate limiting is basic. Do not expose ai-tabs directly to untrusted
  networks or the public internet. If you need remote access, put it behind
  Tailscale or a VPN.
- **Auto-update is off by default.** Set `"autoUpdate": true` in
  `data/settings.json` to fast-forward a source checkout onto `origin/master`
  (and `npm install`) at every launch.
- **Keep `data/` private.** The `data/` directory holds local state including
  the remote-access password hash and debug logs.

## License

MIT
