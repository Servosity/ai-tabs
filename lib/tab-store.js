const fs = require('fs');

/**
 * The saved tab list (data/tabs.json): what was open, kept on disk so the
 * tabs can be reopened when the sessions themselves are gone — the server
 * died, the machine restarted, or ai-tabs restarted itself for an update.
 *
 * Two lists:
 * - tabs: the sessions running now, each with what is needed to bring it
 *   back (folder, agent, the agent's own session id, whether it was working)
 *   and how it looked (title, pinned, muted, order).
 * - pending: tabs from an earlier run still waiting to be reopened. They stay
 *   on disk until their new session exists, so a second failure in the
 *   middle of a restore loses nothing.
 *
 * What is NOT brought back: a tab closed on purpose, and everything after a
 * deliberate quit. A tab whose process simply ended is kept for a short
 * while first: when Windows shuts down it ends the shells one by one before
 * the server, and those tabs were open, not closed.
 *
 * The machine can also die outright, with no shutdown at all. Each save is
 * therefore forced to the disk before it takes the old list's place (a file
 * only renamed into place comes back full of zeros), and the list before it
 * is kept beside it (tabs.json.prev) in case the newest is damaged anyway.
 */

const FILE_VERSION = 1;
// A tab whose process ended this recently before the last save was still
// open as far as the user is concerned.
const ENDED_GRACE_MS = 2 * 60 * 1000;
const SAVE_DEBOUNCE_MS = 500;
const HEARTBEAT_MS = 30 * 1000;
const MAX_TITLE_LENGTH = 120;
const PREVIOUS_SUFFIX = '.prev';

function readSnapshot(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== FILE_VERSION || !Array.isArray(parsed.tabs)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** What is wrong with a list that readSnapshot could not read; null when there is none. */
function describeDamage(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    return err.code === 'ENOENT' ? null : err.message;
  }
  const zeros = bytes.length > 0 && bytes.every((b) => b === 0);
  return `${bytes.length} bytes${zeros ? ', all zeros' : ''}, not a tab list`;
}

/**
 * The saved list to start from: the newest, or the one before it when the
 * newest is damaged or missing.
 * @returns {{ snapshot: object|null, problem: string|null }} problem: why the newest was not used
 */
function readNewest(file) {
  const snapshot = readSnapshot(file);
  if (snapshot) return { snapshot, problem: null };
  const previous = readSnapshot(file + PREVIOUS_SUFFIX);
  const damage = describeDamage(file);
  if (!previous) return { snapshot: null, problem: damage && `${damage}; there is no earlier copy` };
  return { snapshot: previous, problem: `${damage || 'missing'}; using the copy saved before it` };
}

/**
 * The tabs of a saved snapshot that should be reopened, in their saved
 * order: everything still pending from before, then every tab that was open
 * at the last save.
 * @param {object|null} snapshot from readSnapshot
 * @param {(agentId: string, agentSessionId: string) => boolean} canResume
 */
function tabsToRestore(snapshot, canResume) {
  if (!snapshot) return [];
  const wasOpen = (tab) => !!tab && (tab.endedAt == null || snapshot.savedAt - tab.endedAt <= ENDED_GRACE_MS);
  const seen = new Set();
  const out = [];
  const candidates = [...(Array.isArray(snapshot.pending) ? snapshot.pending : []), ...snapshot.tabs.filter(wasOpen)];
  for (const tab of candidates) {
    if (!tab || typeof tab.cwd !== 'string' || !tab.agentId || !tab.agentSessionId) continue;
    if (!canResume(tab.agentId, tab.agentSessionId) || seen.has(tab.agentSessionId)) continue;
    seen.add(tab.agentSessionId);
    out.push({
      cwd: tab.cwd,
      agentId: tab.agentId,
      agentSessionId: tab.agentSessionId,
      state: tab.state || null,
      title: typeof tab.title === 'string' ? tab.title : null,
      pinned: tab.pinned === true,
      muted: tab.muted === true,
      order: typeof tab.order === 'number' ? tab.order : Number.MAX_SAFE_INTEGER,
    });
  }
  // Array.prototype.sort is stable: tabs with no saved order keep theirs.
  return out.sort((a, b) => a.order - b.order);
}

/**
 * @param {object} opts
 * @param {string} opts.file
 * @param {() => number} [opts.now]
 * @param {Pick<typeof fs, 'writeFileSync'|'renameSync'|'rmSync'>} [opts.disk]
 */
