// The saved tab list: the rule for what comes back (lib/tab-store.js) and
// how the server keeps the list as sessions come and go.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTabStore, tabsToRestore, readSnapshot, ENDED_GRACE_MS } = require('../lib/tab-store');
const { server, connect } = require('./helpers/ws-harness');

const SID_A = '3e4f1a2b-0000-4000-8000-00000000000a';
const SID_B = '3e4f1a2b-0000-4000-8000-00000000000b';
const canResume = (agentId) => agentId === 'claude';
const T0 = 1_000_000;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-tabs-tab-store-'));
  const file = path.join(dir, 'tabs.json');
  const clock = { t: T0 };
  const make = () => createTabStore({ file, now: () => clock.t });
  return { file, clock, make, store: make() };
}

/** A store with two Claude tabs and a plain shell, all reported by their agents. */
function threeTabs(store) {
  store.add(1, { cwd: 'C:\\p\\one', agentId: 'claude' });
  store.add(2, { cwd: 'C:\\p\\two', agentId: null });
  store.add(3, { cwd: 'C:\\p\\three', agentId: 'claude' });
  store.setAgent(1, { agentSessionId: SID_A, state: 'working' });
  store.setAgent(3, { agentSessionId: SID_B, state: 'waiting' });
}

test('the next run reopens the resumable tabs, in their saved order, with how they looked', () => {
  const { make, store } = setup();
  threeTabs(store);
  store.setLayout(1, { title: 'Billing', pinned: true, muted: false, order: 2, sessionId: 99, cwd: 'nope' });
  store.setLayout(3, { order: 0, title: 42 });
  store.flush();

  const { pending, planned } = make().begin(canResume);
  assert.equal(planned, false);
  assert.deepEqual(pending, [
    { cwd: 'C:\\p\\three', agentId: 'claude', agentSessionId: SID_B, state: 'waiting', title: null, pinned: false, muted: false, order: 0 },
    { cwd: 'C:\\p\\one', agentId: 'claude', agentSessionId: SID_A, state: 'working', title: 'Billing', pinned: true, muted: false, order: 2 },
  ]);
});

test('a tab closed on purpose does not come back; one whose process just ended does', () => {
  const { make, store, clock } = setup();
  threeTabs(store);
  store.closed(1);
  store.ended(3); // Windows shutting down ends the shells before the server
  clock.t += ENDED_GRACE_MS - 1;
  store.flush();
  assert.deepEqual(make().begin(canResume).pending.map((t) => t.agentSessionId), [SID_B]);
});

test('a tab whose process ended a while before the last save was finished with', () => {
  const { make, store, clock } = setup();
  threeTabs(store);
  store.ended(3);
  clock.t += ENDED_GRACE_MS + 1;
  store.flush();
  assert.deepEqual(make().begin(canResume).pending.map((t) => t.agentSessionId), [SID_A]);
});

test('a deliberate quit leaves nothing; a frozen list survives everything ending', () => {
  const quit = setup();
  threeTabs(quit.store);
  quit.store.clear();
  assert.deepEqual(quit.make().begin(canResume).pending, []);

  const restart = setup();
  threeTabs(restart.store);
  restart.store.freeze({ planned: true });
  for (const id of [1, 2, 3]) { restart.store.closed(id); restart.store.ended(id); }
  restart.store.clear();
  restart.store.flush();
  const { pending, planned } = restart.make().begin(canResume);
  assert.equal(planned, true);
  assert.equal(pending.length, 2);
});

test('pending tabs stay on disk until restored, across another failed run', () => {
  const { file, make, store } = setup();
  threeTabs(store);
  store.flush();

  const second = make();
  second.begin(canResume);
  second.restored(SID_A); // one tab made it back before this run died too
  second.add(1, { cwd: 'C:\\p\\one', agentId: 'claude' });
  second.setAgent(1, { agentSessionId: SID_A, state: 'waiting' });
  second.flush();
  assert.deepEqual(readSnapshot(file).pending.map((t) => t.agentSessionId), [SID_B]);

  const third = make().begin(canResume);
  assert.deepEqual(third.pending.map((t) => t.agentSessionId).sort(), [SID_A, SID_B]);
});

test('an unreadable or foreign file restores nothing', () => {
  assert.deepEqual(tabsToRestore(null, canResume), []);
  assert.deepEqual(tabsToRestore({ version: 1, savedAt: 1, tabs: [{ cwd: 5 }, null, { cwd: 'x', agentId: 'codex', agentSessionId: SID_A }] }, canResume), []);
  const { file } = setup();
  fs.writeFileSync(file, '{"version":99,"tabs":[]}');
  assert.equal(readSnapshot(file), null);
});

// ── The server keeping the list ──

function fakePty(t) {
  const originalSpawn = server.ptyManager.spawn;
  const exits = [];
  server.ptyManager.spawn = () => ({
    pid: 4242, write() {}, resize() {}, kill() {}, onData() {}, onExit(fn) { exits.push(fn); },
  });
  t.after(() => {
    server.ptyManager.spawn = originalSpawn;
    for (const id of [...server.ptyManager.sessions.keys()]) server.tabStore.closed(id);
    server.ptyManager.sessions.clear();
  });
  return exits;
}

test('the server saves each session with its layout, and drops it when its tab is closed', (t) => {
  fakePty(t);
  const app = connect();
  app.receive({ type: 'register-control', instance: 'inst-a' });
  const stranger = connect();
  stranger.receive({ type: 'register-control', instance: 'inst-b' });
  const page = connect();
  page.receive({ type: 'create', cwd: os.tmpdir(), cols: 80, rows: 24, instance: 'inst-a', windowId: '1' });
  const sessionId = page.sent.find((m) => m.type === 'created').sessionId;

  stranger.receive({ type: 'tab-layout', tabs: [{ sessionId, title: 'not yours', order: 9 }] });
  app.receive({ type: 'tab-layout', tabs: [{ sessionId, title: 'Mine', pinned: true, order: 4 }, { sessionId: 'x' }, null] });
  const saved = server.tabStore.get(sessionId);
  assert.deepEqual(
    { cwd: saved.cwd, title: saved.title, pinned: saved.pinned, order: saved.order },
    { cwd: os.tmpdir(), title: 'Mine', pinned: true, order: 4 },
  );

  page.receive({ type: 'kill' });
  assert.equal(server.tabStore.get(sessionId), null);
});

test('a session whose process ends by itself stays in the list, marked ended', (t) => {
  const exits = fakePty(t);
  const page = connect();
  page.receive({ type: 'create', cwd: os.tmpdir(), cols: 80, rows: 24 });
  const sessionId = page.sent.find((m) => m.type === 'created').sessionId;
  exits.at(-1)({ exitCode: 0 });
  assert.notEqual(server.tabStore.get(sessionId).endedAt, null);
});
