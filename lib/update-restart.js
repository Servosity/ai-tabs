/**
 * Applying an installed update by restarting, when nothing would be lost.
 *
 * The server keeps running the code it started with, so a newer version on
 * disk only takes effect on a restart, and a restart ends every session. It
 * is safe exactly when every tab can be brought back as it is: each one is an
 * agent that can resume its own session and is waiting for the user, and
 * nobody is typing. A plain shell, an agent that cannot resume, or an agent
 * in the middle of something holds the restart back for as long as it is
 * there.
 */

const { WAITING } = require('./agent-state');

const env = (name, fallback) => Number(process.env[name]) || fallback;
// package.json untouched this long: no install is still copying files.
const PACKAGE_SETTLED_MS = env('AI_TABS_UPDATE_PACKAGE_SETTLED_MS', 2 * 60 * 1000);
// Every agent waiting this long: none was just handed work.
const IDLE_SETTLED_MS = env('AI_TABS_UPDATE_IDLE_SETTLED_MS', 45 * 1000);
// No keystroke into any tab this recently: nobody is in the middle of typing.
const INPUT_QUIET_MS = env('AI_TABS_UPDATE_INPUT_QUIET_MS', 60 * 1000);
// No output from any tab this recently. An agent's own word that it is
// waiting is not taken alone: a missed hook would leave a working agent
// marked waiting, but a working agent keeps drawing.
const OUTPUT_QUIET_MS = env('AI_TABS_UPDATE_OUTPUT_QUIET_MS', 20 * 1000);
const CHECK_MS = env('AI_TABS_UPDATE_CHECK_MS', 30 * 1000);

/**
 * @param {object} facts
 * @param {string} facts.running version this process loaded
 * @param {string|null} facts.onDisk version in package.json now
 * @param {number} facts.packageAgeMs since package.json was last written
 * @param {string|null} [facts.attempted] a version a restart was already tried for
 * @param {Array<{id:number, resumable:boolean, state:string|null, since:number, lastOutputAt:number}>} facts.sessions
 * @param {number} facts.lastInputAt when anything was last typed into a tab
 * @param {number} facts.now
 * @returns {{ pending: boolean, blocker: string|null }} pending: an update is waiting;
 *   blocker: why not to restart for it now (null with pending means go)
 */
function updateDecision({ running, onDisk, packageAgeMs, attempted = null, sessions, lastInputAt, now }) {
  if (!onDisk || onDisk === running) return { pending: false, blocker: null };
  if (onDisk === attempted) return { pending: false, blocker: `a restart for ${onDisk} was already tried` };
  const blocked = (blocker) => ({ pending: true, blocker });
  if (packageAgeMs < PACKAGE_SETTLED_MS) return blocked('the install may still be copying files');
  const unresumable = sessions.filter((s) => !s.resumable).map((s) => s.id);
  if (unresumable.length) return blocked(`tab(s) ${unresumable.join(', ')} could not be brought back (a shell, or an agent that cannot resume)`);
  const working = sessions.filter((s) => s.state !== WAITING).map((s) => s.id);
  if (working.length) return blocked(`tab(s) ${working.join(', ')} still working`);
  const fresh = sessions.filter((s) => now - s.since < IDLE_SETTLED_MS).map((s) => s.id);
  if (fresh.length) return blocked(`tab(s) ${fresh.join(', ')} only just stopped`);
  const drawing = sessions.filter((s) => now - s.lastOutputAt < OUTPUT_QUIET_MS).map((s) => s.id);
  if (drawing.length) return blocked(`tab(s) ${drawing.join(', ')} still producing output`);
  if (now - lastInputAt < INPUT_QUIET_MS) return blocked('someone is typing');
  return { pending: true, blocker: null };
}

module.exports = { updateDecision, PACKAGE_SETTLED_MS, IDLE_SETTLED_MS, INPUT_QUIET_MS, OUTPUT_QUIET_MS, CHECK_MS };
