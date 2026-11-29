const { test } = require('node:test');
const assert = require('node:assert/strict');
const recovery = require('../lib/app-recovery');

const DEAD = () => false;
const ALIVE = () => true;
const lost = { leaving: null, pid: 4242, isAlive: DEAD, localAppConnected: false, sessions: 3, shuttingDown: false };

test('a window is reopened only when the server watched a local one die with sessions running', () => {
  assert.equal(recovery.relaunchBlocker(lost), null);
  const cases = [
    [{ leaving: 'quit' }, /left on purpose \(quit\)/],
    [{ leaving: 'session-end' }, /left on purpose/],
    [{ shuttingDown: true }, /shutting down/],
    [{ pid: undefined }, /not a window on this machine/],
    [{ localAppConnected: true }, /another window/],
    [{ isAlive: ALIVE }, /still running/],
    [{ sessions: 0 }, /no sessions/],
  ];
  for (const [change, why] of cases) {
    assert.match(recovery.relaunchBlocker({ ...lost, ...change }), why);
  }
});

test('reopens are limited per hour, and the limit lifts as they age out', () => {
  const clock = { t: 0 };
  const limit = recovery.createRateLimit({ max: 3, windowMs: 1000, now: () => clock.t });
  assert.deepEqual([limit.allow(), limit.allow(), limit.allow(), limit.allow()], [true, true, true, false]);
  clock.t = 999;
  assert.equal(limit.allow(), false);
  clock.t = 1000;
  assert.equal(limit.allow(), true);
});

test('the window is started as the app, on this machine\'s server, without the server\'s run-as-Node flag', () => {
  const spec = recovery.appLaunchSpec({
    execPath: 'C:\\app\\ai-tabs.exe', appDir: 'C:\\app',
    env: { ELECTRON_RUN_AS_NODE: '1', PATH: 'x' }, extraArgs: ['--extra'],
  });
  assert.deepEqual(spec, {
    command: 'C:\\app\\ai-tabs.exe',
    args: ['C:\\app', '--server=local', '--recovered', '--extra'],
    options: { cwd: 'C:\\app', detached: true, stdio: 'ignore', env: { PATH: 'x' } },
  });
});

test('only a server running as the app\'s own binary can start the app', () => {
  assert.equal(recovery.canLaunchApp({ node: '22.0.0' }), false);
  assert.equal(recovery.canLaunchApp({ node: '22.0.0', electron: '41.10.6' }), true);
});
