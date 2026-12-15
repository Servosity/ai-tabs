/**
 * Typing a command into a shell that has just started, once it is ready.
 *
 * What a shell is sent before it starts reading is lost: Git Bash loads its
 * profile and works out the git branch for its prompt, which can take well over
 * half a second, and the first characters of a command typed blind ("claude"
 * arriving as "laude") went nowhere. So the command waits until the shell has
 * printed something visible and then gone quiet for SETTLE_MS: that is its
 * prompt being drawn. Only visible text counts: ConPTY sends its own setup
 * sequences (\x1b[?9001h\x1b[?1004h) the moment the shell starts, then bash is
 * silent for about 400 ms more before its prompt. A shell that never prints
 * anything still gets the command after BACKSTOP_MS, and a session that ends
 * first is never written to.
 *
 * Usage (server.js): output(id, data) from the session's data handler, end(id)
 * from its exit handler, type(id, text) instead of a setTimeout around a write.
 */

const SETTLE_MS = 250;
const BACKSTOP_MS = 6000;
// Escape sequences (CSI, OSC, two-byte) and control characters: output made
// only of these draws nothing.
const INVISIBLE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]|[\x00-\x20\x7f]/g;

function visible(data) {
  return String(data).replace(INVISIBLE_RE, '').length > 0;
}

/**
 * @param {object} opts
 * @param {(id: number, text: string) => void} opts.write  into the session's PTY
 * @param {Function} [opts.setTimer]
 * @param {Function} [opts.clearTimer]
 * @param {number} [opts.settleMs]
 * @param {number} [opts.backstopMs]
 */
function createReadyTyper({
  write, setTimer = setTimeout, clearTimer = clearTimeout, settleMs = SETTLE_MS, backstopMs = BACKSTOP_MS,
}) {
  const waiting = new Map(); // id → { text, settle, backstop }

  function unref(timer) {
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop(id) {
    const w = waiting.get(id);
    if (!w) return null;
    clearTimer(w.settle);
    clearTimer(w.backstop);
    waiting.delete(id);
    return w;
  }

  function send(id) {
    const w = stop(id);
    if (w) write(id, w.text);
  }

  return {
    /** Type `text` into session `id` once its shell is ready. A second call replaces the first. */
    type(id, text) {
      stop(id);
      waiting.set(id, { text, settle: null, backstop: unref(setTimer(() => send(id), backstopMs)) });
    },
    /** The session printed something: once it shows text, wait for it to go quiet. */
    output(id, data) {
      const w = waiting.get(id);
      if (!w || (!w.settle && !visible(data))) return;
      clearTimer(w.settle);
      w.settle = unref(setTimer(() => send(id), settleMs));
    },
    /** The session ended: nothing is typed into it. */
    end(id) {
      stop(id);
    },
    pending(id) {
      return waiting.has(id);
    },
  };
}

module.exports = { createReadyTyper, visible, SETTLE_MS, BACKSTOP_MS };
