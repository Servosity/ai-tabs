const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  endTree, endTreesSync, reapConsoleHost, leftBehind, endLeftBehind,
  parseSnapshot, descendants, consoleHostOf, killScript,
  CLOCK_SLACK_MS,
} = require('../lib/process-tree');
const { PtyManager } = require('../lib/pty-manager');

// Closing a tab must end what its agent started too: on Windows an agent's MCP
// servers run in consoles of their own, which closing the tab's console never
// reaches. The tree is read first, while the parent links that lead to it
// still exist; then the console is closed, which ends the shell; then the rest
// is killed. The shell itself is never killed directly: node-pty can close the
// console only while its shell runs, or the console host is left behind.

function fakeSpawn(log, exits = []) {
  let pid = 100;
  return () => {
    const me = ++pid;
    return {
      pid: me, onData() {}, write() {}, resize() {},
      onExit(fn) { exits.push(fn); },
      kill() { log.push(['close', me]); },
    };
  };
}

test('closing a session reads its tree before closing the console', () => {
  const log = [];
  let finish;
  const mgr = new PtyManager({
    spawn: fakeSpawn(log),
    endTree: (shell, close) => { log.push(['read', shell.pid, shell.from <= shell.to]); finish = close; },
  });
  const { id, pid } = mgr.create('/tmp', () => {}, () => {}, () => {});

  mgr.kill(id);
  assert.deepStrictEqual(log, [['read', pid, true]], 'console closed before the tree was read');
  assert.strictEqual(mgr.sessions.has(id), false);

  assert.strictEqual(finish(), true);
  assert.deepStrictEqual(log, [['read', pid, true], ['close', pid]]);
});

// A tab closed just before quitting: its tree is still being read when the
// server shuts down, and must be ended with the rest, exactly once.
test('killAll does every session in one synchronous pass, including one still ending', () => {
  const log = [];
  let lateClose;
  const mgr = new PtyManager({
    spawn: fakeSpawn(log),
    endTree: (shell, close) => { lateClose = close; },
    endTreesSync: (shells, close) => { log.push(['read', shells.map((s) => s.pid)]); close(); },
  });
  const a = mgr.create('/tmp', () => {}, () => {}, () => {});
  const b = mgr.create('/tmp', () => {}, () => {}, () => {});
  const c = mgr.create('/tmp', () => {}, () => {}, () => {});
  mgr.kill(c.id);

  mgr.killAll();
  assert.deepStrictEqual(log, [['read', [a.pid, b.pid, c.pid]], ['close', a.pid], ['close', b.pid], ['close', c.pid]]);
  assert.strictEqual(mgr.sessions.size, 0);
  assert.strictEqual(lateClose(), false, 'the late end must stop: killAll has it');
  assert.strictEqual(log.length, 4, 'closed a console twice');
});

// node-pty forgets a console once its shell has exited, so the console host
// of a shell that exited by itself is ended here, and only then.
test('a shell that exits by itself gets its console host reaped; a closed one does not', () => {
  const log = [];
  const exits = [];
  const reaped = [];
  let finish;
  const mgr = new PtyManager({
    spawn: fakeSpawn(log, exits),
    endTree: (shell, close) => { finish = close; },
    reapConsoleHost: (shell) => reaped.push(shell.pid),
  });
  const natural = mgr.create('/tmp', () => {}, () => {}, () => {});
  const closed = mgr.create('/tmp', () => {}, () => {}, () => {});
  const raced = mgr.create('/tmp', () => {}, () => {}, () => {});

  exits[0]({ exitCode: 0 });
  assert.deepStrictEqual(reaped, [natural.pid]);

  mgr.kill(closed.id);
  finish();
  exits[1]({ exitCode: 1 });
  assert.deepStrictEqual(reaped, [natural.pid], 'reaped a console that was closed properly');

  // Exits by itself while its tree is being read: the console can no longer be closed.
  mgr.kill(raced.id);
  exits[2]({ exitCode: 0 });
  assert.strictEqual(finish(), true);
  assert.deepStrictEqual(reaped, [natural.pid, raced.pid]);
  assert.ok(!log.some(([, pid]) => pid === raced.pid), 'closed a console node-pty no longer has');
});

