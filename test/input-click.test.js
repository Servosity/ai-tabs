// public/input-click.js on a headless xterm drawn like Claude Code's classic
// input box: which clicks move the caret, and the keys that move it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');
const InputClick = require('../public/input-click');

const COLS = 40;
const RULE = '─'.repeat(COLS);
// Rows 0-1 output, 2 rule, 3-5 the input box, 6 rule, 7 status.
const SCREEN = ['● some output', '', RULE, '❯ the quick brown fox', '  jumps', '  second line', RULE, '  status'];
const BOX = { top: 3, bottom: 5 };

async function claudeScreen(caretRow, caretCol) {
  const term = new Terminal({ cols: COLS, rows: 10, allowProposedApi: true });
  await new Promise((resolve) => term.write(`${SCREEN.join('\r\n')}\x1b[${caretRow + 1};${caretCol + 1}H`, resolve));
  return term;
}

test('the input box is the rows between the rules around the caret', async () => {
  const term = await claudeScreen(5, 13);
  assert.deepEqual(InputClick.inputBox(term.buffer.active, 5), BOX);
  assert.equal(InputClick.inputBox(term.buffer.active, 0), null, 'a caret above both rules is not in a box');
});

test('a click in the box targets its cell, clamped to the text; elsewhere nothing', async () => {
  const term = await claudeScreen(5, 13);
  assert.deepEqual(InputClick.targetFor(term, 3, 6), { row: 3, col: 6 });
  assert.deepEqual(InputClick.targetFor(term, 4, 30), { row: 4, col: 7 }, 'past the end: the end of the text');
  assert.deepEqual(InputClick.targetFor(term, 3, 0), { row: 3, col: InputClick.PROMPT_INDENT }, 'on the prompt: its first character');
  assert.equal(InputClick.targetFor(term, 0, 3), null, 'output above the box');
  assert.equal(InputClick.targetFor(term, 6, 3), null, 'the rule itself');
});

test('an app reading the mouse, or the alternate screen, gets no help', async () => {
  const term = await claudeScreen(5, 13);
  await new Promise((resolve) => term.write('\x1b[?1000h', resolve));
  assert.equal(InputClick.targetFor(term, 3, 6), null);
  await new Promise((resolve) => term.write('\x1b[?1000l\x1b[?1049h', resolve));
  assert.equal(InputClick.targetFor(term, 3, 6), null);
});

test('moveTo sends rows first, then columns from where the caret settled', async () => {
  const term = await claudeScreen(5, 13);
  const sent = [];
  // Stand-in for Claude Code: Up moves the caret a row, keeping its column.
  const send = (keys) => {
    sent.push(keys);
    const ups = keys.split('\x1b[A').length - 1;
    if (ups) term.write(`\x1b[${ups}A`);
  };
  assert.equal(await InputClick.moveTo(term, { row: 3, col: 6 }, send), true);
  assert.deepEqual(sent, ['\x1b[A\x1b[A', '\x1b[D'.repeat(7)]);
});

// Claude Code shows its suggested next message dimmed in the empty box, and
// Right types it out: a click there must not press Right.
test('a click on suggested text sends no keys; typed text before a dimmed hint still takes the click', async () => {
  const keysFor = async (rows, caretCol, click) => {
    const term = new Terminal({ cols: COLS, rows: 10, allowProposedApi: true });
    const screen = [RULE, ...rows, RULE].join('\r\n');
    await new Promise((resolve) => term.write(`${screen}\x1b[2;${caretCol + 1}H`, resolve));
    const sent = [];
    const target = InputClick.targetFor(term, click.row, click.col);
    if (target) await InputClick.moveTo(term, target, (keys) => sent.push(keys));
    return sent.join('');
  };
  const dim = (text) => `\x1b[2m${text}\x1b[22m`;
  assert.equal(await keysFor([`❯ ${dim('fix the quoted commas')}`], 2, { row: 1, col: 20 }), '');
  assert.equal(await keysFor([`❯ \x1b[7mf\x1b[27m${dim('ix the quoted commas')}`], 2, { row: 1, col: 20 }), '', 'a drawn caret on its first letter');
  assert.equal(await keysFor([`❯ ${dim('fix the quoted')}`, `  ${dim('commas')}`], 2, { row: 2, col: 5 }), '', 'its second row');
  assert.equal(await keysFor([`❯ /model ${dim('[name]')}`], 2, { row: 1, col: 12 }), '\x1b[C'.repeat(7), 'to the end of what is typed');
});

test('Enter is sent as submit only when the caret follows a backslash in the input box', async () => {
  const at = async (screen, row, col) => {
    const term = new Terminal({ cols: COLS, rows: 10, allowProposedApi: true });
    await new Promise((resolve) => term.write(`${screen.join('\r\n')}\x1b[${row + 1};${col + 1}H`, resolve));
    return InputClick.caretAfterBackslash(term);
  };
  const box = (text) => ['● output \\', RULE, text, RULE, '  status'];
  assert.equal(await at(box('❯ fix C:\\'), 2, 9), true, 'trailing backslash');
  assert.equal(await at(box('❯ a\\b'), 2, 5), false, 'caret not right after it');
  assert.equal(await at(box('❯ abc'), 2, 5), false, 'no backslash');
  assert.equal(await at(box('❯ abc'), 0, 10), false, 'output above the box ends in one, caret there');
});

test('a renamed tab names its Claude session once nothing is typed, newest name winning', async () => {
  const term = new Terminal({ cols: COLS, rows: 10, allowProposedApi: true });
  const draw = (text) => new Promise((resolve) => term.write(`\x1b[2J\x1b[H${['● out', RULE, text, RULE].join('\r\n')}\x1b[3;${text.length + 1}H`, resolve));
  const timers = [];
  const sent = [];
  const renamer = InputClick.createRenamer({
    term, send: (keys) => sent.push(keys),
    setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {},
  });
  const tick = () => timers.splice(0).forEach((fn) => fn());

  await draw('❯ half a messa');
  renamer.rename('first');
  renamer.rename('Fix\nbackups ');
  tick();
  assert.deepEqual(sent, [], 'nothing typed into a message in progress');
  await draw('❯ ');
  tick();
  tick();
  assert.deepEqual(sent, ['/rename Fix backups', '\r'], 'the newest name, once, then Enter');
});
