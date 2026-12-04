/*
 * shared/theme.js: light/dark theme. Include with a plain <script> in every
 * page's <head>, right after the theme-color meta and before any stylesheet,
 * so <html data-theme> is set before first paint (no dark flash on a light
 * phone). Pair with shared/theme.css.
 *
 * The choice is per device (localStorage 'mnab-theme'): 'system' (default,
 * follows the phone's light/dark setting live), 'light' or 'dark'.
 *
 *   MNABTheme.get()          -> 'system' | 'light' | 'dark'
 *   MNABTheme.set('light')   -> saves and applies on this page (other open
 *                               tabs follow through the storage event)
 *   MNABTheme.resolved()     -> 'light' | 'dark' actually showing
 */
(function (global) {
  'use strict';

  var KEY = 'mnab-theme';
  var BAR = { dark: '#0f1115', light: '#f3f4f6' }; // browser/status bar = --bg
  var doc = global.document;
  var mq = global.matchMedia ? global.matchMedia('(prefers-color-scheme: light)') : null;

  function get() {
    try {
      var v = global.localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch (e) { return 'system'; }
  }

  function resolved() {
    var p = get();
    if (p !== 'system') return p;
    return mq && mq.matches ? 'light' : 'dark';
  }

  function apply() {
    var t = resolved();
    doc.documentElement.setAttribute('data-theme', t);
    var metas = doc.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute('content', BAR[t]);
  }

  function set(pref) {
    try {
      if (pref === 'light' || pref === 'dark') global.localStorage.setItem(KEY, pref);
      else global.localStorage.removeItem(KEY);
    } catch (e) { /* private mode: applies to this page only */ }
    apply();
  }

  apply();
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', apply);
    else if (mq.addListener) mq.addListener(apply); // older iOS Safari
  }
  global.addEventListener('storage', function (e) { if (e.key === KEY) apply(); });
  // Back/forward cache restores a page as it was; re-check in case the
  // choice or the phone's setting changed meanwhile.
  global.addEventListener('pageshow', apply);

  global.MNABTheme = { get: get, set: set, resolved: resolved };
})(window);
