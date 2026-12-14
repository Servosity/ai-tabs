/**
 * The small window shown while the local server is taking long to start: what
 * is happening, why once it looks broken, and a Quit button. Closing it any
 * way while waiting means quit.
 */

const WIDTH = 400;
const HEIGHT = 190;

function page(theme) {
  const bg = theme.ui.deepBg || theme.ui.tabBarBg;
  return `<!DOCTYPE html><html><head><title>ai-tabs</title><style>
html,body{margin:0;height:100%;background:${bg};color:${theme.terminal.foreground};
font-family:'Segoe UI',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;
user-select:none}
.box{text-align:center;padding:0 20px}.title{font-size:15px;font-weight:600;margin-bottom:8px}
#s{font-size:12px;opacity:.8;line-height:1.5}
.bar{margin:14px auto 0;width:180px;height:3px;border-radius:2px;background:rgba(128,128,128,.25);overflow:hidden}
.bar div{width:40%;height:100%;border-radius:2px;background:${theme.ui.accent || '#8b5cf6'};
animation:slide 1.2s ease-in-out infinite}
button{display:none;margin-top:14px;padding:5px 18px;font:inherit;font-size:12px;color:inherit;
background:rgba(128,128,128,.2);border:1px solid rgba(128,128,128,.5);border-radius:4px;cursor:pointer}
@keyframes slide{0%{margin-left:-40%}100%{margin-left:100%}}
</style></head><body><div class="box"><div class="title" id="t">Starting server...</div>
<div id="s">This can take a minute while the computer is busy.</div><div class="bar"><div></div></div>
<button id="q" onclick="window.close()">Quit</button></div></body></html>`;
}

/**
 * @param {object} opts
 * @param {typeof import('electron').BrowserWindow} opts.BrowserWindow
 * @param {() => object} opts.getTheme
 * @param {string} opts.icon
 * @param {() => void} opts.onQuit the user closed it while the server was still awaited
 */
function createServerStatus({ BrowserWindow, getTheme, icon, onQuit }) {
  let win = null;
  let waiting = false;

  function open() {
    const theme = getTheme();
    win = new BrowserWindow({
      width: WIDTH, height: HEIGHT, useContentSize: true, resizable: false, maximizable: false, show: false,
      title: 'ai-tabs', icon, backgroundColor: theme.ui.deepBg || theme.ui.tabBarBg,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    win.setMenuBarVisibility(false);
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page(theme)));
    // Not focused: it comes up by itself while the user may be typing elsewhere.
    win.once('ready-to-show', () => { if (win && waiting) win.showInactive(); });
    win.on('closed', () => {
      win = null;
      if (waiting) onQuit();
    });
  }

  return {
    /** Show a status from lib/server-start.js. */
    show({ phase, reason }) {
      waiting = true;
      if (!win) open();
      else if (!win.isVisible() && !win.webContents.isLoading()) win.showInactive();
      if (phase !== 'failed') return;
      const text = `${reason} Still trying. Details are in data/crash.log.`;
      win.webContents.executeJavaScript(
        `document.getElementById('t').textContent='The ai-tabs server is not starting';`
        + `document.getElementById('s').textContent=${JSON.stringify(text)};`
        + `document.getElementById('q').style.display='inline-block';`,
      ).catch(() => {}); // closed meanwhile
    },
    /**
     * The server answered. Only hidden: until the main window exists this may
     * be the app's only window, and losing the last one quits the app.
     */
    hide() {
      waiting = false;
      if (win) win.hide();
    },
    /** The main window exists. */
    destroy() {
      waiting = false;
      if (win) win.destroy();
    },
  };
}

module.exports = { createServerStatus };
