const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const { watchGpu, isGpuCrash, RECOVER_AFTER_MS } = require('../lib/gpu-recovery');

function fixture() {
  const app = new EventEmitter();
  const timers = [];
  let recovered = 0;
  watchGpu({
    app,
    recover: () => { recovered += 1; },
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  const gone = (details) => app.emit('child-process-gone', {}, details);
  const fire = () => { for (const t of timers.splice(0)) t.fn(); };
  return { gone, fire, timers, recovered: () => recovered };
}

// What crash.log recorded for the 2026-11-29 driver reset.
const TDR = { type: 'GPU', reason: 'crashed', exitCode: 34, serviceName: 'GPU' };

test('a GPU crash repaints the windows after a delay', () => {
  const f = fixture();
  f.gone(TDR);
  assert.strictEqual(f.recovered(), 0);
  assert.strictEqual(f.timers[0].ms, RECOVER_AFTER_MS);
  f.fire();
  assert.strictEqual(f.recovered(), 1);
});

test('a burst of GPU crashes ends in one recovery', () => {
  const f = fixture();
  f.gone(TDR);
  f.gone({ ...TDR, reason: 'launch-failed' });
  assert.strictEqual(f.timers.length, 1);
  f.fire();
  assert.strictEqual(f.recovered(), 1);
});

test('other processes, and a GPU process that exits cleanly, are left alone', () => {
  const f = fixture();
  f.gone({ type: 'Utility', reason: 'crashed', exitCode: 1 });
  f.gone({ type: 'GPU', reason: 'clean-exit', exitCode: 0 });
  assert.strictEqual(f.timers.length, 0);
  assert.strictEqual(isGpuCrash(undefined), false);
});

test('a recovery that throws does not escape the timer', () => {
  const app = new EventEmitter();
  let fn;
  watchGpu({ app, recover: () => { throw new Error('view gone'); }, setTimer: (f) => { fn = f; } });
  app.emit('child-process-gone', {}, TDR);
  assert.doesNotThrow(() => fn());
});
