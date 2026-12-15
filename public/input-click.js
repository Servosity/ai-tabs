/**
 * Click to move the cursor in Claude Code's input box (classic view).
 *
 * Claude Code's classic renderer leaves the mouse to the terminal, so a click
 * in the message being typed does nothing. Its caret is the terminal's own
 * cursor, and Up/Down move it one screen row keeping the column, so a click
 * inside the input box (the rows between its two ──── rules) becomes arrow
 * keys: Up/Down to the clicked row, then, once the caret is there, Left/Right
 * to the clicked column, clamped to the text on that row.
 *
 * caretAfterBackslash() tells the page when Enter must be sent as Claude
 * Code's submit key, so a message can end in a backslash. createRenamer()
 * names the Claude Code session after its tab (/rename), once nothing is typed.
 *
 * Usage (index.html, terminal mode):
 *   InputClick.install({ term, element: container, send: sendData, enabled: () => isClaudeTab });
 * moveTo() and the planning helpers work on any xterm Terminal, so tests drive
 * them on @xterm/headless against a real Claude Code.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.InputClick = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const INPUT_RULE_RE = /^─{8,}/;
  const INPUT_BOX_MAX_ROWS = 400;   // a pasted prompt can be long; past this it isn't the box
  const PROMPT_INDENT = 2;          // "❯ " on the first row, two spaces on the rest
  const SETTLE_TIMEOUT_MS = 500;    // how long the caret has to reach the clicked row
  const LEFT_BUTTON = 0;
  const KEY = { up: 'A', down: 'B', right: 'C', left: 'D' };

  function rowText(buffer, row) {
    const line = buffer.getLine(row);
    return line ? line.translateToString(true) : '';
  }

  /**
   * The input box around the cursor, as {top, bottom}: the rows of text
   * between its rules (inclusive). null when the cursor isn't in one.
   */
  function inputBox(buffer, cursorRow) {
    if (INPUT_RULE_RE.test(rowText(buffer, cursorRow))) return null;
    let top = -1;
    for (let r = cursorRow - 1; r >= 0 && r >= cursorRow - INPUT_BOX_MAX_ROWS; r--) {
      if (INPUT_RULE_RE.test(rowText(buffer, r))) { top = r + 1; break; }
    }
    let bottom = -1;
    for (let r = cursorRow + 1; r < buffer.length && r <= cursorRow + INPUT_BOX_MAX_ROWS; r++) {
      if (INPUT_RULE_RE.test(rowText(buffer, r))) { bottom = r - 1; break; }
    }
    return top < 0 || bottom < 0 ? null : { top, bottom };
  }

  /**
   * The column where text nobody typed begins on a row, or -1. Claude Code
   * draws its suggested message and its argument hints dimmed in the box, and
   * may draw its caret (inverse) on their first letter. Right at the end of
   * the typed text accepts a suggestion, so no click may reach into one.
   */
  function suggestionStart(buffer, row) {
    const line = buffer.getLine(row);
    if (!line) return -1;
    for (let x = PROMPT_INDENT; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell.getChars().trim() || !cell.isDim()) continue;
      const drawnCaret = x > PROMPT_INDENT && line.getCell(x - 1).isInverse();
      return drawnCaret ? x - 1 : x;
    }
    return -1;
  }

  /** The column a click on `row` lands on: within the typed text, never on the "❯ " prefix. */
  function clampColumn(buffer, row, col) {
    const suggested = suggestionStart(buffer, row);
    const end = suggested < 0 ? rowText(buffer, row).length : suggested;
    return Math.max(PROMPT_INDENT, Math.min(col, Math.max(PROMPT_INDENT, end)));
  }

  /** Characters (not cells) between two columns of a row: a wide glyph takes one key press. */
  function charsBetween(buffer, row, from, to) {
    const line = buffer.getLine(row);
    if (!line) return to - from;
    const [lo, hi] = from < to ? [from, to] : [to, from];
    let n = 0;
    for (let x = lo; x < hi; x++) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() > 0) n++;
    }
    return from < to ? n : -n;
  }

  function arrows(term, dir, count) {
    const app = !!(term.modes && term.modes.applicationCursorKeysMode);
    return (app ? `\x1bO${KEY[dir]}` : `\x1b[${KEY[dir]}`).repeat(Math.max(0, count));
  }

  /** Absolute row and column of the caret. */
  function caret(term) {
    const b = term.buffer.active;
    return { row: b.baseY + b.cursorY, col: b.cursorX };
  }

  /**
   * Whether a click on absolute {row, col} should move the caret there: the
   * classic view's normal buffer, no app reading the mouse, and the clicked
   * row inside the input box the caret is in.
   */
  function targetFor(term, row, col) {
    const b = term.buffer.active;
    if (b.type !== 'normal') return null;
    if (term.modes && term.modes.mouseTrackingMode && term.modes.mouseTrackingMode !== 'none') return null;
    const box = inputBox(b, caret(term).row);
    if (!box || row < box.top || row > box.bottom) return null;
    // A further row of a wrapped suggestion has no typed text to go to.
    if (row !== caret(term).row && suggestionStart(b, row) === PROMPT_INDENT) return null;
    return { row, col: clampColumn(b, row, col) };
  }

  /** Resolves once the caret is on `row`, or after SETTLE_TIMEOUT_MS. */
  function caretOnRow(term, row) {
    if (caret(term).row === row) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        sub.dispose();
        clearTimeout(timer);
        resolve();
      };
      const sub = term.onCursorMove(() => { if (caret(term).row === row) finish(); });
      const timer = setTimeout(finish, SETTLE_TIMEOUT_MS);
    });
  }

  /**
   * Move the caret to `target` ({row, col} from targetFor) by sending arrow
   * keys through `send`. Rows first; columns once the caret has reached the
   * row, since the app may have clamped its column there.
   */
  async function moveTo(term, target, send) {
    const dy = target.row - caret(term).row;
    if (dy) {
      send(arrows(term, dy < 0 ? 'up' : 'down', Math.abs(dy)));
      await caretOnRow(term, target.row);
      if (caret(term).row !== target.row) return false;
    }
    const dx = charsBetween(term.buffer.active, target.row, caret(term).col, target.col);
    if (dx) send(arrows(term, dx < 0 ? 'left' : 'right', Math.abs(dx)));
    return true;
  }

  /** The absolute cell under a mouse event, or null outside the screen. */
  function cellAt(term, event) {
    const screen = term.element && term.element.querySelector('.xterm-screen');
    if (!screen || !term.cols || !term.rows) return null;
    const rect = screen.getBoundingClientRect();
    const col = Math.floor((event.clientX - rect.left) / (rect.width / term.cols));
    const y = Math.floor((event.clientY - rect.top) / (rect.height / term.rows));
    if (col < 0 || col >= term.cols || y < 0 || y >= term.rows) return null;
    return { row: term.buffer.active.viewportY + y, col };
  }

  /**
   * Wire plain left clicks (no modifier, no drag, not a double click) on
   * `element` to moveTo while `enabled()` says the tab runs Claude Code.
   */
  function install({ term, element, send, enabled }) {
    element.addEventListener('click', (e) => {
      if (e.button !== LEFT_BUTTON || e.detail !== 1) return;
      if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
      if (!enabled() || term.hasSelection()) return;
      const cell = cellAt(term, e);
      const target = cell && targetFor(term, cell.row, cell.col);
      if (target) moveTo(term, target, send);
    });
  }

  /**
   * Whether the caret in Claude Code's input box sits right after a `\`.
   * Claude Code reads `\` + Enter as "new line" (its quick escape, which no
   * setting turns off), so a message ending in a backslash can't be sent with
   * Enter. The page sends SUBMIT_KEYS instead when this is true.
   */
  function caretAfterBackslash(term) {
    const b = term.buffer.active;
    if (b.type !== 'normal') return false;
    const { row, col } = caret(term);
    if (col < 1 || !inputBox(b, row)) return false;
    const line = b.getLine(row);
    const cell = line && line.getCell(col - 1);
    return !!cell && cell.getChars() === '\\';
  }

  // Claude Code's chat:queueSubmit (Ctrl+X Enter): sends the message as typed,
  // trailing backslash included, or queues it while a turn is running, as Enter would.
  const SUBMIT_KEYS = '\x18\r';

  /** Nothing typed in Claude Code's input box (a dimmed suggestion doesn't count). */
  function inputEmpty(term) {
    const b = term.buffer.active;
    if (b.type !== 'normal') return false;
    const { row, col } = caret(term);
    const box = inputBox(b, row);
    if (!box || box.top !== row || box.bottom !== row || col !== PROMPT_INDENT) return false;
    return rowText(b, row).startsWith(PROMPT_CHAR) && clampColumn(b, row, Infinity) === PROMPT_INDENT;
  }

  const PROMPT_CHAR = '❯';
  const RENAME_RETRY_MS = 1000;   // how often to look for an empty input box
  const RENAME_SUBMIT_MS = 150;   // between typing the command and Enter, as a person would
  const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]+/g;

  /**
   * Names the Claude Code session after its tab, so Remote Control (the phone
   * app) shows the same name: types `/rename <title>` as soon as the input box
   * is empty, never into something being typed. A newer title replaces one
   * still waiting.
   */
  function createRenamer({ term, send, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let pending = null;
    let timer = null;
    function attempt() {
      timer = null;
      if (pending === null) return;
      if (!inputEmpty(term)) { timer = setTimer(attempt, RENAME_RETRY_MS); return; }
      const title = pending;
      pending = null;
      send(`/rename ${title}`);
      setTimer(() => send('\r'), RENAME_SUBMIT_MS);
    }
    return {
      rename(title) {
        const clean = String(title || '').replace(CONTROL_CHARS_RE, ' ').trim();
        if (!clean) return;
        pending = clean;
        if (timer) clearTimer(timer);
        attempt();
      },
    };
  }

  return { inputBox, clampColumn, charsBetween, targetFor, moveTo, install, caretAfterBackslash, inputEmpty, createRenamer, PROMPT_INDENT, SUBMIT_KEYS, RENAME_RETRY_MS };
});
