/* Shared bottom tab bar, mounted once per page:
 *
 *   BottomNav.mount(document.getElementById('bnv-root'), { active: 'home' });
 *
 * `active` is one of 'home' | 'bills' | 'transactions' | 'accounts' and
 * picks which tab renders in the accent color. This is the ONE place the
 * bottom nav's markup/behaviour lives (mirrors shared/transaction-form.js
 * and shared/swipe-actions.js) -- editing this file (and bottom-nav.css)
 * changes every page at once. Every id/class it creates is prefixed bnv- so
 * it can't collide with a host page's own styles or ids.
 *
 * Tabs are plain links (a full page load per tap, same as every other nav
 * in this no-build static app) rather than a client-side router.
 */
(function (global) {
  const TABS = [
    {
      id: 'home',
      label: 'Home',
      href: '/',
      icon: '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9a1 1 0 0 0 1 1H9a1 1 0 0 0 1-1v-4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v4a1 1 0 0 0 1 1h2.5a1 1 0 0 0 1-1v-9"/>',
    },
    {
      id: 'bills',
      label: 'Bills',
      href: '/installments',
      icon: '<path d="M6 3h12v17l-2.5-1.5L13 20l-1-1.5-1 1.5-2.5-1.5L6 20V3Z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
    },
    {
      id: 'transactions',
      label: 'Transactions',
      href: '/transactions',
      icon: '<path d="M4 8h13l-3-3.5"/><path d="M20 16H7l3 3.5"/>',
    },
    {
      id: 'accounts',
      label: 'Accounts',
      href: '/accounts',
      icon: '<rect x="3" y="7" width="18" height="12" rx="2"/><path d="M3 10h18"/><rect x="14" y="13" width="4" height="2.5" rx="0.5"/>',
    },
  ];

  function tabHTML(tab, active) {
    const isActive = tab.id === active;
    return `
      <a class="bnv-tab${isActive ? ' bnv-active' : ''}" href="${tab.href}">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${tab.icon}</svg>
        <span class="bnv-label">${tab.label}</span>
      </a>`;
  }

  function mount(rootEl, options) {
    const opts = options || {};
    const active = opts.active || 'home';
    rootEl.innerHTML = `<nav class="bnv-bar">${TABS.map((t) => tabHTML(t, active)).join('')}</nav>`;
    ViewportGap.start();
  }

  /* ViewportGap: works around an iOS Home Screen (standalone) bug where the
   * page sometimes loads with a layout viewport shorter than the screen --
   * on launch or a tab switch, no keyboard involved. Everything fixed to
   * `bottom: 0` then floats mid-screen with page content showing below it.
   *
   * The app can't read the "right" height directly (status-bar style
   * `black` puts the web view below the status bar, so screen.height is not
   * it). Instead it remembers the tallest innerHeight seen on this device
   * per orientation and, when the current one is clearly shorter, sets
   * --vp-gap on <html>. The bar, the + button, its toast and the bulk bar
   * subtract --vp-gap from their `bottom`, which puts them back at the
   * screen's bottom edge. Browser tabs (Safari's toolbars legitimately
   * change the height) are left alone.
   *
   * ?navdebug=1 shows a small readout of the numbers (tap it to hide for
   * this page; ?navdebug=0 turns it off). */
  const ViewportGap = (function () {
    const KEY = 'mnab-vp-baseline-v1';
    const DEBUG_KEY = 'mnab-navdebug';
    const MIN_GAP = 24;
    let started = false;
    let lastGap = -1;
    let debugEl = null;

    function store(fn) { try { return fn(global.localStorage); } catch (_) { return null; } }

    function standalone() {
      if (global.MNABPwa && global.MNABPwa.isStandalone) return global.MNABPwa.isStandalone();
      return (global.matchMedia && global.matchMedia('(display-mode: standalone)').matches) ||
        global.navigator.standalone === true;
    }

    function typing() {
      const el = document.activeElement;
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    }

    function slot() {
      const s = global.screen || {};
      const landscape = global.innerWidth > global.innerHeight;
      return `${Math.min(s.width || 0, s.height || 0)}x${Math.max(s.width || 0, s.height || 0)}-${landscape ? 'l' : 'p'}`;
    }

    function readBaselines() {
      const raw = store((ls) => ls.getItem(KEY));
      try { return raw ? JSON.parse(raw) || {} : {}; } catch (_) { return {}; }
    }

    function measure() {
      const h = global.innerHeight;
      const key = slot();
      const baselines = readBaselines();
      let base = baselines[key] || 0;
      let gap = 0;
      if (standalone() && !typing() && h > 0) {
        if (h > base) {
          base = h;
          baselines[key] = h;
          store((ls) => ls.setItem(KEY, JSON.stringify(baselines)));
        }
        const diff = base - h;
        // Ignore small wobbles, and anything implausibly large.
        if (diff >= MIN_GAP && diff < base * 0.6) gap = diff;
      }
      if (gap !== lastGap) {
        lastGap = gap;
        document.documentElement.style.setProperty('--vp-gap', `${gap}px`);
      }
      if (debugEl) {
        const vv = global.visualViewport;
        debugEl.textContent =
          `inner ${h} · base ${base} · gap ${gap}\n` +
          `vv ${vv ? Math.round(vv.height) + ' +' + Math.round(vv.offsetTop) : '-'} · ` +
          `client ${document.documentElement.clientHeight} · screen ${global.screen.width}x${global.screen.height}\n` +
          `${standalone() ? 'standalone' : 'browser'} · ${key}`;
      }
    }

    function burst() {
      measure();
      global.requestAnimationFrame(measure);
      [150, 500, 1500].forEach((ms) => global.setTimeout(measure, ms));
    }

    function setupDebug() {
      const m = /[?&]navdebug=([01])/.exec(global.location.search);
      if (m) store((ls) => (m[1] === '1' ? ls.setItem(DEBUG_KEY, '1') : ls.removeItem(DEBUG_KEY)));
      if (store((ls) => ls.getItem(DEBUG_KEY)) !== '1') return;
      debugEl = document.createElement('div');
      debugEl.className = 'bnv-debug';
      debugEl.addEventListener('click', () => { debugEl.remove(); debugEl = null; });
      document.body.appendChild(debugEl);
    }

    function start() {
      if (started) { burst(); return; }
      started = true;
      setupDebug();
      global.addEventListener('resize', measure);
      global.addEventListener('orientationchange', burst);
      global.addEventListener('pageshow', burst);
      global.addEventListener('load', burst);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) burst(); });
      document.addEventListener('focusout', () => global.setTimeout(burst, 50));
      if (global.visualViewport) global.visualViewport.addEventListener('resize', measure);
      burst();
    }

    return { start, measure };
  })();

  global.BottomNav = { mount, _viewportGap: ViewportGap };
})(window);
