// Handing the decision "which tabs flash" to a local program (lib/attention-manager.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {
  createAttentionManager, createAttentionManagerRouter, LEASE_MS, MAX_MESSAGE_CHARS,
} = require('../lib/attention-manager');

function setup() {
  const log = [];
  let timer = null;
  const manager = createAttentionManager({
    flash: (id, reason) => log.push(['flash', id, reason]),
    clearFlash: (id) => log.push(['clear', id]),
    now: () => 1000,
    setTimer: (fn, ms) => { timer = { fn, ms }; return timer; },
    clearTimer: (t) => { if (timer === t) timer = null; },
  });
  return { manager, log, lapse: () => timer.fn(), timer: () => timer };
}
const STOP = { hook_event_name: 'Stop', last_assistant_message: 'Shall I?' };

test('unmanaged: a tab flashes at once, as before', () => {
  const { manager, log } = setup();
  manager.signal(1, 'finished', STOP);
  assert.deepEqual(log, [['flash', 1, 'finished']]);
});

test('managed: nothing flashes until the manager says so', () => {
  const { manager, log, timer } = setup();
  manager.renew();
  assert.equal(timer().ms, LEASE_MS);
  manager.signal(1, 'finished', STOP);
  assert.deepEqual(log, []);
  const [entry] = manager.list();
  assert.equal(entry.message, 'Shall I?');
  assert.equal(entry.flashing, null);
  assert.equal(manager.decide(1, entry.seq, true), true);
  assert.deepEqual(log, [['flash', 1, 'finished']]);
});

test('a tab already flashing when the manager arrives can be cleared', () => {
  const { manager, log } = setup();
  manager.signal(1, 'finished', STOP);
  manager.renew();
  manager.decide(1, manager.list()[0].seq, false);
  assert.deepEqual(log.at(-1), ['clear', 1]);
});

test('a lapsed lease flashes what was never decided, and only that', () => {
  const { manager, log, lapse } = setup();
  manager.renew();
  manager.signal(1, 'finished', STOP);
  manager.signal(2, 'question', {});
  manager.decide(1, manager.list()[0].seq, false);
  log.length = 0;
  lapse();
  assert.deepEqual(log, [['flash', 2, 'question']]);
  assert.equal(manager.active(), false);
  manager.signal(3, 'finished', STOP);
  assert.deepEqual(log.at(-1), ['flash', 3, 'finished']);
});

test('a decision about an older request is refused', () => {
  const { manager, log } = setup();
  manager.renew();
  manager.signal(1, 'finished', STOP);
  const { seq } = manager.list()[0];
  manager.signal(1, 'question', {});
  assert.equal(manager.decide(1, seq, false), false);
  manager.settled(1);
  assert.equal(manager.decide(1, seq + 1, true), false);
  assert.deepEqual(log, []);
});

test("the idle reminder does not replace the finished turn it is about", () => {
  const { manager, log } = setup();
  manager.renew();
  manager.signal(1, 'finished', STOP);
  const reminder = { hook_event_name: 'Notification', notification_type: 'idle_prompt' };
  manager.signal(1, 'permission', reminder);
  assert.equal(manager.list()[0].message, 'Shall I?');
  manager.release();
  log.length = 0;
  manager.signal(1, 'permission', reminder);
  assert.deepEqual(log, [['flash', 1, 'permission']]);
  assert.equal(manager.list()[0].message, 'Shall I?');
});

test('a long message keeps its end', () => {
  const { manager } = setup();
  manager.signal(1, 'finished', { ...STOP, last_assistant_message: 'x'.repeat(MAX_MESSAGE_CHARS) + 'Which?' });
  const { message } = manager.list()[0];
  assert.equal(message.length, MAX_MESSAGE_CHARS);
  assert.ok(message.endsWith('Which?'));
});

test('over HTTP: renew, decide, stale and malformed decisions', async (t) => {
  const { manager } = setup();
  const server = express().use('/api', createAttentionManagerRouter(manager)).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => { server.once('listening', resolve); });
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/attention/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await post('tabs/1', { seq: 1, flash: true })).status, 409);
  await post('renew');
  manager.signal(1, 'finished', STOP);
  const { tabs } = (await post('renew')).body;
  assert.equal(tabs[0].id, 1);
  assert.equal((await post('tabs/1', { seq: tabs[0].seq })).status, 400);
  assert.equal((await post('tabs/1', { seq: tabs[0].seq, flash: false })).status, 200);
  await post('release');
  assert.equal(manager.active(), false);
});
