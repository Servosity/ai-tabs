// The app's report that a tab was closed on purpose (lib/tab-close.js). What
// the server does with it is in tab-owners-server.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCloseReporter, closeWindowPages } = require('../lib/tab-close');

test('a close is sent on every reconnect until the server confirms it', () => {
  const sent = [];
  let up = false;
  const reporter = createCloseReporter({ send: (m) => up && !!sent.push(m), log: () => {} });

  reporter.closed({ sessionId: 36, boot: 'b1', client: { id: 'c1' } });
  reporter.flush(); // still down: kept
  assert.deepStrictEqual(sent, []);

  const msg = { type: 'tab-closed', sessionId: 36, boot: 'b1', client: { id: 'c1' } };
  up = true;
  reporter.flush();
  reporter.flush(); // the first one may have been lost with its connection
  assert.deepStrictEqual(sent, [msg, msg]);

  reporter.confirmed(36);
  reporter.flush();
  assert.strictEqual(sent.length, 2);
});

// Electron keeps the page of every view in a closed BaseWindow running, so
// each one left out here is a renderer process that stays until the app quits.
test('a closed window takes all its pages with it, and only its own', () => {
  const view = (destroyed = false) => {
    const wc = { closed: 0, isDestroyed: () => destroyed, close() { this.closed++; } };
    return { webContents: wc };
  };
  const state = { tabBarView: view(), ticketView: view(), tabs: [{ view: view() }, { view: view(true) }] };
  const movedOut = view(); // dragged to another window: no longer in state.tabs

  closeWindowPages(state);

  const closed = [state.tabBarView, state.ticketView, ...state.tabs.map((t) => t.view), movedOut]
    .map((v) => v.webContents.closed);
  assert.deepStrictEqual(closed, [1, 1, 1, 0, 0]);
});
