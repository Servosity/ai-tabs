const test = require('node:test');
const assert = require('node:assert');
const { createTicketBar, viewOf, heightOf, isTicketUrl, ROW_HEIGHT, MAX_ROWS } = require('../lib/ticket-bar');

const alert = (over = {}) => ({
  ticket_id: 1, article_ids: [10], title: 'T', sender: 'p@msp.com', received: '2026-12-03T10:00:00Z',
  important: false, reason: '', url: 'https://servosity.zammad.com/#ticket/zoom/1', ...over,
});
const reply = (alerts, healthy = true) => ({ version: 1, healthy, alerts });
const answering = (body) => async () => ({ ok: true, json: async () => body() });

test('only Zammad https links open', () => {
  assert.ok(isTicketUrl('https://support.servosity.com/#ticket/zoom/1'));
  for (const bad of ['http://support.servosity.com/', 'https://evil.com/', 'file:///c:/x', 'x', null]) {
    assert.ok(!isTicketUrl(bad), String(bad));
  }
});

test('height follows the rows up to the limit, and is zero when nothing is shown', () => {
  assert.equal(heightOf(viewOf(reply([]))), 0);
  assert.equal(heightOf(viewOf(reply([alert()]))), ROW_HEIGHT);
  assert.equal(heightOf(viewOf(reply(Array(9).fill(alert())))), MAX_ROWS * ROW_HEIGHT);
});

test('a notifier that is silent, unreadable or unhealthy shows a problem', () => {
  for (const bad of [null, {}, { version: 2, alerts: [] }, reply([], false)]) {
    assert.ok(viewOf(bad).problem);
  }
});

test('nothing is shown or requested on a PC without the notifier', async () => {
  const bar = createTicketBar({
    installed: () => false,
    fetchFn: () => assert.fail('asked'),
    onChange: () => assert.fail('changed'),
  });
  await bar.refresh();
  assert.equal(heightOf(bar.current()), 0);
});

test('reports changes once, and marks a newer email on the same ticket as new', async () => {
  let alerts = [alert()];
  const changes = [];
  const bar = createTicketBar({
    installed: () => true,
    fetchFn: answering(() => reply(alerts)),
    onChange: (view, hasNew) => changes.push(hasNew),
  });
  await bar.refresh();
  await bar.refresh();
  alerts = [alert({ article_ids: [10, 11] })];
  await bar.refresh();
  alerts = [];
  await bar.refresh();
  assert.deepEqual(changes, [true, true, false]);
});

for (const [result, url, problem] of [
  ['focused', null, null],
  ['no_tab', 'https://servosity.zammad.com/#ticket/zoom/1', null],
  ['busy', null, null],
  ['behind', null, 'Could not bring the Zammad tab forward'],
  ['error', null, 'Could not bring the Zammad tab forward'],
]) {
  test(`Open when the notifier says ${result}`, async () => {
    const fetchFn = async (to) => ({
      ok: true, json: async () => (to.endsWith('/open') ? { result } : reply([alert()])),
    });
    const bar = createTicketBar({ onChange() {}, fetchFn, installed: () => true });
    await bar.refresh();
    assert.equal(await bar.focusZammad(1), url);
    assert.equal(bar.current().problem, problem);
    await bar.refresh();
    assert.equal(bar.current().problem, null);
  });
}
