// Sessions nobody is looking at: the rule (lib/session-retention.js) and how
// the server applies it over its WebSockets.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { createRetention, retentionMs, DEFAULT_RETENTION_HOURS, REATTACH_GRACE_MS } = require('../lib/session-retention');
const { server, connect } = require('./helpers/ws-harness');

const HOUR = 60 * 60 * 1000;
const PERIOD = DEFAULT_RETENTION_HOURS * HOUR;
const JEFF = { id: 'c-jeff', name: 'Jeff' };
const AL = { id: 'c-al', name: 'Alaister' };

test('retention period comes from settings, with a default', () => {
  assert.equal(retentionMs({}), PERIOD);
  assert.equal(retentionMs({ sessions: { retentionHours: 2 } }), 2 * HOUR);
  assert.equal(retentionMs({ sessions: { retentionHours: 0 } }), PERIOD);
});

test('nothing is due while no app is connected, or before a returning app had time to reattach', () => {
  let t = 0;
  const retention = createRetention({ now: () => t });
  retention.unwatched(7);
  t = PERIOD * 3;
  assert.deepEqual(retention.due(PERIOD), []);
  retention.setAppConnected(true);
  t += REATTACH_GRACE_MS - 1;
  assert.deepEqual(retention.due(PERIOD), []);
  t += 1;
  assert.deepEqual(retention.due(PERIOD), [7]);
  retention.watched(7);
  assert.deepEqual(retention.due(PERIOD), []);
});

function fakePty(t) {
  const originalSpawn = server.ptyManager.spawn;
  server.ptyManager.spawn = () => ({ pid: 4242, write() {}, resize() {}, kill() {}, onData() {}, onExit() {} });
  t.after(() => {
    server.ptyManager.spawn = originalSpawn;
    server.ptyManager.sessions.clear();
  });
}

function open(socket, extra = {}) {
  socket.receive({ type: 'create', cwd: os.tmpdir(), cols: 80, rows: 24, client: JEFF, ...extra });
  return socket.sent.find((m) => m.type === 'created').sessionId;
}

test('a session whose viewers all vanished outlives them, and is reaped only with an app connected', (t) => {
  fakePty(t);
  t.mock.timers.enable({ apis: ['Date'] });
  const page = connect();
  const sessionId = open(page);
  page.close(); // no kill: the window died

  t.mock.timers.tick(PERIOD + HOUR);
  server.reapUnwatchedSessions();
  assert.ok(server.ptyManager.sessions.has(sessionId), 'kept while no app is connected');

  const control = connect();
  control.receive({ type: 'register-control', instance: 'inst-new' });
  server.reapUnwatchedSessions();
  assert.ok(server.ptyManager.sessions.has(sessionId), 'kept while the returning app can still reattach');

  t.mock.timers.tick(REATTACH_GRACE_MS);
  server.reapUnwatchedSessions();
  assert.ok(!server.ptyManager.sessions.has(sessionId));
});

test('a reattached session is not reaped', (t) => {
  fakePty(t);
  t.mock.timers.enable({ apis: ['Date'] });
  const control = connect();
  control.receive({ type: 'register-control', instance: 'inst-1' });
  const page = connect();
  const sessionId = open(page);
  page.close();
  const back = connect();
  back.receive({ type: 'attach', sessionId, client: JEFF });
  t.after(() => back.close());

  t.mock.timers.tick(PERIOD + HOUR);
  server.reapUnwatchedSessions();
  assert.ok(server.ptyManager.sessions.has(sessionId));
});

test("close-window ends the app's own sessions in that window and nothing else", (t) => {
  fakePty(t);
  const mine = connect();
  mine.receive({ type: 'register-control', instance: 'inst-a' });
  const other = connect();
  other.receive({ type: 'register-control', instance: 'inst-b' });

  const pages = [connect(), connect(), connect(), connect()];
  t.after(() => pages.forEach((p) => p.close()));
  const inWindow = open(pages[0], { instance: 'inst-a', windowId: '1' });
  const otherWindow = open(pages[1], { instance: 'inst-a', windowId: '2' });
  const sameNumberOtherApp = open(pages[2], { instance: 'inst-b', windowId: '1' });
  const takenOver = open(pages[3], { instance: 'inst-a', windowId: '1' });
  const al = connect();
  t.after(() => al.close());
  al.receive({ type: 'attach', sessionId: takenOver, client: AL });
  al.receive({ type: 'claim-tab' });

  mine.receive({ type: 'close-window', windowId: 1, client: JEFF });

  const alive = (id) => server.ptyManager.sessions.has(id);
  assert.deepEqual(
    [alive(inWindow), alive(otherWindow), alive(sameNumberOtherApp), alive(takenOver)],
    [false, true, true, true],
  );
});

test('a tab that reattaches for a new app takes the session over from the app that is gone', (t) => {
  fakePty(t);
  const crashed = connect();
  crashed.receive({ type: 'register-control', instance: 'inst-old' });
  const page = connect();
  const sessionId = open(page, { instance: 'inst-old', windowId: '1' });
  page.close();
  crashed.close();

  const relaunched = connect();
  relaunched.receive({ type: 'register-control', instance: 'inst-new' });
  const tab = connect();
  tab.receive({ type: 'attach', sessionId, client: JEFF, instance: 'inst-new', windowId: '3' });
  t.after(() => tab.close());

  relaunched.receive({ type: 'close-window', windowId: 3, client: JEFF });
  assert.ok(!server.ptyManager.sessions.has(sessionId));
});
