const fs = require('fs');
const path = require('path');

/**
 * A trace for when the app dies. Two parts:
 *
 * - data/crash.log: one line per event worth having after the fact (a
 *   renderer or GPU process going away, an uncaught error, a display or power
 *   change, an earlier run that never said goodbye). Separate from debug.log,
 *   which is large and mostly control chatter.
 * - data/runs/<pid>.json: a marker each running app keeps while it is alive
 *   and removes when it quits. A marker whose process is gone means that run
 *   ended without quitting: a native crash, a kill, a power cut. The next
 *   start reports it, with the last time it was known alive.
 *
 * A native crash in the main process runs none of our code, so the marker is
 * the only thing here that can notice one. It is best effort: a dead run whose
 * pid Windows has since given to another live process stays unreported until
 * that process exits.
 */

const HEARTBEAT_MS = 60 * 1000;
const MARKER_EXT = '.json';

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists, just not ours to signal
  }
}

/** Never throws: this runs inside the uncaught-error handlers. */
function describe(detail) {
  try {
    if (detail == null) return '';
    if (detail instanceof Error) return detail.stack || detail.message;
    if (typeof detail === 'string') return detail;
    return JSON.stringify(detail);
  } catch {
    try { return String(detail); } catch { return '(unprintable)'; }
  }
}

/**
 * @param {object} opts
 * @param {string} opts.file crash log path
 * @param {string} opts.runsDir folder for the per-process run markers
 * @param {number} [opts.pid]
 * @param {() => number} [opts.now]
 * @param {(pid: number) => boolean} [opts.isAlive]
 */
function createCrashLog({ file, runsDir, pid = process.pid, now = Date.now, isAlive = pidAlive }) {
  const marker = path.join(runsDir, `${pid}${MARKER_EXT}`);
  let run = null;

  function record(kind, detail) {
    const line = `[${new Date(now()).toISOString()}] [${kind}] pid=${pid} ${describe(detail)}\n`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, line);
    } catch (err) {
      console.warn(`[crash-log] could not write ${file}: ${err.message}`);
    }
  }

  function writeMarker() {
    try {
      fs.mkdirSync(runsDir, { recursive: true });
      fs.writeFileSync(marker, JSON.stringify(run));
    } catch (err) {
      console.warn(`[crash-log] could not write ${marker}: ${err.message}`);
    }
  }

  /**
   * Markers left by runs whose process is gone. Each is claimed by renaming
   * it, so two apps starting together report a dead run once between them,
   * and a marker its owner removes mid-scan (a clean quit) is not a crash.
   */
  function takeUncleanRuns() {
    let names = [];
    try {
      names = fs.readdirSync(runsDir).filter((n) => n.endsWith(MARKER_EXT));
    } catch {
      return [];
    }
    const unclean = [];
    for (const name of names) {
      const oldPid = parseInt(name, 10);
      // Our own pid on someone else's marker is a reused pid, not a live run.
      if (oldPid !== pid && isAlive(oldPid)) continue;
      const claimed = path.join(runsDir, `${name}.claimed-${pid}`);
      try {
        fs.renameSync(path.join(runsDir, name), claimed);
      } catch {
        continue; // gone, or another starting app claimed it first
      }
      let previous = null;
      try {
        previous = JSON.parse(fs.readFileSync(claimed, 'utf8'));
      } catch {} // half-written by a run that died mid-write
      unclean.push(previous || { pid: oldPid });
      try { fs.unlinkSync(claimed); } catch {}
    }
    return unclean;
  }

  /**
   * Start this run's marker. Returns the runs that ended without quitting,
   * each already written to the crash log.
   * @param {object} info what to remember about this run (version, target)
   */
  function beginRun(info = {}) {
    const unclean = takeUncleanRuns();
    for (const previous of unclean) record('unclean-exit', previous);
    run = { pid, startedAt: now(), lastAlive: now(), ...info };
    writeMarker();
    return unclean;
  }

  /** Refresh the marker: the run was alive now, in this state. */
  function beat(state = {}) {
    if (!run) return;
    Object.assign(run, state, { lastAlive: now() });
    writeMarker();
  }

  /** This run is ending on purpose. */
  function endRun() {
    if (!run) return;
    run = null;
    try { fs.unlinkSync(marker); } catch {}
  }

  return { record, beginRun, beat, endRun };
}

