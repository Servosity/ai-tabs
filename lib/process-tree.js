/**
 * Ending everything a session started, not just its shell.
 *
 * On Windows node-pty's kill() closes the pseudoconsole and then kills the
 * processes attached to that console. An agent's helpers are not among them:
 * Claude Code starts each MCP server (uvx -> uv -> python, cmd -> npx -> node)
 * with a hidden console of its own, so closing the tab's console does not
 * reach them. A helper that exits when its stdin pipe closes goes away; one
 * that does not, or whose pipe a launcher still holds open, lives on with no
 * parent. node-pty's own sweep of the console's process list runs after the
 * console is already closed and finds nothing ("AttachConsole failed").
 *
 * So the session's tree is read first, while the shell's parent links still
 * lead to everything; then the console is closed; then what the read found
 * below the shell is killed. In that order because node-pty can close the
 * pseudoconsole only while its shell is still running: once the shell has
 * exited it forgets the console, and the console host process (conhost.exe)
 * is left behind. Git's bash.exe is a launcher that exits the moment its
 * child does, so killing anything first would end the shell first.
 *
 * The same forgetting happens when a shell exits by itself (`exit`), so then
 * the session's console host is found and ended here too (reapConsoleHost).
 *
 * Pids are never trusted alone: a pid is reused once its process is gone.
 * - A session's shell and its console host are both created during the
 *   spawn() call, so each is recognised by a creation time inside that
 *   window; anything that later reuses the pid is created after it.
 * - Below the shell, a child must be no older than its parent.
 * - The kill itself checks each process's creation time again on the handle
 *   it then kills through, so a pid reused since the read is left alone.
 */
const { execFile, execFileSync } = require('child_process');

const POWERSHELL = 'powershell.exe';
// One line per process: pid, parent pid, creation time (Windows file time), name.
const SNAPSHOT_SCRIPT = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.CreationDate.ToFileTimeUtc()),$($_.Name)" }';
const SNAPSHOT_ARGS = Object.freeze(['-NoProfile', '-NonInteractive', '-Command', SNAPSHOT_SCRIPT]);
// Reading the processes normally takes about a second; past this the console
// is closed anyway rather than leave the close hanging.
const STEP_TIMEOUT_MS = 10 * 1000;
// Creation times and Date.now() come from the same clock, but the kernel
// stamps creation times at timer resolution (about 16 ms) and the snapshot
// rounds them to microseconds.
const CLOCK_SLACK_MS = 50;
// A process is the one read earlier if its creation time still matches this
// closely (the snapshot keeps microseconds, the kill check reads 100 ns).
const SAME_PROCESS_MS = 1;
const CONSOLE_HOSTS = new Set(['conhost.exe', 'openconsole.exe']);
// Windows file times count 100 ns steps from 1601-01-01.
const FILETIME_TICKS_PER_MS = 10000;
const FILETIME_EPOCH_OFFSET_MS = 11644473600000;
const RUN_OPTS = Object.freeze({ windowsHide: true, timeout: STEP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });

/** Snapshot text -> [{ pid, ppid, created, name }], created in Unix ms. */
function parseSnapshot(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const [pidText, ppidText, ftText, ...nameParts] = line.trim().split(',');
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    const ft = Number(ftText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !ftText || !Number.isFinite(ft)) continue;
    const created = ft / FILETIME_TICKS_PER_MS - FILETIME_EPOCH_OFFSET_MS;
    rows.push({ pid, ppid, created, name: nameParts.join(',').toLowerCase() });
  }
  return rows;
}

/** Created while the session's spawn() ran: { from, to } in Unix ms. */
function createdDuring(row, { from, to }) {
  return row.created >= from - CLOCK_SLACK_MS && row.created <= to + CLOCK_SLACK_MS;
}

/**
 * Processes below the shell (not the shell itself), nearest first, as
 * [{ pid, created }]. Empty when the process with the shell's pid is not the
 * one started for this session. shell: { pid, from, to }.
 */
function descendants(rows, shell) {
  const root = rows.find((r) => r.pid === shell.pid);
  if (!root || !createdDuring(root, shell)) return [];
  const out = [];
  const queue = [root];
  const seen = new Set([root.pid]);
  while (queue.length) {
    const parent = queue.shift();
    for (const r of rows) {
      if (r.ppid !== parent.pid || seen.has(r.pid) || r.created < parent.created) continue;
      seen.add(r.pid);
      out.push({ pid: r.pid, created: r.created });
      queue.push(r);
    }
  }
  return out;
}

