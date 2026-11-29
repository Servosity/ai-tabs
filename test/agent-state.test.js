const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAgentState, WAITING, WORKING } = require('../lib/agent-state');

const SID = '3e4f1a2b-0000-4000-8000-123456789abc';
const hook = (name, extra = {}) => ({ hook_event_name: name, session_id: SID, ...extra });

function setup() {
  const clock = { t: 1000 };
  const changes = [];
  const state = createAgentState({ now: () => clock.t, onChange: (id) => changes.push(id) });
  return { clock, changes, state };
}

test('a tab is unknown until its agent reports, then carries that session id', () => {
  const { state, changes } = setup();
  assert.equal(state.get(1), null);
  assert.deepEqual(state.applyHook(1, hook('SessionStart')), { started: true });
  assert.deepEqual(state.get(1), { agentSessionId: SID, state: WAITING, since: 1000 });
  assert.deepEqual(changes, [1]);
});

test('working from a prompt until a turn ends with nothing left running', () => {
  const { state, clock } = setup();
  const steps = [
    [hook('SessionStart'), WAITING],
    [hook('UserPromptSubmit'), WORKING],
    [hook('Notification', { notification_type: 'permission_prompt' }), WORKING],
    [hook('PreToolUse', { tool_name: 'AskUserQuestion' }), WORKING],
    [hook('Stop', { background_tasks: [{ type: 'shell', status: 'running' }] }), WORKING],
    [hook('Stop', { stop_hook_active: true }), WORKING],
    [hook('Stop', { background_tasks: [], session_crons: [{ id: 'c1' }] }), WORKING],
    [hook('Stop', { background_tasks: [{ type: 'subagent', status: 'completed' }] }), WAITING],
  ];
  for (const [payload, expected] of steps) {
    clock.t += 10;
    state.applyHook(1, payload);
    assert.equal(state.get(1).state, expected, payload.hook_event_name);
  }
  assert.equal(state.get(1).since, 1080, 'since moves only when the state does');
});

test('a new session id replaces the old one (after /clear), from either source', () => {
  const { state, changes } = setup();
  state.applyHook(1, hook('SessionStart'));
  state.noteSessionId(1, SID);
  assert.deepEqual(changes, [1], 'the same id again is not a change');
  state.noteSessionId(1, 'another-id');
  assert.equal(state.get(1).agentSessionId, 'another-id');
  state.noteSessionId(1, { not: 'text' });
  assert.equal(state.get(1).agentSessionId, 'another-id');
});

test('an agent that reports starting again mid-turn is not marked waiting', () => {
  const { state } = setup();
  state.applyHook(1, hook('UserPromptSubmit'));
  state.applyHook(1, hook('SessionStart', { source: 'compact' }));
  assert.equal(state.get(1).state, WORKING);
});

test('an ended tab is forgotten', () => {
  const { state } = setup();
  state.applyHook(1, hook('SessionStart'));
  state.forget(1);
  assert.equal(state.get(1), null);
});
