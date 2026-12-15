/**
 * Typing a command into a shell that has just started, once it is ready.
 *
 * What a shell is sent before it starts reading is lost: Git Bash loads its
 * profile and works out the git branch for its prompt, which with several tabs
 * starting at once took 0.8-1 s, and the first characters of a command typed
 * blind ("claude" arriving as "laude") went nowhere. So the command waits for
 * the shell to be reading:
 * - bash (readline: true) says so: it turns bracketed paste on (\x1b[?2004h)
 *   as it starts reading a line, and SETTLE_MS later the command is typed.
 *   Nothing else counts, so a banner or a profile's own output printed before
 *   the prompt doesn't start it early.
 * - a shell that never says so (cmd.exe, PowerShell) gets it once it has drawn
 *   something visible and then gone quiet for QUIET_MS: its prompt.
 * - a shell that prints nothing still gets it after BACKSTOP_MS.
 * ConPTY's own setup sequences, sent the moment the shell starts, draw nothing
 * and don't count, even when a chunk boundary splits one. A session that ends
 * first is never written to.
 *
 * Usage (server.js): output(id, data) from the session's data handler, end(id)
 * from its exit handler, type(id, text) instead of a setTimeout around a write.
 */

const SETTLE_MS = 150;   // after readline says it is reading, for its prompt to finish
const QUIET_MS = 1000;   // a shell that doesn't say: quiet this long after visible text
const BACKSTOP_MS = 6000;
const READING_LINE = '\x1b[?2004h';
// Complete escape sequences (CSI, OSC, charset selection, other two-byte) and
// control characters: output made only of these draws nothing.
const INVISIBLE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/][0-~]|\x1b[0-~]|[\x00-\x20\x7f]/g;
// An escape sequence cut off at the end of a chunk: kept for the next one.
const UNFINISHED_RE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|[ -/])?$/;
const CARRY_MAX = 256;

/** Whether `text` (complete sequences only) draws anything. */
function visible(text) {
  return String(text).replace(INVISIBLE_RE, '').length > 0;
}

/**
 * @param {object} opts
 * @param {(id: number, text: string) => void} opts.write  into the session's PTY
 * @param {boolean} [opts.readline]  the shell is bash: wait for it to say it is reading
 * @param {Function} [opts.setTimer]
 * @param {Function} [opts.clearTimer]
 */
function createReadyTyper({ write, readline = false, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const waiting = new Map(); // id → { text, carry, reading, wait, backstop }

  function unref(timer) {
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop(id) {
    const w = waiting.get(id);
    if (!w) return null;
    clearTimer(w.wait);
    clearTimer(w.backstop);
    waiting.delete(id);
    return w;
  }

  function send(id) {
    const w = stop(id);
    if (w) write(id, w.text);
  }

  function waitFor(id, w, ms) {
    clearTimer(w.wait);
    w.wait = unref(setTimer(() => send(id), ms));
  }

  return {
    /** Type `text` into session `id` once its shell is ready. A second call replaces the first. */
    type(id, text) {
      stop(id);
      waiting.set(id, {
        text, carry: '', reading: false, wait: null,
        backstop: unref(setTimer(() => send(id), BACKSTOP_MS)),
      });
    },
    /** The session printed `data`. */
    output(id, data) {
      const w = waiting.get(id);
      if (!w) return;
      let chunk = w.carry + String(data);
      const cut = chunk.match(UNFINISHED_RE);
      w.carry = cut && cut[0].length <= CARRY_MAX ? cut[0] : '';
      if (w.carry) chunk = chunk.slice(0, -w.carry.length);
      if (chunk.includes(READING_LINE)) w.reading = true;
      if (w.reading) waitFor(id, w, SETTLE_MS);
      else if (!readline && (w.wait || visible(chunk))) waitFor(id, w, QUIET_MS);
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

module.exports = { createReadyTyper, visible, SETTLE_MS, QUIET_MS, BACKSTOP_MS, READING_LINE };
