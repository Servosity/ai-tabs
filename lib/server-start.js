/**
 * Starting this machine's own server and waiting until it answers.
 *
 * On a busy boot the server can need far longer than usual, and it is
 * detached: it finishes starting whether or not anyone is still waiting. So
 * the wait never gives up by itself. It says when it is taking long, says why
 * when it looks broken, and goes on the moment /api/health answers.
 *
 * Nothing here ends a server process: the one that answers owns the live
 * terminals. Only a process that has already exited is replaced.
 */

const POLL_MS = 100;
const SLOW_AFTER_MS = 3 * 1000;    // past this the user is shown that it is starting
const FAILED_AFTER_MS = 60 * 1000; // past this they are shown why, while it keeps trying
const FAILED_POLL_MS = 1000;
const PROBE_TIMEOUT_MS = 3 * 1000; // a port that accepts but never replies must not hold a probe
const MIN_PROBE_TIMEOUT_MS = 100;
// A server that keeps dying is started again less and less often.
const FIRST_RESPAWN_DELAY_MS = 500;
const MAX_RESPAWN_DELAY_MS = 60 * 1000;
// A new process running this long is no longer expected to die like the last.
const SETTLED_MS = 5 * 1000;
// server.js exits with this when another server already holds the port.
const DEFERRED_EXIT_CODE = 0;

/** setTimeout as a promise that an abort ends early. */
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done);
  });
}

/**
 * Start a server process once and log what becomes of it.
 * @param {object} opts
 * @param {() => import('child_process').ChildProcess} opts.spawnServer
 * @param {(kind: string, detail: object) => void} opts.log
 * @param {() => number} opts.now
 * @param {number} [opts.attempt]
 * @returns {{ startedAt: number, ended: null | { code?: number|null, signal?: string|null, error?: string } }}
 *   ended stays null while the process runs
 */
function launchServer({ spawnServer, log, now, attempt = 1 }) {
  const launch = { startedAt: now(), ended: null };
  const end = (how) => {
    if (launch.ended) return; // 'exit' may or may not follow 'error'
    launch.ended = how;
    log('server-exited', { attempt, ...how, afterMs: Math.round(now() - launch.startedAt) });
  };
  try {
    const child = spawnServer();
    child.once('error', (err) => end({ error: err.message }));
    child.once('exit', (code, signal) => end({ code, signal }));
    log('server-start', { attempt, pid: child.pid });
  } catch (err) {
    end({ error: err.message });
  }
  return launch;
}

/** Why there is no server yet, in words for the screen and the log. */
function reasonFor(ended) {
  if (!ended) return 'The server was started but has not answered yet.';
  if (ended.error) return `The server could not be started: ${ended.error}`;
  if (ended.code === DEFERRED_EXIT_CODE) return 'Something already holds the server\'s port, but it does not answer.';
  const how = ended.code == null ? `signal ${ended.signal}` : `exit code ${ended.code}`;
  return `The server stopped while starting (${how}).`;
}

/**
 * Start the server and wait for it, for as long as it takes.
 * @param {object} opts
 * @param {() => import('child_process').ChildProcess} opts.spawnServer
 * @param {(url: string, init: object) => Promise<{ok: boolean}>} opts.fetchImpl
 * @param {string} opts.url the server's address
 * @param {() => number} [opts.now]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [opts.sleep]
 * @param {(kind: string, detail: object) => void} opts.log
 * @param {(status: {phase: 'slow'|'failed', reason?: string}) => void} opts.onStatus
 *   'slow' once; 'failed' once the wait is long, and again when the reason changes
 * @param {AbortSignal} [opts.signal] the app is quitting
 * @returns {Promise<{tookMs: number, attempts: number}|null>} null when aborted
 */
async function startServer({
  spawnServer, fetchImpl, url, now = () => performance.now(), sleep = abortableSleep, log, onStatus, signal,
}) {
  const startedAt = now();
  const elapsed = () => now() - startedAt;
  let attempts = 0;
  let launch = null;
  let lastEnd = null; // how the latest process to exit did
  let respawnDelay = FIRST_RESPAWN_DELAY_MS;
  let respawnAt = null; // set once the current process is known to have exited
  let slow = false;
  let shownReason = null;

  const start = () => {
    attempts += 1;
    respawnAt = null;
    launch = launchServer({ spawnServer, log, now, attempt: attempts });
  };

  const answers = async () => {
    // Cut short so that the slow notice is not held up by a silent port.
    const timeout = slow ? PROBE_TIMEOUT_MS : Math.max(MIN_PROBE_TIMEOUT_MS, SLOW_AFTER_MS - elapsed());
    const signals = [AbortSignal.timeout(Math.ceil(timeout))];
    if (signal) signals.push(signal);
    try {
      return (await fetchImpl(`${url}/api/health`, { signal: AbortSignal.any(signals) })).ok;
    } catch {
      return false; // not listening yet: the normal case while it starts
    }
  };

  if (signal && signal.aborted) return null;
  start();
  for (;;) {
    // Read before the probe: a process that exits during it may have left the
    // port to a server this probe was too early for.
    const { ended } = launch;
    if (ended) lastEnd = ended;
    const ok = await answers();
    if (signal && signal.aborted) return null;
    if (ok) {
      const result = { tookMs: Math.round(elapsed()), attempts };
      log('server-up', result);
      return result;
    }

    if (ended && respawnAt === null) {
      respawnAt = now() + respawnDelay;
      respawnDelay = Math.min(respawnDelay * 2, MAX_RESPAWN_DELAY_MS);
    }
    if (!slow && elapsed() >= SLOW_AFTER_MS) {
      slow = true;
      onStatus({ phase: 'slow' });
    }
    const failed = elapsed() >= FAILED_AFTER_MS;
    if (failed) {
      // A process only just started says nothing yet: the last one's end does.
      const settled = !launch.ended && now() - launch.startedAt >= SETTLED_MS;
      const reason = reasonFor(settled ? null : lastEnd);
      if (shownReason === null) log('server-start-failed', { reason, attempts, waitedMs: Math.round(elapsed()) });
      if (reason !== shownReason) onStatus({ phase: 'failed', reason });
      shownReason = reason;
    }
    if (respawnAt !== null && now() >= respawnAt) start();
    await sleep(failed ? FAILED_POLL_MS : POLL_MS, signal);
    if (signal && signal.aborted) return null;
  }
}

module.exports = { startServer, launchServer, SLOW_AFTER_MS, FAILED_AFTER_MS };