/** A page address without its fragment: remote tabs carry their key there. */
function withoutFragment(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

const POWER_EVENTS = Object.freeze(['suspend', 'resume', 'lock-screen', 'unlock-screen']);
const DISPLAY_EVENTS = Object.freeze(['display-added', 'display-removed', 'display-metrics-changed']);

/**
 * Hook an Electron main process up to a crash log: local minidumps, lost
 * child processes, uncaught errors, the run marker and its heartbeat, and
 * display and power changes (the main process has died handling a display
 * change, so the ones leading up to a crash are worth having).
 *
 * Call before the app is ready: the crash reporter must start early.
 * @param {ReturnType<typeof createCrashLog>} crashLog
 * @param {object} electron the electron module
 * @param {object} opts
 * @param {object} opts.info remembered in the run marker
 * @param {() => object} opts.state live counts for each heartbeat
 * @param {(runs: object[]) => void} [opts.onUnclean] earlier runs that died, if any
 */
function watchElectron(crashLog, electron, { info = {}, state = () => ({}), onUnclean = () => {} } = {}) {
  const { app, crashReporter } = electron;
  try {
    // Dumps stay on this machine, under app.getPath('crashDumps').
    crashReporter.start({ uploadToServer: false });
  } catch (err) {
    crashLog.record('crash-reporter-failed', err);
  }

  // The monitor event only observes: Electron still answers an uncaught error
  // with its own dialog, which a plain 'uncaughtException' listener would
  // switch off, leaving a half-started app running with nothing on screen.
  process.on('uncaughtExceptionMonitor', (err) => crashLog.record('uncaught-exception', err));
  process.on('unhandledRejection', (reason) => crashLog.record('unhandled-rejection', reason));

  // Started now, not at ready: a crash during startup is still a crash.
  let dumps = '';
  try { dumps = app.getPath('crashDumps'); } catch {}
  const unclean = crashLog.beginRun({ ...info, dumps });
  if (unclean.length) onUnclean(unclean);

  // Windows logging off or shutting down ends the app without a quit, which
  // is not a crash. BaseWindow tab windows are hooked where they are made.
  app.on('browser-window-created', (_e, win) => win.on('session-end', () => crashLog.endRun()));

  app.on('render-process-gone', (_e, webContents, details) => {
    let url = '';
    try { url = withoutFragment(webContents.getURL()); } catch {}
    crashLog.record('render-process-gone', { reason: details.reason, exitCode: details.exitCode, url });
  });
  app.on('child-process-gone', (_e, details) => {
    crashLog.record('child-process-gone', {
      type: details.type, reason: details.reason, exitCode: details.exitCode,
      name: details.name, serviceName: details.serviceName,
    });
  });

  app.whenReady().then(() => {
    const timer = setInterval(() => {
      try { crashLog.beat(state()); } catch {}
    }, HEARTBEAT_MS);
    if (timer.unref) timer.unref();

    const { screen, powerMonitor } = electron;
    // The crash this was written for happens before any display event reaches
    // JavaScript, so what the displays looked like beforehand is the evidence.
    crashLog.record('displays', screen.getAllDisplays().map((d) => ({
      id: d.id, bounds: d.bounds, scale: d.scaleFactor,
    })));
    for (const event of DISPLAY_EVENTS) {
      screen.on(event, (_e, display, changed) => {
        crashLog.record(event, {
          id: display.id, bounds: display.bounds, scale: display.scaleFactor,
          changed, displays: screen.getAllDisplays().length,
        });
      });
    }
    for (const event of POWER_EVENTS) powerMonitor.on(event, () => crashLog.record(`power-${event}`));
  });

  app.on('will-quit', () => crashLog.endRun());
}

module.exports = { createCrashLog, watchElectron, withoutFragment, HEARTBEAT_MS };