// Windows file time for a Unix ms timestamp, as the snapshot reports it.
const ft = (ms) => (ms + 11644473600000) * 10000;
const T = Date.UTC(2026, 11, 14, 16, 28);
const SHELL = { pid: 10, from: T, to: T + 30 };
const isRead = (args) => args.some((a) => a.includes('Get-CimInstance'));
const killList = (args) => args[args.length - 1].match(/'([^']*)'/)[1];

test('the snapshot is read as pid, parent, creation time and name', () => {
  const rows = parseSnapshot(`10,4,${ft(T)},bash.exe\r\ngarbage\r\n11,4,,Idle\r\n12,10,${ft(T + 5)},Conhost.exe\r\n`);
  assert.deepStrictEqual(rows, [
    { pid: 10, ppid: 4, created: T, name: 'bash.exe' },
    { pid: 12, ppid: 10, created: T + 5, name: 'conhost.exe' },
  ]);
});

test('descendants are found through the whole tree, never the shell itself', () => {
  const rows = [
    { pid: 10, ppid: 4, created: T + 10 }, // the shell
    { pid: 11, ppid: 10, created: T + 1000 }, // claude
    { pid: 12, ppid: 11, created: T + 2000 }, // uvx (own console)
    { pid: 13, ppid: 12, created: T + 2100 }, // uv
    { pid: 14, ppid: 13, created: T + 2200 }, // python
    { pid: 20, ppid: 4, created: T }, // unrelated sibling
  ];
  assert.deepStrictEqual(descendants(rows, SHELL).map((r) => r.pid), [11, 12, 13, 14]);
});

// A pid is free for reuse once its process is gone.
test('a reused pid is never taken for the shell or for one of its children', () => {
  // The shell exited and pid 10 went to a process started a second later.
  const reusedRoot = [{ pid: 10, ppid: 4, created: T + 1000 }, { pid: 11, ppid: 10, created: T + 1100 }];
  assert.deepStrictEqual(descendants(reusedRoot, SHELL), []);
  assert.deepStrictEqual(descendants([{ pid: 10, ppid: 4, created: T + 30 + CLOCK_SLACK_MS + 1 }], SHELL), []);

  // 30 is older than the shell: its parent pid 10 belonged to an earlier process.
  const staleChild = [{ pid: 10, ppid: 4, created: T + 10 }, { pid: 30, ppid: 10, created: T - 60000 }];
  assert.deepStrictEqual(descendants(staleChild, SHELL), []);
});

test('the console host is the server\'s conhost created during the spawn', () => {
  const rows = [
    { pid: 50, ppid: 7, created: T - 5000, name: 'conhost.exe' }, // another session's
    { pid: 51, ppid: 7, created: T + 5, name: 'conhost.exe' }, // this one's
    { pid: 52, ppid: 8, created: T + 6, name: 'conhost.exe' }, // not the server's
  ];
  assert.deepStrictEqual(consoleHostOf(rows, 7, SHELL), { pid: 51, created: T + 5 });
  assert.strictEqual(consoleHostOf(rows.slice(0, 1), 7, SHELL), null);
});

test('the kill checks each process\'s creation time on the handle it kills through', () => {
  const script = killScript([{ pid: 11, created: T + 1 }, { pid: 12, created: T + 2.5 }]);
  assert.ok(script.includes(`'11:${T + 1}.000,12:${T + 2}.500'`), script);
  assert.match(script, /Get-Process -Id/);
  assert.match(script, /StartTime/);
  assert.match(script, /\$p\.Kill\(\)/);
});

