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
// An sh-family shell gets the command inside a group, then the exit (bash's
// first line shown; other sh shells open it with a no-op, '{ :'):
//   { eval 'PROMPT_COMMAND=exit' 2>/dev/null; export -n PROMPT_COMMAND 2>/dev/null
//   <command, exactly as given>
//   }; exit
// The shell reads the whole group before running any of it, so every line of
// a multi-line command runs, and a trailing comment, a heredoc, a trailing &
// or an escaped separator cannot reach the exit, which is on a line of its
// own. When the group runs, bash first sets its prompt hook, so a group cut
// short (Ctrl+C, an error under set -u) still exits at the prompt it returns
// to. Set then, after the startup files, nothing they do can remove it, and
// an Enter or Ctrl+C pressed in the tab before the command is typed costs
// nothing. Not exported, so no shell started inside the tab inherits it.
// (A readonly PROMPT_COMMAND keeps the hook out; the command still runs.)
// Other sh shells have no such hook: a Ctrl+C there leaves the shell open.
// Limits: an alias the command defines is not yet defined for its own later
// lines, and a command left incomplete (an open quote or heredoc) swallows
// the closing line, as it would swallow the next line typed alone.
const SH_FAMILY_RE = /(^|[\\/])(ba|z|k|da|a)?sh(\.exe)?$/i;
const BASH_RE = /(^|[\\/])bash(\.exe)?$/i;
// Through eval: a PROMPT_COMMAND a startup file made readonly fails there
// alone, where a plain assignment would abandon the whole group.
const BASH_GROUP_OPEN = "{ eval 'PROMPT_COMMAND=exit' 2>/dev/null; export -n PROMPT_COMMAND 2>/dev/null";
const SH_GROUP_OPEN = '{ :';
// cmd.exe and PowerShell have no such group that is safe for any command, so
// their exit is typed after the command: one ending in a comment swallows it,
// and that shell stays open.
const CMD_SHELL_RE = /(^|[\\/])cmd(\.exe)?$/i;

/**
 * The text to type for a request's command, so the shell exits with it.
 * @param {string} command
 * @param {string} shell path of the tab's shell
 * @returns {string}
 */
function endShellAfter(command, shell) {
  if (SH_FAMILY_RE.test(shell)) {
    const open = BASH_RE.test(shell) ? BASH_GROUP_OPEN : SH_GROUP_OPEN;
    return `${open}\n${command}\n}; exit`;
  }
  const joiner = CMD_SHELL_RE.test(shell) ? ' & ' : '; ';
  return `${command.trimEnd()}${joiner}exit`;
}

module.exports = {
  TAB_ID_ENV,
  endShellAfter,
  parseTabSessionId,
  commandLaunchesClaude,
  withHookSettings,
  withMergedSettings,
};
