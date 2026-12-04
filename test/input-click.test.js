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
