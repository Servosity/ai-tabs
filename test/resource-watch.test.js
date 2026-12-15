const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  watchResources, assess, summarize,
  GPU_WARN_MB, GPU_GROWTH_WARN_MB, PAGES_PER_WINDOW, APP_PAGES,
} = require('../lib/resource-watch');

const MIN = 60 * 1000;

function metricsFor({ gpuMB, renderers }) {
  return [
    { type: 'Browser', memory: { privateBytes: 100 * 1024 } },
    { type: 'GPU', memory: { privateBytes: gpuMB * 1024 } },
    { type: 'Utility', memory: { privateBytes: 10 * 1024 } },
    ...Array.from({ length: renderers }, () => ({ type: 'Tab', memory: { privateBytes: 50 * 1024 } })),
  ];
}

const expectedRenderers = (tabs, windows = 1) => tabs + windows * PAGES_PER_WINDOW + APP_PAGES;

test('a sample counts processes, renderers and the GPU process\'s memory', () => {
  const s = summarize(metricsFor({ gpuMB: 300, renderers: 5 }), { windows: 1, tabs: 2 }, 7);
  assert.deepStrictEqual(s, { at: 7, processes: 8, renderers: 5, gpuMB: 300, windows: 1, tabs: 2 });
});

test('a large GPU process that is still growing is a problem; a large steady one is not', () => {
  const sample = (at, gpuMB) => ({ at, gpuMB, renderers: expectedRenderers(8), tabs: 8, windows: 1 });
  const growing = [sample(0, GPU_WARN_MB - GPU_GROWTH_WARN_MB), sample(60 * MIN, GPU_WARN_MB)];
  assert.deepStrictEqual(assess(growing).map((p) => p.kind), ['gpu-growth']);

  const steady = [sample(0, GPU_WARN_MB + 100), sample(60 * MIN, GPU_WARN_MB + 150)];
  assert.deepStrictEqual(assess(steady), []);
  const smallButGrowing = [sample(0, 100), sample(60 * MIN, 100 + GPU_GROWTH_WARN_MB)];
  assert.deepStrictEqual(assess(smallButGrowing), []);
});

test('renderers beyond what the tabs explain are a problem only when seen twice in a row', () => {
  const sample = (renderers) => ({ at: 0, gpuMB: 200, renderers, tabs: 4, windows: 1 });
  const extra = expectedRenderers(4) + 1;
  assert.deepStrictEqual(assess([sample(expectedRenderers(4)), sample(extra)]), []);
  assert.deepStrictEqual(assess([sample(extra), sample(extra)]).map((p) => p.kind), ['renderer-surplus']);
});

test('the watcher records samples and warns once per problem until it clears', () => {
  let clock = 0;
  let gpuMB = 200;
  const records = [];
  const warnings = [];
  const w = watchResources({
    metrics: () => metricsFor({ gpuMB, renderers: expectedRenderers(8) }),
    counts: () => ({ windows: 1, tabs: 8 }),
    record: (event) => records.push(event),
    warn: (p) => warnings.push(p.kind),
    now: () => clock,
    setTimer: () => null,
  });

  for (let i = 0; i < 12; i++) { clock += 5 * MIN; gpuMB += 200; w.sample(); }
  assert.deepStrictEqual(warnings, ['gpu-growth'], 'warned more than once for the same growth');
  assert.ok(records.includes('resources'));
  assert.ok(records.includes('resources-warning'));

  for (let i = 0; i < 12; i++) { clock += 5 * MIN; w.sample(); } // levels off: clears
  gpuMB = 200;
  for (let i = 0; i < 12; i++) { clock += 5 * MIN; gpuMB += 200; w.sample(); }
  assert.deepStrictEqual(warnings, ['gpu-growth', 'gpu-growth']);
});
