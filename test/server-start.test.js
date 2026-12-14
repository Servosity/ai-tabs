// lib/server-start.js on a made-up clock: no real time, network or process.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { startServer, SLOW_AFTER_MS, FAILED_AFTER_MS } = require('../lib/server-start');

const SECOND = 1000;

/**
 * @param {object} world
 * @param {(t: number, spawns: number) => boolean} world.answers whether /api/health answers at time t
 * @param {Array<{after: number, code: number}|null>} [world.exits] per spawn: when and how it exits (null: stays)
 * @param {number} [world.quitAt] when the user quits
 */
async function run({ answers, exits = [], quitAt = Infinity }) {
  let t = 0;
  const due = [];
  const spawnedAt = [];
  const logged = [];
  const statuses = [];
  const abort = new AbortController();
  const result = await startServer({
    url: 'http://localhost:1',
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      for (const event of due.filter((e) => e.at <= t && !e.done)) { event.done = true; event.fire(); }
      if (t >= quitAt) abort.abort();
      assert.ok(t < 3600 * SECOND, 'still waiting after an hour');
    },
    fetchImpl: async () => {
      if (!answers(t, spawnedAt.length)) throw new Error('refused');
      return { ok: true };
    },
    spawnServer: () => {
      const child = Object.assign(new EventEmitter(), { pid: 100 + spawnedAt.length });
      const exit = exits[spawnedAt.length];
      if (exit) due.push({ at: t + exit.after, fire: () => child.emit('exit', exit.code, null) });
      spawnedAt.push(t);
      return child;
    },
    log: (kind, detail) => logged.push({ kind, ...detail }),
    onStatus: (status) => statuses.push({ ...status, at: t }),
    signal: abort.signal,
  });
  return { result, spawnedAt, statuses, kinds: logged.map((l) => l.kind), logged };
}

test('a server that answers at once is used at once, with nothing on screen', async () => {
  const { result, spawnedAt, statuses, kinds } = await run({ answers: () => true });
  assert.deepEqual(result, { tookMs: 0, attempts: 1 });
  assert.deepEqual(spawnedAt, [0]);
  assert.deepEqual(statuses, []);
  assert.deepEqual(kinds, ['server-start', 'server-up']);
});

test('a server that needs 20 seconds is waited for, with a notice, and never started twice', async () => {
  const { result, spawnedAt, statuses } = await run({ answers: (t) => t >= 20 * SECOND });
  assert.equal(result.tookMs, 20 * SECOND);
  assert.deepEqual(spawnedAt, [0]);
  assert.deepEqual(statuses.map((s) => s.phase), ['slow']);
  assert.ok(statuses[0].at >= SLOW_AFTER_MS && statuses[0].at < SLOW_AFTER_MS + SECOND);
});

test('a server process that dies is started again instead of waiting out the time', async () => {
  const { result, logged } = await run({
    answers: (t, spawns) => spawns === 2,
    exits: [{ after: 300, code: 1 }],
  });
  assert.equal(result.attempts, 2);
  assert.ok(result.tookMs < 2 * SECOND, `took ${result.tookMs}ms`);
  assert.equal(logged.find((l) => l.kind === 'server-exited').code, 1);
});

test('a port another server already holds is not a failure: that server is used', async () => {
  // Ours defers (exit 0) before the other one gets round to answering.
  const { result, kinds } = await run({ answers: (t) => t >= 400, exits: [{ after: 200, code: 0 }] });
  assert.deepEqual(result, { tookMs: 400, attempts: 1 });
  assert.deepEqual(kinds, ['server-start', 'server-exited', 'server-up']);
});

test('a server that never answers: the reason is shown after a minute and it recovers when one does', async () => {
  const dead = Array.from({ length: 100 }, () => ({ after: 100, code: 1 }));
  const { result, spawnedAt, statuses, kinds } = await run({ answers: (t) => t >= 600 * SECOND, exits: dead });
  assert.ok(result.tookMs >= 600 * SECOND);
  const failed = statuses.filter((s) => s.phase === 'failed');
  assert.ok(failed[0].at >= FAILED_AFTER_MS && failed[0].at < FAILED_AFTER_MS + 2 * SECOND);
  assert.match(failed[0].reason, /exit code 1/);
  assert.equal(kinds.filter((k) => k === 'server-start-failed').length, 1, 'said once, not every round');
  assert.ok(spawnedAt.some((t) => t > FAILED_AFTER_MS), 'still trying after the notice');
  assert.ok(spawnedAt.length < 25, `${spawnedAt.length} starts in ten minutes`);
});

test('the reason is the current process once it has outlived the last one', async () => {
  const { statuses } = await run({ answers: (t) => t >= 70 * SECOND, exits: [{ after: 100, code: 1 }] });
  assert.deepEqual(statuses.filter((s) => s.phase === 'failed').map((s) => s.reason),
    ['The server was started but has not answered yet.']);
});

test('a process that could not even be started is retried', async () => {
  let calls = 0;
  let t = 0;
  const result = await startServer({
    url: 'http://localhost:1', now: () => t, sleep: async (ms) => { t += ms; }, log: () => {}, onStatus: () => {},
    fetchImpl: async () => { if (calls < 2) throw new Error('refused'); return { ok: true }; },
    spawnServer: () => { if (++calls === 1) throw new Error('EACCES'); return new EventEmitter(); },
  });
  assert.equal(result.attempts, 2);
});

test('quitting ends the wait and starts nothing more', async () => {
  const { result, spawnedAt } = await run({
    answers: () => false, exits: [{ after: 100, code: 1 }], quitAt: 200,
  });
  assert.equal(result, null);
  assert.deepEqual(spawnedAt, [0]);
});

test('quitting cuts a probe that is still waiting for its answer', async () => {
  const abort = new AbortController();
  let t = 0;
  const result = await startServer({
    url: 'http://localhost:1', now: () => t, log: () => {}, onStatus: () => {}, signal: abort.signal,
    sleep: async (ms) => { t += ms; },
    spawnServer: () => new EventEmitter(),
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
      setImmediate(() => {
        abort.abort();
        if (!signal.aborted) reject(new Error('the probe was not told'));
        assert.ok(signal.aborted);
      });
    }),
  });
  assert.equal(result, null);
});

test('once the app is quitting no server is started at all', async () => {
  let spawns = 0;
  const result = await startServer({
    url: 'http://localhost:1', log: () => {}, onStatus: () => {}, signal: AbortSignal.abort(),
    spawnServer: () => { spawns += 1; return new EventEmitter(); },
    fetchImpl: async () => ({ ok: true }),
  });
  assert.deepEqual([result, spawns], [null, 0]);
});
