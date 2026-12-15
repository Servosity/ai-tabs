// lib/type-when-ready.js with a fake clock: a command for a new tab's shell is
// typed only once the shell is reading.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createReadyTyper, SETTLE_MS, QUIET_MS, BACKSTOP_MS } = require('../lib/type-when-ready');

const CONPTY_SETUP = '\x1b[?9001h\x1b[?1004h';
// Git Bash's prompt as measured: readline turns bracketed paste on with it.
const BASH_PROMPT = '\x1b[?2004h\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;bash.exe\x07\x1b[?25h\x1b[32m\r\nJeff@pc \x1b[35mMINGW64\x1b[0m\r\n$ ';
const COMMAND = 'claude --model opus\r';

function rig(opts = {}) {
  let now = 0;
  const timers = new Map();
  let nextId = 1;
  const written = [];
  const typer = createReadyTyper({
    ...opts,
    write: (id, text) => written.push([id, text, now]),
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

test('bash: a slow prompt still gets the whole command, after it is drawn, whatever came before', () => {
  const { typer, written, advance } = rig({ readline: true });
  typer.type(7, COMMAND);
  advance(44);
  typer.output(7, CONPTY_SETUP);
  advance(10);
  typer.output(7, 'Welcome to Git Bash\r\n'); // a banner while the profile is still loading
  advance(1500);
  assert.deepEqual(written, [], 'nothing typed before the prompt, however long it takes');
  typer.output(7, BASH_PROMPT);
  advance(SETTLE_MS);
  assert.deepEqual(written, [[7, COMMAND, 1554 + SETTLE_MS]], 'the whole command, once');
});

test('cmd/PowerShell: output in bursts is waited out until the shell goes quiet', () => {
  const { typer, written, advance } = rig();
  typer.type(1, COMMAND);
  typer.output(1, '\x1b[?90'); // a setup sequence split across two chunks draws nothing
  typer.output(1, '01h');
  advance(QUIET_MS * 2);
  assert.deepEqual(written, [], 'only the backstop could type now');
  for (let i = 0; i < 3; i++) {
    typer.output(1, `line ${i}\r\n`);
    advance(QUIET_MS - 50);
  }
  assert.deepEqual(written, []);
  advance(50);
  assert.deepEqual(written.map(([id, text]) => [id, text]), [[1, COMMAND]], 'typed once, after the last burst');
});

test('a shell that prints nothing gets the command at the backstop', () => {
  const { typer, written, advance } = rig({ readline: true });
  typer.type(2, COMMAND);
  advance(BACKSTOP_MS - 1);
  assert.deepEqual(written, []);
  advance(1);
  assert.equal(written.length, 1);
  advance(BACKSTOP_MS);
  assert.equal(written.length, 1, 'never typed twice');
});

test('a tab that closes first is never written to', () => {
  const { typer, written, advance } = rig({ readline: true });
  typer.type(3, COMMAND);
  typer.output(3, BASH_PROMPT);
  typer.end(3);
  advance(BACKSTOP_MS * 2);
  assert.deepEqual(written, []);
  assert.equal(typer.pending(3), false);
});
