/**
 * The ticket strip under the tab bar.
 *
 * A separate local program, ticket-notifier, watches Zammad and serves the open
 * alerts on loopback. This reads them. It always talks to this PC, whichever
 * ai-tabs server the window shows. On a PC without ticket-notifier the strip
 * never appears.
 */

const fs = require('fs');
const path = require('path');

const NOTIFIER_URL = 'http://127.0.0.1:25290';
const ACK_HEADERS = Object.freeze({ 'X-Ticket-Notifier': '1' });
const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 4000;
const FOCUS_TIMEOUT_MS = 12000; // the notifier gives up on Chrome after 10 s
const ROW_HEIGHT = 34;
const MAX_ROWS = 4;
const SUPPORTED_VERSION = 1;
const ZAMMAD_HOSTS = Object.freeze(new Set(['servosity.zammad.com', 'support.servosity.com']));

const OPEN_FAILED = 'Could not bring the Zammad tab forward';
const HIDDEN = Object.freeze({ rows: Object.freeze([]), problem: null });
const NOT_ANSWERING = Object.freeze({
  rows: Object.freeze([]), problem: 'Not watching tickets: the notifier is not answering',
});

/** Whether this PC has ticket-notifier (it creates this folder on first run). */
function isInstalled(env = process.env) {
  return !!env.LOCALAPPDATA && fs.existsSync(path.join(env.LOCALAPPDATA, 'ticket-notifier'));
}

/** What the strip shows for a notifier reply; null means it did not answer. */
function viewOf(reply) {
  if (!reply || reply.version !== SUPPORTED_VERSION || !Array.isArray(reply.alerts)) {
    return NOT_ANSWERING;
  }
  return {
    rows: reply.alerts.map((a) => ({
      ticketId: Number(a.ticket_id),
      articleIds: (a.article_ids || []).map(Number),
      title: String(a.title || ''),
      sender: String(a.sender || ''),
      received: String(a.received || ''),
      important: a.important === true,
      reason: String(a.reason || ''),
      url: isTicketUrl(a.url) ? a.url : null,
    })),
    problem: reply.healthy ? null : 'Not watching tickets: Zammad could not be read',
  };
}

function isTicketUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && ZAMMAD_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/** Strip height in px; 0 hides it. More rows than fit scroll inside the strip. */
function heightOf(view) {
  const lines = Math.min(view.rows.length, MAX_ROWS) + (view.problem ? 1 : 0);
  return lines * ROW_HEIGHT;
}

/**
 * Poll the notifier; onChange(view, hasNew) runs when what is shown changes.
 * hasNew: a ticket or email not in the previous view.
 */
function createTicketBar({ onChange, fetchFn = fetch, installed = isInstalled }) {
  let view = HIDDEN;
  let shown = JSON.stringify(view);
  let timer = null;

  async function refresh() {
    let next = HIDDEN;
    if (installed()) {
      let reply = null;
      try {
        const res = await fetchFn(`${NOTIFIER_URL}/state`, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (res.ok) reply = await res.json();
      } catch (err) {
        console.warn(`[ticket-bar] ${err.message}`);
      }
      next = viewOf(reply);
    }
    const text = JSON.stringify(next);
    if (text === shown) return;
    const known = new Set(view.rows.flatMap((r) => r.articleIds));
    const hasNew = next.rows.some((r) => r.articleIds.some((id) => !known.has(id)));
    view = next;
    shown = text;
    onChange(view, hasNew);
  }

  return {
    refresh,
    current: () => view,
    start() { if (!timer) { refresh(); timer = setInterval(refresh, POLL_MS); } },
    stop() { clearInterval(timer); timer = null; },
    async ack(articleIds) {
      try {
        await fetchFn(`${NOTIFIER_URL}/ack`, {
          method: 'POST',
          headers: ACK_HEADERS,
          body: JSON.stringify({ article_ids: articleIds }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        console.warn(`[ticket-bar] ack failed: ${err.message}`);
      }
      await refresh();
    },
    /**
     * Bring the Zammad tab already open in Chrome to the front. Returns the ticket's
     * URL only when there is certainly no such tab; a failure shows in the strip instead.
     */
    async focusZammad(ticketId) {
      const row = view.rows.find((r) => r.ticketId === ticketId);
      if (!row || !row.url) return null;
      let result = 'error';
      try {
        const res = await fetchFn(`${NOTIFIER_URL}/open`, {
          method: 'POST',
          headers: ACK_HEADERS,
          body: JSON.stringify({ ticket_id: ticketId }),
          signal: AbortSignal.timeout(FOCUS_TIMEOUT_MS),
        });
        if (res.ok) result = (await res.json()).result;
      } catch (err) {
        console.warn(`[ticket-bar] open failed: ${err.message}`);
      }
      if (result === 'no_tab') return row.url;
      if (result !== 'focused' && result !== 'busy') {
        shown = ''; // so the next poll clears the message
        view = { ...view, problem: OPEN_FAILED };
        onChange(view, false);
      }
      return null;
    },
  };
}

module.exports = { createTicketBar, viewOf, heightOf, isTicketUrl, ROW_HEIGHT, MAX_ROWS };
