const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Point both registries at temp files BEFORE requiring the modules.
const agentsFile = path.join(os.tmpdir(), `launch-options-agents-${process.pid}.json`);
const projectsFile = path.join(os.tmpdir(), `launch-options-projects-${process.pid}.json`);
process.env.AI_TABS_AGENTS_FILE = agentsFile;
process.env.AI_TABS_PROJECTS_FILE = projectsFile;

const agents = require('../lib/agents');
const projectAgents = require('../lib/project-agents');
const { DEFAULT_SETTINGS } = require('../lib/theme-presets');
const { serializeAgent } = require('../server');

// Fullscreen needs both: NO_FLICKER asks for it, and the classic renderer
// every tab is given (lib/pty-manager.js AGENT_RENDERER_ENV) has to be undone.
const FULLSCREEN_ENV = { CLAUDE_CODE_NO_FLICKER: '1', CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '0' };
const CWD = path.join(os.tmpdir(), 'launch-options-project');

test('claude exposes the fullscreen launch option; others expose none', () => {
  const claude = agents.getAgent('claude');
  assert.deepStrictEqual(claude.launchOptions.map((o) => o.id), ['fullscreen']);
  assert.deepStrictEqual(claude.launchOptions[0].env, FULLSCREEN_ENV);
  assert.deepStrictEqual(agents.getAgent('codex').launchOptions, []);
  assert.deepStrictEqual(agents.getAgent('gemini').launchOptions, []);
});

test('resolveLaunchEnv: off (or unspecified) keeps the base env only', () => {
  assert.deepStrictEqual(agents.resolveLaunchEnv('claude'), { CLAUDECODE: '' });
  assert.deepStrictEqual(agents.resolveLaunchEnv('claude', { fullscreen: false }), { CLAUDECODE: '' });
  assert.deepStrictEqual(agents.resolveLaunchEnv('claude', null), { CLAUDECODE: '' });
});

test('resolveLaunchEnv: on asks for fullscreen and lifts the classic renderer', () => {
  assert.deepStrictEqual(
    agents.resolveLaunchEnv('claude', { fullscreen: true }),
    { CLAUDECODE: '', ...FULLSCREEN_ENV }
  );
});

test('resolveLaunchEnv: unknown options and agents are ignored', () => {
  assert.deepStrictEqual(agents.resolveLaunchEnv('claude', { bogus: true }), { CLAUDECODE: '' });
  assert.deepStrictEqual(agents.resolveLaunchEnv('codex', { fullscreen: true }), {});
  assert.deepStrictEqual(agents.resolveLaunchEnv('nope', { fullscreen: true }), {});
});

test('user agents.json may declare launch options; malformed ones are dropped', () => {
  fs.writeFileSync(agentsFile, JSON.stringify([{
    id: 'mytool', name: 'My Tool', command: 'mytool',
    launchOptions: [
      { id: 'quiet', label: 'Quiet', env: { MYTOOL_QUIET: '1' } },
      { id: 'bad id', env: { NOPE: '1' } },
      'garbage',
    ],
  }]));
  agents.refresh();
  const mine = agents.getAgent('mytool');
  assert.deepStrictEqual(mine.launchOptions.map((o) => o.id), ['quiet']);
  assert.deepStrictEqual(agents.resolveLaunchEnv('mytool', { quiet: true }), { MYTOOL_QUIET: '1' });
  fs.unlinkSync(agentsFile);
  agents.refresh();
});

test('serializeAgent exposes launch option labels but not their env', () => {
  const s = serializeAgent(agents.getAgent('claude'));
  assert.deepStrictEqual(s.launchOptions.map((o) => o.id), ['fullscreen']);
  assert.strictEqual(Object.hasOwn(s.launchOptions[0], 'env'), false);
  assert.strictEqual(JSON.stringify(s).includes('CLAUDE_CODE_NO_FLICKER'), false);
  assert.ok(s.launchOptions[0].label.toLowerCase().includes('fullscreen'));
});

test('DEFAULT_SETTINGS: Claude Code runs the classic view by default (inline images, copy boxes)', () => {
  assert.deepStrictEqual(DEFAULT_SETTINGS.agentLaunchOptions, { claude: { fullscreen: false } });
});

test('project overrides: set/get/clear round-trip, inherit by default', () => {
  if (fs.existsSync(projectsFile)) fs.unlinkSync(projectsFile);
  assert.deepStrictEqual(projectAgents.getLaunchOptionsFor(CWD), {});

  projectAgents.setLaunchOptionFor(CWD, 'fullscreen', true);
  assert.deepStrictEqual(projectAgents.getLaunchOptionsFor(CWD), { fullscreen: true });

  projectAgents.setLaunchOptionFor(CWD, 'fullscreen', false);
  assert.deepStrictEqual(projectAgents.getLaunchOptionsFor(CWD), { fullscreen: false });

  projectAgents.setLaunchOptionFor(CWD, 'fullscreen', null);
  assert.deepStrictEqual(projectAgents.getLaunchOptionsFor(CWD), {});
  // Entry with nothing left in it is removed entirely
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(projectsFile, 'utf8')), {});
});

test('project overrides survive agent changes and clearing ownership', () => {
  projectAgents.setAgentFor(CWD, 'claude');
  projectAgents.setLaunchOptionFor(CWD, 'fullscreen', true);
  projectAgents.setAgentFor(CWD, 'codex');
  assert.deepStrictEqual(projectAgents.getLaunchOptionsFor(CWD), { fullscreen: true });
  projectAgents.setAgentFor(CWD, null);
  assert.strictEqual(projectAgents.getAgentFor(CWD), null);
  assert.deepStrictEqual(projectAgents.getLaunchOptionsFor(CWD), { fullscreen: true });
  projectAgents.removeCwd(CWD);
  projectAgents.setLaunchOptionFor(CWD, 'fullscreen', null);
  fs.unlinkSync(projectsFile);
});

test('effectiveLaunchOptions: project override beats the Settings default', () => {
  const { effectiveLaunchOptions } = projectAgents;
  assert.deepStrictEqual(effectiveLaunchOptions({ fullscreen: false }, {}), { fullscreen: false });
  assert.deepStrictEqual(effectiveLaunchOptions({ fullscreen: false }, { fullscreen: true }), { fullscreen: true });
  assert.deepStrictEqual(effectiveLaunchOptions({ fullscreen: true }, { fullscreen: false }), { fullscreen: false });
  assert.deepStrictEqual(effectiveLaunchOptions(undefined, undefined), {});
  // Non-boolean junk from a hand-edited file never counts as "on"
  assert.deepStrictEqual(effectiveLaunchOptions({ fullscreen: 'yes' }, { fullscreen: 1 }), {});
});

test('end to end: Settings default + project override → PTY env', () => {
  const defaults = DEFAULT_SETTINGS.agentLaunchOptions.claude;
  const inherit = agents.resolveLaunchEnv('claude', projectAgents.effectiveLaunchOptions(defaults, {}));
  assert.strictEqual('CLAUDE_CODE_NO_FLICKER' in inherit, false);
  const overridden = agents.resolveLaunchEnv(
    'claude',
    projectAgents.effectiveLaunchOptions(defaults, { fullscreen: true })
  );
  assert.strictEqual(overridden.CLAUDE_CODE_NO_FLICKER, '1');
});
