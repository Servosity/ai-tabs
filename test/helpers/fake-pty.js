/**
 * Swap the in-process server's PTY for a fake: no shell is started, and
 * ending a session reads no process tree (lib/process-tree.js would run
 * PowerShell for the fake pid). Returns the function that puts it back.
 */
function useFakePty(server, spawn) {
  const pty = server.ptyManager;
  const saved = { spawn: pty.spawn, endTree: pty.endTree, endTreesSync: pty.endTreesSync, reapConsoleHost: pty.reapConsoleHost };
  pty.spawn = spawn;
  pty.endTree = (shell, closeConsole) => closeConsole();
  pty.endTreesSync = (shells, closeConsoles) => closeConsoles();
  pty.reapConsoleHost = () => {};
  return () => Object.assign(pty, saved);
}

module.exports = { useFakePty };
