const express = require('express');

/**
 * Lets one local program decide which tabs flash.
 *
 * On its own, ai-tabs flashes a tab for everything lib/attention-hook.js
 * calls attention, a finished turn included. A program that looks closer (it
 * may show the questions itself) can take that decision over: it renews a
 * lease every few seconds, reads what each tab last asked attention for, and
 * turns single tabs' flash on or off. When it stops renewing, whatever it had
 * not dealt with flashes after all and ai-tabs decides again, so a crashed
 * manager never hides a question.
 */

const LEASE_MS = 30 * 1000;
const MAX_MESSAGE_CHARS = 4000; // the end of it: that is where a question is
const IDLE_NOTIFICATION_TYPE = 'idle_prompt';
const LOOPBACK = Object.freeze(new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']));

function tail(raw) {
  return typeof raw === 'string' && raw ? raw.slice(-MAX_MESSAGE_CHARS) : null;
}

/**
 * @param {object} deps
 * @param {(id: number, reason: string|null, decided: boolean) => void} deps.flash
 *   decided: the manager asked for it, so it shows whatever the page thinks
 * @param {(id: number) => void} deps.clearFlash
 * @param {string} [deps.boot] names this server process: `seq` starts over with it
 * @param {() => number} [deps.now]
 * @param {Function} [deps.setTimer]
 * @param {Function} [deps.clearTimer]
 */
function createAttentionManager({ flash, clearFlash, boot = null, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  const tabs = new Map(); // tab id → what it last wanted attention for
  let lease = null;
  let nextSeq = 1;

  function end() {
    if (!lease) return;
    clearTimer(lease);
    lease = null;
    for (const entry of tabs.values()) {
      if (entry.flashing !== null) continue; // the manager decided this one
      entry.flashing = true;
      flash(entry.id, entry.reason, true);
    }
  }

  return {
    active: () => lease !== null,

    renew() {
      if (lease) clearTimer(lease);
      lease = setTimer(end, LEASE_MS);
      if (lease && typeof lease.unref === 'function') lease.unref();
    },

    release: end,

    /** A tab asks for attention. */
    signal(id, reason, payload = {}) {
      const type = payload.notification_type || null;
      const managed = lease !== null;
      const known = tabs.get(id);
      if (type === IDLE_NOTIFICATION_TYPE && known) {
        // Claude's reminder a minute after a finished turn says nothing new:
        // the turn's own entry, with its message, stands.
        if (managed) return;
        known.flashing = true;
        flash(id, reason, false);
        return;
      }
      tabs.set(id, {
        id,
        seq: nextSeq++,
        reason: reason || null,
        event: payload.hook_event_name || null,
        notificationType: type,
        message: tail(payload.last_assistant_message) || tail(payload.message),
        at: now(),
        flashing: managed ? null : true, // null: not decided yet
      });
      if (!managed) flash(id, reason, false);
    },

    /** The user spoke to it, or the session ended: nothing is wanted any more. */
    settled(id) {
      tabs.delete(id);
    },

    /** A desktop app (re)connected and may have missed some: say it all again. */
    replay() {
      if (!lease) return;
      for (const entry of tabs.values()) {
        if (entry.flashing === true) flash(entry.id, entry.reason, true);
        else if (entry.flashing === false) clearFlash(entry.id);
      }
    },

    boot,
    list: () => [...tabs.values()].map((entry) => ({ ...entry })),

    /** @returns {boolean} false when the tab has asked for something else since `seq` */
    decide(id, seq, on) {
      const entry = tabs.get(id);
      if (!lease || !entry || entry.seq !== seq) return false;
      if (entry.flashing === on) return true;
      entry.flashing = on;
      if (on) flash(id, entry.reason, true);
      else clearFlash(id);
      return true;
    },
  };
}

/** HTTP side, for programs on this machine only. */
function createAttentionManagerRouter(manager) {
  const router = express.Router();
  router.use('/attention', (req, res, next) => {
    if (!LOOPBACK.has(req.socket.remoteAddress)) return res.status(403).json({ error: 'local only' });
    next();
  });

  router.post('/attention/renew', (req, res) => {
    manager.renew();
    res.json({ leaseMs: LEASE_MS, boot: manager.boot, tabs: manager.list() });
  });

  router.post('/attention/release', (req, res) => {
    manager.release();
    res.json({ ok: true });
  });

  router.post('/attention/tabs/:id', express.json(), (req, res) => {
    const id = Number(req.params.id);
    const { seq, flash } = req.body || {};
    if (!Number.isInteger(id) || !Number.isInteger(seq) || typeof flash !== 'boolean') {
      return res.status(400).json({ error: 'needs a tab id, seq (integer) and flash (boolean)' });
    }
    if (!manager.decide(id, seq, flash)) {
      return res.status(409).json({ error: 'not managed, or the tab has moved on since' });
    }
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createAttentionManager, createAttentionManagerRouter, LEASE_MS, MAX_MESSAGE_CHARS };
