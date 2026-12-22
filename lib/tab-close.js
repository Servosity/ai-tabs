/**
 * Telling the server that a tab was closed on purpose, so its session ends.
 *
 * The tab's own page also sends a kill, but only if its socket happens to be
 * open at that moment; a page that was reconnecting, hung or crashed says
 * nothing, and its session would run on with no tab to reach it by. So the
 * app says it too, over its control connection. A close is kept until the
 * server confirms it, and sent again each time the connection comes back.
 */

/**
 * @param {object} deps
 * @param {(msg: object) => boolean} deps.send sends on the control connection; false when it is down
 * @param {(line: string) => void} deps.log
 */
function createCloseReporter({ send, log }) {
  let unconfirmed = [];

  return {
    /**
     * @param {{ sessionId: number|null, boot: string|null, client: object }} close
     *   boot: the server process the id belongs to; another one ignores it
     */
    closed({ sessionId, boot, client }) {
      if (!Number.isInteger(sessionId)) {
        log('[tab-close] closed a tab that had no session');
        return;
      }
      const msg = { type: 'tab-closed', sessionId, boot, client };
      unconfirmed.push(msg);
      const sent = send(msg);
      log(`[tab-close] session=${sessionId} ${sent ? 'told the server' : 'server unreachable, will tell it on reconnect'}`);
    },
    /** The server has dealt with it (ended, already gone, or not ours to end). */
    confirmed(sessionId) {
      unconfirmed = unconfirmed.filter((msg) => msg.sessionId !== sessionId);
    },
    /** The control connection is up again. */
    flush() {
      for (const msg of unconfirmed) {
        if (send(msg)) log(`[tab-close] session=${msg.sessionId} told the server again after reconnecting`);
      }
    },
  };
}

module.exports = { createCloseReporter };
