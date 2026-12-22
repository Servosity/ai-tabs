const express = require('express');
const http = require('http');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const path = require('path');
const QRCode = require('qrcode');

// Debug logging — writes to same file as main.js
function serverDebugLog(msg) {
  try {
    const settingsFile = path.join(__dirname, 'data', 'settings.json');
    if (!fs.existsSync(settingsFile)) return;
    if (!JSON.parse(fs.readFileSync(settingsFile, 'utf8')).debug) return;
    fs.appendFileSync(path.join(__dirname, 'data', 'debug.log'), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}
const { PtyManager } = require('./lib/pty-manager');
const agents = require('./lib/agents');
const projectAgents = require('./lib/project-agents');
const storeMigrate = require('./lib/store-migrate');
const { trashDirSync } = require('./lib/trash');
const { createNotificationRouter } = require('./lib/notification-bridge');
const { createAttentionRouter } = require('./lib/attention-hook');
const { createAttentionManager, createAttentionManagerRouter } = require('./lib/attention-manager');
const commandLaunch = require('./lib/command-launch');
const {
  pickOpenTabTarget, openTabClaimStatus, resolveCallerWindowId, tabWindowToken,
} = require('./lib/open-tab-routing');
const { createTabOwners, normalizeClient } = require('./lib/tab-owners');
const { MediaStore, MediaManager, createMediaRouter } = require('./lib/media');
const { authMiddleware, authenticateWs, hasPassword, setPassword, verifyPassword, isLocalhost, hostGuard, originGuard } = require('./lib/auth');
const { launchGuard } = require('./lib/launch-guard');
const { apiNotFound, apiErrorHandler } = require('./lib/api-errors');
const { PushNotifier } = require('./lib/push-notifier');
const { StatuslineManager, ensureHookSettingsFile } = require('./lib/statusline');
const projectRootsLib = require('./lib/project-roots');
const { createRetention, retentionMs, SWEEP_MS } = require('./lib/session-retention');
const { createAgentState } = require('./lib/agent-state');
const { createReadyTyper } = require('./lib/type-when-ready');
const { SHELL: PTY_SHELL } = require('./lib/pty-manager');
const { createTabStore } = require('./lib/tab-store');
const appRecovery = require('./lib/app-recovery');
const updateRestart = require('./lib/update-restart');
const { createCrashLog } = require('./lib/crash-log');

const crypto = require('crypto');

function readRawSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

// Legacy single-root view: the first configured root at startup. Kept for
// callers (and tests) that predate multi-root; everything in this file goes
// through projectRoots() so a settings edit takes effect without a restart.
const RESOLVED_PROJECTS_ROOT = projectRootsLib.resolveProjectRoots(readRawSettings(), process.env)[0].path;

// Overridable so tests can spawn a real server without touching the live one.
const PORT = Number(process.env.AI_TABS_PORT) || 25283;
// Unset: every interface, so other devices can connect. A test copy sets
// 127.0.0.1 and stays off the network.
const BIND_HOST = process.env.AI_TABS_BIND_HOST || undefined;

// Version of the code THIS process actually loaded, captured once at module
// load. Reading package.json per request reports whatever is on disk, so a
// server left running across an upgrade would claim the new version while
// serving old routes — so a stale server would silently 404 every route added
// since it started.
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

const FAVORITES_FILE = path.join(__dirname, 'data', 'favorites.json');
const CATEGORIES_FILE = path.join(__dirname, 'data', 'categories.json');
const HOTKEYS_FILE = path.join(__dirname, 'data', 'hotkeys.json');
const SETTINGS_FILE = path.join(__dirname, 'data', 'settings.json');
const DEBUG_LOG = path.join(__dirname, 'data', 'debug.log');
// Overridable so tests never write the real saved tab list.
const TABS_FILE = process.env.AI_TABS_TABS_FILE || path.join(__dirname, 'data', 'tabs.json');

function isDebugEnabled() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return !!JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')).debug;
    }
  } catch {}
  return false;
}

// Headless host (AI_TABS_HEADLESS=1): the server runs on a machine nobody sits
// at, and agents are opened by an orchestrator whether or not a UI is connected.
// Two things change: /api/open-tab starts the session itself when no control
// client can take it, and a session with no viewer is never reaped - it lives
// until its process exits or it is closed through the API. A UI that connects
// later finds it in the session list and attaches.
const HEADLESS = process.env.AI_TABS_HEADLESS === '1';

// How long to wait after an attach before nudging the app to repaint. The client
// fits its terminal and sends a resize once its socket is up; nudging before that
// lands would repaint at the previous client's dimensions.
const REPAINT_AFTER_ATTACH_DELAY = 250;

const { THEME_PRESETS, DEFAULT_SETTINGS, deepMerge } = require('./lib/theme-presets');

const DEFAULT_HOTKEYS = {
  bindings: [],
  modifierClick: { modifier: 'RightShift', agentArgs: '--dangerously-skip-permissions' },
};

function buildAgentCommand(agent, args, bypass = false, permissionProfileId = null) {
  const resolvedArgs = agents.resolveLaunchArgs(agent.id, args, bypass, permissionProfileId);
  return resolvedArgs ? `${agent.command} ${resolvedArgs}\n` : `${agent.command}\n`;
}

// Project folder names: whitelist of safe characters. This regex also rejects
// any name containing "." or "/" or "\", so path traversal ("..", "../x") and
// dotfiles cannot pass — no separate "." / ".." check needed.
const PROJECT_NAME_RE = /^[A-Za-z0-9 _-]+$/;

/**
 * Validate a requested project folder name. Returns { ok: true, safeName }
 * or { ok: false, error }.
 */
function sanitizeProjectName(name) {
  if (!name || typeof name !== 'string') {
    return { ok: false, error: 'name is required' };
  }
  const safeName = name.trim();
  if (!PROJECT_NAME_RE.test(safeName)) {
    return {
      ok: false,
      error: 'Folder name may only contain letters, numbers, spaces, hyphens, and underscores',
    };
  }
  return { ok: true, safeName };
}

/** The ordered project roots in force right now (settings.json wins over env). */
function projectRoots() {
  return projectRootsLib.resolveProjectRoots(readSettings(), process.env);
}

/**
 * Validate that cwd is an immediate child of one of the project roots.
 * Returns { ok: true, folderPath, name, root } or { ok: false, error }.
 * `roots` defaults to the live configuration; tests pass their own.
 */
function resolveProjectChild(cwd, roots = projectRoots()) {
  return projectRootsLib.resolveProjectChild(cwd, roots);
}

/** Count live PTY sessions whose cwd is the folder or inside it. */
function sessionsInsideFolder(folderPath) {
  const prefix = folderPath + path.sep;
  return ptyManager.listSessions().filter((s) => {
    const scwd = path.resolve(s.cwd || '');
    return scwd === folderPath || scwd.startsWith(prefix);
  }).length;
}

// ── Tab opener (set by Electron main.js — fallback for headless mode) ──
let tabOpener = null;
function setTabOpener(fn) { tabOpener = fn; }

// ── Settings change callback (set by Electron main.js — fallback for headless mode) ──
let onSettingsChanged = null;
function setOnSettingsChanged(fn) { onSettingsChanged = fn; }

// ── Control clients — Electron instances registered over WebSocket ──
const controlClients = new Set();
// Controller slot — the one control client (Electron instance) currently
// allowed to drive session lifecycle: kill-sessions on window close and
// server shutdown, and the default target for an unaddressed open-tab.
// Other control clients work normally; who types into a tab is decided per
// tab (lib/tab-owners.js), not per app.
// Handoff: newest claim-control wins; on controller disconnect a grace timer
// (Task 3) fails over to a surviving client.
let controllerClient = null;
const CONTROLLER_FAILOVER_GRACE_MS = Number(process.env.AI_TABS_FAILOVER_GRACE_MS || 5000);
let controllerGraceTimer = null;

function controllerAlive() {
  return controllerClient != null && controllerClient.readyState === 1;
}

function readSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
      return deepMerge(DEFAULT_SETTINGS, saved);
    }
  } catch {}
  return { ...DEFAULT_SETTINGS };
}

// ── Pending request tracking (open-tab API → session lifecycle) ──
// requestId → { sessionId, createdAt, claimedBy, claimedWindowId, command, launch }
// The command stays here, never in the tab URL, so a link can't carry one.
// So does launch ({ resume, prompt }): the agent session to pick up and the
// first thing to say to it.
const pendingRequests = new Map();

// ── Session-to-window mapping (updated when tabs move between windows) ──
const sessionWindows = new Map(); // sessionId → current windowId string

function isExistingDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** What an open-tab request asked the agent launch to do, handed out once. */
function takeRequestLaunch(requestId) {
  const entry = typeof requestId === 'string' ? pendingRequests.get(requestId) : null;
  if (!entry || !entry.launch) return null;
  const { launch } = entry;
  entry.launch = null;
  return launch;
}

/** The command an open-tab request asked for, handed out once. */
function takeRequestCommand(requestId) {
  const entry = typeof requestId === 'string' ? pendingRequests.get(requestId) : null;
  if (!entry || !entry.command) return null;
  const { command } = entry;
  entry.command = null;
  return command;
}

// Ensure data directory exists
fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
// Ensure every project root exists so /api/projects doesn't fail on fresh installs
for (const root of projectRoots()) {
  try { fs.mkdirSync(root.path, { recursive: true }); } catch {}
}
const app = express();

// Reject requests whose Host header isn't in the allowlist. MUST be the first
// middleware — it runs before express.static and before the localhost-exempt
// /api auth, blocking DNS-rebinding attacks against the control API.
app.use(hostGuard);
// Refuse framing and launch links that another website sent the browser to.
app.use(launchGuard);

const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const ptyManager = new PtyManager();
const pushNotifier = new PushNotifier();

// All connected clients keyed by sessionId — Map<id, Set<ws>>
const sessionClients = new Map();

// Per-session status stats (context bar, tokens, git branch) pushed to
// attached terminal clients. Only polls sessions that have live clients.
const statusline = new StatuslineManager({
  isLive: (id) => ptyManager.sessions.has(id),
  hasClients: (id) => {
    const clients = sessionClients.get(id);
    return !!clients && clients.size > 0;
  },
  isEnabled: () => {
    const s = readSettings();
    return !s.statusline || s.statusline.enabled !== false;
  },
  broadcast: (id, stats) => broadcastToSession(id, { type: 'statusline', stats }),
});

