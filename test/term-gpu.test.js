const { test } = require('node:test');
const assert = require('node:assert');

const {
  createGpuRenderer, RETRY_AFTER_LOSS_MS, MAX_LOSSES, LOSS_WINDOW_MS,
} = require('../public/term-gpu');

function fixture({ active = true, failCreate = false } = {}) {
  let clock = 0;
  const timers = [];
  const addons = [];
  // Loading an addon adds its WebGL canvas and a 2D link-layer canvas, as the
  // real one does; a context counts as released once loseContext is called.
  const canvases = [];
  const contexts = [];
  const term = {
    loaded: [],
    element: { querySelectorAll: () => canvases.slice() },
    loadAddon(a) {
      this.loaded.push(a);
      const gl = { lost: false, getExtension: (n) => (n === 'WEBGL_lose_context' ? { loseContext: () => { gl.lost = true; } } : null) };
      contexts.push(gl);
      canvases.push({ getContext: (kind) => (kind === 'webgl2' ? gl : null) });
      canvases.push({ getContext: () => null });
    },
  };
  const gpu = createGpuRenderer({
    term,
    active,
    createAddon: () => {
      if (failCreate) throw new Error('no WebGL');
      const addon = {
        disposed: false,
        atlasClears: 0,
        dispose() { this.disposed = true; },
        clearTextureAtlas() { this.atlasClears += 1; },
        onContextLoss(fn) { this.loseContext = fn; },
      };
      addons.push(addon);
      return addon;
    },
    now: () => clock,
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  });
  function advance(ms) {
    clock += ms;
    for (const t of timers.filter(x => x.at <= clock)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
  }
  return {
    gpu, term, addons, timers, advance, contexts,
    live: () => addons.filter(a => !a.disposed),
    heldContexts: () => contexts.filter(gl => !gl.lost).length,
  };
}

test('an on-screen tab starts on WebGL, a background tab does not', () => {
  assert.strictEqual(fixture({ active: true }).gpu.usingWebgl, true);
  const bg = fixture({ active: false });
  assert.strictEqual(bg.gpu.usingWebgl, false);
  assert.strictEqual(bg.addons.length, 0);
});

test('a tab going behind another one gives up its context, and gets one back when shown', () => {
  const f = fixture();
  f.gpu.deactivate();
  assert.strictEqual(f.gpu.usingWebgl, false);
  assert.strictEqual(f.addons[0].disposed, true);
  f.gpu.activate();
  assert.strictEqual(f.gpu.usingWebgl, true);
  assert.strictEqual(f.live().length, 1);
});

// dispose() alone left each old context alive in the GPU process: one more
// framebuffer and glyph atlas per tab switch.
test('a tab going behind releases its WebGL context, so switching does not pile them up', () => {
  const f = fixture();
  for (let i = 0; i < 20; i++) {
    f.gpu.deactivate();
    assert.strictEqual(f.heldContexts(), 0);
    f.gpu.activate();
  }
  assert.strictEqual(f.contexts.length, 21);
  assert.strictEqual(f.heldContexts(), 1);
});

test('activating twice does not stack two WebGL addons', () => {
  const f = fixture();
  f.gpu.activate();
  f.gpu.activate();
  assert.strictEqual(f.addons.length, 1);
});

test('a lost context falls back to the DOM renderer at once and retries WebGL later', () => {
  const f = fixture();
  f.addons[0].loseContext();
  assert.strictEqual(f.addons[0].disposed, true);
  assert.strictEqual(f.gpu.usingWebgl, false);
  f.advance(RETRY_AFTER_LOSS_MS - 1);
  assert.strictEqual(f.gpu.usingWebgl, false);
  f.advance(1);
  assert.strictEqual(f.gpu.usingWebgl, true);
  assert.strictEqual(f.live().length, 1);
});

test('a GPU reset and the addon\'s own late loss event count as one loss', () => {
  const f = fixture();
  const first = f.addons[0];
  f.gpu.gpuReset();
  first.loseContext(); // xterm fires this ~3 s after the reset
  f.advance(RETRY_AFTER_LOSS_MS);
  assert.strictEqual(f.addons.length, 2);
  assert.strictEqual(f.gpu.usingWebgl, true);
});

test('a tab hidden while waiting to retry does not take WebGL back', () => {
  const f = fixture();
  f.gpu.gpuReset();
  f.gpu.deactivate();
  f.advance(RETRY_AFTER_LOSS_MS);
  assert.strictEqual(f.gpu.usingWebgl, false);
  assert.strictEqual(f.timers.length, 0);
});

test('a GPU reset leaves a background tab alone', () => {
  const f = fixture({ active: false });
  f.gpu.gpuReset();
  f.advance(RETRY_AFTER_LOSS_MS);
  assert.strictEqual(f.addons.length, 0);
});

test(`${MAX_LOSSES} losses within the window keep the page on the DOM renderer`, () => {
  const f = fixture();
  for (let i = 0; i < MAX_LOSSES; i++) {
    f.gpu.gpuReset();
    f.advance(RETRY_AFTER_LOSS_MS);
  }
  assert.strictEqual(f.gpu.gaveUp, true);
  assert.strictEqual(f.gpu.usingWebgl, false);
  f.gpu.activate();
  assert.strictEqual(f.gpu.usingWebgl, false);
});

test('losses spread wider than the window never give up', () => {
  const f = fixture();
  for (let i = 0; i < MAX_LOSSES + 2; i++) {
    f.gpu.gpuReset();
    f.advance(LOSS_WINDOW_MS);
  }
  assert.strictEqual(f.gpu.gaveUp, false);
  assert.strictEqual(f.gpu.usingWebgl, true);
});

test('no WebGL at all leaves the DOM renderer and does not throw', () => {
  const f = fixture({ failCreate: true });
  assert.strictEqual(f.gpu.usingWebgl, false);
  f.gpu.clearAtlas();
  f.gpu.activate();
});

test('clearAtlas reaches only the live addon', () => {
  const f = fixture();
  f.gpu.clearAtlas();
  assert.strictEqual(f.addons[0].atlasClears, 1);
  f.gpu.deactivate();
  f.gpu.clearAtlas();
  assert.strictEqual(f.addons[0].atlasClears, 1);
});
