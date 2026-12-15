/**
 * The GPU (WebGL) renderer of one terminal tab.
 *
 * Two jobs:
 *
 * - Fewer GPU contexts. Every tab is its own renderer stacked in the window,
 *   so with WebGL always on, six tabs hold six WebGL contexts and six glyph
 *   atlases at full device resolution, all of them redrawn on every output
 *   burst. Only the tab on screen needs the GPU; a hidden tab keeps xterm's
 *   DOM renderer, which costs the GPU nothing, and gets WebGL back when it is
 *   shown again (the atlas is rebuilt on every focus anyway, see clearAtlas).
 *
 * - Surviving a GPU reset. When the graphics driver resets (Windows TDR) or
 *   Electron's GPU process crashes, every WebGL context is lost. xterm's
 *   addon waits for a restore and otherwise fires onContextLoss, and a lost
 *   addon left in place draws nothing: the tab goes blank. Here the lost addon
 *   is disposed at once, so xterm falls back to the DOM renderer and the text
 *   stays readable, and WebGL is tried again a little later. A page whose
 *   contexts keep getting lost stays on the DOM renderer.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TermGpu = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Wait after a loss before asking the GPU for a new context: the GPU
  // process needs a moment to come back after a driver reset.
  const RETRY_AFTER_LOSS_MS = 2000;
  // This many losses within the window and the page stops using WebGL.
  const MAX_LOSSES = 3;
  const LOSS_WINDOW_MS = 10 * 60 * 1000;

  function canvasesOf(term) {
    const el = term && term.element;
    return el && typeof el.querySelectorAll === 'function' ? [...el.querySelectorAll('canvas')] : [];
  }

  /**
   * The WebGL contexts on the canvases loading the addon added. getContext
   * hands back a canvas's existing context, and null for a canvas that holds
   * another kind (the addon's 2D link layer), so this creates nothing.
   */
  function webglContextsAdded(term, before) {
    const old = new Set(before);
    return canvasesOf(term)
      .filter((c) => !old.has(c))
      .map((c) => { try { return c.getContext('webgl2'); } catch { return null; } })
      .filter(Boolean);
  }

  /**
   * The addon's dispose() removes its canvas but leaves the WebGL context
   * alive: its framebuffer and glyph textures stay in the GPU process until
   * the page's garbage collector happens to free the canvas. A tab makes a
   * new context every time it comes on screen, so without this every tab
   * piles up contexts until Chromium's cap (16 per page) starts evicting the
   * oldest: measured, 8 tabs in a maximized 2560x1440 window took the GPU
   * process from 0.2 GB to 8.5 GB in six minutes of tab switching.
   */
  function releaseContexts(gls) {
    for (const gl of gls) {
      try {
        const ext = gl.getExtension('WEBGL_lose_context');
        if (ext) ext.loseContext();
      } catch {}
    }
  }

  /**
   * @param {object} deps
   * @param {object} deps.term          xterm Terminal (needs loadAddon)
   * @param {Function} deps.createAddon returns a new WebglAddon
   * @param {boolean} deps.active       whether the tab starts on screen
   * @param {Function} [deps.now]
   * @param {Function} [deps.setTimer]
   * @param {Function} [deps.clearTimer]
   * @param {Function} [deps.log]
   */
  function createGpuRenderer(deps) {
    const now = deps.now || Date.now;
    const setTimer = deps.setTimer || setTimeout;
    const clearTimer = deps.clearTimer || clearTimeout;
    const log = deps.log || (() => {});

    let addon = null;
    // The WebGL contexts the current addon created (see releaseContexts).
    let contexts = [];
    let active = !!deps.active;
    let losses = [];
    let retryTimer = null;
    let gaveUp = false;

    function recentLosses() {
      const since = now() - LOSS_WINDOW_MS;
      losses = losses.filter((t) => t >= since);
      return losses.length;
    }

    function detach() {
      if (!addon) return;
      const old = addon;
      const gls = contexts;
      addon = null;
      contexts = [];
      try { old.dispose(); } catch {}
      releaseContexts(gls);
    }

    function attach() {
      if (addon || gaveUp || !active) return;
      let next;
      const before = canvasesOf(deps.term);
      try {
        next = deps.createAddon();
        deps.term.loadAddon(next);
      } catch (e) {
        log(`WebGL unavailable, using the DOM renderer: ${e && e.message}`);
        try { next && next.dispose(); } catch {}
        return;
      }
      addon = next;
      contexts = webglContextsAdded(deps.term, before);
      if (typeof next.onContextLoss === 'function') {
        next.onContextLoss(() => {
          if (addon === next) lost('context lost');
        });
      }
    }

    function scheduleRetry() {
      if (retryTimer) clearTimer(retryTimer);
      retryTimer = setTimer(() => {
        retryTimer = null;
        attach();
      }, RETRY_AFTER_LOSS_MS);
    }

    function lost(why) {
      detach();
      losses.push(now());
      if (recentLosses() >= MAX_LOSSES) {
        gaveUp = true;
        log(`${why}: ${MAX_LOSSES} losses in ${LOSS_WINDOW_MS / 60000} min, staying on the DOM renderer`);
        return;
      }
      log(`${why}: DOM renderer now, WebGL again in ${RETRY_AFTER_LOSS_MS} ms`);
      scheduleRetry();
    }

    attach();

    return {
      /** The tab came on screen. */
      activate() {
        active = true;
        attach();
      },
      /** The tab went behind another one. */
      deactivate() {
        active = false;
        if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
        detach();
      },
      /** The GPU process went away: drop the context before it draws blank. */
      gpuReset() {
        if (addon) lost('GPU process reset');
      },
      clearAtlas() {
        try { addon && addon.clearTextureAtlas(); } catch {}
      },
      get usingWebgl() { return !!addon; },
      get gaveUp() { return gaveUp; },
    };
  }

  return { createGpuRenderer, RETRY_AFTER_LOSS_MS, MAX_LOSSES, LOSS_WINDOW_MS };
});