// Media panel — images an agent reads or screenshots, captured by the
// PostToolUse hook (scripts/media-forward.js) and the transcript backfill,
// stored under data/media/<sessionId>/ and pushed to the tab's clients.
const mediaStore = new MediaStore(path.join(__dirname, 'data', 'media'), {
  isLive: (id) => ptyManager.sessions.has(id),
});
const media = new MediaManager({
  store: mediaStore,
  isLive: (id) => ptyManager.sessions.has(id),
  hasClients: (id) => {
    const clients = sessionClients.get(id);
    return !!clients && clients.size > 0;
  },
  cwdFor: (id) => (ptyManager.sessions.get(id) || {}).cwd || null,
  broadcast: (id, msg) => broadcastToSession(id, msg),
});
try { mediaStore.sweep(); } catch {}

/**
 * Extra CLI args that wire an agent launch into the statusline hook.
 * Claude-family agents get `--settings <file>` pointing at a generated
 * config whose statusLine command is the bundled forwarder — so session
 * cost / exact context window / transcript path flow into the tab's bar
 * without touching the user's global ~/.claude/settings.json.
 */
function statuslineHookArgs(agent) {
  const s = readSettings();
  if (s.statusline && (s.statusline.enabled === false || s.statusline.autoHook === false)) return '';
  if ((agent.statusline || agent.id) !== 'claude') return '';
  try {
    const file = ensureHookSettingsFile(path.join(__dirname, 'data'));
    return ` --settings "${file}"`;
  } catch {
    return '';
  }
}

/** A raw claude command wired into the hooks, keeping its own --settings if it has one. */
function commandWithHooks(command, agent) {
  const flag = statuslineHookArgs(agent);
  if (!flag) return command;
  const dataDir = path.join(__dirname, 'data');
  const merged = commandLaunch.withMergedSettings(command, ensureHookSettingsFile(dataDir), dataDir);
  return commandLaunch.withHookSettings(merged, flag);
}

// What the server did to recover by itself goes in the same log as crashes.
// (Beside the saved tab list, so a test's temp folder gets both.)
const recoveryLog = createCrashLog({
  file: path.join(path.dirname(TABS_FILE), 'crash.log'),
  runsDir: path.join(path.dirname(TABS_FILE), 'runs'),
});

// What this running server does without outside help, by the names other
// tools check on GET /api/version before doing the same thing themselves.
// A name is listed only when the ability is live in this process.
const CAN_LAUNCH_APP = appRecovery.canLaunchApp() && !HEADLESS;
const capabilities = ['attention-manager'];
if (CAN_LAUNCH_APP) capabilities.push('relaunch-window', 'apply-update');

// ── Reopening a window that died (lib/app-recovery.js) ──
const relaunchLimit = appRecovery.createRateLimit();
let lastAppStart = 0; // two windows dying together need one reopen, not two
let shuttingDown = false; // Windows is going down, or the server is restarting itself

function localAppConnected() {
  return [...controlClients].some((c) => c.readyState === 1 && Number.isInteger(c._appPid));
}

function startApp(reason, extraArgs = []) {
  const spec = appRecovery.appLaunchSpec({ appDir: __dirname, extraArgs });
  try {
    require('child_process').spawn(spec.command, spec.args, spec.options).unref();
    lastAppStart = Date.now();
    recoveryLog.record('app-started', reason);
    return true;
  } catch (err) {
    recoveryLog.record('app-start-failed', `${reason}: ${err.message}`);
    return false;
  }
}

/** A local window's connection closed: reopen the window if it died. */
function windowLost(ws) {
  // Each lost window is looked at by itself: one that left on purpose must
  // not hide another that crashes a moment later.
  if (!CAN_LAUNCH_APP || !Number.isInteger(ws._appPid)) return;
  setTimeout(() => {
    if (Date.now() - lastAppStart < appRecovery.RELAUNCH_DELAY_MS * 2) return; // a reopen is already under way
    const blocker = appRecovery.relaunchBlocker({
      leaving: ws._leaving, pid: ws._appPid, localAppConnected: localAppConnected(),
      sessions: ptyManager.sessions.size, shuttingDown,
    });
    if (blocker) {
      recoveryLog.record('window-lost', `pid ${ws._appPid} gone, not reopened: ${blocker}`);
      return;
    }
    if (!relaunchLimit.allow()) {
      recoveryLog.record('window-lost', `pid ${ws._appPid} died, not reopened: ${appRecovery.MAX_RELAUNCHES_PER_HOUR} reopens in the last hour already`);
      return;
    }
    startApp(`the window (pid ${ws._appPid}) died with ${ptyManager.sessions.size} session(s) running`);
  }, appRecovery.RELAUNCH_DELAY_MS).unref();
}

// ── Restarting for an installed update (lib/update-restart.js) ──
let lastInputAt = 0; // when somebody last typed into any tab
const lastOutputAt = new Map(); // sessionId → when its terminal last produced output
let updateAttempted = null; // a version this process already tried to restart for
let updateBlocker; // last reason logged, so the log says each reason once
let restartingForUpdate = false;
const RESTARTING_ERROR = 'ai-tabs is restarting for an update: try again in a moment';
const APP_EXIT_WAIT_MS = 8000; // for the windows to close before the server goes
const APP_EXIT_POLL_MS = 200;

function versionOnDisk() {
  const file = path.join(__dirname, 'package.json');
  try {
    return {
      onDisk: JSON.parse(fs.readFileSync(file, 'utf8')).version || null,
      packageAgeMs: Date.now() - fs.statSync(file).mtimeMs,
    };
  } catch {
    return { onDisk: null, packageAgeMs: 0 }; // mid-write: look again next time
  }
}

function checkForInstalledUpdate() {
  if (!CAN_LAUNCH_APP || shuttingDown) return;
  const sessions = ptyManager.listSessions().map((s) => {
    const agent = agentState.get(s.id);
    const saved = tabStore.get(s.id);
    const agentId = saved ? saved.agentId : s.agentId;
    return {
      id: s.id,
      resumable: !!(agent && agentId && agents.resumeArgs(agentId, agent.agentSessionId)),
      state: agent ? agent.state : null,
      since: agent ? agent.since : Date.now(),
      lastOutputAt: lastOutputAt.get(s.id) || 0,
    };
  });
  const { pending, blocker } = updateRestart.updateDecision({
    running: APP_VERSION, ...versionOnDisk(), attempted: updateAttempted, sessions, lastInputAt, now: Date.now(),
  });
  if (!pending) { updateBlocker = undefined; return; }
  if (blocker !== updateBlocker) {
    updateBlocker = blocker;
    recoveryLog.record('update-pending', blocker ? `waiting: ${blocker}` : 'every tab can be brought back: restarting');
  }
  if (!blocker) restartForUpdate(versionOnDisk().onDisk);
}

/**
 * Restart the whole app onto the version on disk: close the windows, end the
 * sessions (the saved tab list is frozen first, so every one is reopened and
 * resumed), then start the app again, which starts the new server.
 */
function restartForUpdate(version) {
  updateAttempted = version;
  shuttingDown = true;
  restartingForUpdate = true; // from here no tab is opened and nothing is typed: all of it would be lost
  tabStore.freeze({ planned: true });
  recoveryLog.record('update-restart', `restarting ai-tabs ${APP_VERSION} for installed version ${version} with ${ptyManager.sessions.size} tab(s) to bring back`);
  const appPids = [];
  for (const client of controlClients) {
    if (client.readyState !== 1 || !Number.isInteger(client._appPid)) continue;
    client._leaving = 'update';
    appPids.push(client._appPid);
    client.send(JSON.stringify({ type: 'restart-app' }));
  }
  const deadline = Date.now() + APP_EXIT_WAIT_MS;
  const finish = () => {
    if (appPids.some(appRecovery.pidAlive) && Date.now() < deadline) return setTimeout(finish, APP_EXIT_POLL_MS);
    ptyManager.killAll();
    for (const client of wss.clients) client.terminate();
    server.close(() => {
      startApp(`restart for installed version ${version}`);
      setTimeout(() => process.exit(0), 300);
    });
    server.closeAllConnections();
  };
  finish();
}

// The saved tab list: what to reopen when the sessions are gone (lib/tab-store.js).
const tabStore = createTabStore({ file: TABS_FILE });

// What the agent in each tab is doing, from its hooks (lib/agent-state.js).
const agentState = createAgentState({
  onChange: (id) => tabStore.setAgent(id, agentState.get(id)),
});

// A first prompt an open-tab request asked for, typed once the agent is up:
// sessionId → { prompt, timer }. Typed into the agent, not put on its command
// line, so no shell ever sees the text.
const firstPrompts = new Map();
// From the agent saying it started to its prompt taking input.
const AGENT_SETTLE_MS = Number(process.env.AI_TABS_AGENT_SETTLE_MS || 1500);
// An agent that never says so (it failed to start, or has no hooks) gets no
// prompt: by then the tab may be back at a shell, which would run the text.
const PROMPT_GIVE_UP_MS = 2 * 60 * 1000;
const PROMPT_SUBMIT_DELAY_MS = 400; // a fast Enter is read as part of a paste
const MAX_PROMPT_LENGTH = 2000;
// What the Enter key sends. A line feed runs a typed command in bash but only
// moves the cursor in cmd.exe and PowerShell, where the launch then sat unrun.
const ENTER = '\r';
// A command for a new tab's shell, typed once the shell is ready (lib/type-when-ready.js).
const readyTyper = createReadyTyper({
  write: (id, text) => ptyManager.write(id, text),
  readline: /^bash(\.exe)?$/i.test(path.basename(PTY_SHELL)),
});
const MAX_LAYOUT_TABS = 500; // tabs taken from one tab-layout message
const PROMPT_FORBIDDEN_RE = /[\r\n\x00-\x08\x0b-\x1f\x7f]/; // one line, no control characters

function sayFirstPrompt(sessionId, delayMs) {
  const pending = firstPrompts.get(sessionId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pending.timer = setTimeout(() => {
    firstPrompts.delete(sessionId);
    if (!ptyManager.sessions.has(sessionId)) return;
    ptyManager.write(sessionId, pending.prompt);
    setTimeout(() => ptyManager.write(sessionId, ENTER), PROMPT_SUBMIT_DELAY_MS).unref();
  }, delayMs);
  pending.timer.unref();
}

// Sessions nobody is looking at, and when they may be ended (lib/session-retention.js).
const retention = createRetention();

function getClientsForSession(sessionId) {
  if (!sessionClients.has(sessionId)) {
    sessionClients.set(sessionId, new Set());
  }
  return sessionClients.get(sessionId);
}

function broadcastToSession(sessionId, msg) {
  const json = typeof msg === 'string' ? msg : JSON.stringify(msg);
  const clients = sessionClients.get(sessionId);
  if (!clients) return;
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(json);
  }
}

// Per-tab ownership: who may type into a session. See lib/tab-owners.js.
const TAB_OWNER_GRACE_MS = Number(process.env.AI_TABS_OWNER_GRACE_MS || 5000);
const tabOwners = createTabOwners({
  graceMs: TAB_OWNER_GRACE_MS,
  onChange: (id) => broadcastToSession(id, ownerMessage(id)),
});
// This server process. Session ids restart at 1 in every process, so a tab
// left over from an earlier server must not attach to whatever session now
// carries its old number: it says which server it knew, and is refused.
const BOOT_ID = crypto.randomUUID();

