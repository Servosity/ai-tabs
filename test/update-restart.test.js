const { test } = require('node:test');
const assert = require('node:assert/strict');
const { updateDecision, PACKAGE_SETTLED_MS, IDLE_SETTLED_MS, INPUT_QUIET_MS, OUTPUT_QUIET_MS } = require('../lib/update-restart');

const NOW = 10_000_000;
const settled = NOW - IDLE_SETTLED_MS;
const waiting = (id) => ({ id, resumable: true, state: 'waiting', since: settled, lastOutputAt: NOW - OUTPUT_QUIET_MS });
const ready = {
  running: '1.0.0', onDisk: '1.1.0', packageAgeMs: PACKAGE_SETTLED_MS, attempted: null,
  sessions: [waiting(1), waiting(2)], lastInputAt: NOW - INPUT_QUIET_MS, now: NOW,
};

test('restart goes ahead when a settled update waits and every tab is a resumable agent at rest', () => {
  assert.deepEqual(updateDecision(ready), { pending: true, blocker: null });
  assert.deepEqual(updateDecision({ ...ready, sessions: [] }), { pending: true, blocker: null });
});

test('no update is pending when the versions match, the file is unreadable, or it was already tried', () => {
  assert.equal(updateDecision({ ...ready, onDisk: '1.0.0' }).pending, false);
  assert.equal(updateDecision({ ...ready, onDisk: null }).pending, false);
  assert.equal(updateDecision({ ...ready, attempted: '1.1.0' }).pending, false);
});

test('anything that could be lost holds the restart back', () => {
  const cases = [
    [{ packageAgeMs: PACKAGE_SETTLED_MS - 1 }, /copying files/],
    [{ sessions: [waiting(1), { id: 2, resumable: false, state: null, since: settled }] }, /tab\(s\) 2 could not be brought back/],
    [{ sessions: [waiting(1), { ...waiting(2), state: 'working' }] }, /tab\(s\) 2 still working/],
    [{ sessions: [{ ...waiting(1), state: null }] }, /tab\(s\) 1 still working/],
    [{ sessions: [waiting(1), { ...waiting(2), since: settled + 1 }] }, /tab\(s\) 2 only just stopped/],
    [{ sessions: [{ ...waiting(1), lastOutputAt: NOW - OUTPUT_QUIET_MS + 1 }] }, /tab\(s\) 1 still producing output/],
    [{ lastInputAt: NOW - INPUT_QUIET_MS + 1 }, /someone is typing/],
  ];
  for (const [change, why] of cases) {
    const decision = updateDecision({ ...ready, ...change });
    assert.equal(decision.pending, true);
    assert.match(decision.blocker, why);
  }
});
