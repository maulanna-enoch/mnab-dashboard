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
 *
 * Accounts in the sidebar: under the Accounts tab, every account with its
 * running balance, grouped Cash & bank / Credit cards (each with a total,
 * collapsible). Investment accounts (Type contains "invest") aren't listed
 * one by one: a single Investments line shows what they're worth together
 * (from the Investments tab) and opens /investments. Balances come from /api/accounts-list?balances=1, cached in
 * sessionStorage: a page paints from the cache at once and refetches when
 * it's older than BAL_FRESH_MS. Any successful POST to a transactions-* or
 * reconcile API clears the cache and refetches, so a save on any page shows
 * in the sidebar without each page having to say so. The list is fetched
 * only while the sidebar is showing (>= 1024px). The eye button hides every
 * amount (html.mnab-amounts-hidden, saved per device).
 *
 * The Accounts page hands over account clicks with
 * BottomNav.setAccountHandler(fn) (opens the detail in place, no reload)
 * and marks the open one with BottomNav.setActiveAccount(name). Elsewhere a
 * click goes to /accounts?account=<name>.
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

  // Pages with no bottom-bar tab: the sidebar's More list, and Home's More
  // card on phones (BottomNav.more()).
  const MORE = [
    { href: '/where', label: 'Where it went' },
    { href: '/payday', label: 'Payday' },
    { href: '/manage', label: 'Envelopes & categories' },
    { href: '/steals', label: 'Steals from the Future' },
    { href: '/investments', label: 'Investments' },
    { href: '/payees', label: 'Payees & rules' },
    { href: '/shortcuts', label: 'Shortcuts' },
  ];
  const SETTINGS = { href: '/settings', label: 'Settings' };
  // Same letters as shared/keyboard-nav.js's ROUTES.
  const KEYS = { home: 'H', bills: 'B', transactions: 'T', accounts: 'A' };

  const BAL_CACHE_KEY = 'mnab-side-balances';
  const BAL_FRESH_MS = 60 * 1000;
  const HIDE_KEY = 'mnab-hide-amounts';
  const COLLAPSE_KEY = 'mnab-side-acct-collapsed';
  const WIDE = '(min-width: 1024px)';
  const EYE = '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>';
  const EYE_OFF = '<path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>';

  function store(kind) {
    try { return global[kind]; } catch (e) { return null; }
  }
  function readJSON(kind, key) {
    try { const s = store(kind); return s ? JSON.parse(s.getItem(key) || 'null') : null; } catch (e) { return null; }
  }
  function writeJSON(kind, key, value) {
    try { const s = store(kind); if (s) s.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode, quota */ }
  }
  function removeKey(kind, key) {
    try { const s = store(kind); if (s) s.removeItem(key); } catch (e) { /* ignore */ }
  }

  const side = {
    root: null,          // the .bnv-side-accts element
    accounts: null,      // last list shown
    activeAccount: null,
    handler: null,       // set by the Accounts page
    loading: null,       // in-flight fetch promise
  };

  function amountsHidden() {
    return readJSON('localStorage', HIDE_KEY) === true;
  }
  function applyHidden(hidden) {
    document.documentElement.classList.toggle('mnab-amounts-hidden', hidden);
  }
  applyHidden(amountsHidden());

  // Same test as the Accounts page's grouping.
  function isCredit(type) {
    return String(type || '').toLowerCase().includes('credit');
  }
  // Same test as api/_lib/investments.js's isInvestmentType().
  function isInvest(type) {
    return /invest/i.test(String(type || ''));
  }

  function fullIDR(v) {
    return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(v);
  }
  // Short rupiah for the 240px column: 850 rb, 12,3 jt, 1,2 M.
  function shortIDR(v) {
    const n = Math.abs(v);
    const fmt = (x) => new Intl.NumberFormat('id-ID', { maximumFractionDigits: x < 10 ? 1 : 0 }).format(x);
    if (n >= 1e9) return 'Rp ' + fmt(n / 1e9) + ' M';
    if (n >= 1e6) return 'Rp ' + fmt(n / 1e6) + ' jt';
    if (n >= 1e3) return 'Rp ' + Math.round(n / 1e3) + ' rb';
    return 'Rp ' + Math.round(n);
  }

  // A running balance (negative = money you have / card in credit) as the
  // Accounts page shows it: the size, red when owed, " CR" on a card in
  // credit.
  function amountHTML(balance, credit) {
    const owed = balance > 0.5;
    const cr = credit && balance < -0.5 ? ' CR' : '';
    const text = shortIDR(balance) + cr;
    const full = fullIDR(Math.abs(balance)) + cr;
    return `<span class="bnv-amt${owed ? ' bnv-owed' : ''}" data-full="${escapeHTML(full)}"><span class="bnv-amt-val">${escapeHTML(text)}</span><span class="bnv-amt-mask" aria-label="Hidden">Rp ••••</span></span>`;
  }

  function groupHTML(id, label, list, collapsed) {
    if (!list.length) return '';
    const total = list.reduce((s, a) => s + a.balance, 0);
    const credit = id === 'credit';
    const rows = list.map((a) => {
      const on = a.name === side.activeAccount;
      return `<a class="bnv-acct${on ? ' bnv-active' : ''}" href="/accounts?account=${encodeURIComponent(a.name)}" data-account="${escapeHTML(a.name)}"${on ? ' aria-current="page"' : ''}>
          <span class="bnv-acct-name">${escapeHTML(a.name)}</span>${amountHTML(a.balance, credit)}
        </a>`;
    }).join('');
    return `
      <div class="bnv-acct-group${collapsed ? ' bnv-collapsed' : ''}" data-group="${id}">
        <button type="button" class="bnv-acct-group-head" aria-expanded="${!collapsed}">
          <svg class="bnv-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
          <span class="bnv-acct-group-label">${label}</span>${amountHTML(total, credit)}
        </button>
        <div class="bnv-acct-rows">${rows}</div>
      </div>`;
  }

  function renderAccounts() {
    if (!side.root) return;
    const body = side.root.querySelector('.bnv-accts-body');
    const list = side.accounts;
    if (!list) {
      body.innerHTML = '<div class="bnv-accts-note">Loading…</div>';
      return;
    }
    if (list.error) {
      body.innerHTML = '<div class="bnv-accts-note">Couldn\'t load balances</div>';
      return;
    }
    const collapsed = readJSON('localStorage', COLLAPSE_KEY) || {};
    body.innerHTML =
      groupHTML('cash', 'Cash &amp; bank', list.filter((a) => !isCredit(a.type) && !isInvest(a.type)), !!collapsed.cash) +
      groupHTML('credit', 'Credit cards', list.filter((a) => isCredit(a.type)), !!collapsed.credit) +
      investHTML(list.filter((a) => isInvest(a.type)));
  }

  // Investments: one line, their total value (shown as money you have:
  // negative in this file's sign convention; none yet reads 0), opening
  // /investments. Not expandable.
  function investHTML(list) {
    if (!list.length) return '';
    const total = list.reduce((s, a) => s - (a.value || 0), 0);
    const on = /^\/investments\/?$/.test(global.location ? global.location.pathname : '');
    return `
      <div class="bnv-acct-group" data-group="invest">
        <a class="bnv-acct-group-head bnv-invest${on ? ' bnv-active' : ''}" href="/investments"${on ? ' aria-current="page"' : ''}>
          <span class="bnv-chev-space" aria-hidden="true"></span>
          <span class="bnv-acct-group-label">Investments</span>${amountHTML(total, false)}
        </a>
      </div>`;
  }

  function renderEye() {
    if (!side.root) return;
    const btn = side.root.querySelector('.bnv-eye');
    const hidden = amountsHidden();
    btn.setAttribute('aria-pressed', String(hidden));
    btn.setAttribute('aria-label', hidden ? 'Show amounts' : 'Hide amounts');
    btn.title = hidden ? 'Show amounts' : 'Hide amounts';
    btn.querySelector('svg').innerHTML = hidden ? EYE_OFF : EYE;
  }

  function loadBalances(force) {
    const cached = readJSON('sessionStorage', BAL_CACHE_KEY);
    if (cached && Array.isArray(cached.accounts) && !side.accounts) {
      side.accounts = cached.accounts;
      renderAccounts();
    }
    if (!force && cached && Date.now() - cached.at < BAL_FRESH_MS) return Promise.resolve();
    if (side.loading) return side.loading;
    side.loading = fetch('/api/accounts-list?balances=1', { cache: 'no-store' })
      .then((res) => res.json().then((data) => {
        if (!res.ok || !Array.isArray(data.accounts)) throw new Error(data.error || 'Request failed');
        writeJSON('sessionStorage', BAL_CACHE_KEY, { at: Date.now(), accounts: data.accounts });
        side.accounts = data.accounts;
      }))
      .catch(() => { if (!side.accounts) side.accounts = { error: true }; })
      .then(() => { side.loading = null; renderAccounts(); });
    return side.loading;
  }

  // A write anywhere (Add/Edit/Delete, bulk actions, reconcile, Add
  // Payment...) makes the cached balances stale.
  let refreshTimer = null;
  function invalidateBalances() {
    removeKey('sessionStorage', BAL_CACHE_KEY);
    if (!side.root || !global.matchMedia || !global.matchMedia(WIDE).matches) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => loadBalances(true), 400);
  }
  const WRITE_API = /\/api\/(transactions-(add|update|delete)|reconcile)\b|action=investment-(account-)?(save|delete)/;
  if (global.fetch && !global.fetch.__bnvWrapped) {
    const orig = global.fetch.bind(global);
    const wrapped = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const p = orig(input, init);
      if (method !== 'GET' && WRITE_API.test(url)) {
        p.then((res) => { if (res && res.ok) invalidateBalances(); }, () => {});
      }
      return p;
    };
    wrapped.__bnvWrapped = true;
    global.fetch = wrapped;
  }

  function accountsHTML() {
    return `
        <button type="button" class="bnv-eye"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"></svg></button>
        <div class="bnv-accts-body"></div>`;
  }

  function wireAccounts(rootEl) {
    side.root = rootEl.querySelector('.bnv-side-accts');
    if (!side.root) return;
    renderEye();
    side.root.addEventListener('click', (e) => {
      if (e.target.closest('.bnv-eye')) {
        const hidden = !amountsHidden();
        writeJSON('localStorage', HIDE_KEY, hidden);
        applyHidden(hidden);
        renderEye();
        return;
      }
      const head = e.target.closest('button.bnv-acct-group-head');
      if (head) {
        const group = head.parentElement;
        const id = group.getAttribute('data-group');
        const collapsed = readJSON('localStorage', COLLAPSE_KEY) || {};
        collapsed[id] = !collapsed[id];
        writeJSON('localStorage', COLLAPSE_KEY, collapsed);
        group.classList.toggle('bnv-collapsed', collapsed[id]);
        head.setAttribute('aria-expanded', String(!collapsed[id]));
        return;
      }
      const link = e.target.closest('.bnv-acct[data-account]');
      if (link && side.handler && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
        e.preventDefault();
        side.handler(link.getAttribute('data-account'));
      }
    });
    // Full amount on hover, unless amounts are hidden.
    side.root.addEventListener('mouseover', (e) => {
      const amt = e.target.closest('.bnv-amt');
      if (amt) amt.title = amountsHidden() ? '' : amt.getAttribute('data-full');
    });
    // Another tab changed the eye setting.
    global.addEventListener('storage', (e) => {
      if (e.key === HIDE_KEY) { applyHidden(amountsHidden()); renderEye(); }
    });
    renderAccounts();
    if (!global.matchMedia) { loadBalances(false); return; }
    const mq = global.matchMedia(WIDE);
    if (mq.matches) loadBalances(false);
    const onChange = () => { if (mq.matches) loadBalances(false); };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }

  // Accounts page: open an account in place instead of reloading.
  function setAccountHandler(fn) {
    side.handler = typeof fn === 'function' ? fn : null;
  }
  // Accounts page: which account's detail is open (null for the list).
  function setActiveAccount(name) {
    side.activeAccount = name || null;
    if (!side.root) return;
    side.root.querySelectorAll('.bnv-acct[data-account]').forEach((el) => {
      const on = el.getAttribute('data-account') === side.activeAccount;
      el.classList.toggle('bnv-active', on);
      if (on) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });
  }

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
      const html = `
        <a class="bnv-side-tab${on ? ' bnv-active' : ''}" href="${tab.href}"${on ? ' aria-current="page"' : ''}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${tab.icon}</svg>
          <span class="bnv-side-label">${tab.label}</span>
          <kbd class="bnv-side-key">${KEYS[tab.id]}</kbd>
        </a>`;
      // The eye button can't sit inside the tab's <a>, so the tab and the
      // account list share a wrapper the button is positioned in.
      return tab.id === 'accounts' ? `<div class="bnv-side-accts">${html}${accountsHTML()}</div>` : html;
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
    wireAccounts(rootEl);
  }

  // more(): the pages with no tab, for phone entry points (Home's More list).
  global.BottomNav = { mount, setAccountHandler, setActiveAccount, refreshBalances: () => loadBalances(true), more: () => MORE.map((l) => ({ ...l })) };
})(window);
