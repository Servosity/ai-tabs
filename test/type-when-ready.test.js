// lib/type-when-ready.js with a fake clock: a command for a new tab's shell is
// typed only once the shell has drawn its prompt and gone quiet.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createReadyTyper, SETTLE_MS, BACKSTOP_MS } = require('../lib/type-when-ready');

const CONPTY_SETUP = '\x1b[?9001h\x1b[?1004h';
const PROMPT = '\x1b[32m\r\nJeff@pc \x1b[35mMINGW64 \x1b[33m~/proj\x1b[0m\r\n$ ';
const COMMAND = 'claude --model opus\r';

function rig() {
  let now = 0;
  const timers = new Map();
  let nextId = 1;
  const written = [];
  const typer = createReadyTyper({
    write: (id, text) => written.push([id, text]),
    setTimer: (fn, ms) => { const t = nextId++; timers.set(t, { fn, at: now + ms }); return t; },
    clearTimer: (t) => timers.delete(t),
  });
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
  };
  return { typer, written, advance };
}

test('a slow prompt still gets the whole command, after it is drawn', () => {
  const { typer, written, advance } = rig();
  typer.type(7, COMMAND);
  advance(44);
  typer.output(7, CONPTY_SETUP); // the console's own setup: the shell is not reading yet
  advance(900);
  assert.deepEqual(written, [], 'nothing typed before the prompt, however long it takes');
  typer.output(7, PROMPT);
  advance(SETTLE_MS);
  assert.deepEqual(written, [[7, COMMAND]], 'the whole command, first character included');
});

test('output in bursts is waited out until the shell goes quiet', () => {
  const { typer, written, advance } = rig();
  typer.type(1, COMMAND);
  for (let i = 0; i < 5; i++) {
    typer.output(1, `line ${i}\r\n`);
    advance(SETTLE_MS - 50);
  }
  assert.deepEqual(written, []);
  advance(50);
  assert.deepEqual(written, [[1, COMMAND]], 'typed once, after the last burst');
});

test('a shell that prints nothing gets the command at the backstop', () => {
  const { typer, written, advance } = rig();
  typer.type(2, COMMAND);
  advance(BACKSTOP_MS - 1);
  assert.deepEqual(written, []);
  advance(1);
  assert.deepEqual(written, [[2, COMMAND]]);
  advance(BACKSTOP_MS);
  assert.equal(written.length, 1, 'never typed twice');
});

test('a tab that closes first is never written to', () => {
  const { typer, written, advance } = rig();
  typer.type(3, COMMAND);
  typer.output(3, PROMPT);
  typer.end(3);
  advance(BACKSTOP_MS * 2);
  assert.deepEqual(written, []);
  assert.equal(typer.pending(3), false);
});
