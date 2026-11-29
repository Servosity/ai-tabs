/**
 * Recovery from a GPU process crash.
 *
 * When the graphics driver resets (Windows TDR, Event 4101 "Display driver
 * stopped responding and has successfully recovered") Electron's GPU process
 * dies and Chromium starts a new one. The pages survive, but the views of a
 * BaseWindow are not recomposited by themselves and every terminal's WebGL
 * context is gone: the window shows white until it is closed and reopened,
 * though the server and its sessions never noticed.
 *
 * Once the new GPU process has had a moment to start, every view is repainted,
 * each tab drops its lost WebGL renderer (public/term-gpu.js) and the window's
 * views are raised again, which makes Electron composite them anew.
 */

// Chromium restarts the GPU process right away; this gives it time to come up
// before the views ask it to draw again. Several crashes in a burst (a driver
// reset can take the GPU process down more than once) end in one recovery.
const RECOVER_AFTER_MS = 1500;

function isGpuCrash(details) {
  return !!details && details.type === 'GPU' && details.reason !== 'clean-exit';
}

/**
 * @param {object} deps
 * @param {object} deps.app             Electron app (an EventEmitter)
 * @param {Function} deps.recover       repaints the windows; called once per burst
 * @param {Function} [deps.setTimer]
 * @param {Function} [deps.clearTimer]
 * @param {Function} [deps.log]
 */
function watchGpu({ app, recover, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {} }) {
  let timer = null;
  app.on('child-process-gone', (_e, details) => {
    if (!isGpuCrash(details)) return;
    log(`GPU process gone (${details.reason}, exit ${details.exitCode}); repainting in ${RECOVER_AFTER_MS} ms`);
    if (timer) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      try { recover(); } catch (e) { log(`GPU recovery failed: ${e && e.message}`); }
    }, RECOVER_AFTER_MS);
  });
}

module.exports = { watchGpu, isGpuCrash, RECOVER_AFTER_MS };
