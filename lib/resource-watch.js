/**
 * The app keeps an eye on its own size.
 *
 * Every few minutes it reads its processes from Electron (app.getAppMetrics):
 * how many there are, how many are page renderers, and how much private
 * memory the GPU process holds. A line goes to data/crash.log now and then,
 * so a slow climb can be read back after the fact, and a warning is raised
 * once when either of two things looks wrong:
 *
 * - the GPU process is large and still growing: it should level off at a
 *   few hundred MB however long the app runs;
 * - more renderers than the open tabs and the app's own pages explain: a
 *   closed tab whose page never went away.
 *
 * A warning is raised once and again only after the condition has cleared.
 */

const SAMPLE_MS = 5 * 60 * 1000;
// One crash.log line per this many samples (every 30 min), and on a warning.
const RECORD_EVERY = 6;
// Samples kept: an hour of history at SAMPLE_MS.
const HISTORY = 12;
const GPU_WARN_MB = 1500;
const GPU_GROWTH_WARN_MB = 500;
// Pages each window has besides its tabs (tab bar, ticket strip), and the
// app's own one-off pages (the drag ghost; the picker or status window).
const PAGES_PER_WINDOW = 2;
const APP_PAGES = 2;
// A renderer surplus has to be seen this many samples in a row: a closing
// tab's page lingers for a moment after the tab is gone.
const SURPLUS_SAMPLES = 2;

const KB_PER_MB = 1024;

/** One sample from app.getAppMetrics() output. */
function summarize(metrics, { windows, tabs }, at) {
  const gpu = metrics.find((m) => m.type === 'GPU');
  const gpuKb = gpu && gpu.memory ? (gpu.memory.privateBytes || gpu.memory.workingSetSize || 0) : 0;
  return {
    at,
    processes: metrics.length,
    renderers: metrics.filter((m) => m.type === 'Tab').length,
    gpuMB: Math.round(gpuKb / KB_PER_MB),
    windows,
    tabs,
  };
}

/** What is wrong in this history (newest last): a list of { kind, detail }. */
function assess(history) {
  const now = history[history.length - 1];
  if (!now) return [];
  const problems = [];

  const oldest = history[0];
  const growth = now.gpuMB - oldest.gpuMB;
  if (now.gpuMB >= GPU_WARN_MB && growth >= GPU_GROWTH_WARN_MB) {
    problems.push({
      kind: 'gpu-growth',
      detail: `GPU process at ${now.gpuMB} MB, up ${growth} MB in ${Math.round((now.at - oldest.at) / 60000)} min`,
    });
  }

  const recent = history.slice(-SURPLUS_SAMPLES);
  const surplus = (s) => s.renderers - (s.tabs + s.windows * PAGES_PER_WINDOW + APP_PAGES);
  if (recent.length === SURPLUS_SAMPLES && recent.every((s) => surplus(s) > 0)) {
    problems.push({
      kind: 'renderer-surplus',
      detail: `${now.renderers} page renderers for ${now.tabs} tab(s) in ${now.windows} window(s)`,
    });
  }
  return problems;
}

/**
 * @param {object} deps
 * @param {Function} deps.metrics   () => app.getAppMetrics()
 * @param {Function} deps.counts    () => ({ windows, tabs })
 * @param {Function} deps.record    (event, detail) => void, to crash.log
 * @param {Function} deps.warn      (problem) => void, shown to the user
 * @param {Function} [deps.now]
 * @param {Function} [deps.setTimer]
 */
function watchResources({ metrics, counts, record, warn, now = Date.now, setTimer = setInterval }) {
  const history = [];
  const raised = new Set();
  let n = 0;

  function sample() {
    let s;
    try {
      s = summarize(metrics(), counts(), now());
    } catch (e) {
      record('resources-failed', { error: e && e.message });
      return;
    }
    history.push(s);
    if (history.length > HISTORY) history.shift();
    if (n++ % RECORD_EVERY === 0) record('resources', s);

    const problems = assess(history);
    const kinds = new Set(problems.map((p) => p.kind));
    for (const kind of [...raised]) if (!kinds.has(kind)) raised.delete(kind);
    for (const p of problems) {
      if (raised.has(p.kind)) continue;
      raised.add(p.kind);
      record('resources-warning', { ...p, sample: s });
      warn(p);
    }
  }

  const timer = setTimer(sample, SAMPLE_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return { sample, history };
}

module.exports = {
  watchResources, assess, summarize,
  SAMPLE_MS, GPU_WARN_MB, GPU_GROWTH_WARN_MB, PAGES_PER_WINDOW, APP_PAGES, SURPLUS_SAMPLES,
};