// ── Reopening saved tabs (lib/tab-store.js) ──
// Tabs the last run left open, waiting for an app to open them in:
// the agent's session id → { requestId, at } once asked for.
const restoreAsked = new Map();
const RESTORE_RETRY_MS = 60 * 1000; // a tab asked for but never created is asked for again
const KEEP_GOING_PROMPT = 'ai-tabs restarted (a crash, an update or the computer restarting) while you were working, '
  + 'which ended this session. Check where you left off and keep going.';

/**
 * Ask for a tab for every saved one still waiting. Needs somewhere to open
 * them (a controlling app, or a headless host), so it runs when one arrives;
 * calling it again is harmless.
 */
function restorePendingTabs() {
  for (const tab of tabStore.pending()) {
    const asked = restoreAsked.get(tab.agentSessionId);
    if (asked && Date.now() - asked.at < RESTORE_RETRY_MS) continue;
    if (!isExistingDir(tab.cwd)) {
      recoveryLog.record('restore-skipped', `${tab.cwd} is gone (${tab.agentId} ${tab.agentSessionId})`);
      tabStore.restored(tab.agentSessionId);
      continue;
    }
    const result = openTab({
      cwd: tab.cwd, agent: tab.agentId, resume: tab.agentSessionId,
      // Only an agent that was in the middle of something is told to carry on.
      prompt: tab.state === agentState.WORKING ? KEEP_GOING_PROMPT : undefined,
      title: tab.title || path.basename(tab.cwd), background: true, pinned: tab.pinned, muted: tab.muted,
    });
    if (result.alreadyOpen) {
      tabStore.restored(tab.agentSessionId); // something else reopened it first
    } else if (result.error && result.status !== 503) {
      recoveryLog.record('restore-skipped', `${tab.cwd}: ${result.error}`);
      tabStore.restored(tab.agentSessionId);
    } else if (!result.error) {
      restoreAsked.set(tab.agentSessionId, { requestId: result.requestId, at: Date.now() });
      recoveryLog.record('restore-tab', `${tab.cwd} (${tab.agentId} ${tab.agentSessionId}, was ${tab.state || 'unknown'})`);
    }
  }
}

/** The live session already running this agent session, or null. */
function sessionRunning(agentSessionId) {
  for (const id of ptyManager.sessions.keys()) {
    const agent = agentState.get(id);
    if (agent && agent.agentSessionId === agentSessionId) return id;
  }
  return null;
}

// Sessions a close-tab API call is ending: any client's kill goes through.
const closingSessions = new Set();
// How long close-tab leaves the desktop app to close the tab and send the
// kill itself before the server kills the session anyway. The app may not
// have that tab at all (its window is already closed), and then nobody would.
const CLOSE_TAB_KILL_GRACE_MS = 3000;
// sessionId → the Electron instance whose tab created it, so each instance
// mirrors the sessions it did not open itself.
const sessionInstances = new Map();

/** Who drives a session, plus the PTY size watchers should render at. */
function ownerMessage(id) {
  const session = ptyManager.sessions.get(id);
  return {
    type: 'owner',
    sessionId: id,
    owner: tabOwners.get(id),
    cols: session ? session.cols : null,
    rows: session ? session.rows : null,
  };
}

/** ws left session id: if it was the owner's last socket there, start the release. */
function ownerSocketLeft(id, ws) {
  const owner = tabOwners.get(id);
  if (!owner || owner.id !== ws._client.id) return;
  const clients = sessionClients.get(id);
  const stillThere = clients && [...clients].some(
    (c) => c !== ws && c.readyState === 1 && c._client && c._client.id === owner.id
  );
  if (!stillThere) tabOwners.scheduleRelease(id);
}

/** Whether the desktop app with this instance id is connected. */
function instanceConnected(instance) {
  if (!instance) return false;
  return [...controlClients].some((c) => c.readyState === 1 && c._instance === instance);
}

/** Tell every Electron instance the session list changed, so each mirrors it. */
function notifySessionsChanged() {
  const msg = JSON.stringify({ type: 'sessions-changed', sessions: sessionListForControl() });
  for (const client of controlClients) {
    if (client.readyState === 1) client.send(msg);
  }
}

/** Tell every connected desktop app. @returns {boolean} whether there was one */
function sendToApps(msg) {
  const text = JSON.stringify(msg);
  let sent = false;
  for (const client of controlClients) {
    if (client.readyState === 1) { client.send(text); sent = true; }
  }
  return sent;
}

function broadcastAll(msg) {
  const json = JSON.stringify(msg);
  for (const clients of sessionClients.values()) {
    for (const ws of clients) {
      if (ws.readyState === 1) ws.send(json);
    }
  }
}

/** The session's last viewer left without closing it: it is kept, not killed. */
function startOrphanTimer(sessionId) {
  if (HEADLESS) return; // no viewer is the normal state here, not abandonment
  retention.unwatched(sessionId);
}

function clearOrphanTimer(sessionId) {
  retention.watched(sessionId);
}

/** End a session on purpose and drop everything kept about it. */
function endSession(sessionId) {
  tabStore.closed(sessionId); // before the kill: its exit must not read as "was still open"
  ptyManager.kill(sessionId);
  clearOrphanTimer(sessionId);
  sessionClients.delete(sessionId);
  sessionWindows.delete(sessionId);
}

/** End sessions left unwatched for the whole retention period. */
function reapUnwatchedSessions() {
  retention.setAppConnected([...controlClients].some((c) => c.readyState === 1));
  for (const sessionId of retention.due(retentionMs(readSettings()))) {
    const clients = sessionClients.get(sessionId);
    if (clients && clients.size > 0) { retention.watched(sessionId); continue; }
    console.log(`[retention] ending session ${sessionId}: nobody has looked at it for the retention period`);
    endSession(sessionId);
  }
}
const retentionSweep = setInterval(reapUnwatchedSessions, SWEEP_MS);
retentionSweep.unref(); // never holds the process open

// Serve xterm from node_modules
app.use('/xterm', express.static(path.join(__dirname, 'node_modules/@xterm/xterm')));
app.use('/xterm/lib/addon-fit', express.static(path.join(__dirname, 'node_modules/@xterm/addon-fit/lib')));
app.use('/xterm/lib/addon-webgl', express.static(path.join(__dirname, 'node_modules/@xterm/addon-webgl/lib')));
app.use('/xterm/lib/addon-unicode11', express.static(path.join(__dirname, 'node_modules/@xterm/addon-unicode11/lib')));
app.use('/xterm/lib/addon-web-links', express.static(path.join(__dirname, 'node_modules/@xterm/addon-web-links/lib')));
app.use('/xterm/lib/addon-search', express.static(path.join(__dirname, 'node_modules/@xterm/addon-search/lib')));

// Route mobile browsers at "/" to the mobile UI, which has the remote-login flow.
// Localhost always gets the desktop landing page so the host machine's UI is never
// redirected, even if a mobile-like UA ever shows up there.
app.get('/', (req, res, next) => {
  if (isLocalhost(req)) return next();
  const ua = req.headers['user-agent'] || '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) {
    return res.redirect(302, '/mobile.html');
  }
  next();
});

// Static files
app.use(express.static(path.join(__dirname, 'public')));

// Auth middleware — applied to /api/ routes (localhost exempt)
app.use('/api', authMiddleware);

// Origin guard — blocks cross-site browser requests to state-changing /api
// routes. authMiddleware exempts localhost, so this is what stops a malicious
// site the user visits from driving the control API via that exemption.
app.use('/api', originGuard);

// Which tabs flash: ai-tabs decides, unless a local program has taken over.
const attentionManager = createAttentionManager({
  boot: BOOT_ID,
  flash: (id, reason, decided) => {
    broadcastToSession(id, { type: 'idle', sessionId: id, reason: reason || null });
    if (decided) sendToApps({ type: 'flash-tab', sessionId: id });
  },
  clearFlash: (id) => {
    broadcastToSession(id, { type: 'clear-attention', sessionId: id });
    sendToApps({ type: 'clear-attention', sessionId: id });
  },
});
const REPLAY_ATTENTION_MS = 5000; // a reopened window's pages need a moment to attach

// Notification bridge (for CC's hook system)
app.use('/api', createNotificationRouter(broadcastAll, pushNotifier));

// Attention hooks — Claude Code's Stop / Notification / PreToolUse hooks
// (pointed at scripts/attention-forward.js) POST here when the session wants
// the user. This is the only working attention channel in an xterm.js terminal:
// Claude resolves its notification channel to "no_method_available" and emits
// nothing on the PTY, so the prompt detector has nothing to see.
app.use('/api', createAttentionRouter({
  isLive: (id) => ptyManager.sessions.has(id),
  signal: (id, reason, payload) => {
    if (attentionManager.active()) broadcastToSession(id, { type: 'settled', sessionId: id });
    attentionManager.signal(id, reason, payload);
  },
  onEvent: (id, payload) => {
    if (payload.hook_event_name === 'UserPromptSubmit') attentionManager.settled(id);
    if (agentState.applyHook(id, payload).started) sayFirstPrompt(id, AGENT_SETTLE_MS);
  },
}));

app.use('/api', createAttentionManagerRouter(attentionManager));

// Media hooks + image serving (see lib/media/router.js). Mounted before the
// global 1mb JSON parser: screenshots arrive as multi-hundred-KB base64.
app.use('/api', createMediaRouter({ manager: media }));

// API: favorites
app.use(express.json({ limit: '1mb' }));

