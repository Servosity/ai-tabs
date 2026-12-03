// AI_TABS_HEADLESS=1: /api/open-tab against a real server.js with NO control
// client connected. The server opens the session itself, the request reports
// claimed by 'server', and a viewer that connects later attaches to it.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { startTestServer, stopTestServer } = require('./helpers/spawn-server.js');

let handle = null;
let agentsFile = null;

before(async () => {
  const shell = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  // A stand-in agent: `echo --mark` shows its launch line in the tab's output.
  agentsFile = path.join(os.tmpdir(), `ai-tabs-headless-agents-${process.pid}.json`);
  fs.writeFileSync(agentsFile, JSON.stringify([{
    id: 'echoer', name: 'Echoer', command: 'echo', defaultArgs: ['--mark'], allowedArgs: ['--mark'],
    resume: { flag: '--resume', idPattern: '^[0-9a-f-]{36}$' },
  }]));
  handle = await startTestServer({
    env: { AI_TABS_HEADLESS: '1', AI_TABS_SHELL: shell, AI_TABS_AGENTS_FILE: agentsFile, AI_TABS_AGENT_SETTLE_MS: '50' },
  });
});
after(() => { stopTestServer(handle); fs.rmSync(agentsFile, { force: true }); });

const api = (path, init) => fetch(`http://127.0.0.1:${handle.port}${path}`, init);

async function postOpenTab(body) {
  const res = await api('/api/open-tab', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('with nobody connected the server opens the tab and a later viewer attaches', async (t) => {
  if (!handle.base) return t.skip('no non-internal IPv4');
  const cwd = handle.tmpDir.replace(/\\/g, '/');

  const posted = await postOpenTab({ cwd, command: 'echo probe', title: 'probe', background: true });
  assert.strictEqual(posted.status, 200);
  const { requestId } = posted.body;

  const state = await (await api(`/api/requests/${requestId}/status`)).json();
  assert.strictEqual(state.claimed, true);
  assert.strictEqual(state.claimedBy, 'server');
  assert.strictEqual(state.alive, true);
  assert.notStrictEqual(state.sessionId, null);

  const sessions = await (await api('/api/sessions')).json();
  assert.ok(sessions.find((s) => s.id === state.sessionId), 'the session is in the list a UI reads');

  // A UI that turns up afterwards can attach to it.
  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}`);
  const attached = new Promise((resolve, reject) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'attached') resolve(msg);
      if (msg.type === 'error') reject(new Error(msg.message));
    });
    ws.on('error', reject);
    setTimeout(() => reject(new Error('attached never arrived')), 5000);
  });
  await new Promise((resolve) => ws.on('open', resolve));
  ws.send(JSON.stringify({ type: 'attach', sessionId: state.sessionId }));
  assert.strictEqual((await attached).sessionId, state.sessionId);
  ws.close();

  // With no orphan timer, the API is what ends it (and what frees the folder).
  const killed = await api(`/api/sessions/${state.sessionId}/kill`, { method: 'POST' });
  assert.strictEqual(killed.status, 200);
  const deadline = Date.now() + 5000;
  for (;;) {
    const left = await (await api('/api/sessions')).json();
    if (!left.find((s) => s.id === state.sessionId)) break;
    assert.ok(Date.now() < deadline, 'the killed session never left the list');
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 500)); // Windows: let the shell let go of its cwd
});

test('a folder that does not exist is an error, not a session', async (t) => {
  if (!handle.base) return t.skip('no non-internal IPv4');
  const before = (await (await api('/api/sessions')).json()).length;
  const posted = await postOpenTab({ cwd: `${handle.tmpDir.replace(/\\/g, '/')}/not-here`, command: 'echo probe' });
  assert.strictEqual(posted.status, 500);
  assert.match(posted.body.error, /Folder not found/);
  assert.strictEqual((await (await api('/api/sessions')).json()).length, before);
});

// ── Structured resume: an agent tab that picks up an earlier session ──

const RESUME_ID = '3e4f1a2b-0000-4000-8000-123456789abc';

async function outputOf(sessionId, wanted) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { output } = await (await api(`/api/sessions/${sessionId}/output`)).json();
    if (wanted.every((text) => output.includes(text))) return output;
    assert.ok(Date.now() < deadline, `never saw ${wanted.join(' + ')} in: ${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('agent + resume launches the agent with its resume flag, then says the prompt once it is up', async (t) => {
  if (!handle.base) return t.skip('no non-internal IPv4');
  const cwd = handle.tmpDir.replace(/\\/g, '/');
  const posted = await postOpenTab({ cwd, agent: 'echoer', resume: RESUME_ID, prompt: 'keep going please' });
  assert.strictEqual(posted.status, 200);
  const state = await (await api(`/api/requests/${posted.body.requestId}/status`)).json();
  const listed = (await (await api('/api/sessions')).json()).find((s) => s.id === state.sessionId);
  assert.strictEqual(listed.agentId, 'echoer', 'a restored tab is a normal agent tab');

  await outputOf(state.sessionId, [`--mark --resume ${RESUME_ID}`]);
  // The agent's own hook says it has started; only then is the prompt typed.
  await api('/api/attention-hook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hook_event_name: 'SessionStart', session_id: RESUME_ID, tabSessionId: String(state.sessionId) }),
  });
  await outputOf(state.sessionId, ['keep going please']);
  await api(`/api/sessions/${state.sessionId}/kill`, { method: 'POST' });
  await new Promise((r) => setTimeout(r, 500)); // Windows: let the shell let go of its cwd
});

test('a resume request that cannot work is refused before any tab opens', async (t) => {
  if (!handle.base) return t.skip('no non-internal IPv4');
  const cwd = handle.tmpDir.replace(/\\/g, '/');
  const before = (await (await api('/api/sessions')).json()).length;
  const refused = [
    { cwd, agent: 'echoer', resume: `${RESUME_ID}; echo pwned` },
    { cwd, agent: 'codex', resume: RESUME_ID },
    { cwd, agent: 'nobody', resume: RESUME_ID },
    { cwd, resume: RESUME_ID },
    { cwd, agent: 'echoer', resume: RESUME_ID, command: 'echo hi' },
    { cwd, agent: 'echoer', prompt: 'two\nlines' },
  ];
  for (const body of refused) {
    const posted = await postOpenTab(body);
    assert.strictEqual(posted.status, 400, JSON.stringify(body));
  }
  assert.strictEqual((await (await api('/api/sessions')).json()).length, before);
});

test('a raw command that starts claude is a claude tab, like a project click', async (t) => {
  if (!handle.base) return t.skip('no non-internal IPv4');
  const cwd = handle.tmpDir.replace(/\\/g, '/');
  // Recognised as launching claude, but a comment to the shell: nothing runs.
  const comment = process.platform === 'win32' ? 'rem' : '#';
  for (const [command, expected] of [[`${comment} ; claude`, 'claude'], ['echo plain', null]]) {
    const posted = await postOpenTab({ cwd, command });
    const { sessionId } = await (await api(`/api/requests/${posted.body.requestId}/status`)).json();
    const listed = (await (await api('/api/sessions')).json()).find((s) => s.id === sessionId);
    assert.strictEqual(listed.agentId, expected, command);
    await api(`/api/sessions/${sessionId}/kill`, { method: 'POST' });
  }
  await new Promise((r) => setTimeout(r, 500)); // Windows: let the shells let go of their cwd
});
