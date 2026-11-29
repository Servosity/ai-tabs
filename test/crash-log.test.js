const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { createCrashLog, withoutFragment } = require('../lib/crash-log');

const T0 = Date.UTC(2026, 10, 29, 8, 0, 0);

function setup({ pid = 100, alive = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-tabs-crash-log-'));
  const clock = { t: T0 };
  const make = (p) => createCrashLog({
    file: path.join(dir, 'crash.log'),
    runsDir: path.join(dir, 'runs'),
    pid: p,
    now: () => clock.t,
    isAlive: (other) => alive.includes(other),
  });
  const markers = () => fs.readdirSync(path.join(dir, 'runs')).sort();
  const log = () => fs.readFileSync(path.join(dir, 'crash.log'), 'utf8');
  return { dir, clock, make, markers, log, crashLog: make(pid) };
}

test('a run that quits leaves nothing for the next start to report', () => {
  const { make, markers, crashLog } = setup();
  assert.deepStrictEqual(crashLog.beginRun({ version: '1.0.0' }), []);
  assert.deepStrictEqual(markers(), ['100.json']);
  crashLog.endRun();
  assert.deepStrictEqual(markers(), []);
  assert.deepStrictEqual(make(101).beginRun(), []);
});

test('a run that died is reported once, with when it was last alive', () => {
  const { clock, make, markers, log, crashLog } = setup();
  crashLog.beginRun({ version: '1.0.0' });
  clock.t = T0 + 90_000;
  crashLog.beat({ tabs: 7 });
  clock.t = T0 + 3_600_000;

  const unclean = make(101).beginRun({ version: '1.0.1' });
  assert.deepStrictEqual(unclean, [
    { pid: 100, startedAt: T0, lastAlive: T0 + 90_000, version: '1.0.0', tabs: 7 },
  ]);
  assert.deepStrictEqual(markers(), ['101.json']);
  assert.match(log(), /\[unclean-exit\] pid=101 \{"pid":100,/);
  assert.deepStrictEqual(make(102).beginRun(), [{
    pid: 101, startedAt: T0 + 3_600_000, lastAlive: T0 + 3_600_000, version: '1.0.1',
  }]);
});

test('a marker whose process is still running is another window, not a crash', () => {
  const { make, markers, crashLog } = setup({ alive: [100] });
  crashLog.beginRun();
  assert.deepStrictEqual(make(101).beginRun(), []);
  assert.deepStrictEqual(markers(), ['100.json', '101.json']);
});

test('a marker carrying our own pid is a reused pid from a dead run', () => {
  const { make, crashLog } = setup({ alive: [100] });
  crashLog.beginRun({ version: 'old' });
  const unclean = make(100).beginRun();
  assert.strictEqual(unclean.length, 1);
  assert.strictEqual(unclean[0].version, 'old');
});

test('a half-written marker still counts as a dead run', () => {
  const { dir, make } = setup();
  fs.mkdirSync(path.join(dir, 'runs'));
  fs.writeFileSync(path.join(dir, 'runs', '55.json'), '{"pid":5');
  assert.deepStrictEqual(make(101).beginRun(), [{ pid: 55 }]);
});

test('a marker that vanishes or is claimed mid-scan is not reported', () => {
  const { dir, make } = setup();
  const runs = path.join(dir, 'runs');
  fs.mkdirSync(runs);
  fs.writeFileSync(path.join(runs, '55.json'), '{"pid":55}');
  const realRename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); };
  try {
    assert.deepStrictEqual(make(101).beginRun(), []);
  } finally {
    fs.renameSync = realRename;
  }
});

test('record survives a value that cannot be printed', () => {
  const { log, crashLog } = setup();
  const hostile = { toJSON() { throw new Error('no'); }, toString() { throw new Error('no'); } };
  crashLog.record('unhandled-rejection', hostile);
  assert.ok(log().trimEnd().endsWith('[unhandled-rejection] pid=100 (unprintable)'));
});

test('record writes errors with their stack and objects as JSON', () => {
  const { log, crashLog } = setup();
  crashLog.record('uncaught-exception', new Error('boom'));
  crashLog.record('render-process-gone', { reason: 'crashed', exitCode: 5 });
  const lines = log().trimEnd().split('\n');
  assert.match(lines[0], /^\[2026-11-29T08:00:00\.000Z\] \[uncaught-exception\] pid=100 Error: boom/);
  assert.strictEqual(
    lines[lines.length - 1],
    '[2026-11-29T08:00:00.000Z] [render-process-gone] pid=100 {"reason":"crashed","exitCode":5}',
  );
});

test('a logged page address drops the fragment, where a remote tab keeps its key', () => {
  assert.strictEqual(
    withoutFragment('http://10.0.0.5:25283/?sessionId=3#windowId=1&key=secret'),
    'http://10.0.0.5:25283/?sessionId=3',
  );
  assert.strictEqual(withoutFragment('not a url'), '');
});