// Renderer-side debug log sink — append to data/debug.log when settings.debug is true.
// Used by the terminal page to log clipboard contents for the soft-wrap copy bug.
app.post('/api/debug-log', (req, res) => {
  if (!isDebugEnabled()) return res.json({ ok: true, skipped: true });
  try {
    const tag = String(req.body?.tag || 'client').slice(0, 32);
    const msg = String(req.body?.msg || '').slice(0, 8000);
    fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] [${tag}] ${msg}\n`);
  } catch {}
  res.json({ ok: true });
});

// Statusline hook bridge — Claude Code's statusLine command (pointed at
// scripts/statusline-forward.js) POSTs its stdin JSON here. Carries session
// cost, exact context-window size, model display name, and transcript path;
// the manager merges these into the tab's status bar. See the forwarder
// script header for the ~/.claude/settings.json snippet.
app.post('/api/statusline-hook', (req, res) => {
  const body = req.body || {};
  const matched = statusline.applyHook(body.tabSessionId, body);
  // Only a payload addressed to its tab names that tab's session; the cwd
  // fallback can pick the wrong one of two tabs in a folder.
  const addressed = commandLaunch.parseTabSessionId(body.tabSessionId);
  if (addressed !== null && addressed === matched) agentState.noteSessionId(matched, body.session_id);
  // The same payload names the transcript; the media backfill tails it.
  if (matched != null) media.setTranscript(matched, body.transcript_path);
  res.json({ ok: true, matched });
});

app.get('/api/favorites', (req, res) => {
  try {
    if (fs.existsSync(FAVORITES_FILE)) {
      res.json(JSON.parse(fs.readFileSync(FAVORITES_FILE, 'utf8')));
    } else {
      res.json([]);
    }
  } catch {
    res.json([]);
  }
});

app.post('/api/favorites', (req, res) => {
  try {
    fs.writeFileSync(FAVORITES_FILE, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: categories — { assignments: { cwd: "Category Name" }, order: ["Cat1", "Cat2"] }
app.get('/api/categories', (req, res) => {
  try {
    if (fs.existsSync(CATEGORIES_FILE)) {
      res.json(JSON.parse(fs.readFileSync(CATEGORIES_FILE, 'utf8')));
    } else {
      res.json({ assignments: {}, order: [] });
    }
  } catch {
    res.json({ assignments: {}, order: [] });
  }
});

app.post('/api/categories', (req, res) => {
  try {
    fs.writeFileSync(CATEGORIES_FILE, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: hotkeys — { bindings: [...], modifierClick: { modifier, agentArgs } }
app.get('/api/hotkeys', (req, res) => {
  try {
    if (fs.existsSync(HOTKEYS_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(HOTKEYS_FILE, 'utf8'));
      if (cfg.modifierClick && cfg.modifierClick.claudeArgs != null && cfg.modifierClick.agentArgs == null) {
        cfg.modifierClick.agentArgs = cfg.modifierClick.claudeArgs;
      }
      res.json(cfg);
    } else {
      res.json(DEFAULT_HOTKEYS);
    }
  } catch {
    res.json(DEFAULT_HOTKEYS);
  }
});

app.post('/api/hotkeys', (req, res) => {
  try {
    fs.writeFileSync(HOTKEYS_FILE, JSON.stringify(req.body, null, 2));
    broadcastAll({ type: 'hotkeys-updated' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: settings
app.get('/api/settings', (req, res) => {
  res.json(readSettings());
});

app.post('/api/settings', (req, res) => {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(req.body, null, 2));
    broadcastAll({ type: 'settings-updated' });
    if (onSettingsChanged) onSettingsChanged(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: theme presets
app.get('/api/theme-presets', (req, res) => {
  res.json(THEME_PRESETS);
});

// API: health check
app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

// API: app version — the version of the code this process is running, not the
// version currently sitting in package.json on disk. See APP_VERSION.
app.get('/api/version', (req, res) => {
  res.json({ version: APP_VERSION, capabilities });
});

function serializeAgent(agent) {
  return {
    id: agent.id,
    name: agent.name,
    color: agent.color,
    installed: agent.installed,
    defaultPermissionProfile: agent.defaultPermissionProfile,
    permissionProfiles: agent.permissionProfiles.map((profile) => ({
      id: profile.id,
      label: profile.label,
      dangerous: profile.dangerous,
      warning: profile.warning,
    })),
    // Labels only — the env each option sets stays server-side.
    launchOptions: (agent.launchOptions || []).map((opt) => ({
      id: opt.id,
      label: opt.label,
      description: opt.description,
    })),
  };
}

// API: agent registry (built-ins + data/agents.json) with installed status
app.get('/api/agents', (req, res) => {
  // The landing page load is the natural "re-check what's installed" moment
  // for a long-lived server — refresh here so newly installed CLIs and
  // edits to data/agents.json show up without a server restart.
  agents.refresh();
  res.json(agents.getAgents().map(serializeAgent));
});

// API: set/clear a project's owning agent
app.post('/api/project-agent', (req, res) => {
  const { cwd, agent } = req.body || {};
  if (typeof cwd !== 'string' || !cwd) {
    return res.status(400).json({ error: 'cwd is required' });
  }
  if (agent != null && !agents.getAgent(agent)) {
    return res.status(400).json({ error: `Unknown agent: ${agent}` });
  }
  try {
    projectAgents.setAgentFor(cwd, agent || null);
    res.json({ ok: true, cwd, agent: agent || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: set/clear a per-project launch-option override.
// value: true | false to override the Settings default, null to inherit.
app.post('/api/project-launch-option', (req, res) => {
  const { cwd, option, value } = req.body || {};
  if (typeof cwd !== 'string' || !cwd) {
    return res.status(400).json({ error: 'cwd is required' });
  }
  const known = agents.getAgents().some((agent) => agent.launchOptions.some((opt) => opt.id === option));
  if (!known) {
    return res.status(400).json({ error: `Unknown launch option: ${option}` });
  }
  if (value !== true && value !== false && value !== null && value !== undefined) {
    return res.status(400).json({ error: 'value must be true, false, or null' });
  }
  try {
    projectAgents.setLaunchOptionFor(cwd, option, value);
    res.json({ ok: true, cwd, launchOptions: projectAgents.getLaunchOptionsFor(cwd) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Settings default for an agent's launch options overlaid with the project's overrides. */
function launchOptionsFor(agentId, cwd) {
  const defaults = (readSettings().agentLaunchOptions || {})[agentId];
  return projectAgents.effectiveLaunchOptions(defaults, projectAgents.getLaunchOptionsFor(cwd));
}

function pickDisplayIps(interfaces) {
  let localIp = null;
  let tailscaleIp = null;
  for (const addrs of Object.values(interfaces)) {
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Link-local APIPA (DHCP failed on that adapter, e.g. a leftover
      // hypervisor vNIC) — unroutable, never worth displaying.
      if (addr.address.startsWith('169.254.')) continue;
      // Tailscale range: 100.64.0.0/10
      const second = parseInt(addr.address.split('.')[1], 10);
      if (addr.address.startsWith('100.') && second >= 64 && second <= 127) {
        tailscaleIp = addr.address;
      } else if (!localIp) {
        localIp = addr.address;
      }
    }
  }
  return { localIp, tailscaleIp };
}

app.get('/api/network-info', (req, res) => {
  const os = require('os');
  const { localIp, tailscaleIp } = pickDisplayIps(os.networkInterfaces());
  res.json({ localIp, tailscaleIp, port: PORT });
});

// API: render a QR code as SVG for any URL the landing page wants to offer.
app.get('/api/qr', async (req, res) => {
  const data = typeof req.query.data === 'string' ? req.query.data : '';
  if (!data || data.length > 512) return res.status(400).send('bad data');
  try {
    const svg = await QRCode.toString(data, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f0f1e', light: '#ffffff' },
    });
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'no-store');
    res.send(svg);
  } catch (err) {
    res.status(500).send('qr failed');
  }
});

// API: auth status — public so the mobile UI can detect "no password set yet"
app.get('/api/auth-status', (req, res) => {
  res.json({ passwordSet: hasPassword() });
});

// API: set/change the remote-access password.
// Remote callers already proved the current password via authMiddleware; when no
// password is set yet, the middleware routes to a 401 and only localhost reaches here.
app.post('/api/auth-password', (req, res) => {
  const { password } = req.body || {};
  if (typeof password !== 'string' || password.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters.' });
  }
  try {
    setPassword(password);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// API: kill all sessions and shut down the server process (called by Electron on quit)
function shutdownServer() {
  tabStore.clear(); // a deliberate quit: nothing is reopened next time
  ptyManager.killAll();
  server.close();
  setTimeout(() => process.exit(0), 300);
}

// API: a window started for this server while another on this machine already
// shows it asks that one to come forward instead of opening a second copy of
// every tab (main.js, at start). Answers whether one did: only once that
// window says it came forward, so a hung one, or one with no window left, lets
// the new launch open. A window that said it is leaving (quit, or relaunchApp
// starting its own replacement) doesn't count. Callers on this machine only.
const SHOW_WINDOW_ACK_MS = 2000;
const LOOPBACK_ADDRESSES = Object.freeze(new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']));
const shownAcks = new Map(); // request id → resolve(ok)
let nextShowId = 1;
app.post('/api/local-app/show', async (req, res) => {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress)) return res.status(403).json({ error: 'local only' });
  const pid = req.body && Number.isInteger(req.body.pid) ? req.body.pid : null;
  const other = [...controlClients].find((c) => c.readyState === 1 && Number.isInteger(c._appPid)
    && c._appPid !== pid && !c._leaving);
  if (!other) return res.json({ shown: false });
  const id = nextShowId++;
  const ok = await new Promise((resolve) => {
    const timer = setTimeout(() => { shownAcks.delete(id); resolve(false); }, SHOW_WINDOW_ACK_MS);
    shownAcks.set(id, (shown) => { clearTimeout(timer); shownAcks.delete(id); resolve(shown); });
    other.send(JSON.stringify({ type: 'show-window', id }));
  });
  res.json(ok ? { shown: true, pid: other._appPid } : { shown: false });
});

app.post('/api/shutdown', (req, res) => {
  res.json({ ok: true });
  shutdownServer();
});

// API: kill all sessions belonging to a specific Electron window (called on window close)
app.post('/api/windows/:winId/kill-sessions', (req, res) => {
  const winId = req.params.winId;
  const killed = [];
  for (const [sessionId, wId] of sessionWindows) {
    if (String(wId) === String(winId)) {
      endSession(sessionId);
      killed.push(sessionId);
    }
  }
  res.json({ ok: true, killed });
});

// ── Session REST API ──

// List active sessions with status
app.get('/api/sessions', (req, res) => {
  const sessions = ptyManager.listSessions().map(s => {
    const clients = sessionClients.get(s.id);
    const lastLine = getLastLine(s.id);
    const agent = agentState.get(s.id);
    return {
      ...s, clientCount: clients ? clients.size : 0, lastLine,
      // The agent's own session id and whether it is working or waiting,
      // null for a plain shell or an agent that does not report.
      agentSessionId: agent ? agent.agentSessionId : null,
      agentState: agent ? agent.state : null,
    };
  });
  res.json(sessions);
});

// The saved tab list: what would be reopened if the sessions were lost now,
// and what is still waiting to be reopened from an earlier run.
app.get('/api/tabs', (req, res) => {
  res.json({ tabs: tabStore.list(), pending: tabStore.pending() });
});

// Get recent output for a session (plain text, escape sequences stripped)
app.get('/api/sessions/:id/output', (req, res) => {
  const id = parseInt(req.params.id);
  const output = ptyManager.getRecentOutputPlain(id);
  if (output == null) return res.status(404).json({ error: 'Session not found' });
  res.json({ sessionId: id, output });
});

// Write input to a session's PTY
app.post('/api/sessions/:id/input', (req, res) => {
  const id = parseInt(req.params.id);
  const { data } = req.body || {};
  if (!data) return res.status(400).json({ error: 'Missing data field' });
  if (!ptyManager.sessions.has(id)) return res.status(404).json({ error: 'Session not found' });
  if (restartingForUpdate) return res.status(503).json({ error: RESTARTING_ERROR });
  // Local automation (orchestrators, hooks) types regardless of who drives.
  // A remote caller carries no identity, so it may only type into a tab
  // nobody drives.
  const owner = tabOwners.get(id);
  if (owner && !isLocalhost(req)) {
    return res.status(409).json({ error: `${owner.name} is driving this tab`, owner });
  }
  ptyManager.write(id, data);
  res.json({ ok: true });
});

// ── Push notification config API ──

app.get('/api/ntfy', (req, res) => {
  res.json(pushNotifier.getConfig());
});

app.post('/api/ntfy', (req, res) => {
  const config = pushNotifier.updateConfig(req.body);
  res.json(config);
});

/** Build the URL and control message for an orchestrator-spawned tab. */
function buildOpenTabMessage({
  cwd, command, agentId, requestId, title,
  background, muted, pinned, windowId, port = PORT,
}) {
  const params = new URLSearchParams();
  if (cwd) params.set('cwd', cwd);
  if (agentId) params.set('agent', agentId);
  if (requestId) params.set('requestId', requestId);
  const url = `http://localhost:${port}/?${params.toString()}`;
  return {
    url,
    message: {
      type: 'open-tab',
      url,
      title: title || 'Session',
      background: !!background,
      muted: !!muted,
      pinned: !!pinned,
      windowId,
      requestId,
    },
  };
}

/**
 * The agent launch an open-tab body asks for beyond the agent itself:
 * { resume, prompt }, null when it asks for neither, or { error }.
 * Checked here, before anything is opened: a bad id must not cost a tab.
 */
function parseLaunchRequest(agentId, { resume, prompt }) {
  if (resume == null && prompt == null) return null;
  if (!agentId || !agents.getAgent(agentId)) {
    return { error: 'resume and prompt need a known agent' };
  }
  if (resume != null && !agents.resumeArgs(agentId, resume)) {
    return { error: `'${agentId}' cannot resume that session id` };
  }
  const badPrompt = prompt != null && (typeof prompt !== 'string' || !prompt.trim()
    || prompt.length > MAX_PROMPT_LENGTH || PROMPT_FORBIDDEN_RE.test(prompt));
  if (badPrompt) {
    return { error: `prompt must be one line of at most ${MAX_PROMPT_LENGTH} characters` };
  }
  return { resume: resume ?? null, prompt: prompt != null ? prompt.trim() : null };
}

/**
 * Open a tab: the body of POST /api/open-tab, callable from inside the
 * server too (restoring saved tabs).
 * @returns {{ requestId: string } | { status: number, error: string }}
 */
function openTab({ cwd, command, title, background, claude, agent, resume, prompt, muted, pinned, windowId, sessionId: callerSessionId } = {}) {
  if (restartingForUpdate) return { status: 503, error: RESTARTING_ERROR };

  // The caller's CURRENT window: tabs move between windows after launch.
  const resolvedWindowId = resolveCallerWindowId({ callerSessionId, windowId, sessionWindows });
  serverDebugLog(`[open-tab] callerSid=${callerSessionId} windowId=${windowId} resolved=${resolvedWindowId} background=${background} map=${JSON.stringify([...sessionWindows])}`);

  let agentId = null;
  if (typeof agent === 'string' && agent) {
    agentId = agent;
  } else if (agent === true || claude) {
    // Caller wants "the project's agent" — resolve owner, then default
    agentId = projectAgents.getAgentFor(cwd) || readSettings().defaultAgent || 'claude';
  }
  const launch = parseLaunchRequest(agentId, { resume, prompt });
  if (launch && launch.error) return { status: 400, error: launch.error };
  if (launch && command) return { status: 400, error: 'command replaces the agent launch: it cannot be combined with resume or prompt' };
  // Two tabs on one agent session would write the same transcript.
  const running = launch && launch.resume ? sessionRunning(launch.resume) : null;
  if (running !== null) return { requestId: null, alreadyOpen: true, sessionId: running };

  const requestId = crypto.randomUUID();
  pendingRequests.set(requestId, {
    sessionId: null, createdAt: Date.now(), claimedBy: null, claimedWindowId: null,
    command: typeof command === 'string' && command ? command : null,
    launch,
  });

  // Prune stale entries (>2 hours old with no live session)
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  for (const [id, entry] of pendingRequests) {
    const live = entry.sessionId != null && ptyManager.sessions.has(entry.sessionId);
    if (!live && Date.now() - entry.createdAt > TWO_HOURS) {
      pendingRequests.delete(id);
    }
  }

  // Send to exactly one control client: the owner of the addressed window,
  // else the controller, else a sole client. That client must open it
  // (assigned) and ack; the ack is what /status reports as claimed.
  const target = pickOpenTabTarget({ clients: controlClients, controller: controllerClient, windowId: resolvedWindowId });
  const { url, message } = buildOpenTabMessage({
    cwd, agentId, requestId, title, background, muted, pinned,
    windowId: target ? target.windowId : resolvedWindowId,
  });
  let dispatched = false;
  if (target) {
    target.client.send(JSON.stringify({ ...message, assigned: true }));
    dispatched = true;
    serverDebugLog(`[open-tab] request=${requestId} → ${target.client._controlAddr} window=${target.windowId}`);
  }

  // Fallback: in-process tabOpener (headless / legacy mode)
  if (!dispatched && tabOpener) {
    try {
      tabOpener(url, title || 'Session', !!background, !!muted, !!pinned, resolvedWindowId);
      pendingRequests.get(requestId).claimedBy = 'in-process';
      dispatched = true;
    } catch (err) {
      pendingRequests.delete(requestId);
      return { status: 500, error: err.message };
    }
  }

  // Headless host, nobody connected: the server opens it. The session is in
  // the list a UI gets when it connects, so it can be attached to later.
  if (!dispatched && HEADLESS) {
    const made = createSession({ cwd, requestId, launchAgent: agentId || undefined }, null);
    if (made.error) {
      pendingRequests.delete(requestId);
      return { status: 500, error: made.error };
    }
    pendingRequests.get(requestId).claimedBy = 'server';
    dispatched = true;
    serverDebugLog(`[open-tab] request=${requestId} opened headless as session ${made.id}`);
  }

  if (!dispatched) {
    pendingRequests.delete(requestId);
    const error = controlClients.size > 0
      ? 'No control client can take the tab (no controller and several clients connected)'
      : 'No Electron control client connected';
    return { status: 503, error };
  }

  return { requestId };
}

// API: open a new tab (used by orchestrators to spawn agent sessions).
// `agent` with `resume` (that agent's own session id) reopens an earlier
// session as a normal agent tab; `prompt` is said to the agent once it is up.
app.post('/api/open-tab', (req, res) => {
  const result = openTab(req.body || {});
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result);
});

