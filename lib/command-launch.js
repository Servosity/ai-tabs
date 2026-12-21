const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Tabs opened with a raw `command` (the /api/open-tab path used by
 * external orchestrators) instead of a registry agent.
 *
 * When that command starts Claude Code, the tab should behave like a normal
 * Claude tab: no output-quiescence flashing (it fires on every pause) and the
 * ai-tabs hook settings so attention comes from Claude's own hooks.
 *
 * Orchestrators also re-export CC_TABS_SESSION_ID with their own UUID, so hook
 * forwarders route by AI_TABS_TAB_ID first, and ids are parsed strictly — a
 * UUID like "3e4f…" must never parse to tab 3.
 */

// Set on every PTY alongside CC_TABS_SESSION_ID; nothing else writes it.
const TAB_ID_ENV = 'AI_TABS_TAB_ID';

const TAB_ID_RE = /^\d+$/;

// `claude` as a command word: at the start, or after a shell separator.
const CLAUDE_INVOCATION_RE = /(^|[;&|]\s*)claude(?=\s|$)/;

const SETTINGS_FLAG_RE = /(^|\s)--settings(\s|=)/;

// The same flag with its value: quoted either way, or a bare word.
const SETTINGS_ARG_RE = /(\s--settings(?:\s+|=))(?:'([^']*)'|"([^"]*)"|(\S+))/;

// Everything after a bare `--` is the prompt, never a flag.
const PROMPT_SEPARATOR_RE = /\s--\s/;

/**
 * @param {unknown} raw tabSessionId from a hook payload
 * @returns {number|null}
 */
function parseTabSessionId(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw);
  return TAB_ID_RE.test(text) ? parseInt(text, 10) : null;
}

/**
 * @param {unknown} command shell line typed into the tab
 * @returns {boolean}
 */
function commandLaunchesClaude(command) {
  return typeof command === 'string' && CLAUDE_INVOCATION_RE.test(command);
}

/**
 * Add ai-tabs' `--settings` flag to the claude invocation in `command`.
 * Left unchanged when there is no flag, no claude, or the command already
 * passes its own --settings (Claude takes one; the caller's wins).
 * @param {string} command
 * @param {string} flag e.g. ` --settings "C:\...\hooks.json"` (leading space)
 * @returns {string}
 */
function withHookSettings(command, flag) {
  if (!flag || !commandLaunchesClaude(command) || SETTINGS_FLAG_RE.test(command)) return command;
  return command.replace(CLAUDE_INVOCATION_RE, (match) => `${match}${flag}`);
}

/** The caller's settings plus ai-tabs': hooks add up, the caller wins otherwise. */
function mergeSettings(caller, ours) {
  const hooks = { ...(caller.hooks || {}) };
  for (const [event, entries] of Object.entries(ours.hooks || {})) {
    hooks[event] = [...(hooks[event] || []), ...entries];
  }
  return { ...ours, ...caller, hooks };
}

/**
 * Claude takes one `--settings`, so a command that brings its own file gets a
 * merged copy of it and ours instead of losing the hooks. Left unchanged when
 * the value is not a readable settings file (inline JSON, missing file).
 * @param {string} command
 * @param {string} hookFile ai-tabs' generated settings file
 * @param {string} outDir where the merged copy is written
 * @returns {string}
 */
function withMergedSettings(command, hookFile, outDir) {
  if (!hookFile || !commandLaunchesClaude(command)) return command;
  const claudeAt = command.search(CLAUDE_INVOCATION_RE);
  const rest = command.slice(claudeAt);
  const promptAt = rest.search(PROMPT_SEPARATOR_RE);
  const flags = promptAt === -1 ? rest : rest.slice(0, promptAt);
  const found = flags.match(SETTINGS_ARG_RE);
  if (!found) return command;
  try {
    const caller = JSON.parse(fs.readFileSync(found[2] ?? found[3] ?? found[4], 'utf8'));
    const ours = JSON.parse(fs.readFileSync(hookFile, 'utf8'));
    const content = JSON.stringify(mergeSettings(caller, ours), null, 2);
    const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
    const file = path.join(outDir, `merged-settings-${hash}.json`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, content);
    const start = claudeAt + found.index;
    return `${command.slice(0, start)}${found[1]}"${file}"${command.slice(start + found[0].length)}`;
  } catch (err) {
    console.warn(`[command-launch] could not merge the command's --settings: ${err.message}`);
    return command;
  }
}

// A request's command ends its tab: whatever ends the command (it finishes,
// crashes, or is killed from outside) must end the shell too, so the PTY exits
// and the session with it. Left alone, the shell sat at its prompt and the
// session looked alive forever.
//
// bash is told by a prompt hook, and the command is typed exactly as given: the
// first prompt marks the shell started, the next one (the command is over)
// exits with the command's status. Comments, heredocs, a trailing & and escapes
// cannot get in the way. The hook stops exporting itself at once, so a bash
// started inside the tab does not inherit it.
const BASH_SHELL_RE = /(^|[\\/])bash(\.exe)?$/i;
const EXIT_AT_NEXT_PROMPT = 'ai_tabs_status=$?; export -n PROMPT_COMMAND; '
  + 'if [ -n "${ai_tabs_started-}" ]; then exit "$ai_tabs_status"; fi; ai_tabs_started=1';
// Other shells (cmd.exe, PowerShell, sh) have no such hook that an environment
// variable can set, so their exit is typed after the command. A command ending
// in a comment or a heredoc swallows it there, and the shell stays open.
const CMD_SHELL_RE = /(^|[\\/])cmd(\.exe)?$/i;

/**
 * The PTY env that makes the shell exit once a request's command is over.
 * @param {string} shell path of the tab's shell
 * @returns {Record<string, string>}
 */
function endShellEnv(shell) {
  return BASH_SHELL_RE.test(shell) ? { PROMPT_COMMAND: EXIT_AT_NEXT_PROMPT } : {};
}

/**
 * The line to type for a request's command: as given for bash, whose env
 * ends it (endShellEnv); with the shell's exit after it for any other shell.
 * @param {string} command
 * @param {string} shell path of the tab's shell
 * @returns {string}
 */
function endShellAfter(command, shell) {
  if (BASH_SHELL_RE.test(shell)) return command;
  const joiner = CMD_SHELL_RE.test(shell) ? ' & ' : '; ';
  return `${command.trimEnd()}${joiner}exit`;
}

module.exports = {
  TAB_ID_ENV,
  endShellAfter,
  endShellEnv,
  parseTabSessionId,
  commandLaunchesClaude,
  withHookSettings,
  withMergedSettings,
};