// Git's bash.exe is a launcher that exits when its child does: killing
// anything before the console is closed would end the shell first.
test('on Windows: read, then close the console, then kill exactly what was found', () => {
  const calls = [];
  const snapshot = `10,4,${ft(T + 10)},bash.exe\n11,10,${ft(T + 100)},claude.exe\n12,11,${ft(T + 200)},uvx.exe\n`;
  const run = (cmd, args, opts, cb) => {
    calls.push(isRead(args) ? 'read' : ['kill', killList(args)]);
    const out = isRead(args) ? snapshot : '';
    if (cb) cb(null, out);
    return out;
  };
  const found = `11:${T + 100}.000,12:${T + 200}.000`;

  endTree(SHELL, () => { calls.push('close'); return true; }, { platform: 'win32', run });
  assert.deepStrictEqual(calls, ['read', 'close', ['kill', found]]);

  calls.length = 0;
  endTree(SHELL, () => { calls.push('close'); return false; }, { platform: 'win32', run });
  assert.deepStrictEqual(calls, ['read', 'close'], 'killed after killAll took the session over');

  calls.length = 0;
  endTreesSync([SHELL, { pid: null, from: T, to: T }], () => calls.push('close'), { platform: 'win32', run });
  assert.deepStrictEqual(calls, ['read', 'close', ['kill', found]]);

  calls.length = 0;
  reapConsoleHost(7, SHELL, {
    platform: 'win32',
    run: (cmd, args, opts, cb) => {
      calls.push(isRead(args) ? 'read' : ['kill', killList(args)]);
      cb(null, isRead(args) ? `51,7,${ft(T + 5)},conhost.exe\n` : '');
    },
  });
  assert.deepStrictEqual(calls, ['read', ['kill', `51:${T + 5}.000`]]);
});

test('nothing below the shell, a failed read, or not Windows: no kill, console still closed', () => {
  const readOnly = (out) => (cmd, args, o, cb) => (isRead(args) ? cb(out ? null : new Error('timeout'), out) : assert.fail('killed'));
  const cases = [
    [SHELL, 'win32', readOnly(`10,4,${ft(T + 10)},bash.exe\n`)],
    [SHELL, 'win32', readOnly(null)],
    [SHELL, 'linux', () => assert.fail('ran something')],
    [{ pid: undefined, from: T, to: T }, 'win32', () => assert.fail('ran something')],
  ];
  for (const [shell, platform, run] of cases) {
    let closed = 0;
    endTree(shell, () => closed++, { platform, run });
    assert.strictEqual(closed, 1);
  }
});

// A page process that was suspended when its app crashed never notices the app
// is gone. The next start ends it, and must not touch the session server,
// which is the same exe with the same dead parent and holds the live sessions.
test('after a crash only the dead run\'s own page, GPU and utility processes are left-overs', () => {
  const run = { pid: 500, startedAt: 10_000, lastAlive: 90_000 };
  // name holds the command line: the exe, then what follows it.
  const row = (pid, type, over = {}) => ({
    pid, ppid: 500, created: 20_000, name: `"c:\\my apps\\ai-tabs.exe" --type=${type} --lang=en-us`, ...over,
  });
  const server = '"c:\\--type=renderer x\\ai-tabs.exe" "c:\\a --type=renderer b\\server.js"';
  const rows = [
    row(1, 'renderer'), row(2, 'gpu-process'), row(3, 'utility'),
    row(4, '', { name: server }), // the detached session server, in awkward folders
    row(9, '', { name: server.replaceAll('"', '') }),
    row(5, 'crashpad-handler'), // may still be writing the crash's dump
    row(6, 'renderer', { ppid: 501 }), // another window's page
    row(7, 'renderer', { created: 5_000 }), // pid 500 was another process then
    row(8, 'renderer', { created: 900_000 }), // and another one since
  ];
  assert.deepStrictEqual(leftBehind(rows, [run]).map((t) => t.pid), [1, 2, 3]);

  const reused = [...rows, { pid: 500, ppid: 9, created: 15_000, name: '' }];
  assert.deepStrictEqual(leftBehind(reused, [run]), [], 'the parent pid is a running app');
  assert.deepStrictEqual(leftBehind(rows, [{ pid: 500 }]), [], 'a run whose times are unknown');
});

test('left-overs are looked for only after a crash, and killed by pid and creation time', () => {
  const calls = [];
  const ended = [];
  const run = (cmd, args, opts, done) => {
    calls.push(args.at(-1));
    done(null, calls.length === 1 ? `7,500,${(20_000 + 11644473600000) * 10000},x.exe --type=renderer\r\n` : '');
  };
  const opts = { exe: 'C:\\x\\ai-tabs.exe', run, platform: 'win32', onEnded: (pids) => ended.push(pids) };
  endLeftBehind([], opts);
  assert.strictEqual(calls.length, 0);

  endLeftBehind([{ pid: 500, startedAt: 10_000, lastAlive: 90_000 }], opts);
  assert.strictEqual(calls[1], killScript([{ pid: 7, created: 20_000 }]));
  assert.deepStrictEqual(ended, [[7]]);
});