// API: poll request status (session alive/dead)
app.get('/api/requests/:requestId/status', (req, res) => {
  const entry = pendingRequests.get(req.params.requestId);
  if (!entry) {
    return res.status(404).json({ error: 'Unknown requestId' });
  }

  let alive = false;
  if (entry.sessionId != null) {
    alive = ptyManager.sessions.has(entry.sessionId);
  } else {
    // Session not yet created — treat as alive (still starting)
    alive = true;
  }

  // claimed: true (a client acked / the session exists), false (nobody acked
  // within the grace period — the tab was not posted), null (still waiting).
  res.json({ requestId: req.params.requestId, sessionId: entry.sessionId, alive, ...openTabClaimStatus(entry) });
});

// API: rename a tab by session ID
app.post('/api/sessions/:id/rename', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid session ID' });
  if (!ptyManager.sessions.has(id)) return res.status(404).json({ error: 'Session not found' });

  const { title } = req.body || {};
  if (typeof title !== 'string') return res.status(400).json({ error: 'title must be a string' });
  const trimmed = title.trim().slice(0, 120);

  const windowId = sessionWindows.get(id) || null;
  const renameMsg = JSON.stringify({ type: 'rename-tab', sessionId: id, title: trimmed, windowId });
  let dispatched = false;
  for (const client of controlClients) {
    if (client.readyState === 1) { client.send(renameMsg); dispatched = true; }
  }
  if (!dispatched) return res.status(503).json({ error: 'No Electron control client connected' });

  res.json({ ok: true, sessionId: id, title: trimmed });
});

// API: kill a session by ID (used by orchestrator and Electron closeTab)
app.post('/api/sessions/:id/kill', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid session ID' });

  if (!ptyManager.sessions.has(id)) {
    return res.status(404).json({ error: 'Session not found' });
  }

  endSession(id);
  res.json({ ok: true, killed: id });
});

/**
 * Ask every desktop app to close the tab showing a session.
 * @param {number} id session id
 * @param {string|null} windowId the window it was last seen in
 * @returns {boolean} whether any app was told
 */
function sendCloseTab(id, windowId) {
  return sendToApps({ type: 'close-tab', sessionId: id, windowId });
}

// API: bring a session's tab to the front. For programs on this machine: it
// moves the user's screen.
app.post('/api/sessions/:id/focus', (req, res) => {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress)) return res.status(403).json({ error: 'local only' });
  const id = parseInt(req.params.id, 10);
  if (!ptyManager.sessions.has(id)) return res.status(404).json({ error: 'Session not found' });
  if (!sendToApps({ type: 'focus-tab', sessionId: id, windowId: sessionWindows.get(id) || null })) {
    return res.status(503).json({ error: 'No Electron control client connected' });
  }
  res.json({ ok: true });
});

// API: close the Electron tab hosting a session (also kills the PTY).
// Lets a Claude Code session running inside ai-tabs close its own tab via
// the session ID exposed in the CC_TABS_SESSION_ID env var.
app.post('/api/sessions/:id/close-tab', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid session ID' });

  const sessionExists = ptyManager.sessions.has(id);
  const windowId = sessionWindows.get(id) || null;

  if (sessionExists) closingSessions.add(id);
  const dispatched = sendCloseTab(id, windowId);

  // Kill the PTY ourselves ONLY when no control client will close the tab.
  // When a control client IS connected, its closeTab() handler tears the PTY
  // down atomically with the tab (via a 'kill' WS message). Killing the PTY
  // here first makes the renderer reconnect/respawn under a NEW session id
  // before Electron's async window._sessionId check resolves — so the check
  // matches the stale id, the tab is never closed, and the PTY just rotates.
  // When one IS connected, the server still kills it after a grace period,
  // so sessionKilled is true either way. Ids are never reused within a run,
  // so the timer cannot end a different session.
  if (sessionExists && !dispatched) endSession(id);
  if (sessionExists && dispatched) {
    setTimeout(() => {
      if (!ptyManager.sessions.has(id)) return;
      console.log(`[close-tab] session ${id}: no app closed its tab, ending it here`);
      endSession(id);
    }, CLOSE_TAB_KILL_GRACE_MS).unref();
  }

  if (!dispatched && !sessionExists) {
    return res.status(404).json({ error: 'Session not found and no control client connected' });
  }

  res.json({ ok: true, sessionId: id, tabClosed: dispatched, sessionKilled: sessionExists });
});

