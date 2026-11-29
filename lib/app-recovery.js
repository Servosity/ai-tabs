/**
 * Bringing the desktop app back by itself. The server owns the terminals and
 * outlives the window, so it is the one that notices the window is gone and
 * opens it again; the reopened window finds its sessions still running and
 * attaches to them.
 *
 * Only a window on this machine that the server watched die is reopened:
 * - it registered from this machine with its process id (a remote app's
 *   disconnect never starts anything here);
 * - it did not say it was leaving (quit, restart, Windows shutting down);
 * - its process is really gone, not merely disconnected;
 * - and not more than a few times an hour, so a window that dies on start
 *   does not loop.
 */

const HOUR_MS = 60 * 60 * 1000;
const MAX_RELAUNCHES_PER_HOUR = 3;
// Long enough for a window that only lost its socket to come back by itself.
const RELAUNCH_DELAY_MS = Number(process.env.AI_TABS_RELAUNCH_DELAY_MS || 10 * 1000);
// The id of this machine's own server in the app's server list (lib/servers.js).
const LOCAL_SERVER_ARG = '--server=local';
// Tells the app it was started by the server, not a person: it must not stop
// to ask anything.
const RECOVERED_ARG = '--recovered';
// Set on the server so the Electron binary runs as Node; a window started
// with it would be a Node process too.
const RUN_AS_NODE_ENV = 'ELECTRON_RUN_AS_NODE';

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** At most `max` passes per `windowMs`; a refused attempt is not counted. */
function createRateLimit({ max = MAX_RELAUNCHES_PER_HOUR, windowMs = HOUR_MS, now = () => Date.now() } = {}) {
  let times = [];
  return {
    allow() {
      times = times.filter((t) => now() - t < windowMs);
      if (times.length >= max) return false;
      times.push(now());
      return true;
    },
  };
}

/**
 * Can this server process start the app? Only when it is itself the app's
 * Electron binary (run as Node): then process.execPath is the app.
 */
function canLaunchApp(versions = process.versions) {
  return typeof versions.electron === 'string';
}

/** How to start the app's window from the server process. */
function appLaunchSpec({ execPath = process.execPath, appDir, env = process.env, extraArgs = [] }) {
  const cleanEnv = { ...env };
  delete cleanEnv[RUN_AS_NODE_ENV];
  return {
    command: execPath,
    args: [appDir, LOCAL_SERVER_ARG, RECOVERED_ARG, ...extraArgs],
    options: { cwd: appDir, detached: true, stdio: 'ignore', env: cleanEnv },
  };
}

/**
 * Should the window whose connection just closed be reopened now?
 * @returns {string|null} why not, or null to go ahead
 */
function relaunchBlocker({ leaving, pid, isAlive = pidAlive, localAppConnected, sessions, shuttingDown }) {
  if (leaving) return `it left on purpose (${leaving})`;
  if (shuttingDown) return 'the server is shutting down';
  if (!Number.isInteger(pid)) return 'it was not a window on this machine';
  if (localAppConnected) return 'another window on this machine is connected';
  if (isAlive(pid)) return 'its process is still running';
  if (sessions === 0) return 'no sessions are running';
  return null;
}

module.exports = {
  createRateLimit, canLaunchApp, appLaunchSpec, relaunchBlocker, pidAlive,
  RELAUNCH_DELAY_MS, MAX_RELAUNCHES_PER_HOUR, RECOVERED_ARG, LOCAL_SERVER_ARG,
};
