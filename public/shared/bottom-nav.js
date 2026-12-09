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
 *
 * Sidebar (issue #69): mount() also renders a .bnv-side <nav>. CSS shows
 * exactly one of the two -- the bottom bar below 1024px, the sidebar from
 * 1024px (the same breakpoint as shared/responsive.css). The sidebar carries
 * the same four TABS (with their KeyboardNav letters), an Add transaction
 * button, the pages that have no tab (MORE) and Settings. Its active item
 * comes from the URL path first, so /where highlights "Where it went"
 * rather than Home (those pages pass active: 'home' for the bottom bar).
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

  // Pages with no bottom-bar tab. Sidebar only.
  const MORE = [
    { href: '/where', label: 'Where it went' },
    { href: '/payday', label: 'Payday' },
    { href: '/manage', label: 'Envelopes & categories' },
    { href: '/steals', label: 'Steals from the Future' },
    { href: '/payees', label: 'Payees & rules' },
    { href: '/shortcuts', label: 'Shortcuts' },
  ];
  const SETTINGS = { href: '/settings', label: 'Settings' };
  // Same letters as shared/keyboard-nav.js's ROUTES.
  const KEYS = { home: 'H', bills: 'B', transactions: 'T', accounts: 'A' };

  function normalizePath(p) {
    return (p || '/').replace(/\/+$/, '') || '/';
  }

  function escapeHTML(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // Which sidebar item is current: a MORE/Settings page by its path, else
  // the tab id the page passed.
  function sideActive(active) {
    const path = normalizePath(global.location && global.location.pathname);
    const link = MORE.concat([SETTINGS]).find((l) => l.href === path);
    return link ? link.href : active;
  }

  function sideHTML(active) {
    const cur = sideActive(active);
    const tabs = TABS.map((tab) => {
      const on = tab.id === cur;
      return `
        <a class="bnv-side-tab${on ? ' bnv-active' : ''}" href="${tab.href}"${on ? ' aria-current="page"' : ''}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${tab.icon}</svg>
          <span class="bnv-side-label">${tab.label}</span>
          <kbd class="bnv-side-key">${KEYS[tab.id]}</kbd>
        </a>`;
    }).join('');
    const link = (l) => {
      const on = l.href === cur;
      return `<a class="bnv-side-link${on ? ' bnv-active' : ''}" href="${l.href}"${on ? ' aria-current="page"' : ''}>${escapeHTML(l.label)}</a>`;
    };
    return `
      <nav class="bnv-side" aria-label="Main">
        <a class="bnv-side-brand" href="/">MNAB</a>
        <button type="button" class="bnv-side-add" id="bnv-side-add">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
          <span>Add transaction</span>
        </button>
        ${tabs}
        <div class="bnv-side-head">More</div>
        ${MORE.map(link).join('')}
        <div class="bnv-side-foot">${link(SETTINGS)}</div>
      </nav>`;
  }

  // The sidebar's Add button opens the page's own Add form (shared/
  // transaction-form.js) by clicking its + button, which the sidebar hides.
  // Pages without the form, or that turn its + button off (showFab: false
  // sets an inline display: none), go to Home with ?add=1, which opens it.
  function onAdd() {
    const fab = document.getElementById('txf-fab');
    if (fab && fab.style.display !== 'none') fab.click();
    else global.location.href = '/?add=1';
  }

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
    rootEl.innerHTML = `<nav class="bnv-bar">${TABS.map((t) => tabHTML(t, active)).join('')}</nav>${sideHTML(active)}`;
    const add = rootEl.querySelector('#bnv-side-add');
    if (add) add.addEventListener('click', onAdd);
  }

  global.BottomNav = { mount };
})(window);