// API: the configured project roots, in display order
app.get('/api/project-roots', (req, res) => {
  res.json(projectRoots());
});

// API: list immediate subfolders of every project root (root order, then name)
app.get('/api/projects', (req, res) => {
  try {
    const folders = projectRootsLib.listProjects(projectRoots(), (cwd) => ({
      agent: projectAgents.getAgentFor(cwd),
      launchOptions: projectAgents.getLaunchOptionsFor(cwd),
    }));
    res.json(folders);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: create a new project folder in a chosen root (default: the first)
app.post('/api/projects', express.json(), (req, res) => {
  const { name, root: rootPath } = req.body || {};
  const result = sanitizeProjectName(name);
  if (!result.ok) {
    return res.status(400).json({ error: result.error });
  }
  const root = projectRootsLib.pickRoot(rootPath, projectRoots());
  if (!root) {
    return res.status(400).json({ error: 'Unknown project root' });
  }
  const { safeName } = result;
  const folderPath = path.join(root.path, safeName);

  // Belt-and-suspenders: ensure the resolved path stays inside the root.
  if (!path.resolve(folderPath).startsWith(root.path + path.sep)) {
    return res.status(400).json({ error: 'Invalid folder name' });
  }

  try {
    if (fs.existsSync(folderPath)) {
      return res.status(409).json({ error: 'Folder already exists', cwd: folderPath });
    }
    fs.mkdirSync(folderPath, { recursive: true });
    res.json({ name: safeName, cwd: folderPath, rootLabel: root.label, rootPath: root.path });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: rename a project folder (and migrate cwd-keyed stores)
app.patch('/api/projects', express.json(), (req, res) => {
  const { cwd, newName } = req.body || {};
  const src = resolveProjectChild(cwd);
  if (!src.ok) return res.status(400).json({ error: src.error });
  if (!fs.existsSync(src.folderPath) || !fs.statSync(src.folderPath).isDirectory()) {
    return res.status(404).json({ error: 'Folder not found' });
  }
  const nameResult = sanitizeProjectName(newName);
  if (!nameResult.ok) return res.status(400).json({ error: nameResult.error });
  // A rename never moves a folder between roots.
  const newPath = path.join(src.root.path, nameResult.safeName);
  if (newPath === src.folderPath) {
    return res.json({ ok: true, name: nameResult.safeName, cwd: newPath });
  }
  const open = sessionsInsideFolder(src.folderPath);
  if (open > 0) {
    return res.status(409).json({ error: `Close the ${open} open session(s) in this folder first` });
  }
  // Windows fs is case-insensitive: "foo" → "Foo" must not be blocked by existsSync.
  const caseOnly = newPath.toLowerCase() === src.folderPath.toLowerCase();
  if (!caseOnly && fs.existsSync(newPath)) {
    return res.status(409).json({ error: 'Folder already exists' });
  }
  try {
    fs.renameSync(src.folderPath, newPath);
    projectAgents.renameCwd(src.folderPath, newPath);
    storeMigrate.renameCwdInFavorites(FAVORITES_FILE, src.folderPath, newPath);
    storeMigrate.renameCwdInCategories(CATEGORIES_FILE, src.folderPath, newPath);
    res.json({ ok: true, name: nameResult.safeName, cwd: newPath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: move a project folder to the OS trash (and clean cwd-keyed stores)
app.delete('/api/projects', express.json(), (req, res) => {
  const src = resolveProjectChild((req.body || {}).cwd);
  if (!src.ok) return res.status(400).json({ error: src.error });
  if (!fs.existsSync(src.folderPath) || !fs.statSync(src.folderPath).isDirectory()) {
    return res.status(404).json({ error: 'Folder not found' });
  }
  const open = sessionsInsideFolder(src.folderPath);
  if (open > 0) {
    return res.status(409).json({ error: `Close the ${open} open session(s) in this folder first` });
  }
  try {
    trashDirSync(src.folderPath);
    projectAgents.removeCwd(src.folderPath);
    storeMigrate.removeCwdFromFavorites(FAVORITES_FILE, src.folderPath);
    storeMigrate.removeCwdFromCategories(CATEGORIES_FILE, src.folderPath);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Get the last non-empty line of plain-text output for a session.
 */
function getLastLine(sessionId) {
  const output = ptyManager.getRecentOutputPlain(sessionId);
  if (!output) return '';
  const lines = output.split('\n').filter(l => l.trim());
  return lines.length > 0 ? lines[lines.length - 1].trim().slice(0, 200) : '';
}

function sessionListForControl() {
  return ptyManager.listSessions().map(s => {
    const saved = tabStore.get(s.id);
    return {
      id: s.id, cwd: s.cwd, windowId: sessionWindows.get(s.id) || null,
      agentId: s.agentId, instance: sessionInstances.get(s.id) || null,
      // How its tab last looked, so an app picking the session up (after its
      // window was reopened) shows it the same way.
      title: saved ? saved.title : null, pinned: !!(saved && saved.pinned), muted: !!(saved && saved.muted),
    };
  });
}

// Hand control to ws: revoke the previous holder (if any), grant the new one.
// Also cancels a pending disconnect-failover — a reconnecting claimant wins.
function grantControl(ws) {
  if (controllerGraceTimer) { clearTimeout(controllerGraceTimer); controllerGraceTimer = null; }
  const prev = controllerAlive() && controllerClient !== ws ? controllerClient : null;
  controllerClient = ws;
  if (prev) prev.send(JSON.stringify({ type: 'control-revoked', by: ws._controlAddr }));
  ws.send(JSON.stringify({ type: 'control-granted', sessions: sessionListForControl() }));
  serverDebugLog(`[control] control granted to ${ws._controlAddr}${prev ? `, revoked from ${prev._controlAddr}` : ''}`);
}

/**
 * Start a session: the body of the WebSocket 'create' message, callable
 * without a socket so a headless host can open a tab nobody is looking at.
 * `ws` is the creating client, or null. Returns { id } or { error }.
 */
function createSession(msg, ws) {
  const fail = (message) => {
    if (ws) ws.send(JSON.stringify({ type: 'error', message }));
    return { error: message };
  };
  // A bad cwd makes node-pty throw synchronously, and an uncaught throw
  // here takes down the server and every live session with it. Checked
  // first, so a request that fails here keeps its command for a retry.
  if (msg.cwd && !isExistingDir(msg.cwd)) {
    return fail(`Folder not found: ${msg.cwd}`);
  }
  if (restartingForUpdate) return fail(RESTARTING_ERROR);
  const nextId = ptyManager.nextId;
  // Only an open-tab request may auto-type a command, and only once.
  const command = takeRequestCommand(msg.requestId);
  const launch = takeRequestLaunch(msg.requestId);
  // Checked here as well as when the tab was asked for: two requests for one
  // agent session can both be on their way, and two agents on one session
  // would write the same transcript.
  if (launch && launch.resume && sessionRunning(launch.resume) !== null) {
    return fail('That agent session is already open in another tab');
  }
  // Orchestrators may re-export CC_TABS_SESSION_ID (some put a
  // UUID there), so hooks route by AI_TABS_TAB_ID, which only we set.
  const extraEnv = { CC_TABS_SESSION_ID: String(nextId), [commandLaunch.TAB_ID_ENV]: String(nextId) };
  // Names this tab, not the window it starts in, so the server resolves it
  // to wherever the tab is when the caller asks (it may be dragged away).
  extraEnv.CC_TABS_WINDOW_ID = tabWindowToken(nextId);

  // A raw command that starts Claude (open-tab API) is treated like a
  // registry launch: Claude's env, detection, hooks and status line.
  const commandAgent = commandLaunch.commandLaunchesClaude(command) ? agents.getAgent('claude') : null;

  // Resolve the agent up front so its env vars apply to the PTY itself.
  // A request's command replaces the agent launch, as it always has.
  let launchAgent = null;
  if (!command && (msg.launchAgent || msg.launchClaude)) {
    const requestedId = msg.launchAgent || 'claude';
    launchAgent = agents.getAgent(requestedId)
      || agents.getAgent(readSettings().defaultAgent)
      || agents.getAgent('claude');
    if (!agents.getAgent(requestedId)) {
      // Another agent cannot pick up this one's session.
      if (launch && launch.resume) return fail(`Unknown agent '${requestedId}': nothing to resume`);
      console.warn(`[agents] Unknown agent '${requestedId}' — falling back to '${launchAgent.id}'`);
    }
    // Base env plus any enabled launch options (Settings default,
    // overridden per project) — e.g. Claude Code's fullscreen mode.
    Object.assign(extraEnv, agents.resolveLaunchEnv(
      launchAgent.id,
      launchOptionsFor(launchAgent.id, msg.cwd || null)
    ));
  }

  if (commandAgent) {
    Object.assign(extraEnv, agents.resolveLaunchEnv(
      commandAgent.id,
      launchOptionsFor(commandAgent.id, msg.cwd || null)
    ));
  }
  const detectionAgent = launchAgent || commandAgent;

  let created;
  try {
    created = ptyManager.create(
    msg.cwd || null,
    (data) => {
      lastOutputAt.set(id, Date.now());
      readyTyper.output(id, data);
      broadcastToSession(id, { type: 'data', data });
    },
    (exitCode) => {
      broadcastToSession(id, { type: 'exit', exitCode });
      // A tab opened to run a plain command (an orchestrator) goes away with
      // it: its final screen is not worth a tab left open. One that ran an
      // agent stays, so its last answer can be read before closing it.
      if (command && !commandAgent) sendCloseTab(id, sessionWindows.get(id) || null);
      sessionWindows.delete(id);
      sessionInstances.delete(id);
      tabStore.ended(id);
      lastOutputAt.delete(id);
      readyTyper.end(id);
      agentState.forget(id);
      attentionManager.settled(id);
      const unsaid = firstPrompts.get(id);
      if (unsaid) { clearTimeout(unsaid.timer); firstPrompts.delete(id); }
      closingSessions.delete(id);
      tabOwners.forget(id);
      notifySessionsChanged();
      statusline.unregister(id);
      media.endSession(id);
    },
    () => {
      broadcastToSession(id, { type: 'idle', sessionId: id });
    },
    msg.cols || 120,
    msg.rows || 30,
    extraEnv,
    detectionAgent ? detectionAgent.detection : {},
    {
      // Remembered so a UI restart can restore the tab's agent identity
      // (its colored dot) without re-launching anything.
      agentId: detectionAgent ? detectionAgent.id : null,
    }
    );
  } catch (err) {
    console.error(`[ws-create] could not start a shell in ${msg.cwd || '(home)'}: ${err.message}`);
    return fail(`Could not start a shell: ${err.message}`);
  }
  const { id } = created;
  if (msg.windowId) {
    sessionWindows.set(id, String(msg.windowId));
    serverDebugLog(`[ws-create] session=${id} windowId=${msg.windowId}`);
  } else {
    serverDebugLog(`[ws-create] session=${id} NO windowId in create message`);
  }
  if (typeof msg.instance === 'string' && msg.instance) sessionInstances.set(id, msg.instance.slice(0, 64));
  if (ws) {
    getClientsForSession(id).add(ws);
    tabOwners.set(id, ws._client);
  }
  clearOrphanTimer(id);
  // A raw command that starts Claude is saved as a Claude tab: its hooks
  // report the session id, so it can come back as a normal agent tab.
  tabStore.add(id, { cwd: msg.cwd || null, agentId: detectionAgent ? detectionAgent.id : null });
  statusline.register(id, { agent: detectionAgent, cwd: msg.cwd || null });
  statusline.pushSoon(id);
  // PTY ids restart at 1 per server process: drop any media an earlier
  // process left under this id before its hooks can fire.
  media.beginSession(id);
  if (launch && launch.resume) {
    // Known before the agent's first hook: if this run dies in the next few
    // seconds too, the tab is still one that can be reopened.
    agentState.noteSessionId(id, launch.resume);
    if (launch.prompt) tabStore.setAgent(id, { state: agentState.WORKING });
    tabStore.restored(launch.resume);
    restoreAsked.delete(launch.resume);
  }
  if (ws) {
    ws.send(JSON.stringify({ type: 'created', sessionId: id, boot: BOOT_ID, agentId: detectionAgent ? detectionAgent.id : null }));
    ws.send(JSON.stringify(ownerMessage(id)));
  }
  notifySessionsChanged();

  // Link requestId → sessionId for open-tab API polling
  if (msg.requestId && pendingRequests.has(msg.requestId)) {
    pendingRequests.get(msg.requestId).sessionId = id;
  }

  // Auto-type command if provided (e.g., from open-tab API). The shell exits
  // with it, so the session ends however the command does.
  if (command) {
    const typed = commandAgent
      ? commandWithHooks(command, commandAgent)
      : command;
    readyTyper.type(id, commandLaunch.endShellAfter(typed, PTY_SHELL) + ENTER);
  } else if (launchAgent) {
    if (!launchAgent.installed) {
      setTimeout(() => broadcastToSession(id, {
        type: 'data',
        data: `\r\n\x1b[33m[ai-tabs] '${launchAgent.command}' not found on PATH — install it or pick another agent on the landing page.\x1b[0m\r\n`,
      }), 600);
    } else {
      const currentSettings = readSettings();
      const permissionProfileId = currentSettings.agentPermissions
        ? currentSettings.agentPermissions[launchAgent.id]
        : null;
      const cmd = buildAgentCommand(
        launchAgent,
        msg.agentArgs || msg.claudeArgs,
        msg.agentBypass === true,
        permissionProfileId
      ).replace(/\n$/, (launch && launch.resume ? ` ${agents.resumeArgs(launchAgent.id, launch.resume)}` : '')
        + statuslineHookArgs(launchAgent) + '\n');
      readyTyper.type(id, cmd.replace(/\n$/, ENTER));
      if (launch && launch.prompt) {
        const giveUp = setTimeout(() => firstPrompts.delete(id), PROMPT_GIVE_UP_MS);
        giveUp.unref();
        firstPrompts.set(id, { prompt: launch.prompt, timer: giveUp });
      }
      if (msg.cwd) projectAgents.recordIfUnset(msg.cwd, launchAgent.id);
    }
  }
  return { id };
}

// WebSocket: each connection can create OR attach to a session
wss.on('connection', (ws, req) => {
  // Authenticate remote WebSocket connections
  if (!authenticateWs(req)) {
    ws.close(4001, 'Unauthorized');
    return;
  }

  const wsAddr = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const isLocalWs = wsAddr === '127.0.0.1' || wsAddr === '::1';

  let sessionId = null;
  // Self-declared identity; pages that predate it share one per address.
  ws._client = normalizeClient(null, `anon:${wsAddr}`);
  const adoptClient = (raw) => {
    if (raw) ws._client = normalizeClient(raw, ws._client.id);
  };

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {
      case 'register-control': {
        // Allowed for any authenticated connection (localhost or remote with valid key).
        controlClients.add(ws);
        retention.setAppConnected(true);
        setTimeout(() => attentionManager.replay(), REPLAY_ATTENTION_MS).unref();
        if (typeof msg.instance === 'string' && msg.instance) ws._instance = msg.instance.slice(0, 64);
        // A window on this machine names its process, so the server can tell
        // a window that died from one that only lost its connection. Never
        // taken from a remote app: nothing it says may start a process here.
        if (isLocalWs && msg.app && Number.isInteger(msg.app.pid) && msg.app.pid > 0) ws._appPid = msg.app.pid;
        ws._controlLocal = isLocalWs;
        ws._controlAddr = isLocalWs ? 'local' : wsAddr;

        // A reclaim (as opposed to a fresh connect to an idle server) shows up
        // in one of two ways depending on whether the old controller's close
        // event has been processed yet: a stale-but-non-null controllerClient
        // (close still pending) or a running failover grace timer (close done).
        const staleController = controllerClient != null && controllerClient.readyState !== 1;
        const graceWasPending = controllerGraceTimer != null;
        if (!controllerAlive()) controllerClient = ws;
        const isController = controllerClient === ws;
        serverDebugLog(`[control] client registered addr=${ws._controlAddr} controller=${isController}, active sessions=${ptyManager.sessions.size}`);
        ws.send(JSON.stringify({
          type: 'control-ready',
          sessions: sessionListForControl(),
          isPrimary: isController,
          controller: isController ? null : { by: controllerClient._controlAddr },
          boot: BOOT_ID,
          // Saved tabs about to be reopened here: the app skips its own
          // start-up tabs (favorites) so no project opens twice.
          restoring: tabStore.pending().length,
        }));
        // A claiming registrant (a freshly launched window) preempts the
        // current holder — newest wins, uniformly for local and remote.
        // Remote registrants preempt without asking, as before, or reclaim a
        // just-vacated slot; both must go through grantControl so a pending
        // failover is cancelled. A fresh connect to a genuinely idle slot
        // (no prior controller in sight) needs no grant: control-ready
        // already said isPrimary:true.
        const wantsControl = msg.claim === true || !isLocalWs;
        if (wantsControl && (!isController || graceWasPending || staleController)) {
          grantControl(ws);
        }
        restorePendingTabs();
        break;
      }

      case 'claim-control': {
        if (!controlClients.has(ws)) break;
        grantControl(ws);
        break;
      }

      case 'control-windows': {
        // The window ids this Electron instance currently owns, so open-tab
        // can go straight to the owner or fall back when the window is gone.
        if (!controlClients.has(ws) || !Array.isArray(msg.windowIds)) break;
        ws._windowIds = msg.windowIds.map(String);
        break;
      }

      case 'close-window': {
        // A window was closed on purpose: end the sessions its tabs opened.
        // Scoped to the sending app's own sessions, so a same-numbered window
        // of another app is never touched; a tab someone else drives lives on.
        if (!controlClients.has(ws) || !ws._instance || msg.windowId == null) break;
        const closer = normalizeClient(msg.client, ws._client.id);
        for (const [id, wId] of [...sessionWindows]) {
          if (wId !== String(msg.windowId) || sessionInstances.get(id) !== ws._instance) continue;
          if (!tabOwners.mayDrive(id, closer)) continue;
          endSession(id);
        }
        break;
      }

      case 'tab-closed': {
        // A tab was closed by hand. Its page sends a kill of its own, but one
        // that was reconnecting or hung could not (lib/tab-close.js).
        if (!controlClients.has(ws) || !Number.isInteger(msg.sessionId)) break;
        // Handled right here, whichever way it goes: the app can forget it.
        ws.send(JSON.stringify({ type: 'tab-closed-ack', sessionId: msg.sessionId }));
        if (msg.boot && msg.boot !== BOOT_ID) break; // an id of an earlier server process
        if (!ptyManager.sessions.has(msg.sessionId)) break; // the page's kill got through
        if (!tabOwners.mayDrive(msg.sessionId, normalizeClient(msg.client, ws._client.id))) {
          serverDebugLog(`[tab-close] session=${msg.sessionId} kept: someone else drives it`);
          break;
        }
        serverDebugLog(`[tab-close] session=${msg.sessionId} ended on the app's report`);
        endSession(msg.sessionId);
        break;
      }

      case 'tab-layout': {
        // How this app shows its tabs (title, pinned, muted, order), saved
        // with each so a reopened tab looks the way it did. An app speaks
        // only for the sessions its own tabs opened or took over.
        if (!controlClients.has(ws) || !ws._instance || !Array.isArray(msg.tabs)) break;
        for (const item of msg.tabs.slice(0, MAX_LAYOUT_TABS)) {
          const id = item && Number.isInteger(item.sessionId) ? item.sessionId : null;
          if (id === null || sessionInstances.get(id) !== ws._instance) continue;
          tabStore.setLayout(id, item);
        }
        break;
      }

      case 'open-tab-ack': {
        // The instance that actually opened an open-tab request says so.
        if (!controlClients.has(ws)) break;
        const entry = pendingRequests.get(msg.requestId);
        if (!entry || entry.claimedBy != null) break;
        entry.claimedBy = ws._controlAddr;
        entry.claimedWindowId = msg.windowId != null ? String(msg.windowId) : null;
        serverDebugLog(`[open-tab] request=${msg.requestId} claimed by ${ws._controlAddr} window=${entry.claimedWindowId}`);
        break;
      }

      case 'window-shown': {
        const ack = controlClients.has(ws) && shownAcks.get(msg.id);
        if (ack) ack(msg.ok === true);
        break;
      }

      case 'leaving': {
        // The app is going away on purpose (restart, Windows shutting down):
        // its window must not be reopened.
        if (!controlClients.has(ws)) break;
        ws._leaving = typeof msg.reason === 'string' ? msg.reason.slice(0, 32) : 'leaving';
        if (ws._leaving === 'session-end' && ws._controlLocal) {
          // Windows ends the shells before the server: the tabs were open.
          shuttingDown = true;
          tabStore.freeze();
        }
        break;
      }

      case 'release-control': {
        ws._leaving = 'quit';
        // Sent by an Electron instance on quit. The server decides: transfer
        // control to a surviving peer, or — only for a sole local controller —
        // shut everything down (today's quit-the-app behavior).
        const others = [...controlClients].filter(c => c !== ws && c.readyState === 1);
        const wasController = controllerClient === ws;
        const shutdown = wasController && ws._controlLocal === true && others.length === 0;
        ws.send(JSON.stringify({ type: 'release-ack', shutdown }));
        if (shutdown) {
          serverDebugLog('[control] sole local controller released — shutting down');
          shutdownServer();
          break;
        }
        if (wasController && others.length > 0) {
          grantControl(others.find(c => c._controlLocal) || others[0]);
        } else if (wasController) {
          controllerClient = null; // remote sole controller quitting: slot empties, server lives on
        }
        break;
      }

      case 'create': {
        adoptClient(msg.client);
        const made = createSession(msg, ws);
        if (made.id != null) sessionId = made.id;
        break;
      }

      case 'attach': {
        // Mobile/remote client attaching to an existing session
        const targetId = parseInt(msg.sessionId);
        const otherServer = typeof msg.boot === 'string' && msg.boot && msg.boot !== BOOT_ID;
        if (otherServer || !ptyManager.sessions.has(targetId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Session not found' }));
          break;
        }

        adoptClient(msg.client);
        // Detach from any previous session
        if (sessionId != null) {
          ownerSocketLeft(sessionId, ws);
          const prevClients = sessionClients.get(sessionId);
          if (prevClients) {
            prevClients.delete(ws);
            if (prevClients.size === 0) startOrphanTimer(sessionId);
          }
        }

        sessionId = targetId;
        getClientsForSession(targetId).add(ws);
        clearOrphanTimer(targetId);
        // A tab in a desktop app took over a session whose own app is gone
        // (it crashed and this one replaced it): the session is this app's
        // now, so closing its window ends it.
        if (typeof msg.instance === 'string' && msg.instance && !instanceConnected(sessionInstances.get(targetId))) {
          sessionInstances.set(targetId, msg.instance.slice(0, 64));
          if (msg.windowId != null) sessionWindows.set(targetId, String(msg.windowId));
        }
        const owner = tabOwners.get(targetId);
        if (owner && owner.id === ws._client.id) tabOwners.cancelRelease(targetId);
        statusline.pushSoon(targetId, 300);

        // Send plain-text scrollback inside 'attached' so client can write it
        // before the [Reconnected] banner — raw escape sequences break on a fresh xterm.
        //
        // Except on the alternate screen: there the ring buffer is cursor-addressed
        // redraw fragments, so stripping the escapes linearises it into nonsense
        // that lands on top of whatever the app paints next. Send nothing and let
        // the repaint below reconstruct the screen.
        const onAltScreen = ptyManager.isAltScreen(targetId);
        const scrollback = onAltScreen ? '' : (ptyManager.getRecentOutputPlain(targetId) || '');
        const info = ptyManager.getSessionInfo(targetId);
        ws.send(JSON.stringify({ type: 'attached', sessionId: targetId, boot: BOOT_ID, info, scrollback, altScreen: onAltScreen }));
        ws.send(JSON.stringify(ownerMessage(targetId)));

        // Nudge after the client's own fit()/resize has landed, so the app
        // repaints at the size this client actually has rather than the previous
        // one's. Costs a spurious non-idle blip on the session — acceptable for a
        // one-shot on attach, which is a tab somebody is looking at.
        setTimeout(() => ptyManager.forceRepaint(targetId), REPAINT_AFTER_ATTACH_DELAY);
        break;
      }

      case 'data': {
        if (sessionId == null) break;
        if (restartingForUpdate) break;
        if (tabOwners.drive(sessionId, ws._client)) {
          lastInputAt = Date.now();
          ptyManager.write(sessionId, msg.data);
        } else {
          ws.send(JSON.stringify({ ...ownerMessage(sessionId), blocked: true }));
        }
        break;
      }

      case 'resize': {
        // Only the driver sizes the PTY; watchers render at its size.
        if (sessionId == null || !msg.cols || !msg.rows) break;
        if (!tabOwners.mayDrive(sessionId, ws._client)) break;
        const session = ptyManager.sessions.get(sessionId);
        const changed = session && (session.cols !== msg.cols || session.rows !== msg.rows);
        ptyManager.resize(sessionId, msg.cols, msg.rows);
        if (changed) {
          const sizeMsg = JSON.stringify({ type: 'size', sessionId, cols: msg.cols, rows: msg.rows });
          for (const c of sessionClients.get(sessionId) || []) {
            if (c !== ws && c.readyState === 1) c.send(sizeMsg);
          }
        }
        break;
      }

      case 'identify': {
        adoptClient(msg.client);
        tabOwners.rename(ws._client);
        break;
      }

      case 'claim-tab': {
        if (sessionId != null && ptyManager.sessions.has(sessionId)) tabOwners.claim(sessionId, ws._client);
        break;
      }

      case 'update-window-id': {
        // Tab moved to a different Electron window — update the mapping
        if (sessionId != null && msg.windowId != null) {
          sessionWindows.set(sessionId, String(msg.windowId));
        }
        break;
      }

      case 'kill': {
        // Explicit kill request (desktop tab close). Closing a tab someone
        // else drives only detaches this client; the session lives on.
        if (sessionId != null && !tabOwners.mayDrive(sessionId, ws._client) && !closingSessions.has(sessionId)) {
          ownerSocketLeft(sessionId, ws);
          const clients = sessionClients.get(sessionId);
          if (clients) clients.delete(ws);
          sessionId = null;
          break;
        }
        if (sessionId != null) {
          endSession(sessionId);
          sessionId = null;
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    if (controlClients.has(ws)) windowLost(ws);
    controlClients.delete(ws);
    if (![...controlClients].some((c) => c.readyState === 1)) retention.setAppConnected(false);
    if (ws === controllerClient) {
      controllerClient = null;
      serverDebugLog('[control] controller disconnected — starting failover grace timer');
      if (controllerGraceTimer) clearTimeout(controllerGraceTimer);
      controllerGraceTimer = setTimeout(() => {
        controllerGraceTimer = null;
        if (controllerAlive()) return; // someone claimed in the meantime
        const candidates = [...controlClients].filter(c => c.readyState === 1);
        if (candidates.length === 0) return; // slot stays empty; next register claims
        grantControl(candidates.find(c => c._controlLocal) || candidates[0]);
      }, CONTROLLER_FAILOVER_GRACE_MS);
    }
    if (sessionId != null) {
      ownerSocketLeft(sessionId, ws);
      const clients = sessionClients.get(sessionId);
      if (clients) {
        clients.delete(ws);
        if (clients.size === 0) {
          // No more clients — start orphan timer instead of killing immediately
          startOrphanTimer(sessionId);
        }
      }
    }
  });
});

// /api fallbacks — mounted after every /api route so clients always get JSON.
// See lib/api-errors.js for why this matters.
app.use('/api', apiNotFound(APP_VERSION));
app.use('/api', apiErrorHandler());

process.on('SIGINT', () => {
  tabStore.clear();
  ptyManager.killAll();
  server.close();
  process.exit(0);
});

const VERSION_TIMEOUT_MS = 3 * 1000;

/**
 * Version of the server already listening on PORT, or null if it can't be
 * reached or is too old to report one. Used to detect a server left running
 * across an upgrade — it keeps serving the routes it booted with, so a newer
 * UI talking to it gets 404s for anything added since.
 */
async function runningServerVersion() {
  try {
    // Bounded: a server that holds the port but never replies must not keep
    // this process waiting; it exits so its starter can tell.
    const res = await fetch(`http://localhost:${PORT}/api/version`, { signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) });
    if (!res.ok) return null;
    return (await res.json()).version || null;
  } catch {
    return null;
  }
}

function startServer() {
  return new Promise((resolve, reject) => {
    // Suppress WSS error when server fails (it mirrors the server error)
    wss.on('error', () => {});
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        runningServerVersion().then((version) => {
          const stale = version !== APP_VERSION;
          if (stale) {
            console.warn(
              `Port ${PORT} is held by an ai-tabs server running ${version || 'an unknown version'}, `
              + `but this build is ${APP_VERSION}. That server will keep serving its old routes — `
              + `quit ai-tabs completely (or kill that process) so it restarts on the current code.`
            );
          } else {
            console.log(`Port ${PORT} already in use, reusing existing server`);
          }
          resolve({ port: PORT, reused: true, stale, runningVersion: version });
        });
      } else {
        reject(err);
      }
    });
    server.listen(PORT, BIND_HOST, () => {
      console.log(`ai-tabs running at http://localhost:${PORT}`);
      if (!hasPassword()) {
        console.log('Remote access password not set — open ai-tabs and set one in Settings to enable remote access.');
      }
      resolve({ port: PORT, reused: false });
    });
  });
}

module.exports = { reapUnwatchedSessions, restorePendingTabs, tabStore, startServer, setTabOpener, setOnSettingsChanged, ptyManager, PORT, pushNotifier, sanitizeProjectName, resolveProjectChild, projectRoots, RESOLVED_PROJECTS_ROOT, buildAgentCommand, buildOpenTabMessage, serializeAgent, pickDisplayIps };

if (require.main === module) {
  // Last line of defense: the detached server holds every live session, so a
  // stray throw is logged, not allowed to kill them all.
  process.on('uncaughtException', (err) => {
    console.error('[server] uncaught exception:', err);
    serverDebugLog(`[server] uncaught exception: ${err && err.stack}`);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[server] unhandled rejection:', reason);
  });
  startServer().then(({ reused }) => {
    if (reused) {
      // Another server is already running — this spawned instance exits cleanly.
      console.log(`Port ${PORT} already in use — deferring to running server`);
      process.exit(0);
    }
    // This process owns the port: take over the saved tab list. What the last
    // run left open (it died, the machine restarted, or it restarted itself
    // for an update) is reopened as soon as there is an app to open it in.
    const { pending, planned, problem } = tabStore.begin((agentId, id) => !!agents.resumeArgs(agentId, id));
    if (problem) recoveryLog.record('tab-list-damaged', `${TABS_FILE}: ${problem}`);
    if (pending.length > 0) {
      recoveryLog.record('restore-planned', `${pending.length} saved tab(s) to reopen${planned ? ' after a planned restart' : ''}`);
    }
    capabilities.push('restore-tabs');
    setInterval(checkForInstalledUpdate, updateRestart.CHECK_MS).unref();
    if (HEADLESS) restorePendingTabs();
  }).catch((err) => {
    console.error('Failed to start server:', err);
    recoveryLog.record('server-listen-failed', err);
    process.exit(1);
  });
}