/** The console host the server started for this session, or null. */
function consoleHostOf(rows, serverPid, shell) {
  const host = rows.find((r) => r.ppid === serverPid && CONSOLE_HOSTS.has(r.name) && createdDuring(r, shell));
  return host ? { pid: host.pid, created: host.created } : null;
}

/**
 * PowerShell that kills each listed process only if its creation time still
 * matches: Get-Process opens a handle, and StartTime and Kill() both go
 * through it, so a pid reused since the snapshot is never the one killed.
 */
function killScript(targets) {
  const list = targets.map((t) => `${t.pid}:${t.created.toFixed(3)}`).join(',');
  return `foreach ($t in '${list}'.Split(',')) { $a = $t.Split(':'); `
    + 'try { $p = Get-Process -Id ([int]$a[0]) -ErrorAction Stop; '
    + `$ms = ($p.StartTime.ToFileTimeUtc() / ${FILETIME_TICKS_PER_MS}) - ${FILETIME_EPOCH_OFFSET_MS}; `
    + `if ([Math]::Abs($ms - [double]$a[1]) -le ${SAME_PROCESS_MS}) { $p.Kill() } } catch {} }`;
}

function killArgs(targets) {
  return ['-NoProfile', '-NonInteractive', '-Command', killScript(targets)];
}

function usable(shell) {
  return !!shell && Number.isInteger(shell.pid) && shell.pid > 0
    && Number.isFinite(shell.from) && Number.isFinite(shell.to);
}

/**
 * End a session's tree: read it, call closeConsole, then kill what was found
 * below the shell. closeConsole returning false means someone else (killAll)
 * has taken the session over, and nothing more is done here. Elsewhere than
 * Windows node-pty's SIGHUP to the session already reaches the tree.
 */
function endTree(shell, closeConsole, { run = execFile, platform = process.platform } = {}) {
  if (platform !== 'win32' || !usable(shell)) return void closeConsole();
  run(POWERSHELL, SNAPSHOT_ARGS, RUN_OPTS, (err, stdout) => {
    const targets = err ? [] : descendants(parseSnapshot(stdout), shell);
    if (closeConsole() === false) return;
    // Errors are expected (some ended with the console): nothing to do about them.
    if (targets.length) run(POWERSHELL, killArgs(targets), RUN_OPTS, () => {});
  });
}

/**
 * The same for several sessions, finished before returning: for shutdown,
 * where the process exits right after and an async kill would never run.
 */
function endTreesSync(shells, closeConsoles, { run = execFileSync, platform = process.platform } = {}) {
  const live = shells.filter(usable);
  if (platform !== 'win32' || live.length === 0) return void closeConsoles();
  let targets = [];
  try {
    const rows = parseSnapshot(run(POWERSHELL, SNAPSHOT_ARGS, { ...RUN_OPTS, encoding: 'utf8' }));
    targets = live.flatMap((shell) => descendants(rows, shell));
  } catch {
    // No snapshot: the consoles are still closed, as before.
  }
  closeConsoles();
  if (targets.length === 0) return;
  try {
    run(POWERSHELL, killArgs(targets), { ...RUN_OPTS, stdio: 'ignore' });
  } catch {
    // A timeout here leaves the rest to end with their pipes.
  }
}

/** A shell exited by itself: end the console host node-pty can no longer close. */
function reapConsoleHost(serverPid, shell, { run = execFile, platform = process.platform } = {}) {
  if (platform !== 'win32' || !usable(shell)) return;
  run(POWERSHELL, SNAPSHOT_ARGS, RUN_OPTS, (err, stdout) => {
    const host = err ? null : consoleHostOf(parseSnapshot(stdout), serverPid, shell);
    if (host) run(POWERSHELL, killArgs([host]), RUN_OPTS, () => {});
  });
}

module.exports = {
  endTree, endTreesSync, reapConsoleHost,
  parseSnapshot, descendants, consoleHostOf, killScript,
  POWERSHELL, CLOCK_SLACK_MS,
};
