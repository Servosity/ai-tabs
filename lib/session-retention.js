/**
 * How long a session nobody is looking at stays alive.
 *
 * A tab closed on purpose is killed at once, by an explicit message. A
 * session that merely lost its last viewer was not closed: its window
 * crashed, a laptop went to sleep, a phone walked out of range. Those are
 * kept for a long time, and never ended while no desktop app is connected at
 * all, because that is exactly the state a crashed app leaves behind. Once an
 * app is back it gets a grace period to reattach before anything is reaped.
 */

const DEFAULT_RETENTION_HOURS = 12;
const HOUR_MS = 60 * 60 * 1000;
// A returning app reattaches within seconds; this is deliberately generous.
const REATTACH_GRACE_MS = 5 * 60 * 1000;
const SWEEP_MS = 60 * 1000;

/** The retention period in force (settings.sessions.retentionHours, hours). */
function retentionMs(settings) {
  const hours = settings && settings.sessions ? settings.sessions.retentionHours : null;
  return (typeof hours === 'number' && hours > 0 ? hours : DEFAULT_RETENTION_HOURS) * HOUR_MS;
}

function createRetention({ now = () => Date.now(), graceMs = REATTACH_GRACE_MS } = {}) {
  const unwatchedSince = new Map(); // sessionId → when its last viewer left
  let appSince = null; // when a desktop app was last seen arriving, null while none is connected

  return {
    /** The session's last viewer left without closing it. */
    unwatched(sessionId) {
      if (!unwatchedSince.has(sessionId)) unwatchedSince.set(sessionId, now());
    },
    /** Somebody is looking at it again, or it ended. */
    watched(sessionId) {
      unwatchedSince.delete(sessionId);
    },
    isUnwatched: (sessionId) => unwatchedSince.has(sessionId),
    /** Whether any desktop app is connected right now. */
    setAppConnected(connected) {
      if (!connected) appSince = null;
      else if (appSince == null) appSince = now();
    },
    /** Sessions unwatched for the whole period, with an app back long enough to have taken them. */
    due(periodMs) {
      if (appSince == null || now() - appSince < graceMs) return [];
      const out = [];
      for (const [id, since] of unwatchedSince) {
        if (now() - since >= periodMs) out.push(id);
      }
      return out;
    },
  };
}

module.exports = {
  createRetention, retentionMs, DEFAULT_RETENTION_HOURS, REATTACH_GRACE_MS, SWEEP_MS,
};