function createTabStore({ file, now = () => Date.now(), disk = fs }) {
  const tabs = new Map(); // live sessionId → saved entry
  let pending = [];
  let planned = false;
  let frozen = false;
  let frozenAt = null; // a frozen list keeps saying when it was frozen, not when it was last written
  let saveTimer = null;
  // Nothing is written until begin(): a server process that turns out not to
  // own the port (another is already running) must never touch the file the
  // real one keeps.
  let owner = false;
  // Is the file there now a good list, worth keeping as the previous one?
  let newestIsGood = false;

  function write(text) {
    const tmp = `${file}.tmp`;
    disk.writeFileSync(tmp, text, { flush: true });
    if (newestIsGood) {
      try {
        disk.renameSync(file, file + PREVIOUS_SUFFIX);
      } catch (err) {
        // Held by a virus scanner, say. The new list matters more than the copy.
        console.warn(`[tab-store] could not keep the previous ${file}: ${err.message}`);
      }
    }
    disk.renameSync(tmp, file);
    newestIsGood = true;
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!owner) return;
    // A frozen list is kept whole: during a slow Windows shutdown the tabs
    // that ended first would otherwise age out before the server is stopped.
    const cutoff = now() - ENDED_GRACE_MS;
    for (const [id, tab] of tabs) {
      if (!frozen && tab.endedAt != null && tab.endedAt < cutoff) tabs.delete(id);
    }
    const snapshot = { version: FILE_VERSION, savedAt: frozenAt ?? now(), planned, tabs: [...tabs.values()], pending };
    try {
      write(JSON.stringify(snapshot, null, 2));
    } catch (err) {
      console.warn(`[tab-store] could not save ${file}: ${err.message}`);
    }
  }

  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS);
    if (saveTimer.unref) saveTimer.unref();
  }

  const heartbeat = setInterval(save, HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();

  return {
    /**
     * Read what the last run left and start this run's list from it: its
     * restorable tabs become this run's pending ones.
     * @returns {{ pending: object[], planned: boolean, problem: string|null }}
     *   planned: the last run restarted itself on purpose; problem: the newest list was damaged
     */
    begin(canResume) {
      owner = true;
      const { snapshot, problem } = readNewest(file);
      newestIsGood = !!snapshot && !problem;
      pending = tabsToRestore(snapshot, canResume);
      const wasPlanned = !!(snapshot && snapshot.planned);
      save();
      return { pending: pending.map((tab) => ({ ...tab })), planned: wasPlanned, problem };
    },

    /** A session started. */
    add(sessionId, { cwd, agentId }) {
      tabs.set(sessionId, {
        sessionId, cwd: cwd || null, agentId: agentId || null, agentSessionId: null, state: null,
        title: null, pinned: false, muted: false, order: tabs.size, createdAt: now(), endedAt: null,
      });
      saveSoon();
    },

    /** What the tab's agent says about itself. */
    setAgent(sessionId, { agentId, agentSessionId, state }) {
      const tab = tabs.get(sessionId);
      if (!tab) return;
      if (agentId && !tab.agentId) tab.agentId = agentId;
      if (agentSessionId) tab.agentSessionId = agentSessionId;
      if (state) tab.state = state;
      saveSoon();
    },

    /** How a desktop app shows the tab. Unknown fields and other types are ignored. */
    setLayout(sessionId, layout) {
      const tab = tabs.get(sessionId);
      if (!tab || !layout || typeof layout !== 'object') return;
      if (typeof layout.title === 'string') tab.title = layout.title.slice(0, MAX_TITLE_LENGTH);
      if (typeof layout.pinned === 'boolean') tab.pinned = layout.pinned;
      if (typeof layout.muted === 'boolean') tab.muted = layout.muted;
      if (typeof layout.order === 'number' && Number.isFinite(layout.order)) tab.order = layout.order;
      saveSoon();
    },

    /** The session's process ended by itself. */
    ended(sessionId) {
      const tab = tabs.get(sessionId);
      if (!tab || frozen) return;
      tab.endedAt = now();
      saveSoon();
    },

    /** The tab was closed on purpose: it is not coming back. */
    closed(sessionId) {
      if (frozen || !tabs.delete(sessionId)) return;
      save();
    },

    /** A pending tab has its new session (or cannot be reopened): stop carrying it. */
    restored(agentSessionId) {
      const before = pending.length;
      pending = pending.filter((tab) => tab.agentSessionId !== agentSessionId);
      if (pending.length !== before) save();
    },

    /**
     * The machine or the server is going down with the tabs open: keep the
     * list exactly as it is, whatever ends from here on.
     * @param {object} [opts]
     * @param {boolean} [opts.planned] ai-tabs is restarting itself and will reopen them
     */
    freeze({ planned: isPlanned = false } = {}) {
      planned = isPlanned;
      if (frozenAt == null) frozenAt = now();
      frozen = true;
      save();
    },

    /** A deliberate quit: nothing is brought back next time. */
    clear() {
      if (frozen) return;
      tabs.clear();
      pending = [];
      // Straight over the old list, and no copy of it left to fall back to.
      newestIsGood = false;
      save();
      if (!owner) return;
      try {
        disk.rmSync(file + PREVIOUS_SUFFIX, { force: true });
      } catch (err) {
        console.warn(`[tab-store] could not remove the previous ${file}: ${err.message}`); // never holds up the quit
      }
    },

    get: (sessionId) => tabs.get(sessionId) || null,
    list: () => [...tabs.values()].map((tab) => ({ ...tab })),
    pending: () => pending.map((tab) => ({ ...tab })),
    flush: save,
  };
}

module.exports = {
  createTabStore, tabsToRestore, readSnapshot, ENDED_GRACE_MS, FILE_VERSION,
};
