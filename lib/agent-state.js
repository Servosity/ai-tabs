/**
 * What the agent in each tab is doing, learned from its own hooks: which of
 * its sessions the tab is running (the id its resume flag takes) and whether
 * it is working or waiting for the user.
 *
 * Only agents that report through hooks are known here (Claude Code, via the
 * settings file ai-tabs passes it). A tab with no entry, or with a null
 * state, is a plain shell or an agent that says nothing: it can be neither
 * resumed nor safely interrupted.
 */

const WAITING = 'waiting';
const WORKING = 'working';

const MAX_SESSION_ID_LENGTH = 128;
const LIVE_TASK_STATUSES = Object.freeze(new Set(['running', 'pending']));

/**
 * Did the turn end with something still running in the background (a
 * subagent, a workflow, a shell command)? Then the agent is not finished,
 * whatever it says.
 */
function hasLiveBackgroundWork(payload) {
  const tasks = payload.background_tasks;
  if (Array.isArray(tasks) && tasks.some((t) => t && LIVE_TASK_STATUSES.has(t.status))) return true;
  // Scheduled wake-ups (a loop, a reminder): the session means to carry on,
  // and they live only in the running process.
  return Array.isArray(payload.session_crons) && payload.session_crons.length > 0;
}

function cleanSessionId(raw) {
  return typeof raw === 'string' && raw && raw.length <= MAX_SESSION_ID_LENGTH ? raw : null;
}

/**
 * @param {object} [opts]
 * @param {() => number} [opts.now]
 * @param {(tabId: number) => void} [opts.onChange] a tab's session id or state changed
 */
function createAgentState({ now = () => Date.now(), onChange = () => {} } = {}) {
  const tabs = new Map(); // tabId → { agentSessionId, state, since }

  function entry(tabId) {
    if (!tabs.has(tabId)) tabs.set(tabId, { agentSessionId: null, state: null, since: now() });
    return tabs.get(tabId);
  }

  function update(tabId, { agentSessionId, state }) {
    const e = entry(tabId);
    let changed = false;
    if (agentSessionId && agentSessionId !== e.agentSessionId) {
      e.agentSessionId = agentSessionId;
      changed = true;
    }
    if (state && state !== e.state) {
      e.state = state;
      e.since = now();
      changed = true;
    }
    if (changed) onChange(tabId);
  }

  return {
    WAITING,
    WORKING,

    /**
     * Take in one hook payload for a tab.
     * @returns {{ started: boolean }} started: the agent just came up (or resumed) and is at its prompt
     */
    applyHook(tabId, payload) {
      if (!payload || typeof payload !== 'object') return { started: false };
      const agentSessionId = cleanSessionId(payload.session_id);
      const event = payload.hook_event_name;
      let state = null;
      if (event === 'SessionStart') state = entry(tabId).state === WORKING ? null : WAITING;
      else if (event === 'UserPromptSubmit') state = WORKING;
      else if (event === 'Stop' && payload.stop_hook_active !== true) {
        state = hasLiveBackgroundWork(payload) ? WORKING : WAITING;
      }
      update(tabId, { agentSessionId, state });
      return { started: event === 'SessionStart' };
    },

    /** A session id seen outside the lifecycle hooks (the statusline payload). */
    noteSessionId(tabId, raw) {
      update(tabId, { agentSessionId: cleanSessionId(raw) });
    },

    /** @returns {{ agentSessionId: string|null, state: string|null, since: number }|null} */
    get(tabId) {
      return tabs.get(tabId) || null;
    },

    forget(tabId) {
      tabs.delete(tabId);
    },
  };
}

module.exports = { createAgentState, hasLiveBackgroundWork, WAITING, WORKING };
