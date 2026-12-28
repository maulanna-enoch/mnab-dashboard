/*
 * Transaction list + table, shared by Transactions and Account detail.
 *
 * TxnList.mount(root, opts) draws the whole list UI into root: Review
 * Pending, search + Filters + (from 1024px) Sort and Columns, the period
 * chips and strip, the Filters drawer, the phone card list and the
 * desktop table, with inline / keyboard editing, swipe actions and bulk
 * actions. One per page: it uses fixed element ids.
 *
 * The page keeps the Add/Edit form (TransactionForm.mount), the bottom
 * nav and anything around the list. It passes form saves and deletes on
 * with list.handleSaved() / list.reload().
 *
 * opts (all optional; the defaults are the Transactions page):
 *   load()          async, returns the rows (default /api/transactions-list).
 *   urlState        read and write filters in the URL (default true).
 *   showAccount     Account column, filter and card meta (default true).
 *   budget          weekly budget in the strip on a budget week (default true).
 *   layoutKey       localStorage key for the table's columns.
 *   locked(t)       one leg of a linked pair: no inline edit, and with one
 *                   selected the bulk bar only offers Clear / Unclear /
 *                   Confirm; opening it calls openLocked(t), and the swipe
 *                   delete calls undoLocked(t). Clearing is never locked:
 *                   each leg clears on its own account.
 *   cardBits(t)     extra bits for a card's meta line (array of HTML).
 *   rowClass(t, view)  extra classes for a card ('card') or table row ('table').
 *   onCleared(txn, info)  after a single-row clear flips (ClearedToggle).
 *   refetchAfterSave  after patching a saved row, also refetch quietly.
 *   isActive()      false while the list is off screen (keyboard stays off).
 *   emptyText       shown when there are no rows at all.
 *   bulkRoot        element for the bulk-actions bar (default #blk-root).
 */
