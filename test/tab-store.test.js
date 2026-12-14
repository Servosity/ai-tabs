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
  const store = make();
  store.begin(canResume); // this run owns the list
  return { file, clock, make, store };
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

test('a store that never took the list over writes nothing', () => {
  const { file, make, store } = setup();
  threeTabs(store);
  store.flush();
  const bystander = make(); // a second server process that found the port taken
  bystander.add(9, { cwd: 'C:\\p\\nine', agentId: 'claude' });
  bystander.clear();
  bystander.flush();
  assert.equal(readSnapshot(file).tabs.length, 3);
});

test('a frozen list keeps tabs that ended before the freeze, however long shutdown takes', () => {
  const { make, store, clock } = setup();
  threeTabs(store);
  store.ended(1); // Windows ended this shell first
  store.freeze();
  clock.t += ENDED_GRACE_MS * 10;
  store.flush();
  // savedAt moved with the clock, so the tab reads as long ended: the freeze
  // time is what counts.
  assert.deepEqual(make().begin(canResume).pending.map((t) => t.agentSessionId).sort(), [SID_A, SID_B]);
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

/**
 * The real file system, remembering what was never flushed. powerCut() does
 * what the machine dying does to such a file on NTFS: the name and the size
 * are there, the contents are zeros.
 */
function diskThatLosesPower() {
  const unflushed = new Set();
  return {
    ...fs,
    writeFileSync(file, text, opts) {
      fs.writeFileSync(file, text, opts);
      if (opts && opts.flush) unflushed.delete(file); else unflushed.add(file);
    },
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (unflushed.delete(from)) unflushed.add(to); else unflushed.delete(to);
    },
    powerCut() {
      for (const file of unflushed) fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size));
    },
  };
}

test('the list survives the power going out right after a save', () => {
  const { file } = setup();
  const disk = diskThatLosesPower();
  const store = createTabStore({ file, now: () => T0, disk });
  store.begin(canResume);
  threeTabs(store);
  store.flush();
  disk.powerCut();
  const next = createTabStore({ file, now: () => T0 }).begin(canResume);
  assert.deepEqual(next.pending.map((t) => t.agentSessionId), [SID_A, SID_B]);
  assert.equal(next.problem, null);
});

test('a damaged list falls back to the one saved before it, and says so', () => {
  for (const damage of [(f) => fs.writeFileSync(f, Buffer.alloc(900)), (f) => fs.writeFileSync(f, ''), (f) => fs.rmSync(f)]) {
    const { file, make, store } = setup();
    threeTabs(store);
    store.flush();
    store.closed(3);
    damage(file);
    const { pending, problem } = make().begin(canResume);
    assert.deepEqual(pending.map((t) => t.agentSessionId), [SID_A, SID_B]);
    assert.ok(problem);
    damage(file); // the damaged list must not have pushed the good copy out
    assert.deepEqual(make().begin(canResume).pending.map((t) => t.agentSessionId), [SID_A, SID_B]);
  }
});

test('a previous copy that cannot be replaced for a moment neither stops a save nor ends the copies', () => {
  const { file } = setup();
  let locked = false;
  const disk = {
    ...fs,
    renameSync(from, to) {
      if (locked && from === file) throw new Error('EPERM');
      fs.renameSync(from, to);
    },
  };
  const store = createTabStore({ file, now: () => T0, disk });
  store.begin(canResume);
  threeTabs(store);
  locked = true; // a virus scanner holding the file
  store.flush();
  assert.equal(readSnapshot(file).tabs.length, 3);
  locked = false;
  store.flush();
  fs.writeFileSync(file, '');
  assert.equal(createTabStore({ file, now: () => T0 }).begin(canResume).pending.length, 2);
});

test('after a deliberate quit nothing is reopened, even if the emptied list is damaged', () => {
  const { make, store } = setup();
  threeTabs(store);
  store.flush();
  store.clear();
  const { pending, problem } = make().begin(canResume);
  assert.deepEqual([pending, problem], [[], null]);

  const quit = setup();
  threeTabs(quit.store);
  quit.store.flush();
  quit.store.clear();
  fs.writeFileSync(quit.file, '');
  assert.deepEqual(quit.make().begin(canResume).pending, []);
});

test('the first start ever has no list, which is not a problem', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-tabs-tab-store-')), 'tabs.json');
  assert.deepEqual(createTabStore({ file }).begin(canResume), { pending: [], planned: false, problem: null });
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

// ── Reopening what the last run left ──

test('saved tabs are reopened through the first app that connects, as resumed agent tabs', (t) => {
  fakePty(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-tabs-restore-'));
  fs.writeFileSync(process.env.AI_TABS_TABS_FILE, JSON.stringify({
    version: 1, savedAt: T0, planned: false, pending: [],
    tabs: [
      { sessionId: 7, cwd, agentId: 'claude', agentSessionId: SID_A, state: 'working', title: 'Billing', pinned: true, order: 0 },
      { sessionId: 8, cwd: path.join(cwd, 'gone'), agentId: 'claude', agentSessionId: SID_B, state: 'waiting', order: 1 },
    ],
  }));
  server.tabStore.begin(canResume);

  const app = connect();
  app.receive({ type: 'register-control', instance: 'inst-a', claim: true }); // a freshly started app takes control
  const ready = app.sent.find((m) => m.type === 'control-ready');
  assert.equal(ready.restoring, 2);
  const asked = app.sent.filter((m) => m.type === 'open-tab');
  assert.equal(asked.length, 1, 'the tab whose folder is gone is dropped, not asked for');
  assert.deepEqual(
    { title: asked[0].title, pinned: asked[0].pinned, background: asked[0].background, agent: new URL(asked[0].url).searchParams.get('agent') },
    { title: 'Billing', pinned: true, background: true, agent: 'claude' },
  );
  assert.ok(!asked[0].url.includes(SID_A), 'the session id never rides in the tab address');

  // Asking again before the tab exists does not open a second one.
  server.restorePendingTabs();
  assert.equal(app.sent.filter((m) => m.type === 'open-tab').length, 1);

  const page = connect();
  page.receive({ type: 'create', cwd, cols: 80, rows: 24, launchAgent: 'claude', requestId: asked[0].requestId, instance: 'inst-a' });
  const sessionId = page.sent.find((m) => m.type === 'created').sessionId;
  assert.deepEqual(server.tabStore.pending(), []);
  const saved = server.tabStore.get(sessionId);
  assert.deepEqual(
    { agentSessionId: saved.agentSessionId, state: saved.state },
    { agentSessionId: SID_A, state: 'working' },
    'restorable again at once, and still owed its keep-going prompt',
  );
  page.receive({ type: 'kill' });
});

test('a tab left over from an earlier server process cannot attach to a reused session number', (t) => {
  fakePty(t);
  const page = connect();
  page.receive({ type: 'create', cwd: os.tmpdir(), cols: 80, rows: 24 });
  const created = page.sent.find((m) => m.type === 'created');
  const stale = connect();
  stale.receive({ type: 'attach', sessionId: created.sessionId, boot: 'some-earlier-server' });
  assert.deepEqual(stale.sent.map((m) => m.type), ['error']);
  const current = connect();
  current.receive({ type: 'attach', sessionId: created.sessionId, boot: created.boot });
  assert.equal(current.sent[0].type, 'attached');
  t.after(() => { page.close(); current.close(); });
});
