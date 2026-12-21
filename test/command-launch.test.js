const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  endShellAfter,
  endShellEnv,
  parseTabSessionId,
  commandLaunchesClaude,
  withHookSettings,
  withMergedSettings,
} = require('../lib/command-launch');

// The exact shape an external orchestrator sends to /api/open-tab.
const ORCHESTRATOR_COMMAND = "cd '/c/Projects/orchestrator/specialists/x' && "
  + "export CC_TABS_SESSION_ID='3e4f0c2a-1111-4222-8333-944455556666' && "
  + "claude --session-id '3e4f0c2a-1111-4222-8333-944455556666' --model opus -- 'Read the ticket'";

test('only a plain integer is a tab session id', () => {
  assert.equal(parseTabSessionId('7'), 7);
  assert.equal(parseTabSessionId(12), 12);
  // A UUID that happens to start with digits must not route to tab 3.
  for (const raw of ['3e4f0c2a-1111-4222-8333-944455556666', '7abc', '', null, undefined, '-1', '1.5']) {
    assert.equal(parseTabSessionId(raw), null, String(raw));
  }
});

test('commands that launch claude are recognised, others are not', () => {
  for (const cmd of [ORCHESTRATOR_COMMAND, 'claude', 'claude --resume', "cd x; claude -- 'hi'", 'foo || claude']) {
    assert.equal(commandLaunchesClaude(cmd), true, cmd);
  }
  for (const cmd of ['npm test', 'echo claude-code', "cd '/c/claude/x' && ls", 'claudette', '', null]) {
    assert.equal(commandLaunchesClaude(cmd), false, String(cmd));
  }
});

test('the hook settings flag is added to the claude invocation only', () => {
  const flag = ' --settings "C:\\ai-tabs\\data\\hooks.json"';
  const out = withHookSettings(ORCHESTRATOR_COMMAND, flag);
  assert.ok(out.includes(`&& claude${flag} --session-id`), out);
  // Nothing else in the command moved.
  assert.equal(out.replace(flag, ''), ORCHESTRATOR_COMMAND);
  assert.equal(withHookSettings('claude', flag), `claude${flag}`);
});

test('a command that already passes --settings, or no flag, is left alone', () => {
  const own = "cd x && claude --settings '/tmp/unattended.json' -- 'go'";
  assert.equal(withHookSettings(own, ' --settings "a.json"'), own);
  assert.equal(withHookSettings(ORCHESTRATOR_COMMAND, ''), ORCHESTRATOR_COMMAND);
  assert.equal(withHookSettings('npm test', ' --settings "a.json"'), 'npm test');
});

test("a command's own --settings file is merged with the hook settings", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-tabs-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(dir, name).replace(/\\/g, '/');
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const own = write('own.json', { permissions: { allow: ['Read'] }, hooks: { Stop: ['theirs'] } });
  const hooks = write('hooks.json', { statusLine: { command: 'fwd' }, hooks: { Stop: ['ours'], Start: ['s'] } });

  const out = withMergedSettings(`cd x && claude --settings '${own}' --model opus -- 'go --settings z'`, hooks, dir);
  const file = out.match(/--settings "([^"]+)"/)[1];
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    statusLine: { command: 'fwd' },
    permissions: { allow: ['Read'] },
    hooks: { Stop: ['theirs', 'ours'], Start: ['s'] },
  });
  assert.equal(out, `cd x && claude --settings "${file}" --model opus -- 'go --settings z'`);

  for (const untouched of [
    ORCHESTRATOR_COMMAND,
    "claude -- 'use --settings own.json'",
    `claude --settings '${dir}/missing.json'`,
    'npm test',
  ]) assert.equal(withMergedSettings(untouched, hooks, dir), untouched);
});

test("a request's command ends its shell: by bash's prompt hook, or an exit typed after it", () => {
  const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const awkward = 'claude -p hi & # note\ncat <<EOF\nx\nEOF\n';
  assert.equal(endShellAfter(awkward, bash), awkward, 'bash gets the command exactly as given');
  assert.equal(endShellAfter(awkward, '/bin/bash'), awkward);
  assert.deepEqual(Object.keys(endShellEnv(bash)), ['PROMPT_COMMAND']);
  for (const [shell, typed] of [
    ['C:\\Windows\\System32\\cmd.exe', 'claude -p hi & exit'],
    ['pwsh.exe', 'claude -p hi; exit'],
    ['/bin/sh', 'claude -p hi; exit'],
  ]) {
    assert.equal(endShellAfter('claude -p hi  ', shell), typed, shell);
    assert.deepEqual(endShellEnv(shell), {}, shell);
  }
});