(function (global) {
  // Table columns, left to right. `sof` (Account) only when showAccount.
  const TABLE_COLS = [
    { key: 'select', width: 24, th: '<th data-col="select" class="txt-select-col"><input type="checkbox" class="blk-check" id="txt-select-all" title="Select all shown" /></th>' },
    { key: 'pending', width: 28, th: '<th data-sort="pending" data-col="pending" class="txt-pending-col" title="Pending">P<span class="txt-sort-arrow"></span></th>' },
    { key: 'date', width: 88, th: '<th data-sort="date" data-col="date">Date <span class="txt-sort-arrow"></span></th>' },
    { key: 'payee', width: 220, th: '<th data-sort="payee" data-col="payee" class="txt-truncate">Payee <span class="txt-sort-arrow"></span></th>' },
    { key: 'sof', width: 110, th: '<th data-sort="sof" data-col="sof">Account <span class="txt-sort-arrow"></span></th>' },
    { key: 'amount', width: 110, th: '<th data-sort="amount" data-col="amount">Amount <span class="txt-sort-arrow"></span></th>' },
    { key: 'kind', width: 76, th: '<th data-sort="kind" data-col="kind">Kind <span class="txt-sort-arrow"></span></th>' },
    { key: 'category', width: 110, th: '<th data-sort="category" data-col="category">Category <span class="txt-sort-arrow"></span></th>' },
    { key: 'cleared', width: 28, th: '<th data-sort="cleared" data-col="cleared" class="txt-status-col" title="Cleared">C <span class="txt-sort-arrow"></span></th>' },
    { key: 'notes', width: null, th: '<th data-col="notes" class="txt-truncate">Notes</th>' },
    { key: 'open', width: 24, th: '<th data-col="open"></th>' },
  ];

  function markup(o) {
    const cols = TABLE_COLS.filter((c) => o.showAccount || c.key !== 'sof');
    const colgroup = cols.map((c) => `<col data-col="${c.key}"${c.width ? ` style="width: ${c.width}px"` : ''} />`).join('\n');
    const thead = cols.map((c) => c.th).join('\n');
    const accountField = o.showAccount
      ? `<label class="tfl-field tfl-field-full"><span>Account</span>
            <select id="txt-f-sof"><option value="">All accounts</option></select></label>`
      : '<select id="txt-f-sof" hidden><option value=""></option></select>';
    return `
      <button type="button" class="pending-review-btn" id="pending-toggle" style="display:none;">
        <span class="prb-dot"></span><span id="pending-label">Review Pending</span>
      </button>

      <div class="tfl-bar">
        <input type="search" id="lst-search" class="lst-search" placeholder="Search payee or notes"
               aria-label="Search payee or notes" autocomplete="off" enterkeyhint="search" />
        <button type="button" class="tfl-open" id="tfl-open" aria-controls="tfl-drawer" aria-expanded="false" aria-label="Filters">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>
          <span class="tfl-open-label">Filters</span><span class="tfl-badge" id="tfl-badge" hidden></span>
        </button>
        <div class="txt-filters" id="txt-filters">
          <div class="txt-sortby-group">
            <select id="txt-f-sortby" title="Sort by"></select>
            <button type="button" class="txt-sortby-dir" id="txt-f-sortdir" title="Toggle sort direction"></button>
          </div>
          <div class="txt-col-picker">
            <button type="button" class="txt-columns-btn" id="txt-columns-btn">Columns ▾</button>
            <div class="txt-columns-panel" id="txt-columns-panel">
              <div id="txt-columns-checkboxes"></div>
              <button type="button" class="txt-columns-reset" id="txt-columns-reset">Reset to defaults</button>
            </div>
          </div>
        </div>
      </div>

      <div class="tfl-periods" role="group" aria-label="Period">
        <button type="button" class="tfl-chip tfl-upcoming" id="upcoming-toggle" aria-pressed="false" hidden>
          <span class="dot"></span><span id="upcoming-label">Upcoming</span>
        </button>
        <span class="tfl-period-chips" id="tfl-periods"></span>
      </div>

      <div class="tfl-strip" id="tfl-strip" hidden>
        <div class="tfl-strip-top">
          <div class="tfl-range" id="tfl-range" hidden>
            <button type="button" class="tfl-step" data-step="prev" aria-label="Previous period">‹</button>
            <span class="tfl-range-label" id="tfl-range-label"></span>
            <button type="button" class="tfl-step" data-step="next" aria-label="Next period">›</button>
          </div>
          <span class="tfl-summary" id="tfl-summary"></span>
          <button type="button" class="tfl-clear-all" id="tfl-clear-all" hidden>Clear all</button>
        </div>
        <div class="tfl-budget" id="tfl-budget" hidden></div>
        <div class="tfl-active" id="tfl-active" hidden></div>
      </div>

      <div class="fdr-overlay" id="tfl-drawer" role="dialog" aria-label="Filters">
        <div class="fdr-sheet">
          <div class="fdr-head">
            <span class="fdr-title">Filters</span>
            <span class="fdr-esc">Esc</span>
            <button type="button" class="fdr-close" data-fdr-close aria-label="Close filters">×</button>
          </div>
          <div class="fdr-body">
            <section class="tfl-sec">
              <h3>Period</h3>
              <div class="tfl-chips" id="tfl-d-periods" role="group" aria-label="Period"></div>
              <div class="tfl-two">
                <label class="tfl-field"><span>Pay cycle</span><select id="tfl-cycle"></select></label>
                <label class="tfl-field"><span>Statement month</span><select id="tfl-stmt"></select></label>
              </div>
              <div class="tfl-two">
                <label class="tfl-field"><span>From</span><input type="date" id="txt-f-from" /></label>
                <label class="tfl-field"><span>To</span><input type="date" id="txt-f-to" /></label>
              </div>
            </section>
            <section class="tfl-sec">
              <h3>Kind</h3>
              <div id="kind-filter-slot"></div>
            </section>
            <section class="tfl-sec">
              <h3>Category</h3>
              <div class="tfl-cat-row">
                <select id="cat-filter" class="ctg-filter tfl-select" aria-label="Category">
                  <option value="">All categories</option>
                </select>
                <button type="button" class="tfl-chip" id="tfl-uncat" aria-pressed="false">Uncategorised <span class="tfl-count" id="tfl-uncat-count">0</span></button>
              </div>
            </section>
            <section class="tfl-sec">
              <h3>${o.showAccount ? 'Account and status' : 'Type and status'}</h3>
              ${accountField}
              <div class="tfl-two">
                <label class="tfl-field"><span>Type</span>
                  <select id="txt-f-type">
                    <option value="">All types</option>
                    <option value="Expense">Expense</option>
                    <option value="Income">Income</option>
                  </select></label>
                <label class="tfl-field"><span>Status</span>
                  <select id="txt-f-cleared">
                    <option value="">Any status</option>
                    <option value="Cleared">Cleared</option>
                    <option value="Uncleared">Uncleared</option>
                  </select></label>
              </div>
            </section>
          </div>
          <div class="fdr-foot">
            <button type="button" class="tfl-clear" id="tfl-clear">Clear all</button>
            <span class="tfl-foot-count" id="tfl-foot-count"></span>
            <button type="button" class="tfl-show fdr-phone-only" id="tfl-show" data-fdr-close>Show</button>
          </div>
        </div>
      </div>

      <div class="blk-select-all-row" id="list-select-all-row" style="display:none;">
        <div class="lst-sort" id="lst-sort" role="group" aria-label="Sort by">
          <button type="button" data-lst-sort="date" aria-pressed="true">Date</button>
          <button type="button" data-lst-sort="amount" aria-pressed="false">Amount</button>
        </div>
        <button type="button" class="blk-select-all-link" id="list-select-all-link"></button>
      </div>

      <div id="list"><div class="sub">Loading…</div></div>

      <div class="txt-table-wrap">
        <table class="txt-table" id="txt-table">
          <colgroup id="txt-colgroup">${colgroup}</colgroup>
          <thead><tr>${thead}</tr></thead>
          <tbody id="txt-table-body"></tbody>
        </table>
      </div>

      <datalist id="txt-account-list"></datalist>

      <div class="txt-kbd-confirm-overlay" id="txt-kbd-confirm-overlay">
        <div class="txt-kbd-confirm-sheet">
          <p class="txt-kbd-confirm-message" id="txt-kbd-confirm-message"></p>
          <div class="txt-kbd-confirm-actions">
            <button type="button" class="txt-kbd-confirm-btn txt-kbd-confirm-no" id="txt-kbd-confirm-no-btn"><u>C</u>ancel</button>
            <button type="button" class="txt-kbd-confirm-btn txt-kbd-confirm-yes" id="txt-kbd-confirm-yes-btn"><u>D</u>elete</button>
          </div>
        </div>
      </div>
    `;
  }

  function mount(root, opts) {
    const o = Object.assign({
      load: null,
      urlState: true,
      showAccount: true,
      budget: true,
      layoutKey: 'mnab-txt-column-layout-v1',
      locked: () => false,
      openLocked: null,
      undoLocked: null,
      cardBits: null,
      rowClass: null,
      onCleared: null,
      refetchAfterSave: false,
      isActive: () => true,
      emptyText: 'No transactions yet. Tap + to add one.',
      bulkRoot: null,
    }, opts || {});
    root.innerHTML = markup(o);

    function formatIDR(value) {
      return Money.full(value);
    }

    // Locked rows: see opts.locked above.
    function isLocked(t) { return !!(t && o.locked(t)); }
    // Bulk actions that are safe on a locked row: they only touch its own
    // Cleared / Pending cells. The rest would change or delete one leg and
    // leave its partner behind, so they're hidden while one is selected.
    const LOCKED_BULK_OK = ['clear', 'unclear', 'confirm'];
    function guardLocked(action) {
      if (LOCKED_BULK_OK.includes(action.key)) return action;
      return { ...action, when: (txns) => !txns.some(isLocked) && (!action.when || action.when(txns)) };
    }
    // Opens a row: the page's menu for a locked row, else the Add/Edit form.
    function openRow(txn) {
      if (isLocked(txn) && o.openLocked) o.openLocked(txn);
      else TransactionForm.open(txn);
    }

    function dateLabel(dateStr) {
      if (!dateStr) return 'No date';
      const d = new Date(dateStr + 'T00:00:00');
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
      const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
      if (d.getTime() === today.getTime()) return 'Today';
      if (d.getTime() === yesterday.getTime()) return 'Yesterday';
      if (d.getTime() === tomorrow.getTime()) return 'Tomorrow';
      return d.toLocaleDateString('en-GB', {
        day: 'numeric', month: 'short',
        year: d.getFullYear() !== today.getFullYear() ? 'numeric' : undefined,
      });
    }

    // Filters start from the URL only where the page keeps them there.
    const pageParams = new URLSearchParams(o.urlState ? location.search : '');
    let transactions = [];
    let showUpcoming = false;
    // issue #49. ?pending=1 opens the page already filtered to rows awaiting
    // review -- it's where a new-transaction push notification lands.
    let showPendingOnly = pageParams.get('pending') === '1';
    // Kind filter: the picked Kinds, multi-select (empty = all rows).
    // Starts from ?kind=Variable or ?kind=Variable,Fixed so a link (e.g.
    // from Home's weekly budget) can open just those rows.
    let kindFilter = KindUI.parseKinds(pageParams.get('kind'));
    // Category filter (C3): '' = all, see CategoryUI.matches().
    let categoryFilter = pageParams.get('category') || '';
    const catFilterEl = document.getElementById('cat-filter');
    function syncCategoryFilterLook() { catFilterEl.classList.toggle('ctg-filter-on', !!categoryFilter); }
    CategoryUI.load().then(() => {
      CategoryUI.fillFilter(catFilterEl, categoryFilter);
      syncCategoryFilterLook();
      if (transactions.length) renderList(); // chip colours just arrived
    }).catch(() => { catFilterEl.style.display = 'none'; });
    function setUrlParam(key, value) {
      if (!o.urlState) return;
      const params = new URLSearchParams(location.search);
      if (value) params.set(key, value); else params.delete(key);
      const qs = params.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
    }
    catFilterEl.addEventListener('change', () => {
      categoryFilter = catFilterEl.value;
      syncCategoryFilterLook();
      setUrlParam('category', categoryFilter);
      renderList();
    });

    // -- Filters: period, account / type / status, the drawer and the strip.
    // Period (shared/periods.js) is one string in ?period=: today, week,
    // week:-1, cycle, cycle:2026-10, stmt:2026-11, range:FROM:TO. The old
    // ?month=2026-11 link still works: it opens that statement month.
    let periodFilter = pageParams.get('period') || (pageParams.get('month') ? `stmt:${pageParams.get('month')}` : '');
    if (pageParams.get('month')) { setUrlParam('month', ''); setUrlParam('period', periodFilter); }
    // Budget week start (Settings → week_start_day). Taken from the last
    // ?action=allowance answer, kept per device so the week chips are right
    // before it arrives; Wednesday until then.
    let weekStartIndex = (() => {
      try { return Periods.weekStartIndexOf(localStorage.getItem('mnab-week-start-day') || 'Wednesday'); } catch (e) { return 3; }
    })();
    const fSofEl = document.getElementById('txt-f-sof');
    const fTypeEl = document.getElementById('txt-f-type');
    const fClearedEl = document.getElementById('txt-f-cleared');
    const fFromEl = document.getElementById('txt-f-from');
    const fToEl = document.getElementById('txt-f-to');
    const uncatChipEl = document.getElementById('tfl-uncat');
    const cycleSelEl = document.getElementById('tfl-cycle');
    const stmtSelEl = document.getElementById('tfl-stmt');
    // Account / type / status start from ?account= / ?type= / ?cleared=.
    // The account options arrive later (loadAccountFilterOptions), so the
    // wanted account is held here and applied once they do.
    let wantedAccount = pageParams.get('account') || '';
    fTypeEl.value = pageParams.get('type') || '';
    fClearedEl.value = pageParams.get('cleared') || '';

    // Main-row chips; the drawer adds "All" in front.
    const PERIOD_CHIPS = [
      { period: 'today', label: 'Today' },
      { period: 'week', label: 'This week' },
      { period: 'week:-1', label: 'Last week' },
      { period: 'cycle', label: 'This cycle' },
      { period: 'cycle:prev', label: 'Last cycle' },
    ];
    function chipPeriod(p) {
      return p === 'cycle:prev' ? resolvePeriod('cycle').prev : p;
    }
    function resolvePeriod(p) {
      return Periods.resolve(p, { today: TransactionForm.todayISO(), weekStartIndex });
    }
    function currentPeriod() { return resolvePeriod(periodFilter); }

    function setPeriod(p) {
      periodFilter = resolvePeriod(p).period;
      setUrlParam('period', periodFilter);
      renderList();
    }
    function accountValue() { return fSofEl.value || wantedAccount; }

    function rowMatchesExtras(t) {
      const acct = accountValue();
      if (acct && t.sof !== acct) return false;
      if (fTypeEl.value && t.type !== fTypeEl.value) return false;
      if (fClearedEl.value && t.cleared !== fClearedEl.value) return false;
      return true;
    }

    function paintPeriodChips() {
      const r = currentPeriod();
      const onMain = PERIOD_CHIPS.some((c) => chipPeriod(c.period) === r.period);
      // A period with no chip of its own (an older week or cycle, a
      // statement month, a custom range) shows first, on, with an ×.
      const extra = r.period && !onMain
        ? `<button type="button" class="tfl-chip" data-period="" aria-pressed="true" title="Clear period">${r.short}<span class="tfl-x" aria-hidden="true">×</span></button>`
        : '';
      const chip = (c) => {
        const p = chipPeriod(c.period);
        return `<button type="button" class="tfl-chip" data-period="${p}" aria-pressed="${p === r.period}">${c.label}</button>`;
      };
      document.getElementById('tfl-periods').innerHTML = extra + PERIOD_CHIPS.map(chip).join('');
      document.getElementById('tfl-d-periods').innerHTML =
        `<button type="button" class="tfl-chip" data-period="" aria-pressed="${!r.period}">All dates</button>` +
        PERIOD_CHIPS.map(chip).join('');
    }
    function onPeriodChip(e) {
      const btn = e.target.closest('[data-period]');
      if (!btn) return;
      const p = btn.dataset.period;
      // Tapping the chip that's on turns it off.
      setPeriod(p && p === currentPeriod().period ? '' : p);
    }
    document.getElementById('tfl-periods').addEventListener('click', onPeriodChip);
    document.getElementById('tfl-d-periods').addEventListener('click', onPeriodChip);
    document.querySelectorAll('#tfl-range .tfl-step').forEach((b) => {
      b.addEventListener('click', () => {
        const r = currentPeriod();
        const next = b.dataset.step === 'prev' ? r.prev : r.next;
        if (next) setPeriod(next);
      });
    });

    // Drawer selects: pay cycle (this one and 12 back, plus next), statement
    // month (the months the rows have), and From / To (a custom range;
    // they show the dates of whatever date period is on).
    function fillCycleSelect() {
      const r = currentPeriod();
      const cur = Periods.cycleOf(TransactionForm.todayISO());
      const keys = [];
      for (let i = 1; i >= -12; i -= 1) keys.push(Periods.addMonths(cur, i));
      if (r.period.startsWith('cycle') && !keys.includes(r.month)) keys.push(r.month);
      cycleSelEl.innerHTML = '<option value="">Any cycle</option>' + keys.map((k) => {
        const rr = resolvePeriod(k === cur ? 'cycle' : `cycle:${k}`);
        return `<option value="${rr.period}">${rr.label}${k === cur ? ' (this)' : ''}</option>`;
      }).join('');
      cycleSelEl.value = r.period.startsWith('cycle') ? r.period : '';
      cycleSelEl.classList.toggle('tfl-set', !!cycleSelEl.value);
    }
    let stmtRowsSeen = [];
    function fillStmtSelect(rows) {
      stmtRowsSeen = rows;
      rows = rows.filter(txtIsCardRow); // statement months are cards' only
      const r = currentPeriod();
      const keys = Array.from(new Set(rows.map((t) => t.month).filter(Boolean))).sort().reverse();
      if (r.type === 'stmt' && r.month !== Periods.NO_MONTH && !keys.includes(r.month)) keys.unshift(r.month);
      const hasNone = rows.some((t) => !t.month) || r.month === Periods.NO_MONTH;
      stmtSelEl.innerHTML = '<option value="">Any month</option>' +
        keys.map((k) => `<option value="stmt:${k}">${Periods.monthLabel(k)}</option>`).join('') +
        (hasNone ? `<option value="stmt:${Periods.NO_MONTH}">No month</option>` : '');
      stmtSelEl.value = r.type === 'stmt' ? r.period : '';
      stmtSelEl.classList.toggle('tfl-set', !!stmtSelEl.value);
    }
    function paintDateInputs() {
      const r = currentPeriod();
      fFromEl.value = r.type === 'date' ? r.from : '';
      fToEl.value = r.type === 'date' ? r.to : '';
      fFromEl.classList.toggle('tfl-set', r.period.startsWith('range'));
      fToEl.classList.toggle('tfl-set', r.period.startsWith('range'));
    }
    cycleSelEl.addEventListener('change', () => setPeriod(cycleSelEl.value));
    stmtSelEl.addEventListener('change', () => setPeriod(stmtSelEl.value));
    [fFromEl, fToEl].forEach((el) => el.addEventListener('change', () => {
      let a = fFromEl.value;
      let b = fToEl.value;
      if (a && b && a > b) [a, b] = [b, a];
      setPeriod(a || b ? `range:${a}:${b}` : '');
    }));
    [fSofEl, fTypeEl, fClearedEl].forEach((el) => el.addEventListener('change', () => {
      if (el === fSofEl) wantedAccount = '';
      setUrlParam(el === fSofEl ? 'account' : el === fTypeEl ? 'type' : 'cleared', el.value);
      renderList();
    }));
    uncatChipEl.addEventListener('click', () => {
      categoryFilter = categoryFilter === '__uncat' ? '' : '__uncat';
      if (Array.from(catFilterEl.options).some((x) => x.value === categoryFilter)) catFilterEl.value = categoryFilter;
      syncCategoryFilterLook();
      setUrlParam('category', categoryFilter);
      renderList();
    });

    function clearAllFilters() {
      periodFilter = '';
      kindFilter = [];
      setKindFilterPressed([]);
      categoryFilter = '';
      catFilterEl.value = '';
      syncCategoryFilterLook();
      wantedAccount = '';
      fSofEl.value = '';
      fTypeEl.value = '';
      fClearedEl.value = '';
      lstSearchEl.value = '';
      ['period', 'kind', 'category', 'account', 'type', 'cleared'].forEach((k) => setUrlParam(k, ''));
      renderList();
    }
    document.getElementById('tfl-clear').addEventListener('click', clearAllFilters);
    document.getElementById('tfl-clear-all').addEventListener('click', clearAllFilters);

    // Filters the drawer holds that the main row doesn't show: they get a
    // count on the Filters button and a removable chip in the strip.
    function activeExtras() {
      const out = [];
      if (kindFilter.length) out.push({ key: 'kind', label: kindFilter.join(', ') });
      if (categoryFilter) {
        const opt = Array.from(catFilterEl.options).find((x) => x.value === categoryFilter);
        const label = categoryFilter === '__uncat' ? 'Uncategorised' : (opt ? opt.textContent.trim() : categoryFilter.replace(/^g:/, ''));
        out.push({ key: 'category', label });
      }
      if (accountValue()) out.push({ key: 'account', label: accountValue() });
      if (fTypeEl.value) out.push({ key: 'type', label: fTypeEl.value });
      if (fClearedEl.value) out.push({ key: 'cleared', label: fClearedEl.value });
      return out;
    }
    document.getElementById('tfl-active').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-clear]');
      if (!btn) return;
      const k = btn.dataset.clear;
      if (k === 'kind') { kindFilter = []; setKindFilterPressed([]); }
      if (k === 'category') { categoryFilter = ''; catFilterEl.value = ''; syncCategoryFilterLook(); }
      if (k === 'account') { wantedAccount = ''; fSofEl.value = ''; }
      if (k === 'type') fTypeEl.value = '';
      if (k === 'cleared') fClearedEl.value = '';
      setUrlParam(k, '');
      renderList();
    });

    // Weekly budget for a budget-week period: spent / allowance / left from
    // ?action=allowance, the same numbers as Home (envelopes, rollover and
    // spread parts already worked out). Budget-wide, whatever else is
    // filtered. One request per week shown, dropped on every reload.
    const allowanceCache = new Map();
    function loadAllowance(offset) {
      if (!allowanceCache.has(offset)) {
        const req = fetch(`/api/cashflow-summary?action=allowance&offset=${offset}`)
          .then((r) => r.json())
          .then((data) => {
            if (data.error) throw new Error(data.error);
            if (data.weekStartDay) {
              const idx = Periods.weekStartIndexOf(data.weekStartDay);
              try { localStorage.setItem('mnab-week-start-day', data.weekStartDay); } catch (e) { /* private mode */ }
              if (idx !== weekStartIndex) {
                weekStartIndex = idx;
                periodFilter = resolvePeriod(periodFilter).period;
                renderList();
              }
            }
            return data;
          });
        req.catch(() => allowanceCache.delete(offset));
        allowanceCache.set(offset, req);
      }
      return allowanceCache.get(offset);
    }
    function budgetHTML(w) {
      if (!w || typeof w.allowance !== 'number') return '';
      if (w.future || typeof w.spent !== 'number') {
        return `<div class="tfl-budget-row"><span>Weekly budget</span><span class="tfl-budget-left">${Money.full(w.allowance)}</span></div>`;
      }
      const left = typeof w.left === 'number' ? w.left : w.allowance - w.spent;
      const over = left < 0;
      const pct = w.allowance > 0 ? Math.min(100, Math.max(0, (w.spent / w.allowance) * 100)) : (w.spent > 0 ? 100 : 0);
      return `<div class="tfl-budget-row"><span>Weekly budget</span>` +
        `<span><b>${Money.short(w.spent)}</b> of ${Money.short(w.allowance)}</span>` +
        `<span class="tfl-budget-left${over ? ' tfl-over' : ''}">${Money.short(Math.abs(left))} ${over ? 'over' : 'left'}</span></div>` +
        `<div class="tfl-bar-track"><div class="tfl-bar-fill${over ? ' tfl-over' : ''}" style="width:${pct.toFixed(1)}%"></div></div>`;
    }
    function paintBudget(r) {
      const el = document.getElementById('tfl-budget');
      const isWeek = o.budget && (r.period === 'week' || r.period.startsWith('week:'));
      if (!isWeek) { el.hidden = true; el.innerHTML = ''; return; }
      const offset = r.offset;
      el.dataset.offset = String(offset);
      loadAllowance(offset).then((data) => {
        if (el.dataset.offset !== String(offset)) return; // moved on meanwhile
        const w = (data.weeks || []).find((x) => x.chosen) || (data.weeks || []).find((x) => x.start === r.from);
        const html = budgetHTML(w);
        el.innerHTML = html;
        el.hidden = !html;
      }).catch(() => { if (el.dataset.offset === String(offset)) el.hidden = true; });
    }

    // The strip under the chips: the period's dates (with ‹ › for weeks,
    // cycles and statement months), the count and money out / in, the
    // weekly budget, and chips for the drawer's other filters.
    function paintStrip(visible, searchTerm) {
      const r = currentPeriod();
      const extras = activeExtras();
      const strip = document.getElementById('tfl-strip');
      const on = !!(r.period || extras.length || searchTerm || showPendingOnly);
      strip.hidden = !on;
      // One tap clears period, the drawer's filters and search (Upcoming
      // and Review Pending are modes, not filters, and stay as they are).
      document.getElementById('tfl-clear-all').hidden = !(r.period || extras.length || searchTerm);
      const badge = document.getElementById('tfl-badge');
      badge.hidden = !extras.length;
      badge.textContent = String(extras.length);
      document.getElementById('tfl-open').classList.toggle('tfl-on', !!extras.length);

      let out = 0;
      let inc = 0;
      visible.forEach((t) => {
        if (t.transfer) return;
        const a = Math.abs(Number(t.amount) || 0);
        if (t.type === 'Income') inc += a; else out += a;
      });
      const bits = [`${visible.length}`];
      if (out) bits.push(`${Money.short(out)} out`);
      if (inc) bits.push(`${Money.short(inc)} in`);
      document.getElementById('tfl-summary').textContent = bits.join(' · ');
      const countText = `${visible.length} ${visible.length === 1 ? 'transaction' : 'transactions'}`;
      document.getElementById('tfl-foot-count').textContent = countText;
      document.getElementById('tfl-show').textContent = `Show ${visible.length}`;

      const rangeEl = document.getElementById('tfl-range');
      rangeEl.hidden = !r.period;
      // Narrow phones: "9 – 15 Dec" instead of "Wed 9 – Tue 15 Dec", so the
      // dates, count and Clear all share one line.
      const narrow = window.matchMedia('(max-width: 420px)').matches;
      document.getElementById('tfl-range-label').textContent = narrow ? r.label.replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /g, '') : r.label;
      document.getElementById('tfl-range-label').title = r.label;
      rangeEl.querySelectorAll('.tfl-step').forEach((b) => { b.hidden = !(b.dataset.step === 'prev' ? r.prev : r.next); });
      if (on) paintBudget(r); else document.getElementById('tfl-budget').hidden = true;

      const activeEl = document.getElementById('tfl-active');
      activeEl.hidden = !extras.length;
      activeEl.innerHTML = extras.map((x) =>
        `<button type="button" class="tfl-chip" aria-pressed="true" data-clear="${x.key}" aria-label="Remove ${x.label}">${x.label}<span class="tfl-x" aria-hidden="true">×</span></button>`
      ).join('');
    }

    const filterDrawer = FilterDrawer.mount(document.getElementById('tfl-drawer'), {
      id: 'filters',
      onToggle(open) {
        document.getElementById('tfl-open').setAttribute('aria-expanded', open ? 'true' : 'false');
      },
    });
    document.getElementById('tfl-open').addEventListener('click', () => filterDrawer.toggle());

    // Card-list pills. Variable is the default Kind, so it gets no pill:
    // just the category (Uncategorised included). Fixed keeps its Kind pill
    // but drops "Uncategorised" (the norm for bills); a categorised Fixed row
    // still shows its category. Income and Transfer keep their pills and
    // sub-pills (e.g. N-wk spread) as before. A spread Variable expense
    // shows its N-wk spread pill on its own.
    function txnPillsHTML(t) {
      const kindHtml = t.kind === 'Variable' ? KindUI.spreadPill(t) : KindUI.badge(t);
      const catHtml = t.kind === 'Fixed' && t.category === 'Uncategorised' ? '' : CategoryUI.chip(t);
      return [kindHtml, catHtml].filter(Boolean).join(' ');
    }

    // Picks a category for these rows and saves it in one request (the
    // table cell, and the bulk bar's Set category). Returns after reloading.
    async function setCategoryForRows(rows) {
      const live = rows.filter((t) => !t.transfer);
      if (!live.length) { TransactionForm.toast('Transfers have no category.', 2500); return; }
      const current = live.length === 1 && live[0].categoryRule === 'manual' ? live[0].category : null;
      let choice;
      try {
        choice = await CategoryUI.pick({
          title: live.length === 1 ? `Category · ${Money.payee(live[0].payee)}` : `Category for ${live.length} transactions`,
          current: current || (live.length === 1 ? live[0].category : null),
          type: CategoryUI.typeFor(live),
          allowAuto: true,
          autoLabel: 'Automatic (drop what you set)',
        });
      } catch (err) {
        alert('Couldn’t load categories: ' + err.message);
        return;
      }
      if (!choice) return;
      try {
        const result = await CategoryUI.applyBulk(live.map((t) => t.rowNumber), choice);
        await loadTransactions();
        const note = CategoryUI.bulkSummary(result);
        if (note) TransactionForm.toast(note, 3500);
      } catch (err) {
        alert(err.message);
      }
    }

    const upcomingToggleEl = document.getElementById('upcoming-toggle');

    document.getElementById('kind-filter-slot').outerHTML = KindUI.filterChipsHTML('kind-filter');
    const setKindFilterPressed = KindUI.wireFilter(document.getElementById('kind-filter'), (value) => {
      kindFilter = value;
      // Keep the URL in step so a reload / shared link keeps the filter.
      setUrlParam('kind', value.join(','));
      renderList();
    });
    setKindFilterPressed(kindFilter);
    const upcomingLabelEl = document.getElementById('upcoming-label');
    const pendingToggleEl = document.getElementById('pending-toggle');
    const pendingLabelEl = document.getElementById('pending-label');

    // -- wide-viewport data table (issue #65) -- filter/sort state and the
    // last "upcoming"-filtered list handed to it by renderList(), so a
    // filter/sort change alone can re-render without redoing that step.
    // The account / type / status / date controls live in the Filters
    // drawer now and narrow renderList()'s `visible` list for both views;
    // txtFilterEls.sof is still read for its account names (datalist).
    const txtFilterEls = {
      sof: document.getElementById('txt-f-sof'),
      type: document.getElementById('txt-f-type'),
      cleared: document.getElementById('txt-f-cleared'),
      from: document.getElementById('txt-f-from'),
      to: document.getElementById('txt-f-to'),
    };
    const txtTableBodyEl = document.getElementById('txt-table-body');
    let txtSort = { key: 'date', dir: 'desc' };
    let txtLastVisible = [];
    // Row numbers currently shown in the table AFTER its own filters (issue
    // #78) -- the scope for the table's own "select all" header checkbox,
    // which is deliberately narrower than txtLastVisible (that's only the
    // Upcoming/Pending-filtered set the mobile list and table both start
    // from; the table then applies its own search/account/type/date filters
    // on top -- see txtMatchesFilters()).
    let txtVisibleRowNumbers = [];

    // -- column show/hide + draggable column widths (issue #79) --
    // COLUMNS is the single source of truth for every data column the
    // picker/resizer touch -- deliberately excludes the trailing "open full
    // sheet" action column (data-col="open"), which is neither a data
    // column nor mentioned in the issue's own list. `resizable: false`
    // (Cleared) keeps that column at its fixed icon-sized width -- dragging
    // a 34px status column to arbitrary widths has no real use, and the
    // issue's own "override the built-in default widths" framing was about
    // Date/Account/Amount/Payee/Notes. Notes is hideable but not resizable:
    // it's the one column with no default width (colgroup has no `width`
    // for it) so it can soak up whatever space the fixed-width columns
    // leave -- giving it a persisted pixel width would turn it into just
    // another fixed column and defeat that "takes the rest" role table-wide.
    const COLUMNS = [
      { key: 'pending', label: 'Pending', defaultWidth: 28, minWidth: 28, resizable: false },
      { key: 'date', label: 'Date', defaultWidth: 88, minWidth: 70, resizable: true },
      { key: 'payee', label: 'Payee', defaultWidth: 220, minWidth: 100, resizable: true },
      { key: 'sof', label: 'Account', defaultWidth: 110, minWidth: 80, resizable: true },
      { key: 'amount', label: 'Amount', defaultWidth: 110, minWidth: 70, resizable: true },
      { key: 'kind', label: 'Kind', defaultWidth: 76, minWidth: 60, resizable: true },
      { key: 'category', label: 'Category', defaultWidth: 110, minWidth: 70, resizable: true },
      { key: 'cleared', label: 'Cleared', defaultWidth: 28, minWidth: 28, resizable: false },
      { key: 'notes', label: 'Notes', defaultWidth: null, minWidth: 80, resizable: false },
    ].filter((c) => o.showAccount || c.key !== 'sof');
    // Defaults before the compact-table change. Toggling a column's
    // visibility persists the whole layout, widths included, so a saved
    // width equal to one of these was never dragged by hand -- it's the old
    // default and should follow the new one instead of pinning the table at
    // its old, scroll-causing size.
    const TXT_LEGACY_DEFAULT_WIDTHS = { date: 90, payee: 300, sof: 140, kind: 92, category: 140 };
    const TXT_COLUMN_LAYOUT_KEY = o.layoutKey;

    function txtDefaultColumnLayout() {
      const visible = {};
      const widths = {};
      COLUMNS.forEach((c) => { visible[c.key] = true; widths[c.key] = c.defaultWidth; });
      return { visible, widths };
    }

    // Reads the persisted layout and merges it over the defaults rather
    // than trusting it wholesale -- a column added since the layout was
    // saved (or a widths/visible object malformed by hand-editing
    // localStorage) should degrade back to its default, not disappear or
    // throw, per the issue's own "should degrade gracefully" note.
    function txtLoadColumnLayout() {
      const layout = txtDefaultColumnLayout();
      try {
        const raw = localStorage.getItem(TXT_COLUMN_LAYOUT_KEY);
        if (!raw) return layout;
        const saved = JSON.parse(raw);
        COLUMNS.forEach((c) => {
          if (saved.visible && typeof saved.visible[c.key] === 'boolean') {
            layout.visible[c.key] = saved.visible[c.key];
          }
          if (c.resizable && saved.widths && Number.isFinite(saved.widths[c.key])
              && saved.widths[c.key] !== TXT_LEGACY_DEFAULT_WIDTHS[c.key]) {
            layout.widths[c.key] = Math.max(c.minWidth, saved.widths[c.key]);
          }
        });
      } catch (err) {
        // Corrupt/unavailable localStorage (private browsing, hand-edited
        // JSON, etc.) -- fall back to defaults rather than breaking the page.
      }
      // Never allow every column to end up hidden -- there'd be nothing
      // left to click to bring one back.
      if (!COLUMNS.some((c) => layout.visible[c.key])) {
        COLUMNS.forEach((c) => { layout.visible[c.key] = true; });
      }
      return layout;
    }

    let txtColumnLayout = txtLoadColumnLayout();

    function txtSaveColumnLayout() {
      try {
        localStorage.setItem(TXT_COLUMN_LAYOUT_KEY, JSON.stringify(txtColumnLayout));
      } catch (err) {
        // Storage full/unavailable -- the layout just won't persist across
        // visits this time; the in-memory state for this page load is
        // unaffected.
      }
    }

    // Applies txtColumnLayout to the <colgroup> -- visibility and width both
    // live at the <col> level, so this is the only place either one needs
    // to be written to the DOM. `visibility: collapse` removes the whole
    // column (header cell included) from the rendered table -- see the CSS
    // comment above for why `display: none` doesn't work here.
    function txtApplyColumnLayout() {
      COLUMNS.forEach((c) => {
        const col = document.querySelector(`#txt-colgroup col[data-col="${c.key}"]`);
        if (!col) return;
        col.style.visibility = txtColumnLayout.visible[c.key] ? '' : 'collapse';
        if (c.resizable) {
          const w = txtColumnLayout.widths[c.key] || c.defaultWidth;
          col.style.width = w + 'px';
        }
      });
      txtHideCollapsedCells();
    }

    // A collapsed <col> only takes the column's width to 0: its cells'
    // contents still paint, spilling over the next column (a hidden Pending
    // column drew its round ✓ on top of Date). Hide those cells too, by
    // position, so it holds for every row however it was drawn.
    function txtHideCollapsedCells() {
      let style = document.getElementById('txt-col-hide-style');
      if (!style) {
        style = document.createElement('style');
        style.id = 'txt-col-hide-style';
        document.head.appendChild(style);
      }
      const cols = [...document.querySelectorAll('#txt-colgroup col')];
      style.textContent = cols
        .map((col, i) => (txtColumnLayout.visible[col.dataset.col] === false
          ? `#txt-table tr > :nth-child(${i + 1}) { visibility: hidden; }`
          : ''))
        .join('\n');
    }

    // Keeps every column on screen: if the visible fixed-width columns plus
    // Notes' minimum would overflow the table container, shrink the
    // resizable columns (never below their minWidth) in proportion to how
    // much room each has above that minimum. Display-only -- the persisted
    // layout keeps the user's own widths, so a wider window gets them back.
    // Runs on load, window resize and column show/hide, but not after a
    // drag, so a deliberate drag wider is still honoured until next load.
    function txtFitColumnsToWidth() {
      const wrap = document.querySelector('.txt-table-wrap');
      if (!wrap || !wrap.clientWidth) return;
      const cols = [...document.querySelectorAll('#txt-colgroup col')];
      const byKey = Object.fromEntries(COLUMNS.map((c) => [c.key, c]));
      let fixed = 0;
      const shrinkable = [];
      cols.forEach((col) => {
        const key = col.dataset.col;
        const meta = byKey[key];
        if (meta && !txtColumnLayout.visible[key]) return;
        if (key === 'notes') { fixed += meta.minWidth; return; }
        const w = meta && meta.resizable
          ? (txtColumnLayout.widths[key] || meta.defaultWidth)
          : parseInt(col.style.width, 10) || 0;
        if (meta && meta.resizable) {
          col.style.width = w + 'px';
          shrinkable.push({ col, w, min: meta.minWidth });
        }
        fixed += w;
      });
      const over = fixed - wrap.clientWidth;
      if (over <= 0) return;
      const room = shrinkable.reduce((sum, s) => sum + Math.max(0, s.w - s.min), 0);
      if (room <= 0) return;
      const ratio = Math.min(1, over / room);
      shrinkable.forEach((s) => {
        const next = Math.floor(s.w - Math.max(0, s.w - s.min) * ratio);
        s.col.style.width = Math.max(s.min, next) + 'px';
      });
    }
    window.addEventListener('resize', () => txtFitColumnsToWidth());

    function txtVisibleColumnCount() {
      // +2 for the always-visible row-select (issue #78) and trailing
      // "open full sheet" columns -- not part of COLUMNS/the issue #79
      // show/hide picker, so never counted in the filter() below but
      // always render. (Pending is in COLUMNS, so it can be hidden.)
      return COLUMNS.filter((c) => txtColumnLayout.visible[c.key]).length + 2;
    }

    // Sort-by dropdown mirrors exactly the columns whose header already
    // supports click-to-sort (th[data-sort] in the markup above) -- Notes
    // isn't one of those today, so it isn't offered here either, keeping
    // this control an alternate path to the same sort behavior rather than
    // a new one.
    const TXT_SORT_COLUMNS = [
      { key: 'date', label: 'Date' },
      { key: 'payee', label: 'Payee' },
      { key: 'sof', label: 'Account' },
      { key: 'amount', label: 'Amount' },
      { key: 'kind', label: 'Kind' },
      { key: 'category', label: 'Category' },
      { key: 'cleared', label: 'Cleared' },
    ].filter((c) => o.showAccount || c.key !== 'sof');

    function txtRefreshColumnCheckboxes() {
      const container = document.getElementById('txt-columns-checkboxes');
      container.innerHTML = COLUMNS.map((c) => `
        <label>
          <input type="checkbox" data-col-toggle="${c.key}" ${txtColumnLayout.visible[c.key] ? 'checked' : ''} />
          ${c.label}
        </label>
      `).join('');
      container.querySelectorAll('input[data-col-toggle]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const key = cb.dataset.colToggle;
          const nextVisible = { ...txtColumnLayout.visible, [key]: cb.checked };
          // Never let the picker hide every column -- revert this one
          // checkbox rather than leaving the table with nothing to show.
          if (!COLUMNS.some((c) => nextVisible[c.key])) {
            cb.checked = true;
            return;
          }
          txtColumnLayout.visible[key] = cb.checked;
          txtApplyColumnLayout();
          txtFitColumnsToWidth();
          txtSaveColumnLayout();
          renderTable(txtLastVisible);
        });
      });
    }

    // Column drag-resize -- one resizer handle per resizable th, created
    // once since the <thead> itself is static (only the <tbody> is
    // rebuilt by renderTable). Dragging updates the <col>'s width live and
    // persists once on mouseup, not on every mousemove.
    function txtInitColumnResizers() {
      let dragCol = null;
      let dragMinWidth = 0;
      let dragKey = null;
      let startX = 0;
      let startWidth = 0;

      function onMouseMove(e) {
        if (!dragCol) return;
        const next = Math.max(dragMinWidth, startWidth + (e.clientX - startX));
        dragCol.style.width = next + 'px';
      }
      function onMouseUp() {
        if (!dragCol) return;
        txtColumnLayout.widths[dragKey] = parseInt(dragCol.style.width, 10);
        txtSaveColumnLayout();
        document.body.classList.remove('txt-resizing');
        dragCol = null;
        dragKey = null;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
      }

      COLUMNS.filter((c) => c.resizable).forEach((c) => {
        const th = document.querySelector(`#txt-table th[data-col="${c.key}"]`);
        if (!th) return;
        const handle = document.createElement('div');
        handle.className = 'txt-col-resizer';
        // A drag starts on mousedown (stopPropagation there keeps it from
        // also reaching the header's own click-to-sort listener), but the
        // browser still fires a 'click' on mouseup if the pointer didn't
        // move -- stop that one too, so a plain click that lands on the
        // 8px handle strip doesn't also toggle sort.
        handle.addEventListener('click', (e) => e.stopPropagation());
        handle.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation(); // don't also trigger the header's sort-click handler
          dragCol = document.querySelector(`#txt-colgroup col[data-col="${c.key}"]`);
          dragKey = c.key;
          dragMinWidth = c.minWidth;
          startX = e.clientX;
          startWidth = dragCol.getBoundingClientRect().width;
          document.body.classList.add('txt-resizing');
          document.addEventListener('mousemove', onMouseMove);
          document.addEventListener('mouseup', onMouseUp);
        });
        th.appendChild(handle);
      });
    }

    function txtInitColumnControls() {
      txtApplyColumnLayout();
      txtFitColumnsToWidth();
      txtRefreshColumnCheckboxes();
      txtInitColumnResizers();

      const panel = document.getElementById('txt-columns-panel');
      const btn = document.getElementById('txt-columns-btn');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        panel.classList.toggle('open');
      });
      document.addEventListener('mousedown', (e) => {
        if (panel.classList.contains('open') && !panel.contains(e.target) && e.target !== btn) {
          panel.classList.remove('open');
        }
      });

      document.getElementById('txt-columns-reset').addEventListener('click', () => {
        txtColumnLayout = txtDefaultColumnLayout();
        txtApplyColumnLayout();
        txtFitColumnsToWidth();
        txtSaveColumnLayout();
        txtRefreshColumnCheckboxes();
        renderTable(txtLastVisible);
      });

      const sortBySelect = document.getElementById('txt-f-sortby');
      sortBySelect.innerHTML = TXT_SORT_COLUMNS.map((c) => `<option value="${c.key}">${c.label}</option>`).join('');
      sortBySelect.value = txtSort.key;
      sortBySelect.addEventListener('change', () => {
        const key = sortBySelect.value;
        if (txtSort.key === key) return;
        // Same default-direction rule the header click uses below.
        txtSort = { key, dir: (key === 'date' || key === 'amount') ? 'desc' : 'asc' };
        renderTable(txtLastVisible);
      });

      const sortDirBtn = document.getElementById('txt-f-sortdir');
      sortDirBtn.textContent = txtSort.dir === 'asc' ? '▲' : '▼';
      sortDirBtn.addEventListener('click', () => {
        txtSort.dir = txtSort.dir === 'asc' ? 'desc' : 'asc';
        renderTable(txtLastVisible);
      });
    }

    // -- keyboard-driven row editing --
    // Down/Up arrow highlights a row and cycles through the visible rows;
    // Enter opens every editable cell of the highlighted row at once
    // (leftmost column first), Tab/Shift-Tab moves between them (wrapping
    // around), and only Enter (save, whole row in one request) or Escape
    // (discard) ever touches the network -- nothing is sent while merely
    // moving between columns. This is a separate editing surface from the
    // single-cell click-to-edit above: that one auto-saves a single field
    // on blur, this one is all-or-nothing for the whole row and is driven
    // entirely from the keyboard. TXT_KBD_FIELDS is left-to-right column
    // order, matching the <colgroup> above.
    //
    // Backspace on a highlighted row is a separate, simpler action (not a
    // row-edit session): it always confirms first (plain confirm(), same
    // convention this page's full sheet and swipe-to-delete already use --
    // see handleDelete() in transaction-form.js and swipe-actions.js), then
    // deletes via the existing deleteTransactionViaSwipe() below, same as
    // the mobile list's swipe-left gesture.
    const TXT_KBD_FIELDS = ['date', 'payee', 'sof', 'amount', 'cleared', 'notes'].filter((f) => o.showAccount || f !== 'sof');
    let txtKbdHighlightIndex = -1;
    let txtKbdEditRowNumber = null; // rowNumber currently open for row-edit, or null
    let txtKbdEditDraft = null; // uncommitted field values for that row -- never sent until Enter
    let txtKbdEditInputs = null; // { field: <input/select> } for the currently open row
    let txtKbdSaving = false;
    let txtKbdDeleting = false; // guards a second Backspace while a delete is in flight

    // Populated alongside the filter/datalist options below -- kept around so
    // the keyboard row-editor's billing-month re-guess (txtAccountIsCash())
    // knows whether a given SOF is a cash account or a credit card, since
    // that editing surface lets `sof` itself be changed via the datalist.
    let txtAccountsCache = [];

    function txtAccountIsCash(sofName) {
      const acct = txtAccountsCache.find((a) => a.name === sofName);
      return TransactionForm.isCashAccountType(acct ? acct.type : undefined);
    }
    // Only credit-card rows keep a Month; any other row saves it blank.
    function txtIsCardRow(t) {
      return txtAccountsCache.length > 0 && !txtAccountIsCash(t.sof);
    }
    function txtMonthFor(sofName, month) {
      return txtAccountIsCash(sofName) ? '' : month;
    }

    async function loadAccountFilterOptions() {
      try {
        const res = await fetch('/api/accounts-list');
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        txtAccountsCache = data.accounts || [];
        const opts = (data.accounts || [])
          .map((a) => `<option value="${a.name}">${a.name}</option>`)
          .join('');
        txtFilterEls.sof.insertAdjacentHTML('beforeend', opts);
        document.getElementById('txt-account-list').insertAdjacentHTML('beforeend', opts);
        // An ?account= link: select it now that the option exists.
        if (wantedAccount && Array.from(txtFilterEls.sof.options).some((o) => o.value === wantedAccount)) {
          txtFilterEls.sof.value = wantedAccount;
          wantedAccount = '';
          if (transactions.length) renderList();
        } else if (transactions.length && currentPeriod().type === 'stmt') {
          renderList(); // a statement month needs to know which rows are cards'
        } else {
          fillStmtSelect(stmtRowsSeen);
        }
      } catch (err) {
        // Filter dropdown is a nice-to-have -- a failed fetch just leaves it
        // at "All accounts", same fallback spirit as the form's own payee list.
      }
    }

    function txtSortRows(list) {
      const { key, dir } = txtSort;
      const mul = dir === 'asc' ? 1 : -1;
      return [...list].sort((a, b) => {
        let av = a[key];
        let bv = b[key];
        if (key === 'amount') {
          av = Number(av) || 0;
          bv = Number(bv) || 0;
        } else {
          av = (av || '').toString().toLowerCase();
          bv = (bv || '').toString().toLowerCase();
        }
        if (av < bv) return -1 * mul;
        if (av > bv) return 1 * mul;
        // Stable tie-break so equal-key rows don't jump around between renders.
        return (b.rowNumber || 0) - (a.rowNumber || 0);
      });
    }

    function txtUpdateSortIndicators() {
      document.querySelectorAll('#txt-table th[data-sort]').forEach((th) => {
        const arrow = th.querySelector('.txt-sort-arrow');
        const isActive = th.dataset.sort === txtSort.key;
        th.classList.toggle('txt-sorted', isActive);
        arrow.textContent = isActive ? (txtSort.dir === 'asc' ? '▲' : '▼') : '';
      });
      // Keep the decoupled sort-by control (issue #79) in sync whichever
      // side changed it -- a header click updates txtSort, this reflects
      // it back into the select/direction button.
      const sortBySelect = document.getElementById('txt-f-sortby');
      const sortDirBtn = document.getElementById('txt-f-sortdir');
      if (sortBySelect && sortBySelect.value !== txtSort.key) sortBySelect.value = txtSort.key;
      if (sortDirBtn) sortDirBtn.textContent = txtSort.dir === 'asc' ? '▲' : '▼';
    }

    // Only the view on screen is built (cards below 1024px, the table from
    // 1024px: the same breakpoint the CSS switches at), and its rows are
    // drawn a batch at a time as you scroll (shared/row-batches.js). With
    // 1,374 rows, building both views in full took ~2.4s per filter tap on
    // a phone. Data-level work (filters, counts, select-all row lists) still
    // covers every row.
    const TXN_WIDE = window.matchMedia('(min-width: 1024px)');
    let txtTodayStr = '';
    let txtTxnByRow = new Map();
    const txtBatches = RowBatches.create({
      container: txtTableBodyEl,
      html: (t) => txtRowHTML(t),
      wire: (els) => txtWireRows(els),
      key: (t) => t.rowNumber,
    });

    // patch ({ rowNumber }, from patchSavedRow()): one row's data changed in
    // place. If the table would list the very same rows in the very same
    // order, only that row's <tr> is swapped instead of redrawing the table.
    function renderTable(sourceList, patch) {
      txtLastVisible = sourceList;
      // Rows are rebuilt from scratch below, so any previous highlight/edit
      // DOM state is gone -- callers that want to keep the highlight (the
      // keyboard row-edit save/cancel paths) restore it by rowNumber right
      // after calling this, via txtRestoreHighlightByRowNumber().
      txtKbdHighlightIndex = -1;
      const todayStr = TransactionForm.todayISO();
      const rows = txtSortRows(sourceList);
      txtUpdateSortIndicators();
      txtVisibleRowNumbers = rows.map((t) => t.rowNumber);
      txtUpdateSelectAllCheckbox();

      if (!TXN_WIDE.matches) {
        txtBatches.reset();
        txtTableBodyEl.innerHTML = '';
        return;
      }

      if (!rows.length) {
        txtBatches.reset();
        txtTableBodyEl.innerHTML = `<tr class="txt-empty-row"><td colspan="${txtVisibleColumnCount()}">No transactions match.</td></tr>`;
        return;
      }

      // Income vs. expense is already conveyed by the amount's color (see
      // .txt-amount.income) -- no separate Type column, though Type is still
      // filterable via the filter bar above the table.
      txtTodayStr = todayStr;
      if (patch && sameRows(txtBatches.items(), rows)) {
        const old = txtTableBodyEl.querySelector(`tr[data-row="${patch.rowNumber}"]`);
        const txn = txtTxnByRow.get(patch.rowNumber);
        if (!old) return; // not drawn yet: it reads the new data when it is
        if (txn) {
          const holder = document.createElement('tbody');
          holder.innerHTML = txtRowHTML(txn).trim();
          const fresh = holder.firstElementChild;
          old.replaceWith(fresh);
          txtWireRows([fresh]);
          return;
        }
      }
      txtTxnByRow = new Map(transactions.map((t) => [t.rowNumber, t]));
      txtBatches.render(rows);
    }

    // Same row objects, same order? (A patched row keeps its object, so this
    // says nothing moved, appeared or went.)
    function sameRows(a, b) {
      return a.length === b.length && a.every((t, i) => t === b[i]);
    }

    // One table row's markup; txtBatches draws them a batch at a time.
    function txtRowHTML(t) {
        const todayStr = txtTodayStr;
        const isIncome = t.type === 'Income';
        const isUpcoming = t.date > todayStr;
        const amountText = (isIncome ? '+' : '') + formatIDR(t.amount);
        const statusHtml = ClearedToggle.markHTML(t);
        const payee = Money.payee(t.payee || '');
        const notes = Money.note(t.notes || '');
        // Pending (issue #49): a Confirm button here is the "lightweight
        // one-field update" path the issue asks for -- see
        // confirmPendingTransaction() below, which hits transactions-update
        // with { action: 'confirmPending' } instead of resending the row.
        const pendingHtml = t.pending ? '<button type="button" class="txt-confirm-btn" title="Confirm this pending transaction" aria-label="Confirm">✓</button>' : '';
        // A locked row (one leg of a linked pair, opts.locked) has no inline
        // edit: the pencil opens the page's own menu for it (opts.openLocked).
        const locked = isLocked(t);
        const editable = locked ? '' : 'txt-editable';
        const rowClasses = [
          isUpcoming ? 'txt-upcoming-row' : '',
          t.pending ? 'txt-pending-row' : '',
          locked ? 'txt-locked-row' : '',
          o.rowClass ? o.rowClass(t, 'table') : '',
        ].filter(Boolean).join(' ');
        const checkedAttr = BulkSelect.isSelected(t.rowNumber) ? 'checked' : '';
        const checkHtml = `<input type="checkbox" class="blk-check txt-row-check" data-row="${t.rowNumber}" ${checkedAttr} />`;
        const openTitle = locked ? (o.lockedTitle ? o.lockedTitle(t) : 'Options') : 'Open full editor';
        return `
          <tr data-row="${t.rowNumber}" class="${rowClasses}">
            <td class="txt-select-col">${checkHtml}</td>
            <td class="txt-pending-col">${pendingHtml}</td>
            <td class="${editable}" data-field="date">${t.date || ''}</td>
            <td class="txt-truncate ${editable}" data-field="payee" title="${payee.replace(/"/g, '&quot;')}">${payee}</td>
            ${o.showAccount ? `<td class="${editable}" data-field="sof">${t.sof || ''}</td>` : ''}
            <td class="txt-amount ${editable} ${isIncome ? 'income' : ''}" data-field="amount">${amountText}</td>
            <td class="knd-cell${!locked && KindUI.quickOptions(t) ? ' knd-quick' : ''}" data-field="kind">${KindUI.cellBadge(t)}</td>
            <td class="ctg-cell" data-field="category" title="Tap to change the category">${CategoryUI.chip(t, { max: 1 }) || (t.transfer ? '' : '<span class="ctg-cell-empty">—</span>')}</td>
            <td class="txt-status-col clr-cell" data-field="cleared">${statusHtml}</td>
            <td class="txt-truncate ${editable}" data-field="notes" title="${notes.replace(/"/g, '&quot;')}">${notes}</td>
            <td class="txt-open-col"><button type="button" class="txt-open-btn" title="${openTitle}">&#9998;</button></td>
          </tr>
        `;
    }

    // Listeners for table rows just drawn (`els`: their <tr>s).
    function txtWireRows(els) {
      // -- inline cell editing (issue #77) --
      // A click on any of the txt-editable cells swaps it for a matching
      // input/select in place; the status cell instead toggles Cleared
      // directly, same as the mobile list's swipe-to-clear gesture. The
      // trailing pencil button opens the full Add/Edit sheet, for anything
      // an inline cell can't cover (Income/Expense, location, etc.) -- kept
      // as its own affordance rather than a double-click, since a
      // double-click on an already-editable cell just re-targets the input
      // its own first click opened.
      const txnByRow = txtTxnByRow;
      RowBatches.within(els, 'tr[data-row]').forEach((row) => {
        const rowNumber = parseInt(row.dataset.row, 10);
        const txn = txnByRow.get(rowNumber);
        if (!txn) return;

        row.querySelectorAll('td.txt-editable').forEach((td) => {
          td.addEventListener('click', () => startCellEdit(td, txn, td.dataset.field));
        });

        // Row select (issue #78) -- stopPropagation isn't needed here (this
        // table's rows have no click-to-edit handler of their own, unlike
        // the mobile card list's .txn-row), but the checkbox click shouldn't
        // fall through to anything else on the row either way.
        const checkboxEl = row.querySelector('.txt-row-check');
        checkboxEl.addEventListener('click', (e) => e.stopPropagation());
        checkboxEl.addEventListener('change', () => {
          toggleRowSelection(rowNumber); // syncs the mobile card list's checkbox too
        });

        // Instant: flips on mouse-down, saves in the background
        // (shared/cleared-toggle.js), no refetch or re-render.
        ClearedToggle.bindTap(row.querySelector('td.txt-status-col'), () => toggleCleared(txn));

        row.querySelector('.txt-open-btn').addEventListener('click', (e) => {
          e.stopPropagation();
          openRow(txn);
        });

        // Kind: tap for the quick menu (Variable / Fixed / Auto, and This
        // week / Hole / Spread N). A split row opens the form instead.
        const kindCell = row.querySelector('td.knd-cell');
        if (kindCell && !isLocked(txn)) {
          kindCell.addEventListener('click', (e) => {
            e.stopPropagation();
            if (txn.split && !txn.split.error) { TransactionForm.open(txn); return; }
            if (kindCell.classList.contains('knd-quick')) quickKind(kindCell, txn);
          });
        }

        // Category (C3): tap the cell to pick one for just this row. A
        // split row opens the form, where its lines are.
        row.querySelector('td.ctg-cell').addEventListener('click', (e) => {
          e.stopPropagation();
          if (txn.split) TransactionForm.open(txn);
          else setCategoryForRows([txn]);
        });

        const confirmBtn = row.querySelector('.txt-confirm-btn');
        if (confirmBtn) {
          confirmBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            // Issue #49 keyboard follow-up: this row is mid keyboard-edit
            // (tabbed here from an open field, not just moused straight to
            // Confirm) -- save the draft AND confirm in one action instead
            // of the plain confirm-only path. A native Enter/Space on this
            // focused button lands here too (the browser fires 'click' for
            // both), so this single handler covers mouse and keyboard.
            const isEditingThisRow = txtKbdEditRowNumber === txn.rowNumber;
            // Same waiting look as the C column's tick: it fills in at once
            // and a faint dot pulses on its corner until the sheet has it.
            // No text: the column is only 28px wide.
            confirmBtn.disabled = true;
            confirmBtn.classList.add('on', 'txt-saving');
            confirmBtn.setAttribute('aria-label', isEditingThisRow ? 'Saving' : 'Confirming');
            if (typeof ClearedToggle.pop === 'function') ClearedToggle.pop(confirmBtn);
            try {
              if (isEditingThisRow) {
                await txtKbdConfirmAndSaveEdit();
              } else {
                await confirmPendingTransaction(txn);
              }
            } catch (err) {
              alert(err.message);
              confirmBtn.disabled = false;
              confirmBtn.classList.remove('on', 'txt-saving');
              confirmBtn.setAttribute('aria-label', 'Confirm');
            }
          });
          // Tab/Shift-Tab move on to the field on either side of this
          // button's actual column position (Cleared before it, Notes
          // after -- see txtKbdFieldOrder); Escape cancels the edit same
          // as any other field. Only active while this specific row is
          // the one being edited -- otherwise this is just a plain button.
          confirmBtn.addEventListener('keydown', (e) => {
            if (txtKbdEditRowNumber !== txn.rowNumber) return;
            if (e.key === 'Tab') {
              e.preventDefault();
              txtKbdFocusField(e.shiftKey ? 'cleared' : 'notes');
            } else if (e.key === 'Escape') {
              e.preventDefault();
              txtKbdCancelEdit();
            }
          });
        }
      });
    }

    // Row select (issue #78) -- reflects the table's own header checkbox as
    // checked (every currently-filtered row selected), indeterminate (some
    // but not all), or plain unchecked, scoped to txtVisibleRowNumbers (this
    // table's OWN filtered set, not the mobile list's -- see that variable's
    // comment above).
    function txtUpdateSelectAllCheckbox() {
      const cb = document.getElementById('txt-select-all');
      if (!cb) return;
      const allSelected = BulkSelect.isAllVisibleSelected(txtVisibleRowNumbers);
      const someSelected = txtVisibleRowNumbers.some((n) => BulkSelect.isSelected(n));
      cb.checked = allSelected;
      cb.indeterminate = someSelected && !allSelected;
    }

    // Issue #49: sets Pending=FALSE for one row via the lightweight
    // confirmPending action on transactions-update, rather than resending
    // the whole row like every other write in this file does. Shared by
    // both the desktop table's Confirm button and the mobile card's.
    async function confirmPendingTransaction(txn) {
      const res = await fetch('/api/transactions-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rowNumber: txn.rowNumber, action: 'confirmPending' }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      await loadTransactions();
    }

    // -- keyboard-driven row editing --

    function txtRowEls() {
      return Array.from(txtTableBodyEl.querySelectorAll('tr[data-row]'));
    }

    function setTxtHighlight(index) {
      txtBatches.ensure(Math.min(index, txtBatches.total() - 1)); // draw down to it first
      const rows = txtRowEls();
      rows.forEach((r) => r.classList.remove('txt-kbd-highlight'));
      if (!rows.length) { txtKbdHighlightIndex = -1; return; }
      txtKbdHighlightIndex = Math.max(0, Math.min(index, rows.length - 1));
      const row = rows[txtKbdHighlightIndex];
      row.classList.add('txt-kbd-highlight');
      row.scrollIntoView({ block: 'nearest' });
    }

    function txtCurrentHighlightedTxn() {
      const rows = txtRowEls();
      if (txtKbdHighlightIndex < 0 || txtKbdHighlightIndex >= rows.length) return null;
      const rowNumber = parseInt(rows[txtKbdHighlightIndex].dataset.row, 10);
      return transactions.find((t) => t.rowNumber === rowNumber) || null;
    }

    // Re-finds a row by rowNumber after a renderTable() rebuild (which always
    // resets the highlight -- see the comment at the top of renderTable) and
    // re-highlights it, so the keyboard row-edit save/cancel paths can leave
    // the user right where they were instead of dropping the highlight.
    function txtRestoreHighlightByRowNumber(rowNumber) {
      if (rowNumber == null) return;
      txtBatches.ensureKey(rowNumber);
      const idx = txtRowEls().findIndex((r) => parseInt(r.dataset.row, 10) === rowNumber);
      if (idx !== -1) setTxtHighlight(idx);
    }

    // Matches free-typed Account text against the known accounts list (same
    // list the filter bar's dropdown and the <datalist> below are populated
    // from) -- an exact case-insensitive match snaps to the canonical name;
    // an unambiguous case-insensitive prefix match does too; anything else
    // is left as typed (server-side this is still just a text field, not a
    // hard foreign key, so an unmatched value isn't blocked here).
    function txtKbdNormalizeAccount(typed) {
      if (!typed) return typed;
      const known = Array.from(txtFilterEls.sof.options).map((o) => o.value).filter(Boolean);
      const exact = known.find((n) => n.toLowerCase() === typed.toLowerCase());
      if (exact) return exact;
      const prefixMatches = known.filter((n) => n.toLowerCase().startsWith(typed.toLowerCase()));
      return prefixMatches.length === 1 ? prefixMatches[0] : typed;
    }

    // Issue #49 keyboard follow-up: the Confirm button sits in the tab
    // cycle for a pending row (see txtKbdFieldOrder below), first, where
    // its column sits (left of Date) -- it's a real <button>,
    // not one of TXT_KBD_FIELDS' inputs, so it's focused directly instead
    // of through txtKbdEditInputs.
    function txtKbdFocusField(field) {
      if (field === 'confirm') {
        const row = txtRowEls()[txtKbdHighlightIndex];
        const btn = row && row.querySelector('.txt-confirm-btn');
        if (btn) btn.focus();
        return;
      }
      const input = txtKbdEditInputs && txtKbdEditInputs[field];
      if (!input) return;
      input.focus();
      if (typeof input.select === 'function' && input.type !== 'checkbox') input.select();
    }

    // Tab order for the row-edit session, left to right same as the table's
    // own columns -- 'confirm' (the ✓ button) leads for a pending row while
    // the Pending column is shown.
    function txtKbdFieldOrder(txn) {
      const order = [];
      if (txn && txn.pending && txtColumnLayout.visible.pending) order.push('confirm');
      order.push(...TXT_KBD_FIELDS);
      return order;
    }

    // Pulls whatever's currently in a field's input into the draft. Called
    // before moving focus away from a field (Tab/Shift-Tab) and again right
    // before Enter saves, so the draft always reflects the field the user
    // was just looking at -- the Account field also gets its autocomplete
    // snap applied here, and the snapped value is written back into the
    // input so it's visible if the user tabs back to it.
    function txtKbdCommitField(field) {
      const input = txtKbdEditInputs[field];
      if (!input) return;
      if (field === 'cleared') return; // kept in sync live by the checkbox's own change handler
      if (field === 'amount') {
        const parsed = parseFloat(String(input.value).replace(/[^\d.]/g, ''));
        txtKbdEditDraft.amount = Number.isFinite(parsed) ? parsed : NaN;
      } else if (field === 'sof') {
        txtKbdEditDraft.sof = txtKbdNormalizeAccount(input.value.trim());
        input.value = txtKbdEditDraft.sof;
      } else {
        txtKbdEditDraft[field] = input.value.trim();
      }
    }

    function txtKbdInputKeydown(e) {
      const field = e.target.dataset.field;
      if (e.key === 'Tab') {
        e.preventDefault();
        txtKbdCommitField(field);
        const order = txtKbdFieldOrder(transactions.find((t) => t.rowNumber === txtKbdEditRowNumber));
        const idx = order.indexOf(field);
        const nextIdx = e.shiftKey
          ? (idx - 1 + order.length) % order.length
          : (idx + 1) % order.length;
        txtKbdFocusField(order[nextIdx]);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        txtKbdCommitField(field);
        txtKbdSaveEdit(field);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        txtKbdCancelEdit();
      }
    }

    // Opens every editable cell of the highlighted row at once, starting
    // with the leftmost column (Date). Nothing here talks to the network --
    // it only builds inputs seeded from a cloned draft of the row's current
    // values, which Tab/Shift-Tab and typing mutate locally until Enter
    // (save) or Escape (cancel/discard) resolve the whole session.
    function startTxtKbdEdit(txn) {
      if (txtKbdEditRowNumber !== null) return; // already editing a row
      const row = txtRowEls()[txtKbdHighlightIndex];
      if (!row) return;

      txtKbdEditRowNumber = txn.rowNumber;
      txtKbdEditDraft = {
        payee: txn.payee, type: txn.type, sof: txn.sof, amount: txn.amount,
        date: txn.date, month: txn.month, notes: txn.notes, cleared: txn.cleared,
      };

      const inputs = {};
      TXT_KBD_FIELDS.forEach((field) => {
        const td = row.querySelector(`td[data-field="${field}"]`);
        if (!td) return;
        td.classList.add('txt-editing');
        td.innerHTML = '';

        let input;
        if (field === 'cleared') {
          input = document.createElement('input');
          input.type = 'checkbox';
          input.className = 'txt-cell-checkbox';
          input.checked = txtKbdEditDraft.cleared === 'Cleared';
          input.addEventListener('change', () => {
            txtKbdEditDraft.cleared = input.checked ? 'Cleared' : 'Uncleared';
          });
        } else if (field === 'date') {
          input = document.createElement('input');
          input.type = 'date';
          input.className = 'txt-cell-input';
          input.value = txtKbdEditDraft.date || '';
        } else if (field === 'amount') {
          input = document.createElement('input');
          input.type = 'text';
          input.inputMode = 'decimal';
          input.className = 'txt-cell-input';
          input.value = txtKbdEditDraft.amount != null ? String(txtKbdEditDraft.amount) : '';
        } else {
          input = document.createElement('input');
          input.type = 'text';
          input.className = 'txt-cell-input';
          input.value = txtKbdEditDraft[field] || '';
          if (field === 'payee') {
            input.setAttribute('list', 'txf-payee-list'); // shared datalist -- see createCellEditor() above
            input.autocomplete = 'off';
          } else if (field === 'sof') {
            input.setAttribute('list', 'txt-account-list'); // free-typed + autocompleted, not a <select> here
            input.autocomplete = 'off';
          }
        }

        input.dataset.field = field;
        // The td itself still carries the single-cell click-to-edit
        // listener from above (its innerHTML was cleared, not the td node)
        // -- stop the click here so focusing/clicking inside this input
        // can't also re-trigger that handler or the status column's
        // click-to-toggle-immediately handler underneath it.
        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('keydown', txtKbdInputKeydown);
        td.appendChild(input);
        inputs[field] = input;
      });

      txtKbdEditInputs = inputs;
      // The pencil button would otherwise open the full sheet against the
      // still-unsaved original row data while this draft is in flight --
      // disable it for the duration of the edit session instead of trying
      // to reconcile the two editing surfaces.
      const openBtn = row.querySelector('.txt-open-btn');
      if (openBtn) openBtn.disabled = true;

      txtKbdFocusField(TXT_KBD_FIELDS[0]); // leftmost column
    }

    function txtKbdCancelEdit() {
      if (txtKbdEditRowNumber === null) return;
      const rowNumber = txtKbdEditRowNumber;
      txtKbdEditRowNumber = null;
      txtKbdEditDraft = null;
      txtKbdEditInputs = null;
      renderTable(txtLastVisible); // rebuild -- discards the draft, no save
      txtRestoreHighlightByRowNumber(rowNumber);
    }

    // The only place this whole editing surface ever calls the API -- Enter
    // committed the field under the cursor into the draft already (see
    // txtKbdInputKeydown), so this just validates and sends the full row,
    // same shape/convention as saveCellEdit() below.
    async function txtKbdSaveEdit(focusFieldOnError) {
      if (txtKbdEditRowNumber === null || txtKbdSaving) return;
      const draft = txtKbdEditDraft;
      const rowNumber = txtKbdEditRowNumber;

      if (!draft.payee || !draft.sof || !draft.date) {
        alert('Payee, Account, and Date are required.');
        txtKbdFocusField(focusFieldOnError);
        return;
      }
      if (!Number.isFinite(draft.amount) || draft.amount <= 0) {
        alert('Amount must be a positive number.');
        txtKbdFocusField(focusFieldOnError);
        return;
      }

      const original = transactions.find((t) => t.rowNumber === rowNumber);
      const payload = {
        rowNumber,
        payee: draft.payee,
        type: draft.type,
        sof: draft.sof,
        amount: draft.amount,
        date: draft.date,
        month: txtMonthFor(draft.sof, draft.month),
        notes: draft.notes,
        cleared: draft.cleared,
      };
      // No Month field in this editing surface either -- same re-guess as
      // the single-cell Date edit above, only when the date actually
      // changed so an untouched row keeps its (possibly hand-picked) Month.
      if (original && draft.date !== original.date) {
        payload.month = TransactionForm.guessBillingMonth(draft.date, txtAccountIsCash(draft.sof));
      }

      const row = txtRowEls()[txtKbdHighlightIndex];
      txtKbdSaving = true;
      if (row) row.classList.add('txt-kbd-row-saving');
      try {
        const res = await fetch('/api/transactions-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        txtKbdEditRowNumber = null;
        txtKbdEditDraft = null;
        txtKbdEditInputs = null;
        await loadTransactions();
        txtRestoreHighlightByRowNumber(rowNumber);
      } catch (err) {
        alert(err.message);
        if (row) row.classList.remove('txt-kbd-row-saving');
        txtKbdFocusField(focusFieldOnError);
      } finally {
        txtKbdSaving = false;
      }
    }

    // Issue #49 keyboard follow-up: reached by tabbing to the Confirm
    // button during a row-edit session (see txtKbdFieldOrder above) --
    // Enter/Space on it (native button activation, handled by the
    // button's own 'click' listener in renderTable()) saves whatever's
    // currently filled in the row AND confirms it (Pending -> FALSE) in
    // one action, so fixing a mis-parsed import doesn't take two separate
    // steps. Same validation as txtKbdSaveEdit; two sequential requests
    // since transactions-update has no single combined action.
    async function txtKbdConfirmAndSaveEdit() {
      if (txtKbdEditRowNumber === null || txtKbdSaving) return;
      const draft = txtKbdEditDraft;
      const rowNumber = txtKbdEditRowNumber;

      if (!draft.payee || !draft.sof || !draft.date) {
        alert('Payee, Account, and Date are required.');
        return;
      }
      if (!Number.isFinite(draft.amount) || draft.amount <= 0) {
        alert('Amount must be a positive number.');
        return;
      }

      const original = transactions.find((t) => t.rowNumber === rowNumber);
      const payload = {
        rowNumber,
        payee: draft.payee,
        type: draft.type,
        sof: draft.sof,
        amount: draft.amount,
        date: draft.date,
        month: txtMonthFor(draft.sof, draft.month),
        notes: draft.notes,
        cleared: draft.cleared,
      };
      if (original && draft.date !== original.date) {
        payload.month = TransactionForm.guessBillingMonth(draft.date, txtAccountIsCash(draft.sof));
      }

      const row = txtRowEls()[txtKbdHighlightIndex];
      txtKbdSaving = true;
      if (row) row.classList.add('txt-kbd-row-saving');
      try {
        const res = await fetch('/api/transactions-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);

        const confirmRes = await fetch('/api/transactions-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rowNumber, action: 'confirmPending' }),
        });
        const confirmData = await confirmRes.json();
        if (confirmData.error) throw new Error(confirmData.error);

        txtKbdEditRowNumber = null;
        txtKbdEditDraft = null;
        txtKbdEditInputs = null;
        await loadTransactions();
        txtRestoreHighlightByRowNumber(rowNumber);
      } catch (err) {
        if (row) row.classList.remove('txt-kbd-row-saving');
        throw err; // surfaced to the caller (the Confirm button's click handler), which shows/resets its own label
      } finally {
        txtKbdSaving = false;
      }
    }

    // Custom confirm dialog backing Backspace-to-delete (issue #101) --
    // replaces the native confirm() so a D/C hotkey pair can be wired to
    // it and the buttons can carry an underline signifier for each. Shares
    // the ".open" convention the full Add/Edit sheet already uses, so the
    // document keydown handler's `document.querySelector('.open')` guard
    // above automatically stops table nav/shortcuts (arrows, C-to-clear,
    // another Backspace, ...) from also firing while this is up.
    let txtKbdConfirmOnYes = null;

    function txtKbdConfirmClose() {
      document.getElementById('txt-kbd-confirm-overlay').classList.remove('open');
      txtKbdConfirmOnYes = null;
    }

    function showTxtKbdConfirm(message, onConfirm) {
      document.getElementById('txt-kbd-confirm-message').textContent = message;
      txtKbdConfirmOnYes = onConfirm;
      document.getElementById('txt-kbd-confirm-overlay').classList.add('open');
    }

    document.getElementById('txt-kbd-confirm-yes-btn').addEventListener('click', () => {
      const fn = txtKbdConfirmOnYes;
      txtKbdConfirmClose();
      if (fn) fn();
    });
    document.getElementById('txt-kbd-confirm-no-btn').addEventListener('click', () => {
      txtKbdConfirmClose();
    });

    // D confirms, C cancels (matching the underlined letters on the two
    // buttons above) -- Enter/Escape work too as the usual dialog
    // fallbacks. Scoped to only act while this dialog is actually open, so
    // it doesn't interfere with the "C" clear-toggle hotkey the main table
    // handler owns everywhere else.
    document.addEventListener('keydown', (e) => {
      const overlay = document.getElementById('txt-kbd-confirm-overlay');
      if (!overlay.classList.contains('open')) return;
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'd' && key !== 'c' && e.key !== 'Enter' && e.key !== 'Escape') return;
      e.preventDefault();
      // Closing the dialog here (removing its "open" class) happens
      // synchronously, in the same dispatch as this keydown -- without
      // stopImmediatePropagation() the main table keydown handler further
      // down (registered on the same document) would then see the overlay
      // already closed and go on to act on this *same* keypress itself,
      // e.g. "C" would also toggle Cleared on the row underneath right
      // after cancelling. Stop the event here so only this dialog reacts.
      e.stopImmediatePropagation();
      if (key === 'd' || e.key === 'Enter') {
        const fn = txtKbdConfirmOnYes;
        txtKbdConfirmClose();
        if (fn) fn();
      } else {
        txtKbdConfirmClose();
      }
    });

    // Backspace on a highlighted row -- analogous to Enter opening it for
    // edit, but simpler: always confirm first, then delete outright rather
    // than opening any fields. Reuses deleteTransactionViaSwipe() (defined
    // below), the same delete path the mobile list's swipe-left gesture and
    // the full Add/Edit sheet's own Delete link already use, so there's a
    // single place that talks to /api/transactions-delete.
    function txtKbdHandleDelete(txn) {
      if (isLocked(txn)) { openRow(txn); return; } // the page's undo menu confirms itself
      showTxtKbdConfirm(`Delete "${Money.payee(txn.payee)}"?`, () => txtKbdDoDelete(txn));
    }

    async function txtKbdDoDelete(txn) {
      // Capture the row/index before the delete request -- txtKbdHighlightIndex
      // itself doesn't change while this is in flight (nothing else can move
      // it), but reading both up front keeps this in the same style as the
      // row-edit save path above.
      const index = txtKbdHighlightIndex;
      const row = txtRowEls()[index];
      txtKbdDeleting = true;
      if (row) row.classList.add('txt-kbd-row-saving'); // reuse the same dimmed "busy" look as a row-edit save
      try {
        await deleteTransactionViaSwipe(txn);
        // deleteTransactionViaSwipe() -> loadTransactions() rebuilds the
        // table (renderTable() always resets the highlight -- see its own
        // comment), so re-highlight by the same index: the row that slides
        // into the deleted row's spot, or the new last row if it was last.
        setTxtHighlight(index);
      } catch (err) {
        if (row) row.classList.remove('txt-kbd-row-saving');
        alert(err.message);
      } finally {
        txtKbdDeleting = false;
      }
    }

    // C on a highlighted row toggles Cleared/Uncleared directly -- no full
    // row-edit session and no confirmation dialog (issue #88). Instant, like
    // the status cell and the swipe: the row is patched in place, so the
    // highlight stays where it is and C can be pressed again straight away.
    function txtKbdHandleClear(txn) {
      toggleCleared(txn);
    }

    // A click anywhere outside the row currently open for keyboard editing
    // discards it (same as Escape, no save) -- a click on another field
    // inside that same row is left alone and just focuses it normally.
    // mousedown (not click/focusout) is used deliberately: it fires only for
    // real pointer input, so it can't be tripped by the alert() dialogs
    // above stealing focus, or by our own Tab handler moving focus between
    // fields within the row.
    document.addEventListener('mousedown', (e) => {
      if (txtKbdEditRowNumber === null) return;
      const editingRow = txtRowEls().find((r) => parseInt(r.dataset.row, 10) === txtKbdEditRowNumber);
      if (editingRow && editingRow.contains(e.target)) return;
      txtKbdCancelEdit();
    });

    // -- mobile card list keyboard nav --
    // The wide-viewport table isn't the only view that needs to be
    // keyboard-operable: below 1024px (a split-screen window on a laptop,
    // not just a phone) the card list is what renders, and a hardware
    // keyboard is still attached. These mirror the txtKbd* helpers above
    // one-for-one against `#list .txn-row`, and are the same shape as the
    // Accounts page's own card-list helpers (txnRowEls/setTxnHighlight/
    // currentHighlightedTxn/restoreTxnHighlightByRowNumber there).
    //
    // One deliberate difference from the table branch: the card list has no
    // cells, so Enter/Space open the full Add/Edit sheet
    // (TransactionForm.open) rather than starting an inline row-edit
    // session -- exactly what the Accounts card list does for the same
    // reason. Everything else (Up/Down, S, C, Backspace) behaves
    // identically in both views.
    let lstKbdHighlightIndex = -1;
    let lstKbdBusy = false; // guards a second C/Backspace while one is in flight

    function lstRowEls() {
      return Array.from(document.querySelectorAll('#list .txn-row'));
    }

    function setLstHighlight(index) {
      lstBatches.ensure(Math.min(index, lstBatches.total() - 1)); // draw down to it first
      const rows = lstRowEls();
      rows.forEach((r) => r.classList.remove('kbd-focus'));
      if (!rows.length) { lstKbdHighlightIndex = -1; return; }
      lstKbdHighlightIndex = Math.max(0, Math.min(index, rows.length - 1));
      const row = rows[lstKbdHighlightIndex];
      row.classList.add('kbd-focus');
      row.scrollIntoView({ block: 'nearest' });
    }

    // The rowNumber lives on the .swx-wrap the row is nested in, not on
    // .txn-row itself (see SwipeActions.rowHTML) -- same lookup the row's
    // own click listener in renderList() uses.
    function lstRowNumberOf(row) {
      const wrap = row && row.closest('.swx-wrap');
      return wrap ? parseInt(wrap.dataset.row, 10) : NaN;
    }

    function lstCurrentHighlightedTxn() {
      const rows = lstRowEls();
      if (lstKbdHighlightIndex < 0 || lstKbdHighlightIndex >= rows.length) return null;
      const rowNumber = lstRowNumberOf(rows[lstKbdHighlightIndex]);
      return transactions.find((t) => t.rowNumber === rowNumber) || null;
    }

    // renderList() rebuilds the list from scratch and always drops the
    // highlight -- this re-finds the row by rowNumber afterwards, so the S
    // select-toggle and the clear/delete paths leave the user where they
    // were instead of losing their place (the table branch's
    // txtRestoreHighlightByRowNumber does the same job).
    function lstRestoreHighlightByRowNumber(rowNumber) {
      if (rowNumber == null) return;
      lstBatches.ensureKey(rowNumber);
      const idx = lstRowEls().findIndex((r) => lstRowNumberOf(r) === rowNumber);
      if (idx !== -1) setLstHighlight(idx);
    }

    function setLstRowKbdBusy(row, busy, label) {
      if (!row) return;
      row.classList.toggle('kbd-row-busy', busy);
      const meta = row.querySelector('.txn-meta');
      if (!meta) return;
      if (busy) {
        if (meta.dataset.kbdOrig === undefined) meta.dataset.kbdOrig = meta.innerHTML;
        meta.innerHTML = `<span class="kbd-busy-meta"><span class="swx-spinner" aria-hidden="true"></span>${label}</span>`;
      } else if (meta.dataset.kbdOrig !== undefined) {
        meta.innerHTML = meta.dataset.kbdOrig;
        delete meta.dataset.kbdOrig;
      }
    }

    // C on a highlighted card -- the same instant toggleCleared() the swipe
    // gesture and the table's own C binding share; the card is patched in
    // place, so the highlight stays put.
    function lstKbdHandleClear(txn) {
      toggleCleared(txn);
    }

    // Backspace on a highlighted card -- reuses the same custom confirm
    // dialog (D confirms / C cancels) the table branch uses, so the delete
    // flow stays keyboard-operable end to end in this view too.
    function lstKbdHandleDelete(txn) {
      if (isLocked(txn)) { openRow(txn); return; } // the page's undo menu confirms itself
      showTxtKbdConfirm(`Delete "${Money.payee(txn.payee)}"?`, () => lstKbdDoDelete(txn));
    }

    async function lstKbdDoDelete(txn) {
      const index = lstKbdHighlightIndex;
      const row = lstRowEls()[index];
      lstKbdBusy = true;
      setLstRowKbdBusy(row, true, 'Deleting…');
      try {
        await deleteTransactionViaSwipe(txn);
        // The list is rebuilt by loadTransactions() -> renderList(), which
        // resets the highlight -- re-highlight by the same INDEX (not
        // rowNumber, which no longer exists): the row that slid into the
        // deleted one's spot, or the new last row if it was last.
        setLstHighlight(index);
      } catch (err) {
        setLstRowKbdBusy(row, false);
        alert(err.message);
      } finally {
        lstKbdBusy = false;
      }
    }

    document.addEventListener('keydown', (e) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (!o.isActive()) return;
      if (txtKbdEditRowNumber !== null) return; // the row's own inputs own the keyboard now (txtKbdInputKeydown)

      const t = e.target;
      const tag = t && t.tagName;
      // BUTTON is included here (not just INPUT/TEXTAREA/SELECT) so that
      // native Tab focus landing on a real button -- the Confirm button
      // (issue #49) or the pencil "open full editor" button -- gets plain
      // native Enter/Space-activates-the-button behavior, instead of also
      // being intercepted by this row-highlight-index-based handler below
      // (which tracks a highlighted row, not real DOM focus, and would
      // otherwise fire against whatever row happens to be highlighted,
      // not the row the focused button actually belongs to).
      const isTextField = (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || (t && t.isContentEditable)) && t.offsetParent !== null;
      if (isTextField) return; // typing in a filter box, a focused button, etc. -- don't hijack arrows/Enter/Space there
      if (document.querySelector('.open')) return; // the full Add/Edit sheet owns the keyboard

      // Once 1+ rows are selected, several keys are reinterpreted as bulk
      // actions instead -- see shared/bulk-actions.js's own keydown listener,
      // which is what actually handles them. This handler just needs to back
      // off (still calling preventDefault so e.g. Backspace doesn't navigate
      // the browser back) rather than run its single-row behavior. Up/Down/S
      // are unaffected: cycling and the new select-toggle both keep working
      // identically whether or not rows are selected.
      const bulkActive = BulkSelect.count() > 0;

      // Which of the two views is actually on screen decides which row set
      // these keys act on. This used to be an early return -- below 1024px
      // the whole row-keyboard layer simply switched off, which is wrong for
      // a split-screen/half-width window on a laptop (hardware keyboard,
      // narrow viewport). Now it routes to the card list's equivalents
      // instead, so every binding below exists at every width. Still a pure
      // display check rather than a viewport/matchMedia one, so the CSS
      // breakpoint stays the single place the switchover is defined.
      const wrapEl = document.querySelector('.txt-table-wrap');
      const tableVisible = !!wrapEl && getComputedStyle(wrapEl).display !== 'none';

      if (!tableVisible) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setLstHighlight(lstKbdHighlightIndex + 1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setLstHighlight(lstKbdHighlightIndex - 1);
        } else if (e.key.toLowerCase() === 's') {
          const txn = lstCurrentHighlightedTxn();
          if (!txn) return;
          e.preventDefault();
          const rowNumber = txn.rowNumber;
          toggleRowSelection(rowNumber);
        } else if (e.key === 'Enter') {
          if (bulkActive) { e.preventDefault(); return; } // handled by bulk-actions.js (Confirm)
          const txn = lstCurrentHighlightedTxn();
          if (!txn) return;
          e.preventDefault();
          openRow(txn);
        } else if (e.key === ' ') {
          // Spacebar opens the sheet whether or not rows are selected --
          // only Enter is reclaimed for bulk Confirm, same split as the
          // table branch below.
          const txn = lstCurrentHighlightedTxn();
          if (!txn) return;
          e.preventDefault();
          openRow(txn);
        } else if (e.key.toLowerCase() === 'c') {
          if (bulkActive) { e.preventDefault(); return; } // handled by bulk-actions.js (Clear)
          const txn = lstCurrentHighlightedTxn();
          if (!txn || lstKbdBusy) return;
          e.preventDefault();
          lstKbdHandleClear(txn);
        } else if (e.key === 'Backspace') {
          if (bulkActive) { e.preventDefault(); return; } // handled by bulk-actions.js (Delete)
          const txn = lstCurrentHighlightedTxn();
          if (!txn || lstKbdBusy) return;
          e.preventDefault();
          lstKbdHandleDelete(txn);
        }
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setTxtHighlight(txtKbdHighlightIndex + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setTxtHighlight(txtKbdHighlightIndex - 1);
      } else if (e.key.toLowerCase() === 's') {
        const txn = txtCurrentHighlightedTxn();
        if (!txn) return;
        e.preventDefault();
        const rowNumber = txn.rowNumber;
        toggleRowSelection(rowNumber);
      } else if (e.key === 'Enter') {
        if (bulkActive) { e.preventDefault(); return; } // handled by bulk-actions.js (Confirm)
        const txn = txtCurrentHighlightedTxn();
        if (!txn) return;
        e.preventDefault();
        if (isLocked(txn)) openRow(txn); else startTxtKbdEdit(txn);
      } else if (e.key === ' ') {
        // Spacebar always edits in-line, selected or not -- only Enter is
        // reclaimed for bulk Confirm.
        const txn = txtCurrentHighlightedTxn();
        if (!txn) return;
        e.preventDefault();
        if (isLocked(txn)) openRow(txn); else startTxtKbdEdit(txn);
      } else if (e.key.toLowerCase() === 'c') {
        if (bulkActive) { e.preventDefault(); return; } // handled by bulk-actions.js (Clear)
        const txn = txtCurrentHighlightedTxn();
        if (!txn) return;
        e.preventDefault();
        txtKbdHandleClear(txn);
      } else if (e.key.toLowerCase() === 'k') {
        if (bulkActive) return; // bulk-actions.js: Set kind
        const txn = txtCurrentHighlightedTxn();
        const cell = txn && document.querySelector(`#txt-table tr[data-row="${txn.rowNumber}"] td.knd-cell.knd-quick`);
        if (!cell) return;
        e.preventDefault();
        quickKind(cell, txn);
      } else if (e.key === 'Backspace') {
        if (bulkActive) { e.preventDefault(); return; } // handled by bulk-actions.js (Delete)
        const txn = txtCurrentHighlightedTxn();
        if (!txn || txtKbdDeleting) return;
        e.preventDefault();
        txtKbdHandleDelete(txn);
      }
    });

    // Only one cell is ever mid-edit at a time -- clicking a different cell
    // while another is open is a rare enough case that the simplest correct
    // behavior is to let the outgoing cell's own blur handler commit/cancel
    // it first (native focus-out ordering), rather than tracking editor
    // state separately here.
    function txtEditableColumnLabel(field) {
      return { date: 'Date', payee: 'Payee', sof: 'Account', amount: 'Amount', notes: 'Notes' }[field] || field;
    }

    function createCellEditor(field, txn) {
      if (field === 'sof') {
        const select = document.createElement('select');
        select.className = 'txt-cell-input';
        Array.from(txtFilterEls.sof.options).forEach((opt) => {
          if (!opt.value) return; // skip the filter's own "All accounts" placeholder
          const o = document.createElement('option');
          o.value = opt.value;
          o.textContent = opt.textContent;
          if (opt.value === txn.sof) o.selected = true;
          select.appendChild(o);
        });
        return select;
      }

      const input = document.createElement('input');
      input.className = 'txt-cell-input';
      if (field === 'date') {
        input.type = 'date';
        input.value = txn.date || '';
      } else if (field === 'amount') {
        input.type = 'text';
        input.inputMode = 'decimal';
        input.value = txn.amount != null ? String(txn.amount) : '';
      } else {
        input.type = 'text';
        input.value = txn[field] || '';
        if (field === 'payee') {
          // Reuses the same <datalist> the full Add/Edit sheet populates on
          // mount (shared/transaction-form.js's loadPayees()) -- it's already
          // in the DOM regardless of whether that sheet is open.
          input.setAttribute('list', 'txf-payee-list');
          input.autocomplete = 'off';
        }
      }
      return input;
    }

    function startCellEdit(td, txn, field) {
      if (td.classList.contains('txt-editing')) return; // already editing this cell
      const input = createCellEditor(field, txn);
      td.innerHTML = '';
      td.classList.add('txt-editing');
      td.appendChild(input);
      input.focus();
      if (typeof input.select === 'function') input.select();

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitCellEdit(td, txn, field, input);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          input.dataset.handled = '1';
          renderTable(txtLastVisible); // discard, no save
        }
      });
      input.addEventListener('blur', () => commitCellEdit(td, txn, field, input));
    }

    async function commitCellEdit(td, txn, field, input) {
      if (input.dataset.handled) return; // Enter already handled this; ignore the blur that follows
      input.dataset.handled = '1';

      let newValue = input.value;
      if (field === 'amount') {
        newValue = parseFloat(String(newValue).replace(/[^\d.]/g, ''));
      } else {
        newValue = newValue.trim();
      }

      const unchanged = field === 'amount'
        ? Number(newValue) === Number(txn.amount)
        : newValue === (txn[field] || '');
      if (unchanged) {
        renderTable(txtLastVisible);
        return;
      }

      if ((field === 'payee' || field === 'sof' || field === 'date') && !newValue) {
        alert(`${txtEditableColumnLabel(field)} is required.`);
        renderTable(txtLastVisible);
        return;
      }
      if (field === 'amount' && (!Number.isFinite(newValue) || newValue <= 0)) {
        alert('Amount must be a positive number.');
        renderTable(txtLastVisible);
        return;
      }

      td.classList.add('txt-cell-saving');
      input.disabled = true;
      try {
        const saved = await saveCellEdit(txn, field, newValue);
        const row = TransactionForm.savedRow(txn, saved.payload, saved.data);
        if (row) patchSavedRow(row, true);
        else await loadTransactions({ quiet: true });
      } catch (err) {
        alert(err.message);
        renderTable(txtLastVisible); // revert to the last-known-good values
      }
    }

    // Kind cell's quick menu (shared/kind-ui.js): saves the pick with the
    // row's own fields (one transactions-update, like an inline cell edit)
    // and patches the row.
    async function quickKind(cell, txn) {
      const pick = await KindUI.quickMenu(cell, txn);
      const extra = KindUI.quickPayload(txn, pick);
      if (!extra) return;
      cell.classList.add('knd-saving');
      try {
        const saved = await saveCellEdit(txn, null, null, extra);
        const row = TransactionForm.savedRow(txn, saved.payload, saved.data);
        if (row) patchSavedRow(row, true);
        else await loadTransactions({ quiet: true });
        if (o.refetchAfterSave) loadTransactions({ quiet: true });
      } catch (err) {
        alert(err.message);
        renderTable(txtLastVisible);
      }
    }

    // Sends the whole row back -- transactions-update rewrites the full
    // row, so every other
    // field has to be resent unchanged alongside the one that changed.
    async function saveCellEdit(txn, field, newValue, extra) {
      const payload = {
        rowNumber: txn.rowNumber,
        payee: txn.payee,
        type: txn.type,
        sof: txn.sof,
        amount: txn.amount,
        date: txn.date,
        month: txtMonthFor(txn.sof, txn.month),
        notes: txn.notes,
        cleared: txn.cleared,
      };

      if (field === 'date') {
        // No Month field in this editing surface -- re-guess the billing
        // month from the new date, same heuristic the full sheet pre-fills
        // with (TransactionForm.guessBillingMonth). If this transaction's
        // month was hand-overridden away from the guess, editing its date
        // inline will replace that override -- use the full sheet instead
        // if that matters for this row.
        payload.date = newValue;
        payload.month = TransactionForm.guessBillingMonth(newValue, txtAccountIsCash(txn.sof));
      } else if (field) {
        payload[field] = newValue;
      }
      if (extra) Object.assign(payload, extra);

      const res = await fetch('/api/transactions-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      return { payload, data };
    }

    document.querySelectorAll('#txt-table th[data-sort]').forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (txtSort.key === key) {
          txtSort.dir = txtSort.dir === 'asc' ? 'desc' : 'asc';
        } else {
          // Date/amount read most naturally newest/largest first; text
          // columns read most naturally A-to-Z first.
          txtSort = { key, dir: (key === 'date' || key === 'amount') ? 'desc' : 'asc' };
        }
        renderTable(txtLastVisible);
      });
    });

    // Search (payee or notes): one box at every width, narrowing the
    // `visible` list in renderList() for both views. Debounced so long
    // lists stay smooth. "/" focuses it.
    const lstSearchEl = document.getElementById('lst-search');
    let lstSearchTimer = null;

    // Card-list sort (Date | Amount), per device like Home's week list.
    let lstSort = 'date';
    try { if (localStorage.getItem('mnab-txn-list-sort') === 'amount') lstSort = 'amount'; } catch (err) { /* private mode */ }
    function paintLstSort() {
      document.querySelectorAll('#lst-sort [data-lst-sort]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lstSort === lstSort)));
    }
    paintLstSort();
    document.getElementById('lst-sort').addEventListener('click', (e) => {
      const b = e.target.closest('[data-lst-sort]');
      if (!b || b.dataset.lstSort === lstSort) return;
      lstSort = b.dataset.lstSort;
      try { localStorage.setItem('mnab-txn-list-sort', lstSort); } catch (err) { /* private mode */ }
      paintLstSort();
      renderList();
    });
    function searchMatches(t, term) {
      if (!term) return true;
      return `${t.payee || ''} ${t.notes || ''}`.toLowerCase().includes(term);
    }
    lstSearchEl.addEventListener('input', () => {
      clearTimeout(lstSearchTimer);
      lstSearchTimer = setTimeout(renderList, 150);
    });
    lstSearchEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') lstSearchEl.blur(); // closes the phone keyboard
      if (e.key === 'Escape' && lstSearchEl.value) { e.stopPropagation(); lstSearchEl.value = ''; renderList(); }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!o.isActive()) return;
      const t = e.target;
      const tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
      if (document.querySelector('.open')) return;
      e.preventDefault();
      lstSearchEl.focus();
    });

    // The Add/Edit form (shared/transaction-form.js) is the page's; it
    // passes saves on here. A save hands back the row as it now is: patch
    // just that row. Without one (split lines changed) refetch quietly. A
    // delete shifts the rows below it in the sheet, so it reloads
    // (list.reload()).
    function handleSaved(payload, isEdit, info) {
      if (info && info.row) {
        patchSavedRow(info.row, isEdit);
        // Fields the form doesn't know (a page's own, e.g. Account
        // detail's balances) come back with a quiet refetch.
        if (o.refetchAfterSave) loadTransactions({ quiet: true });
      } else {
        loadTransactions({ quiet: true });
      }
    }

    // Multi-row select + bulk actions (issue #78). Sends the whole row back
    // for every write except 'delete' and 'confirm', same
    // resend-the-full-row convention every other write in this file already
    // follows (transactions-update rewrites the whole row) -- `overrides`
    // is spread over a snapshot of the row's own current fields.
    async function bulkUpdateRow(txn, overrides) {
      const payload = {
        rowNumber: txn.rowNumber,
        payee: txn.payee,
        type: txn.type,
        sof: txn.sof,
        amount: txn.amount,
        date: txn.date,
        month: txn.month,
        notes: txn.notes,
        cleared: txn.cleared,
        ...overrides,
      };
      payload.month = txtMonthFor(payload.sof, payload.month);
      const res = await fetch('/api/transactions-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
    }

    async function bulkOnAction(key, rowNumbers, inputValue) {
      const rows = rowNumbers.map((n) => transactions.find((t) => t.rowNumber === n)).filter(Boolean);
      if (!rows.length) return;

      if (key === 'delete') {
        // Descending rowNumber order, one request at a time -- see
        // shared/bulk-actions.js's file-level comment on why: deleting a
        // sheet row shifts every row below it up by one, so ascending order
        // (or parallel calls) would delete the wrong row for every
        // rowNumber after the first.
        // Deleting a split also deletes its transfer lines' entries on other
        // accounts, which can sit above rows still to go: the response lists
        // every row deleted, and the rest are renumbered from it.
        const isLeg = (t) => !!(t.transfer && t.paymentId && SwipeActions.describePayment(t).split);
        const withParent = new Set(rows.flatMap((t) => ((t.split && t.split.lines) || []).map((l) => l.paymentId).filter(Boolean)));
        if (rows.some((t) => isLeg(t) && !withParent.has(t.paymentId))) throw new Error(SwipeActions.SPLIT_LEG_NOTE);
        const sorted = rows.filter((t) => !isLeg(t)).map((t) => ({ rowNumber: t.rowNumber })).sort((a, b) => b.rowNumber - a.rowNumber);
        while (sorted.length) {
          const txn = sorted.shift();
          const res = await fetch('/api/transactions-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rowNumber: txn.rowNumber }),
          });
          const data = await res.json();
          if (data.error) throw new Error(data.error);
          const gone = data.deletedRowNumbers || [txn.rowNumber];
          sorted.forEach((r) => { r.rowNumber -= gone.filter((n) => n < r.rowNumber).length; });
        }
      } else if (key === 'duplicate') {
        // Literal copy -- every field (including Cleared) carries over
        // unchanged. Sequential, not parallel, so one failure partway
        // through leaves a clean, easy-to-explain boundary ("first N
        // succeeded") rather than a pile of in-flight requests racing the
        // Sheets API.
        for (const txn of rows) {
          const res = await fetch('/api/transactions-add', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              payee: txn.payee,
              type: txn.type,
              sof: txn.sof,
              amount: txn.amount,
              date: txn.date,
              month: txtMonthFor(txn.sof, txn.month),
              notes: txn.notes,
              cleared: txn.cleared,
              updatePayeeLocation: false,
            }),
          });
          const data = await res.json();
          if (data.error) throw new Error(data.error);
        }
      } else if (key === 'confirm') {
        // Lightweight action (issue #49) -- a no-op for a row that's
        // already not pending, so it's safe to run over the whole selection
        // regardless of which selected rows actually have something to confirm.
        for (const txn of rows) {
          const res = await fetch('/api/transactions-update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rowNumber: txn.rowNumber, action: 'confirmPending' }),
          });
          const data = await res.json();
          if (data.error) throw new Error(data.error);
        }
      } else if (key === 'clear' || key === 'unclear') {
        // One request for the whole selection: Cleared + Pending only
        // (api/_lib/cleared.js), no full-row rewrite per row.
        const clearedValue = key === 'clear' ? 'Cleared' : 'Uncleared';
        await ClearedToggle.flush(); // queued single taps first, so they can't land after this
        const res = await fetch('/api/transactions-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'set-cleared', changes: rows.map((t) => ({ rowNumber: t.rowNumber, cleared: clearedValue })) }),
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
      } else if (key === 'changeDate') {
        // Re-guesses the billing month from the new date, same heuristic
        // (and same per-row cash-vs-credit-card branch) the Add/Edit sheet
        // and the inline cell editor both use -- see
        // TransactionForm.guessBillingMonth() and txtAccountIsCash().
        for (const txn of rows) {
          const month = TransactionForm.guessBillingMonth(inputValue, txtAccountIsCash(txn.sof));
          await bulkUpdateRow(txn, { date: inputValue, month });
        }
      } else if (key === 'changeBillingMonth') {
        for (const txn of rows.filter(txtIsCardRow)) { // only cards have one
          await bulkUpdateRow(txn, { month: inputValue });
        }
      } else if (key === 'setCategory') {
        // One request for the whole selection (only Category / Category
        // Rule change). Transfers and type mismatches are skipped
        // server-side. inputValue is what CategoryUI's picker returned.
        const result = await CategoryUI.applyBulk(rows.map((t) => t.rowNumber), inputValue);
        await loadTransactions();
        const note = CategoryUI.bulkSummary(result);
        if (note) TransactionForm.toast(note, 3500);
        return;
      } else if (key === 'setKind') {
        // One request for the whole selection (only Kind / Kind Rule
        // change). Income / Transfer rows are skipped server-side.
        const result = await KindUI.applyBulk(rows.map((t) => t.rowNumber), inputValue);
        await loadTransactions();
        TransactionForm.requestBudgetCheck();
        const note = KindUI.bulkSummary(result);
        if (note) TransactionForm.toast(note, 3500);
        return;
      } else if (key === 'match') {
        // Two rows that are the same real transaction (e.g. a bank email
        // and the bill row InstallmentsBills.gs auto-inserted). The server
        // keeps one, moves the bill link onto it and marks it reviewed, so
        // the Bills page counts the bill as paid -- see shared/txn-match.js.
        const res = await fetch('/api/transactions-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'matchRows', rowNumbers: rows.map((t) => t.rowNumber) }),
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        await loadTransactions();
        TransactionForm.requestBudgetCheck();
        TransactionForm.toast(data.billId ? `Matched · bill ${data.billId} marked paid` : 'Matched', 3500);
        return;
      }

      await loadTransactions();
    }

    BulkSelect.mount(o.bulkRoot || document.getElementById('blk-root'), {
      getTxn: (rowNumber) => transactions.find((t) => t.rowNumber === rowNumber),
      formatAmount: formatIDR,
      entityLabel: 'transaction',
      entityLabelPlural: 'transactions',
      actions: [
        { key: 'delete', label: 'Delete', danger: true, hotkey: 'Backspace', hotkeySymbol: '⌫' },
        { key: 'clear', label: 'Clear', hotkey: 'c' },
        { key: 'unclear', label: 'Unclear', hotkey: 'u' },
        { key: 'duplicate', label: 'Duplicate', hotkey: 'd' },
        { key: 'confirm', label: 'Confirm', hotkey: 'Enter', hotkeySymbol: '✓' },
        { key: 'changeDate', label: 'Change date', input: 'date', hotkey: 'h' },
        { key: 'changeBillingMonth', label: 'Change month', input: 'month', hotkey: 'm' },
        KindUI.bulkAction,
        CategoryUI.bulkAction,
        TxnMatch.bulkAction(formatIDR),
      ].map(guardLocked),
      onAction: bulkOnAction,
      // Cheap post-clear redraw (see shared/bulk-actions.js's comment on
      // `refresh`) -- no refetch, just re-renders from the `transactions`
      // array loadTransactions() already refreshed a moment earlier.
      refresh: () => renderList(),
      // Hides the Add-transaction FAB while any row is selected -- it sits
      // in the same bottom-right corner the bulk bar's own bottom edge
      // occupies (see bulk-actions.css's clearance comment), so the two
      // must never show at once.
      onSelectionChange: (active) => {
        document.getElementById('txf-fab').style.display = active ? 'none' : '';
      },
    });

    document.getElementById('txt-select-all').addEventListener('change', (e) => {
      if (e.target.checked) BulkSelect.selectAllVisible(txtVisibleRowNumbers);
      else BulkSelect.deselectAllVisible(txtVisibleRowNumbers);
      renderList();
    });

    async function defaultLoad() {
      const res = await fetch('/api/transactions-list');
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      return ClearedToggle.applyPending(data.transactions);
    }

    // quiet: refetch and redraw in place, with no "Loading…" in between (the
    // list keeps its place and nothing blanks). Used after a save the server
    // couldn't describe row by row (split lines changed).
    async function loadTransactions(opts) {
      const listEl = document.getElementById('list');
      const quiet = !!(opts && opts.quiet);
      if (!quiet) {
        lstBatches.reset();
        listEl.innerHTML = '<div class="sub">Loading…</div>';
      }
      try {
        transactions = await (o.load || defaultLoad)();
        // Drops any selected rowNumber no longer present in the fresh data
        // (e.g. deleted by the bulk action that just triggered this reload,
        // or by something else entirely) -- see shared/bulk-actions.js's
        // persistence-decision comment.
        BulkSelect.pruneToExisting(transactions.map((t) => t.rowNumber));
        // A save may have moved the week's spending: refetch the budget.
        allowanceCache.clear();
        renderList();
      } catch (err) {
        if (quiet) { TransactionForm.toast(`Couldn’t refresh the list: ${err.message}`, 5000, null, { bad: true }); return; }
        listEl.innerHTML = `<span class="error">${err.message}</span>`;
      }
    }

    // A save from the Add/Edit form or an inline cell edit, with the row as
    // it is now (TransactionForm.savedRow): patch our copy and redraw only
    // what changed -- no refetch, no "Loading…". A row that stays where it
    // is gets its element swapped in place; one that moves (date, amount
    // under that sort, a filter it no longer matches) or is new goes
    // through renderList() from memory, which keeps the scroll position.
    // Then just that row blinks.
    function patchSavedRow(row, isEdit) {
      const n = row.rowNumber;
      let txn = transactions.find((t) => t.rowNumber === n);
      if (isEdit && !txn) { loadTransactions({ quiet: true }); return; }
      const dateMoved = !txn || txn.date !== row.date;
      if (txn) Object.assign(txn, row);
      else { txn = Object.assign({}, row); transactions.push(txn); }
      allowanceCache.clear(); // a save may have moved the week's spending
      renderList({ patch: { rowNumber: n, dateMoved } });
      flashRow(n);
    }

    // The blink: the edited row only, in whichever view is on screen.
    function flashRow(n) {
      const els = [
        txtTableBodyEl.querySelector(`tr[data-row="${n}"]`),
        document.querySelector(`#list .swx-wrap[data-row="${n}"] .txn-row`),
      ].filter(Boolean);
      els.forEach((el) => {
        el.classList.remove('row-saved');
        void el.offsetWidth; // restart the animation if it's still running
        el.classList.add('row-saved');
        el.addEventListener('animationend', () => el.classList.remove('row-saved'), { once: true });
      });
    }

    // Renders from the already-fetched `transactions` array -- called after
    // load, and again whenever the upcoming toggle flips, so switching it
    // doesn't need a refetch. Sorted descending by date so "today" is what
    // actually sits on top once future-dated rows are filtered out, rather
    // than trusting whatever order the API happens to return.
    // The card list's own "select all" scope (see renderList()), kept so a
    // single-row tick can refresh the link without a re-render.
    let lstVisibleRowNumbers = [];
    function lstUpdateSelectAllLink() {
      const listSelectAllRow = document.getElementById('list-select-all-row');
      const listSelectAllLink = document.getElementById('list-select-all-link');
      const rowNumbers = lstVisibleRowNumbers;
      if (!rowNumbers.length) {
        listSelectAllRow.style.display = 'none';
        return;
      }
      listSelectAllRow.style.display = 'flex';
      const allSelected = BulkSelect.isAllVisibleSelected(rowNumbers);
      listSelectAllLink.textContent = allSelected ? 'Deselect all' : `Select all (${rowNumbers.length})`;
      listSelectAllLink.onclick = () => {
        if (BulkSelect.isAllVisibleSelected(rowNumbers)) BulkSelect.deselectAllVisible(rowNumbers);
        else BulkSelect.selectAllVisible(rowNumbers);
        renderList();
      };
    }

    // One row ticked or unticked (checkbox in either view, or the S key).
    // Updates only what a single row's selection touches -- its checkboxes in
    // both views, the two "select all" controls and the bulk bar (toggle()
    // does that one) -- instead of renderList(), which rebuilt every row of
    // both views and made each tick take about a second.
    function toggleRowSelection(rowNumber) {
      BulkSelect.toggle(rowNumber);
      BulkSelect.syncRowChecks(rowNumber);
      txtUpdateSelectAllCheckbox();
      lstUpdateSelectAllLink();
    }

    let lstTodayStr = '';
    const lstBatches = RowBatches.create({
      container: document.getElementById('list'),
      html: (t, i, items) => lstRowHTML(t, i, items),
      wire: (els) => lstWireRows(els),
      key: (t) => t.rowNumber,
    });

    // One card's markup, with a date header above it when the date changes
    // (newest-first order only). lstBatches draws them a batch at a time.
    function lstRowHTML(t, i, items) {
      const todayStr = lstTodayStr;
      let html = '';
      const isUpcoming = t.date > todayStr;
      const label = dateLabel(t.date);
      if (lstSort !== 'amount' && (i === 0 || dateLabel(items[i - 1].date) !== label)) {
        html += `<div class="date-header ${isUpcoming ? 'upcoming' : ''}">${label}</div>`;
      }
      const isIncome = t.type === 'Income';
      const amountText = (isIncome ? '+' : '') + formatIDR(t.amount);
      // Issue #49: Confirm button sits under the amount for a pending row
      // -- see confirmPendingTransaction() and its click listener below.
      const confirmHtml = t.pending
        ? `<button type="button" class="txn-confirm-btn" data-row="${t.rowNumber}">Confirm</button>`
        : '';
      const checkedAttr = BulkSelect.isSelected(t.rowNumber) ? 'checked' : '';
      const locked = isLocked(t);
      const checkHtml = `<input type="checkbox" class="blk-check txn-row-check" data-row="${t.rowNumber}" ${checkedAttr} />`;
      const rowInner = `
          <label class="blk-row-check-wrap">${checkHtml}</label>
          <div class="txn-row-main">
            <div>
              <div class="txn-name">${Money.payee(t.payee)}</div>
              <div class="txn-meta">${lstMetaHTML(t, isUpcoming)}</div>
            </div>
            <div class="txn-amount-block">
              <div class="txn-amount ${isIncome ? 'income' : ''}">${amountText}</div>
              ${confirmHtml}
            </div>
          </div>
      `;
      const extraCls = o.rowClass ? o.rowClass(t, 'card') : '';
      html += SwipeActions.rowHTML(t.rowNumber, `txn-row ${extraCls} ${isUpcoming ? 'upcoming' : ''} ${t.pending ? 'pending' : ''}`, rowInner, ClearedToggle.isCleared(t), locked);
      return html;
    }

    // Listeners for cards just drawn (`els`: their top-level elements).
    function lstWireRows(els) {
      RowBatches.within(els, '.txn-row').forEach((row) => {
        row.addEventListener('click', () => {
          const rowNumber = parseInt(row.closest('.swx-wrap').dataset.row, 10);
          const txn = transactions.find((t) => t.rowNumber === rowNumber);
          if (txn) openRow(txn);
        });
      });

      // Row select (issue #78) -- stopPropagation keeps a checkbox tap from
      // also bubbling to the row's own click listener above (which would
      // open the full edit sheet), same convention as .txn-confirm-btn below.
      RowBatches.within(els, '.txn-row-check').forEach((cb) => {
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', () => {
          toggleRowSelection(parseInt(cb.dataset.row, 10));
        });
      });

      // Issue #49: stopPropagation keeps this from also bubbling up to the
      // row's own click listener above (which would open the full edit
      // sheet) -- same pattern as the desktop table's Confirm/Open buttons.
      RowBatches.within(els, '.txn-confirm-btn').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const rowNumber = parseInt(btn.dataset.row, 10);
          const txn = transactions.find((t) => t.rowNumber === rowNumber);
          if (!txn) return;
          btn.disabled = true;
          btn.textContent = 'Confirming…';
          try {
            await confirmPendingTransaction(txn);
          } catch (err) {
            alert(err.message);
            btn.disabled = false;
            btn.textContent = 'Confirm';
          }
        });
      });
    }

    // opts.patch ({ rowNumber, dateMoved }): see patchSavedRow() -- the one
    // row that changed; when the lists come out in the same order the views
    // swap just that row instead of redrawing.
    function renderList(opts) {
      const patch = opts && opts.patch;
      const listEl = document.getElementById('list');
      const todayStr = TransactionForm.todayISO();

      // The card list is rebuilt from scratch below, so any keyboard
      // highlight on it is gone -- reset the index rather than leave it
      // pointing at a detached row. Callers that need to keep the user's
      // place restore it afterwards via lstRestoreHighlightByRowNumber()
      // (or setLstHighlight() by index, after a delete), exactly as
      // renderTable()/txtRestoreHighlightByRowNumber do for the table.
      lstKbdHighlightIndex = -1;

      const sorted = [...transactions].sort((a, b) =>
        a.date < b.date ? 1 : a.date > b.date ? -1 : (b.rowNumber || 0) - (a.rowNumber || 0)
      );

      const upcomingCount = sorted.filter((t) => t.date > todayStr).length;
      upcomingToggleEl.hidden = !upcomingCount && !showUpcoming;
      upcomingToggleEl.setAttribute('aria-pressed', showUpcoming ? 'true' : 'false');
      upcomingLabelEl.textContent = `Upcoming ${upcomingCount}`;
      upcomingToggleEl.title = showUpcoming ? `Showing ${upcomingCount} upcoming` : `${upcomingCount} upcoming hidden`;

      // Issue #49 feedback follow-up: "Review Pending" is a mode switch, not
      // a show/hide filter like Upcoming -- so unlike Upcoming's toggle, this
      // button is hidden entirely when there's nothing to review (no pending
      // rows and not currently reviewing), rather than always showing with a
      // "No pending transactions" label. While actively reviewing, it stays
      // visible (and offers a way back out) even if the last pending row
      // gets confirmed mid-session. The filter itself is still shared by
      // both the mobile card list and the wide-viewport table -- both are
      // handed the same `visible` array.
      // A pending transaction dated in the future isn't due for review yet
      // (e.g. a scheduled/imported item for a date that hasn't happened) --
      // it doesn't count toward pendingCount, so a future-only pending set
      // doesn't pop the banner. It's still excluded from `visible` by the
      // Upcoming filter below unless the user has explicitly toggled
      // Upcoming on, at which point it's their call whether to see it.
      const pendingCount = sorted.filter((t) => t.pending && t.date <= todayStr).length;
      if (pendingCount || showPendingOnly) {
        pendingToggleEl.style.display = '';
        pendingToggleEl.classList.toggle('active', showPendingOnly);
        pendingLabelEl.textContent = showPendingOnly
          ? '← Back to all transactions'
          : `Review Pending (${pendingCount})`;
      } else {
        pendingToggleEl.style.display = 'none';
      }

      let visible = showUpcoming ? sorted : sorted.filter((t) => t.date <= todayStr);
      if (showPendingOnly) visible = visible.filter((t) => t.pending);
      // Kind chips count what Upcoming/Pending already let through, so each
      // number is what that chip would show.
      KindUI.updateCounts(document.getElementById('kind-filter'), visible);
      visible = visible.filter((t) => KindUI.matches(t, kindFilter));
      // Uncategorised count + statement-month options come from what Kind
      // let through, before the category / period filters narrow it.
      document.getElementById('tfl-uncat-count').textContent = String(visible.filter((t) => t.category === 'Uncategorised').length);
      uncatChipEl.setAttribute('aria-pressed', categoryFilter === '__uncat' ? 'true' : 'false');
      fillStmtSelect(visible);
      fillCycleSelect();
      paintDateInputs();
      paintPeriodChips();
      visible = visible.filter((t) => CategoryUI.matches(t, categoryFilter));
      const period = currentPeriod();
      visible = visible.filter((t) => Periods.matches(t, period) && (period.type !== 'stmt' || txtIsCardRow(t)));
      visible = visible.filter(rowMatchesExtras);
      const searchTerm = lstSearchEl.value.trim().toLowerCase();
      visible = visible.filter((t) => searchMatches(t, searchTerm));
      paintStrip(visible, searchTerm);

      // Wide-viewport table (issue #65) renders from the same
      // upcoming-filtered list as the mobile cards, then applies its own
      // column filters/sort on top -- see renderTable().
      renderTable(visible, patch);

      // Multi-row select + bulk actions (issue #78) -- the mobile list's own
      // "select all" scope, deliberately the Upcoming/Pending-filtered
      // `visible` list (this view's own idea of "currently shown"), not the
      // table's further-filtered txtVisibleRowNumbers.
      lstVisibleRowNumbers = visible.map((t) => t.rowNumber);
      lstUpdateSelectAllLink();

      if (TXN_WIDE.matches) {
        lstBatches.reset();
        listEl.innerHTML = '';
        return;
      }

      if (!visible.length) {
        lstBatches.reset();
        const filtered = kindFilter.length || categoryFilter || periodFilter || activeExtras().length || searchTerm;
        listEl.innerHTML = filtered
          ? `<div class="sub">No ${kindFilter.length ? kindFilter.join(' / ') + ' ' : ''}transactions match these filters.</div>`
          : `<div class="sub">${o.emptyText}</div>`;
        return;
      }

      // Card list order: newest first, or biggest amount first (then
      // newest) with no date headers -- each card shows its date instead.
      const cardList = lstSort === 'amount'
        ? [...visible].sort((a, b) => Math.abs(Number(b.amount) || 0) - Math.abs(Number(a.amount) || 0)
          || (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.rowNumber || 0) - (a.rowNumber || 0)))
        : visible;
      lstTodayStr = todayStr;
      const cardIndex = patch ? cardList.findIndex((t) => t.rowNumber === patch.rowNumber) : -1;
      const sameCards = !!patch && sameRows(lstBatches.items(), cardList);
      if (sameCards && cardIndex === -1) {
        // The row isn't in this list (a filter hides it, before and after).
      } else if (sameCards && (!patch.dateMoved || lstSort === 'amount')) {
        // Same cards in the same order, and the row's date header can't
        // have changed (its date didn't move, or there are no headers):
        // swap its card only. Not drawn yet: it reads the new data when it is.
        const old = listEl.querySelector(`.swx-wrap[data-row="${patch.rowNumber}"]`);
        if (old) {
          const holder = document.createElement('div');
          holder.innerHTML = lstRowHTML(cardList[cardIndex], cardIndex, cardList);
          const fresh = holder.querySelector('.swx-wrap');
          old.replaceWith(fresh);
          lstWireRows([fresh]);
        }
      } else {
        lstBatches.render(cardList);
      }

      SwipeActions.init(listEl, {
        getRow: (rowNumber) => transactions.find((t) => t.rowNumber === rowNumber),
        onDelete: deleteTransactionViaSwipe,
        onToggleClear: toggleCleared,
        instantClear: true,
        onError: (err) => alert(err.message),
      });
    }

    // Swipe-left delete: same endpoint/payload as the shared form's own
    // Delete link (transaction-form.js's handleDelete) -- confirmation is
    // handled by SwipeActions itself before this is ever called.
    async function deleteTransactionViaSwipe(txn) {
      if (isLocked(txn) && o.undoLocked) {
        await o.undoLocked(txn);
        await loadTransactions();
        return;
      }
      const res = await fetch('/api/transactions-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rowNumber: txn.rowNumber }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      await loadTransactions();
    }

    // A card's meta line (account, upcoming, pending) -- also used to
    // patch one card in place after an instant clear drops its pending tag.
    // No cleared/uncleared marker in this list: that's an account-level
    // reconciling concern, shown on the Account detail page instead.
    function lstMetaHTML(t, isUpcoming) {
      const metaBits = o.showAccount ? [t.sof] : [];
      // Sorted by amount there are no date headers: the date leads.
      if (lstSort === 'amount') metaBits.unshift(`<span class="lst-date">${dateLabel(t.date)}</span>`);
      if (o.cardBits) metaBits.push(...o.cardBits(t));
      if (isUpcoming) metaBits.push('<span class="upcoming-tag">upcoming</span>');
      if (t.pending) metaBits.push('<span class="pending-tag">pending</span>');
      return `${txnPillsHTML(t)} ${metaBits.join(' &middot; ')}`;
    }

    // Clear / unclear one row: the status cell, C on a row or card, and the
    // swipe all come here. Flips at once and saves in the background
    // (shared/cleared-toggle.js batches quick taps into one request); the
    // row is patched in place, never refetched or re-rendered. The row
    // keeps its place even under a Cleared filter or a sort by C, so it
    // doesn't jump away mid-statement -- it moves on the next re-render.
    function toggleCleared(txn) {
      ClearedToggle.toggle(txn, { onChange: patchClearedRow });
    }

    function patchClearedRow(txn, info) {
      if (o.onCleared) o.onCleared(txn, info);
      // A failed save that puts Pending back needs the Confirm buttons
      // and their listeners again -- rare, so just re-render.
      if (info.type === 'revert' && txn.pending) { renderList(); return; }
      // Keep the "Review Pending (n)" count honest without a re-render.
      if (!showPendingOnly) {
        const todayStr = TransactionForm.todayISO();
        const pendingCount = transactions.filter((t) => t.pending && t.date <= todayStr).length;
        if (pendingCount) pendingLabelEl.textContent = `Review Pending (${pendingCount})`;
        else pendingToggleEl.style.display = 'none';
      }
      const n = txn.rowNumber;
      const tr = txtTableBodyEl.querySelector(`tr[data-row="${n}"]`);
      if (tr) {
        const td = tr.querySelector('td.txt-status-col');
        td.innerHTML = ClearedToggle.markHTML(txn);
        if (info.type !== 'saved') ClearedToggle.pop(td.firstElementChild);
        if (!txn.pending) {
          tr.classList.remove('txt-pending-row');
          const pc = tr.querySelector('td.txt-pending-col');
          if (pc) pc.innerHTML = '';
        }
      }
      const wrap = document.querySelector(`#list .swx-wrap[data-row="${n}"]`);
      if (wrap) {
        SwipeActions.setCleared(wrap, ClearedToggle.isCleared(txn));
        const card = wrap.querySelector('.txn-row');
        if (card && !txn.pending && card.classList.contains('pending')) {
          card.classList.remove('pending');
          const btn = card.querySelector('.txn-confirm-btn');
          if (btn) btn.remove();
        }
        // The meta line can carry an "uncleared" tag (opts.cardBits).
        const meta = card && card.querySelector('.txn-meta');
        if (meta && info.type !== 'saved') meta.innerHTML = lstMetaHTML(txn, txn.date > TransactionForm.todayISO());
      }
    }

    upcomingToggleEl.addEventListener('click', () => {
      showUpcoming = !showUpcoming;
      renderList();
    });

    pendingToggleEl.addEventListener('click', () => {
      showPendingOnly = !showPendingOnly;
      renderList();
    });

    // Crossing 1024px swaps which view is on screen; build the new one.
    TXN_WIDE.addEventListener('change', () => { if (transactions.length) renderList(); });

    txtInitColumnControls();
    loadAccountFilterOptions();

    // Another set of rows (Account detail: another account). Filters,
    // search and Review Pending start clean; Upcoming stays as it was.
    function reset() {
      transactions = [];
      showPendingOnly = false;
      clearAllFilters();
    }

    return {
      reload: (opts2) => loadTransactions(opts2),
      handleSaved,
      reset,
      toggleCleared,
      render: () => renderList(),
      rows: () => transactions,
      listEl: document.getElementById('list'),
    };

  }

  global.TxnList = { mount };
})(window);
