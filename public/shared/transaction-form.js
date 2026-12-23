/* Shared "Add/Edit transaction" form, used by both the home page and the
 * Transactions page. Mount it once per page:
 *
 *   TransactionForm.mount(document.getElementById('txf-root'), {
 *     supportEditDelete: false,      // true on the Transactions page
 *     onSaved: (txn, isEdit) => {},  // called after a successful save
 *     onDeleted: (rowNumber) => {},  // called after a successful delete
 *   });
 *
 * Then open it with TransactionForm.open() (blank/add) or
 * TransactionForm.open(txn) (edit, when supportEditDelete is true), and
 * close it with TransactionForm.close().
 *
 * This is the ONE place the form's markup/behaviour lives -- editing this
 * file (and transaction-form.css) changes both pages at once. Every id/class
 * it creates is prefixed txf- so it can't collide with a host page's own
 * styles or ids.
 */
(function (global) {
  // Shared-secret guard for the write endpoints (see issue #30 / api/transactions-add.js).
  // This is NOT a real secret -- it ships in this public JS file to every
  // browser that loads the app, so anyone who inspects the page can read it.
  // It exists only so the API isn't wide open to blind/opportunistic traffic
  // (e.g. a scanner hitting the URL by chance); it does not stop someone who
  // actually looks at this file. Must match MNAB_WRITE_TOKEN in Vercel's
  // project env vars -- if you rotate one, rotate both and redeploy.
  const WRITE_TOKEN = '8b10b1f409aa31c1f25bf2890f69480a31e2cbe5639b0f8e';

  const FORM_HTML = `
    <button class="txf-fab" id="txf-fab" aria-label="Add transaction">+</button>
    <div class="txf-toast" id="txf-toast" role="status" aria-live="polite"><span class="txf-toast-msg" id="txf-toast-msg">Saved</span><span class="txf-toast-actions" id="txf-toast-actions"></span></div>

    <div class="txf-overlay" id="txf-overlay">
      <div class="txf-sheet" id="txf-sheet" role="dialog" aria-labelledby="txf-sheet-title">
        <div class="txf-sheet-header">
          <button type="button" class="txf-sheet-close" id="txf-sheet-close" aria-label="Close">&times;</button>
          <div class="txf-sheet-title" id="txf-sheet-title">Add transaction</div>
          <span class="txf-esc-hint" aria-hidden="true">Esc</span>
          <button type="button" class="txf-head-save" id="txf-save-btn">Save</button>
        </div>

        <div class="txf-body" id="txf-body">
        <div class="txf-toggle-row txf-type-row" id="txf-type-toggle" role="group" aria-label="Type">
          <button type="button" class="txf-toggle-btn" data-type="Expense">Expense</button>
          <button type="button" class="txf-toggle-btn" data-type="Income">Income</button>
          <button type="button" class="txf-toggle-btn" data-type="Transfer" id="txf-type-transfer-btn">Transfer</button>
        </div>

        <label class="txf-amount-block" for="txf-f-amount">
          <div class="txf-amount-label">Amount</div>
          <div class="txf-amount-row">
            <span class="txf-amount-currency" id="txf-amount-currency">Rp</span>
            <input id="txf-f-amount" class="txf-amount-input" type="text" inputmode="numeric" placeholder="0" autocomplete="off" />
          </div>
          <div class="txf-amount-rule"></div>
        </label>

        <div id="txf-payee-group">
        <label class="txf-field-label" for="txf-f-payee">Payee</label>
        <div class="txf-payee-row">
          <input id="txf-f-payee" class="txf-field txf-payee-input" type="text" placeholder="Who did you pay?" autocomplete="off" autocapitalize="words" enterkeyhint="done" />
          <div class="txf-loc-control">
            <button type="button" class="txf-loc-toggle" id="txf-loc-toggle" title="Save this location for this payee" aria-label="Save this location for this payee" style="display:none;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s-7-6.1-7-11.5A7 7 0 0 1 19 9.5C19 14.9 12 21 12 21Z"/><circle cx="12" cy="9.5" r="2.3"/></svg>
            </button>
            <div class="txf-loc-dist" id="txf-loc-dist"></div>
          </div>
        </div>
        <div class="txf-payee-sugg" id="txf-payee-sugg" aria-label="Payee suggestions"></div>
        <div class="txf-loc-hint" id="txf-loc-hint" style="display:none;"></div>
        </div>

        <div class="txf-bill-suggest" id="txf-bill-suggest" style="display:none;"></div>

        <div class="txf-chips" id="txf-chips">
          <button type="button" class="txf-chip" data-panel="account"><span class="txf-chip-label">Account</span><span class="txf-chip-value"></span></button>
          <button type="button" class="txf-chip" data-panel="date"><span class="txf-chip-label">Date</span><span class="txf-chip-value"></span></button>
          <button type="button" class="txf-chip" data-panel="category"><span class="txf-chip-label">Category</span><span class="txf-chip-value"></span></button>
          <button type="button" class="txf-chip" data-panel="more"><span class="txf-chip-label">More</span><span class="txf-chip-value"></span></button>
        </div>

        <div id="txf-form-error" class="txf-error" role="alert" style="display:none;"></div>
        </div>

        <div class="txf-tray" id="txf-tray" data-panel="keypad">
          <div class="txf-tray-head">
            <span class="txf-tray-title" id="txf-tray-title">Amount</span>
            <button type="button" class="txf-tray-done" id="txf-tray-done">Done</button>
          </div>
          <div class="txf-tray-body" id="txf-tray-body">

            <section class="txf-panel txf-panel-keypad" data-panel="keypad" aria-label="Amount keypad">
              <div class="txf-keypad" id="txf-keypad">
                <button type="button" data-key="1">1</button><button type="button" data-key="2">2</button><button type="button" data-key="3">3</button>
                <button type="button" data-key="4">4</button><button type="button" data-key="5">5</button><button type="button" data-key="6">6</button>
                <button type="button" data-key="7">7</button><button type="button" data-key="8">8</button><button type="button" data-key="9">9</button>
                <button type="button" data-key="000">000</button><button type="button" data-key="0">0</button><button type="button" data-key="del" aria-label="Delete digit">&#9003;</button>
              </div>
            </section>

            <section class="txf-panel" data-panel="account" aria-label="Account">
              <div class="txf-acct-tabs" id="txf-acct-tabs" role="tablist">
                <button type="button" role="tab" data-step="from"><span class="txf-acct-tab-l"></span><span class="txf-acct-tab-v"></span></button>
                <button type="button" role="tab" data-step="to"><span class="txf-acct-tab-l"></span><span class="txf-acct-tab-v"></span></button>
              </div>
              <label class="txf-field-label" id="txf-sof-label" for="txf-f-sof">Account</label>
              <div class="txf-opt-list" id="txf-sof-list" role="listbox" aria-labelledby="txf-sof-label"></div>
              <select id="txf-f-sof" class="txf-field txf-native-sof"></select>

              <div id="txf-transfer-to-group" style="display:none;">
                <label class="txf-field-label" id="txf-to-label" for="txf-f-to">To account</label>
                <div class="txf-opt-list" id="txf-to-list" role="listbox" aria-labelledby="txf-to-label"></div>
                <select id="txf-f-to" class="txf-field txf-native-sof"></select>
              </div>

              <div class="txf-pair-block" id="txf-pair-block" style="display:none;">
                <div class="txf-pair-title" id="txf-pair-title"></div>
                <div id="txf-pair-list"></div>
              </div>
              <div class="txf-transfer-hint" id="txf-transfer-hint" style="display:none;"></div>
              <div class="txf-invest" id="txf-invest" style="display:none;">
                <label class="txf-invest-check"><input type="checkbox" id="txf-invest-on" checked /><span id="txf-invest-title"></span></label>
                <div class="txf-row-2" id="txf-invest-units-row">
                  <div>
                    <label class="txf-field-label" for="txf-invest-units">Units</label>
                    <input id="txf-invest-units" class="txf-field" inputmode="decimal" autocomplete="off" placeholder="0,00" />
                  </div>
                  <div>
                    <label class="txf-field-label" for="txf-invest-price">Price per unit</label>
                    <input id="txf-invest-price" class="txf-field" inputmode="decimal" autocomplete="off" placeholder="optional" />
                  </div>
                </div>
              </div>
              <div class="txf-billed-check" id="txf-billed-check"></div>
            </section>

            <section class="txf-panel" data-panel="date" aria-label="Date">
              <div class="txf-quick-dates" id="txf-quick-dates"></div>
              <div class="txf-date-rows">
                <label class="txf-date-row">
                  <span>Other date</span>
                  <span class="txf-date-row-val" id="txf-other-date-val">Pick &#8250;</span>
                  <input type="date" class="txf-other-date-input" id="txf-other-date-input" aria-label="Other date" />
                </label>
                <div id="txf-month-steps"></div>
              </div>
              <div class="txf-row-2">
                <div>
                  <label class="txf-field-label" for="txf-f-date">Date</label>
                  <input id="txf-f-date" class="txf-field" type="date" />
                </div>
                <div class="txf-month-native">
                  <label class="txf-field-label" id="txf-month-label" for="txf-f-month">Billing month</label>
                  <input id="txf-f-month" class="txf-field" type="month" />
                </div>
              </div>
              <div class="txf-row-2 txf-month-native" id="txf-to-month-row" style="display:none;">
                <div></div>
                <div>
                  <label class="txf-field-label" id="txf-to-month-label" for="txf-f-to-month">To billing month</label>
                  <input id="txf-f-to-month" class="txf-field" type="month" />
                </div>
              </div>
            </section>

            <section class="txf-panel" data-panel="category" aria-label="Category">
              <div class="txf-cat-group" id="txf-cat-group" style="display:none;">
                <div class="txf-cat-head">
                  <label class="txf-field-label" for="txf-cat-btn" id="txf-cat-label">Category</label>
                  <button type="button" class="txf-link-btn" id="txf-split-toggle" style="display:none;">Split</button>
                </div>
                <div id="txf-cat-single">
                  <div class="txf-cat-grid" id="txf-cat-grid"></div>
                  <button type="button" class="txf-cat-btn" id="txf-cat-btn" aria-haspopup="dialog"></button>
                  <div class="txf-kind-hint" id="txf-cat-hint"></div>
                  <label class="txf-cat-remember" id="txf-cat-remember" style="display:none;">
                    <input type="checkbox" id="txf-cat-remember-cb" />
                    <span id="txf-cat-remember-text"></span>
                  </label>
                </div>
                <div class="txf-split" id="txf-split" style="display:none;">
                  <div id="txf-split-lines"></div>
                  <div class="txf-split-foot">
                    <button type="button" class="txf-link-btn" id="txf-split-add">+ Add line</button>
                    <button type="button" class="txf-link-btn" id="txf-split-add-transfer">+ Transfer</button>
                    <span class="txf-split-left" id="txf-split-left" aria-live="polite"></span>
                  </div>
                </div>
              </div>
            </section>

            <section class="txf-panel" data-panel="more" aria-label="More">
              <div class="txf-kind-group" id="txf-kind-group" style="display:none;">
                <label class="txf-field-label">Kind</label>
                <div class="txf-kind-static" id="txf-kind-static" style="display:none;"></div>
                <div class="txf-toggle-row txf-kind-toggle" id="txf-kind-toggle">
                  <button type="button" class="txf-toggle-btn" data-kind="Variable">Variable</button>
                  <button type="button" class="txf-toggle-btn" data-kind="Fixed">Fixed</button>
                  <button type="button" class="txf-toggle-btn" data-kind="Transfer" style="display:none;">Transfer</button>
                </div>
                <div class="txf-kind-hint" id="txf-kind-hint"></div>
              </div>

              <div class="txf-steal-group" id="txf-steal-group" style="display:none;">
                <label class="txf-spread-toggle">
                  <input type="checkbox" id="txf-steal-cb" />
                  <span>From the hole</span>
                </label>
                <div class="txf-kind-hint" id="txf-steal-hint"></div>
              </div>

              <div class="txf-spread-group" id="txf-spread-group" style="display:none;">
                <label class="txf-spread-toggle">
                  <input type="checkbox" id="txf-spread-cb" />
                  <span id="txf-spread-label">Add to weekly budget</span>
                </label>
                <div class="txf-spread-row" id="txf-spread-row">
                  <span>Spread over</span>
                  <button type="button" class="txf-step-btn" data-spread-step="-1" aria-label="Fewer weeks">&minus;</button>
                  <span class="txf-spread-n" id="txf-spread-n" aria-live="polite">4</span>
                  <button type="button" class="txf-step-btn" data-spread-step="1" aria-label="More weeks">+</button>
                  <span id="txf-spread-unit">weeks</span>
                </div>
                <div class="txf-kind-hint" id="txf-spread-hint"></div>
              </div>

              <label class="txf-field-label" for="txf-f-notes">Notes</label>
              <input id="txf-f-notes" class="txf-field" type="text" placeholder="Optional" enterkeyhint="done" />

              <div class="txf-toggle-row" id="txf-status-toggle" role="group" aria-label="Status">
                <button type="button" class="txf-toggle-btn" data-status="Uncleared">Uncleared</button>
                <button type="button" class="txf-toggle-btn" data-status="Cleared">Cleared</button>
              </div>

              <a class="txf-rule-link" id="txf-rule-link" href="/payees/?tab=rules" style="display:none;">Make a rename rule</a>
              <button type="button" class="txf-delete-link" id="txf-delete-link">Delete transaction</button>
            </section>
          </div>
        </div>

        <div class="txf-foot" id="txf-foot">
          <button type="button" class="txf-save-btn" id="txf-save-next">Save &amp; add another <kbd>&#8629;</kbd></button>
          <button type="button" class="txf-save-close" id="txf-save-close">Save &amp; close <kbd>Ctrl &#8629;</kbd></button>
        </div>
      </div>
    </div>
  `;

  // Local-date "YYYY-MM-DD", not UTC -- toISOString() converts to UTC first,
  // which silently shifts the date back a day for any positive UTC offset
  // (e.g. WIB/UTC+7). Every date string in this module goes through this
  // instead of toISOString().
  function todayISO() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function monthValue(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }

  // Same "is this a credit card?" check used everywhere else in the app
  // (accounts/index.html's isCredit, getCashAccounts(), etc.) -- centralized
  // here so guessBillingMonth() and every page that calls it agree on what
  // counts as a cash account. Blank/unknown type reads as cash, matching
  // that existing convention.
  function isCashAccountType(type) {
    return !(type || '').toLowerCase().includes('credit');
  }

  // Billing-month pre-fill. Only credit cards have billing months (a card
  // statement is worked out from its rows' Month, api/_lib/statements.js);
  // cash, bank and investment rows leave Month blank, so this returns ''
  // for them. On a card: day 1-12 -> that month, 13+ -> the next (snap to
  // day 1 before moving the month, or Aug 31 rolls into October). Always
  // editable; a "touched" flag stops it overwriting a hand-picked month.
  function guessBillingMonth(dateStr, isCash) {
    if (isCash || !dateStr) return '';
    const d = new Date(dateStr + 'T00:00:00');
    const day = d.getDate();
    d.setDate(1);
    if (day > 12) d.setMonth(d.getMonth() + 1);
    return monthValue(d);
  }

  function digitsOnly(str) {
    return (str || '').replace(/[^\d]/g, '');
  }
  function formatAmountDisplay(digits) {
    return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }

  // Great-circle distance in km -- used only to rank the Payee datalist by
  // proximity (see issue #52), not for anything precision-sensitive.
  function haversineKm(a, b) {
    const R = 6371;
    const toRad = (v) => (v * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  let state = null; // set up on mount()
  let payeeCache = []; // last-fetched [{name, lat, lon}], re-sorted as location becomes available
  let locRequestToken = 0; // invalidates a stale getCurrentPosition callback after the sheet is closed/reopened

  function setToggle(groupId, attr, value) {
    document.querySelectorAll(`#${groupId} .txf-toggle-btn`).forEach((b) => {
      b.classList.toggle('active', b.dataset[attr] === value);
    });
  }
  function getToggle(groupId, attr) {
    const active = document.querySelector(`#${groupId} .txf-toggle-btn.active`);
    return active ? active.dataset[attr] : null;
  }

  function resizeAmountInput() {
    state.amountInput.style.width = (state.amountInput.value.length + 1) + 'ch';
  }
  function updateAmountColor() {
    const type = getToggle('txf-type-toggle', 'type');
    // A transfer is neither spending nor income -- money just moves between
    // two of your own accounts -- so it gets the neutral text colour.
    const color = type === 'Transfer' ? 'var(--text)' : (type === 'Income' ? 'var(--accent)' : 'var(--negative)');
    state.amountInput.style.color = color;
    state.amountCurrency.style.color = color;
  }

  // ms: how long it stays (default 1.4s; 0 = until replaced). actions:
  // [{ label, run }] buttons (Undo, Retry, Edit); a toast with actions takes
  // taps. opts.bad colours the message as an error.
  function showToast(msg, ms, actions, opts) {
    if (!state || !state.toast) return;
    state.toastMsg.textContent = msg;
    state.toastActions.innerHTML = '';
    const acts = actions || [];
    acts.forEach((a) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      b.addEventListener('click', () => { hideToast(); a.run(); });
      state.toastActions.appendChild(b);
    });
    state.toastHasActions = acts.length > 0;
    state.toast.classList.toggle('txf-toast-act', acts.length > 0);
    state.toast.classList.toggle('txf-toast-bad', !!(opts && opts.bad));
    state.toast.classList.add('show');
    clearTimeout(state.toastTimer);
    if (ms !== 0) state.toastTimer = setTimeout(hideToast, ms || 1400);
  }
  function hideToast() {
    clearTimeout(state.toastTimer);
    state.toast.classList.remove('show');
    state.toastHasActions = false;
  }

  async function loadAccounts() {
    const sofEl = state.sofEl;
    try {
      const res = await fetch('/api/accounts-list');
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      state.accountsCache = data.accounts || [];
      sofEl.innerHTML = data.accounts.map((a) => `<option value="${a.name}">${a.name}</option>`).join('');
      // An edit sheet opened before this resolved couldn't know which
      // accounts are cards yet -- re-check now that it can.
      if (state.overlay.classList.contains('open')) {
        if (state.editingTxn) state.sofEl.value = state.editingTxn.sof;
        else if (state.prefillSof) state.sofEl.value = state.prefillSof;
        if (isTransferMode()) applyTypeMode();
        if (state.panel === 'account') renderSofList();
        if (splitActive()) renderSplit(); // transfer lines list the accounts
        renderChips();
      }
    } catch (err) {
      sofEl.innerHTML = '<option value="">Error loading accounts</option>';
    }
  }

  // ── Convert to transfer ─────────────────────────────────────────────────
  // An imported bank row is often only ONE half of a move between two of
  // the user's own accounts -- EmailImport.gs can only ever log an OCBC
  // "transfer to other bank" or "Successful Bill Payment" as a plain
  // Expense, or an incoming transfer as a plain Income. Tapping Transfer on
  // the Edit sheet converts THAT row into one leg of a Transfer=TRUE pair:
  // an Expense row is the "from" leg, an Income row the "to" leg, and the
  // other select picks the other account. The other leg is either written
  // fresh, or -- when the other half was imported separately -- an existing
  // row there is linked into the pair instead of duplicating it (the pair
  // block lists likely candidates: same amount, opposite type, within a
  // week). See api/reconcile.js's actionConvertToTransfer.
  //
  // A cash/bank -> credit card conversion is a card payment (this replaces
  // the old "Convert to card payment" link): the Billing month field becomes
  // the card statement being paid (the card leg gets it, same as Add Payment),
  // and that statement counts as Paid once its card payments cover it
  // (worked out from transactions, see api/_lib/statements.js).
  function canConvertToTransfer() {
    const txn = state.editingTxn;
    if (!txn || !state.options.supportEditDelete) return false;
    if (txn.split && (txn.split.lines || []).some((l) => l.transferAccount)) return false; // part of it already is one
    return !txn.transfer && !txn.paymentId;
  }

  function isConvertMode() {
    return state.editingRow !== null && !!state.editingTxn && isTransferMode();
  }

  // The edited row keeps its own Expense/Income type -- that's what decides
  // which side of the transfer it is.
  function convertThisIsFrom() {
    return state.convertBaseType !== 'Income';
  }

  function convertAccounts() {
    const thisAcct = accountByName(state.sofEl.value);
    const otherAcct = accountByName(state.transferToEl.value);
    return convertThisIsFrom()
      ? { from: thisAcct, to: otherAcct }
      : { from: otherAcct, to: thisAcct };
  }

  // Same rule as the server: money leaving a cash/bank account for a card.
  function isConvertCardPayment() {
    if (!isConvertMode() || !state.transferToEl.value) return false;
    const { from, to } = convertAccounts();
    if (!from || !to) return false;
    return isCashAccountType(from.type) && !isCashAccountType(to.type);
  }

  // Same default as the Accounts page's Add Payment / api actionPayCard:
  // the CARD's statement-month guess for the payment date, minus one -- a
  // payment made now normally pays the prior, already-closed statement.
  function guessPaidStatementMonth(dateStr) {
    if (!dateStr) return '';
    const guess = guessBillingMonth(dateStr, false); // card rule, deliberately
    const d = new Date(guess + '-01T00:00:00');
    d.setMonth(d.getMonth() - 1); // day already 1 -- no overflow
    return monthValue(d);
  }

  function formatRp(n) {
    return Money.full(Math.abs(n), { reveal: true });
  }

  // dd/mm/yyyy -- the project's display convention for dates.
  function formatDateDMY(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '');
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Card payment: the Billing month field is relabelled "Card statement
  // month" and pre-filled with the paid-statement guess; the row's own
  // saved month is remembered and put back if the conversion stops being a
  // card payment (other account changed, or Type toggled away).
  function applyConvertMonths() {
    const card = isConvertCardPayment();
    if (card) {
      if (!state.statementMonthApplied) {
        state.monthBeforeStatement = state.monthInput.value;
        state.monthInput.value = guessPaidStatementMonth(state.dateInput.value) || state.monthInput.value;
        state.statementMonthApplied = true;
        state.statementMonthTouched = false;
      }
      state.monthLabel.textContent = 'Card statement month';
      state.toMonthRow.style.display = 'none';
    } else {
      restoreStatementMonth();
      state.monthLabel.textContent = 'Billing month';
      const other = state.transferToEl.value;
      state.toMonthRow.style.display = other ? '' : 'none';
      state.toMonthLabel.textContent = other ? `${other} billing month` : 'Other billing month';
    }
  }

  function restoreStatementMonth() {
    if (!state.statementMonthApplied) return;
    state.monthInput.value = state.monthBeforeStatement;
    state.statementMonthApplied = false;
  }

  function visibleCandidates() {
    const other = state.transferToEl.value;
    return other ? state.candidates.filter((c) => c.sof === other) : state.candidates;
  }

  // When the chosen other account has candidates and the user hasn't said
  // "add a new entry instead" for it, pre-pick the closest one -- writing a
  // duplicate of a row that's already there is the worse mistake, and the
  // pick is shown plainly with a one-tap opt-out.
  function autoPickLink() {
    const other = state.transferToEl.value;
    if (state.linkRow && state.linkRow.sof !== other) state.linkRow = null;
    if (!other || state.linkRow || state.pairDeclined.has(other)) return;
    const first = state.candidates.find((c) => c.sof === other);
    if (first) setLinkRow(first);
  }

  function setLinkRow(cand) {
    state.linkRow = cand || null;
    // A linked row already has its own billing month -- use it as the
    // other-leg month unless the user set that field by hand.
    if (cand && cand.month && !state.toMonthTouched && !toAccountIsCash()) state.toMonthInput.value = cand.month;
    if (!cand && !state.toMonthTouched) refreshToMonthGuess();
  }

  function renderPairBlock() {
    const list = visibleCandidates();
    if (!isConvertMode() || !list.length) {
      state.pairBlock.style.display = 'none';
      state.pairList.innerHTML = '';
      return;
    }
    const other = state.transferToEl.value;
    const otherType = convertThisIsFrom() ? 'income' : 'expense';
    state.pairTitle.textContent = other
      ? `Already imported on ${other}? Link it instead of adding a new ${otherType}:`
      : `Possible other half found (same amount, ${otherType}):`;
    const linked = state.linkRow ? state.linkRow.rowNumber : null;
    let html = list.map((c) => `
      <button type="button" class="txf-pair-opt${c.rowNumber === linked ? ' active' : ''}" data-row="${c.rowNumber}" aria-pressed="${c.rowNumber === linked}">
        <div class="txf-pair-opt-main">${escapeHtml(c.payee || '(no payee)')}</div>
        <div class="txf-pair-opt-meta">${escapeHtml(c.sof)} · ${escapeHtml(formatDateDMY(c.date))} · ${escapeHtml(formatRp(c.amount))}${c.notes ? ' · ' + escapeHtml(c.notes) : ''}</div>
      </button>`).join('');
    if (other) {
      html += `<button type="button" class="txf-pair-opt txf-pair-opt-new${linked ? '' : ' active'}" data-row="" aria-pressed="${!linked}">No — add a new ${otherType} on ${escapeHtml(other)}</button>`;
    }
    state.pairList.innerHTML = html;
    state.pairBlock.style.display = 'block';
  }

  function onPairClick(e) {
    const btn = e.target.closest('.txf-pair-opt');
    if (!btn) return;
    state.formError.style.display = 'none';
    const rn = btn.dataset.row ? parseInt(btn.dataset.row, 10) : null;
    if (!rn) {
      state.pairDeclined.add(state.transferToEl.value);
      setLinkRow(null);
    } else {
      const cand = state.candidates.find((c) => c.rowNumber === rn);
      if (!cand) return;
      state.pairDeclined.delete(cand.sof);
      if (state.transferToEl.value !== cand.sof) {
        state.transferToEl.value = cand.sof;
      }
      setLinkRow(cand);
    }
    refreshConvertUI();
  }

  function updateConvertHint() {
    const other = state.transferToEl.value;
    if (!other) {
      state.transferHintEl.innerHTML = '';
      state.transferHintEl.style.display = 'none';
      return;
    }
    const here = state.sofEl.value;
    const out = convertThisIsFrom();
    const word = isConvertCardPayment() ? 'Payment' : 'Transfer';
    const lines = [
      `This entry stays on <b>${escapeHtml(here)}</b> as the money ${out ? 'going out' : 'coming in'}, renamed <b>${escapeHtml(`${word} ${out ? 'to' : 'from'} ${other}`)}</b>.`,
    ];
    if (state.linkRow) {
      lines.push(`It’s paired with the existing <b>${escapeHtml(other)}</b> entry from ${escapeHtml(formatDateDMY(state.linkRow.date))} — nothing new is added.`);
    } else {
      lines.push(`A matching ${out ? 'income' : 'expense'} is added to <b>${escapeHtml(other)}</b>.`);
    }
    lines.push(isConvertCardPayment()
      ? 'Both are marked as a card payment, so this no longer counts as spending.'
      : `Both are marked as a transfer, so this no longer counts as ${out ? 'spending' : 'income'}.`);
    state.transferHintEl.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
    state.transferHintEl.style.display = 'block';
  }

  // Read-only: for a card payment, shows what's still owed on the card's
  // statement for that month (worked out from transactions, see
  // api/_lib/statements.js) next to this row's amount, as a sanity check
  // that the right card/month is picked. Same endpoint the Add Payment form
  // pre-fills from. Guarded by a request token so a slow answer for a
  // previous pick is dropped.
  let billedRequestToken = 0;
  async function refreshBilledCheck() {
    const token = ++billedRequestToken;
    const el = state.billedEl;
    el.className = 'txf-billed-check';
    if (!isConvertCardPayment()) { el.textContent = ''; return; }
    const card = convertAccounts().to.name;
    const month = state.monthInput.value;
    if (!month) { el.textContent = ''; return; }
    el.textContent = 'Checking statement…';
    try {
      const res = await fetch('/api/reconcile?action=billed-amount&cardAccount=' + encodeURIComponent(card) + '&month=' + encodeURIComponent(month));
      const data = await res.json();
      if (token !== billedRequestToken) return;
      if (data.error) throw new Error(data.error);
      if (!data.found) {
        const st = data.statement;
        if (st && st.status === 'open') el.textContent = `${card}'s ${month} statement is still open (closes ${formatDateDMY(st.closeDate)}).`;
        else if (st && st.status === 'paid') el.textContent = `${card}'s ${month} statement is already paid.`;
        else el.textContent = `Nothing owed on ${card}'s ${month} statement.`;
        return;
      }
      const paid = Number(digitsOnly(state.amountInput.value)) || 0;
      const diff = paid - data.amount;
      if (Math.abs(diff) < 0.5) {
        el.textContent = `Statement has ${formatRp(data.amount)} to pay — matches, it'll count as Paid.`;
        el.classList.add('match');
      } else if (diff > 0) {
        el.textContent = `Statement has ${formatRp(data.amount)} to pay — this is ${formatRp(diff)} more; it'll count as Paid.`;
        el.classList.add('match');
      } else {
        el.textContent = `Statement has ${formatRp(data.amount)} to pay — this is ${formatRp(-diff)} short, so it stays unpaid.`;
        el.classList.add('mismatch');
      }
    } catch (err) {
      if (token === billedRequestToken) el.textContent = '';
    }
  }

  // Asks the server for rows that look like this one's other half. Re-run
  // when the amount or date changes (debounced); guarded by a token.
  let candidatesToken = 0;
  let candidatesTimer = null;
  async function fetchCandidates() {
    const token = ++candidatesToken;
    const amount = digitsOnly(state.amountInput.value);
    const date = state.dateInput.value;
    if (!isConvertMode() || !amount || !date) {
      state.candidates = [];
      refreshConvertUI();
      return;
    }
    const qs = new URLSearchParams({
      action: 'transfer-candidates',
      rowNumber: String(state.editingRow),
      account: state.sofEl.value,
      type: state.convertBaseType,
      amount,
      date,
    });
    try {
      const res = await fetch('/api/reconcile?' + qs.toString());
      const data = await res.json();
      if (token !== candidatesToken || !isConvertMode()) return;
      if (data.error) throw new Error(data.error);
      state.candidates = data.candidates || [];
    } catch (err) {
      if (token !== candidatesToken) return;
      state.candidates = []; // best-effort -- converting still works, it just writes a new leg
    }
    // Drop a link that no longer qualifies (amount/date edited since).
    if (state.linkRow && !state.candidates.some((c) => c.rowNumber === state.linkRow.rowNumber)) setLinkRow(null);
    refreshConvertUI();
  }
  function scheduleCandidates() {
    if (!isConvertMode()) return;
    clearTimeout(candidatesTimer);
    candidatesTimer = setTimeout(fetchCandidates, 400);
  }

  // Re-derives everything the convert mode shows from the current picks.
  function refreshConvertUI() {
    if (!isConvertMode()) return;
    autoPickLink();
    applyConvertMonths();
    renderPairBlock();
    updateConvertHint();
    refreshBilledCheck();
    state.saveBtn.textContent = isConvertCardPayment() ? 'Convert to card payment' : 'Convert to transfer';
    renderInvest();
    syncFooter();
  }

  async function handleConvertSave() {
    const card = isConvertCardPayment();
    const payload = {
      action: 'convert-to-transfer',
      rowNumber: state.editingRow,
      sof: state.sofEl.value,
      type: state.convertBaseType,
      otherAccount: state.transferToEl.value,
      payee: state.payeeEl.value.trim(),
      amount: digitsOnly(state.amountInput.value),
      date: state.dateInput.value,
      month: state.monthInput.value,
      otherMonth: card ? state.monthInput.value : state.toMonthInput.value,
      cleared: getToggle('txf-status-toggle', 'status'),
      notes: state.notesEl.value.trim(),
      linkRowNumber: state.linkRow ? state.linkRow.rowNumber : null,
      investment: investPayload(),
    };
    const err = (msg, focusEl) => {
      state.formError.textContent = msg;
      state.formError.style.display = 'block';
      if (focusEl) focusField(focusEl);
    };
    if (payload.investment && payload.investment.error) { showInvestField(); return err(payload.investment.error); }
    if (!payload.otherAccount) {
      return err(`Choose the account this ${convertThisIsFrom() ? 'went to' : 'came from'}.`, state.transferToEl);
    }
    if (payload.otherAccount === payload.sof) return err('From and To must be different accounts.');
    if (card) {
      if (!payload.month) return err('Amount, date and card statement month are required.');
    } else {
      // A month only on a card leg.
      if (currentSofIsCash()) payload.month = '';
      if (toAccountIsCash()) payload.otherMonth = '';
      if ((!currentSofIsCash() && !payload.month) || (!toAccountIsCash() && !payload.otherMonth)) {
        return err('Pick the card’s billing month.');
      }
    }
    if (!payload.amount || Number(payload.amount) <= 0 || !payload.date) {
      return err('Amount and date are required.');
    }
    if (state.linkRow && Math.abs(Number(payload.amount) - state.linkRow.amount) >= 0.5) {
      return err(`The amount no longer matches the ${payload.otherAccount} entry you linked.`);
    }

    setSaving(true);
    state.formError.style.display = 'none';
    try {
      const res = await fetch('/api/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mnab-Token': WRITE_TOKEN },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      close();
      if (data.cardPayment) showToast(data.statementPaid ? 'Card payment saved · statement Paid' : 'Converted to card payment');
      else showToast(...investToast(data, data.linked ? 'Linked as a transfer' : 'Converted to transfer'));
      if (typeof state.options.onSaved === 'function') state.options.onSaved(payload, true);
    } catch (e) {
      err(e.message);
    } finally {
      setSaving(false);
    }
  }

  // ── Fixed / Variable (Debt Exit plan, WS1) ──────────────────────────────
  // Expense rows only -- Income and Transfer are their own kinds. The server
  // decides the stored Kind with the rules in api/_lib/kinds.js; this only
  // previews them, so the toggle shows what will be saved:
  //   - a hand-picked Kind (Kind Rule "manual") always shows as picked
  //   - linked to a bill (Bill ID / Source ID, IB-n) or an "Auto-insert"
  //     row -> Fixed
  //   - the payee's Kind on the Payees tab -> that
  //   - otherwise Variable, which is what the weekly allowance counts.
  // A Kind is only sent when the person touched the toggle (kindTouched),
  // and a Bill ID only when the link changed -- so an edit that never
  // looks at either leaves the row's existing choice alone.
  let billRegistry = []; // [{id, name, amount, isActive}] from ?action=registry

  async function loadBillRegistry() {
    try {
      const res = await fetch('/api/installments-summary?action=registry');
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      billRegistry = data.bills || [];
      if (state.overlay.classList.contains('open')) renderKind();
    } catch (err) {
      // Silent -- the suggestion is a nice-to-have; Fixed/Variable still works.
    }
  }

  // Same matching as suggestBills() in api/_lib/kinds.js: the payee names
  // the bill and the amount is within 1% or Rp 1.000.
  function nameTokens(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function namesMatch(payee, billName) {
    const p = nameTokens(payee);
    const b = nameTokens(billName);
    if (!p || !b) return false;
    if (p === b) return true;
    const shorter = p.length <= b.length ? p : b;
    const longer = p.length <= b.length ? b : p;
    if (shorter.length < 3) return false;
    return (' ' + longer + ' ').includes(' ' + shorter + ' ');
  }
  function amountsClose(a, b) {
    const x = Number(a);
    const y = Number(b);
    if (!(x > 0) || !(y > 0)) return false;
    return Math.abs(x - y) <= Math.max(y * 0.01, 1000);
  }
  function suggestedBill() {
    const payee = state.payeeEl.value.trim();
    const amount = Number(digitsOnly(state.amountInput.value));
    const hits = billRegistry
      .filter((b) => b.id && b.isActive && !state.billDismissed.has(b.id) && namesMatch(payee, b.name) && amountsClose(amount, b.amount))
      .sort((a, b) => Math.abs(a.amount - amount) - Math.abs(b.amount - amount));
    return hits[0] || null;
  }
  function billById(id) {
    return billRegistry.find((b) => b.id === id) || null;
  }

  // Editing the paying leg of a transfer into an investment account: its
  // Kind is Variable (rule "invest") or Transfer, picked here.
  function investLegEdit() {
    const txn = state.editingRow !== null ? state.editingTxn : null;
    return !!(txn && txn.transfer && txn.investOut && !isTransferMode());
  }
  function autoKind() {
    if (investLegEdit()) return { kind: 'Variable', rule: 'invest' };
    if (state.billId) return { kind: 'Fixed', rule: 'bill' };
    if (/^\s*auto-insert\b/i.test(state.notesEl.value)) return { kind: 'Fixed', rule: 'auto-insert' };
    const key = state.payeeEl.value.trim().toLowerCase();
    const p = key ? payeeCache.find((x) => x.name.trim().toLowerCase() === key) : null;
    if (p && (p.kind === 'Fixed' || p.kind === 'Variable')) return { kind: p.kind, rule: 'payee' };
    return { kind: 'Variable', rule: 'default' };
  }
  function effectiveKind() {
    return state.kindManual ? { kind: state.kindChoice, rule: 'manual' } : autoKind();
  }

  // Income and Transfer rows can't be given a Kind -- rules 1-2 in
  // api/_lib/kinds.js always decide them -- but they still show it,
  // read-only, so every open sheet answers "does this count toward the
  // weekly allowance?". A row that's already a transfer leg (Transfer flag)
  // reads Transfer even though its type toggle says Expense or Income.
  // Income with a spending category picked (a refund, a reimbursement)
  // reads Variable: it takes its amount off the week's spending.
  function staticKind() {
    const mode = getToggle('txf-type-toggle', 'type');
    if (mode === 'Transfer') {
      const side = investSide();
      if (side && side.type === 'Buy') return { kind: 'Variable', transferLeg: true, why: 'Into an investment account: counts toward the weekly budget.' };
      return { kind: 'Transfer', why: 'Money moving between your own accounts.' };
    }
    const txn = state.editingRow !== null ? state.editingTxn : null;
    if (investLegEdit()) return null; // Variable / Transfer toggle
    if (txn && txn.transfer) {
      return { kind: 'Transfer', why: 'This row is one leg of a transfer (its Transfer flag is on), so it’s never spending.' };
    }
    if (mode === 'Income') {
      const cat = effectiveCategory();
      if (cat.category && global.CategoryUI && global.CategoryUI.isOffset(cat.category, 'Income')) {
        return { kind: 'Variable', offset: true, why: `Income with a spending category: it takes this amount off ${cat.category} and this week’s spending.` };
      }
      return { kind: 'Income', why: '' };
    }
    return null;
  }

  // ── Spread income / spread expense (Debt Exit: api/_lib/week.js) ───────
  // A plain Income row (adds to the weekly budget) or a Variable Expense row
  // (counts against it) can be spread over N budget weeks, starting with the
  // week of its date: floor(amount / N) a week, the last week taking the
  // remainder. Shown only for those two -- not a transfer, an offset
  // (income with a spending category) or a Fixed bill, which the server
  // ignores anyway. An expense whose category is paid from an envelope
  // isn't spread: the envelope pays it whole.
  // On Edit, spreadWeeks is only sent when it differs from what the row had,
  // so pages whose rows don't carry the field never clear it.
  const SPREAD_MAX = 52;
  const SPREAD_DEFAULT = 4;
  let spreadWeekStartIndex = 3; // Wednesday until Settings says otherwise
  let spreadSettingsRequested = false;
  function loadSpreadWeekStart() {
    if (spreadSettingsRequested) return;
    spreadSettingsRequested = true;
    fetch('/api/cashflow-summary?action=settings')
      .then((r) => r.json())
      .then((d) => {
        const i = d && d.settings && d.settings.week_start_index;
        if (Number.isInteger(i) && i >= 0 && i <= 6) {
          spreadWeekStartIndex = i;
          if (state.overlay.classList.contains('open')) renderSpread();
        }
      })
      .catch(() => { spreadSettingsRequested = false; });
  }

  function isPlainIncome() {
    const k = staticKind();
    return !!(k && k.kind === 'Income');
  }
  // An Expense row that counts toward the weekly allowance.
  function isSpreadableExpense() {
    if (getToggle('txf-type-toggle', 'type') !== 'Expense') return false;
    if (staticKind()) return false; // a transfer leg
    return effectiveKind().kind === 'Variable';
  }
  function canSpread() {
    return isPlainIncome() || isSpreadableExpense();
  }

  const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function shortDate(d) { return `${d.getDate()} ${SHORT_MONTHS[d.getMonth()]}`; }

  // { first, last, per, lastPart } for the current date / amount / N, or null.
  function spreadPlan() {
    const amount = Number(digitsOnly(state.amountInput.value)) || 0;
    const n = state.spreadN;
    const dateStr = state.dateInput.value;
    if (!dateStr || !n) return null;
    const d = new Date(dateStr + 'T00:00:00'); // local date parts only
    if (Number.isNaN(d.getTime())) return null;
    const back = (d.getDay() - spreadWeekStartIndex + 7) % 7;
    const first = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
    const last = new Date(first.getFullYear(), first.getMonth(), first.getDate() + n * 7 - 1);
    const per = Math.floor(amount / n);
    return { first, last, per, lastPart: amount - per * (n - 1), amount };
  }

  function renderSpread() {
    if (!state || !state.spreadGroup) return;
    const income = isPlainIncome();
    renderSteal();
    const show = (income || isSpreadableExpense()) && !splitActive() && !stealActive();
    state.spreadGroup.style.display = show ? '' : 'none';
    if (!show) return;
    loadSpreadWeekStart();
    state.spreadLabelEl.textContent = income ? 'Add to weekly budget' : 'Spread over several weeks';
    state.spreadGroup.classList.toggle('txf-spread-out', !income);
    state.spreadCb.checked = state.spreadOn;
    state.spreadRow.style.display = state.spreadOn ? '' : 'none';
    state.spreadNEl.textContent = String(state.spreadN);
    state.spreadUnitEl.textContent = state.spreadN === 1 ? 'week' : 'weeks';
    state.spreadRow.querySelector('[data-spread-step="-1"]').disabled = state.spreadN <= 1;
    state.spreadRow.querySelector('[data-spread-step="1"]').disabled = state.spreadN >= SPREAD_MAX;
    if (!state.spreadOn) {
      setHtml(state.spreadHintEl, income ? 'Off: this income doesn’t change Left this week.' : '');
      return;
    }
    const plan = spreadPlan();
    if (!plan || !plan.amount) {
      setHtml(state.spreadHintEl, 'Enter an amount and date to see the weekly split.');
      return;
    }
    const rp = (n) => Money.full(n, { reveal: true });
    const tail = plan.lastPart !== plan.per && state.spreadN > 1 ? ` (last week ${rp(plan.lastPart)})` : '';
    const range = `${shortDate(plan.first)} – ${shortDate(plan.last)}`;
    setHtml(state.spreadHintEl, income
      ? `<b>+${escapeHtml(rp(plan.per))}/wk</b>${escapeHtml(tail)} · ${escapeHtml(range)}. Starts the week of its date and adds to Left this week.`
      : `<b>−${escapeHtml(rp(plan.per))}/wk</b>${escapeHtml(tail)} · ${escapeHtml(range)}`);
  }

  function onSpreadToggle() {
    state.spreadOn = state.spreadCb.checked;
    renderKind(); // the Kind hint mentions the spread too
  }

  function onSpreadStep(e) {
    const btn = e.target.closest('[data-spread-step]');
    if (!btn) return;
    const next = state.spreadN + Number(btn.dataset.spreadStep);
    state.spreadN = Math.min(SPREAD_MAX, Math.max(1, next));
    renderSpread();
  }

  // ── From the hole (api/_lib/txn-steals.js) ────────────────────────────
  // A Variable expense can be paid by the hole: it leaves the weekly budget
  // and adds to the hole, whole (no spread). While split, each spending line
  // has its own switch instead.
  function stealActive() {
    return !!(state && state.stealOn && isSpreadableExpense() && !splitActive());
  }
  function renderSteal() {
    if (!state || !state.stealGroup) return;
    const show = isSpreadableExpense() && !splitActive() && !investLegEdit();
    state.stealGroup.style.display = show ? '' : 'none';
    if (!show) return;
    state.stealCb.checked = state.stealOn;
    const amount = rowAmount();
    setHtml(state.stealHintEl, state.stealOn && amount ? `+${escapeHtml(Money.full(amount, { reveal: true }))} to the hole` : '');
  }
  function onStealToggle() {
    state.stealOn = state.stealCb.checked;
    renderKind();
  }
  // Add: steal only when on. Edit: only when it changed.
  function addStealToPayload(payload, isEdit) {
    const want = payload.type === 'Expense' && stealActive();
    if (!isEdit) {
      if (want) payload.steal = true;
      return;
    }
    if (want !== state.stealOriginal) payload.steal = want;
  }

  // Adds spreadWeeks to a save payload. Add: only when on (plain Income or
  // a Variable Expense). Edit: only when it changed -- a number, or null to
  // clear (also when the row stopped being either).
  function addSpreadToPayload(payload, isEdit) {
    // While split, each line has its own spread; the row's own is cleared.
    const want = (payload.type === 'Income' || payload.type === 'Expense') && canSpread() && state.spreadOn && !splitActive() && !stealActive() ? state.spreadN : null;
    if (!isEdit) {
      if (want) payload.spreadWeeks = want;
      return;
    }
    if (want !== state.spreadOriginal) payload.spreadWeeks = want;
  }

  function renderKind() {
    if (!state || !state.kindGroup) return;
    renderCategory();
    renderSpread();
    // A split row's lines decide what counts (Variable spending, refunds,
    // income), so Kind isn't asked while Split is on.
    if (splitActive()) { state.kindGroup.style.display = 'none'; return; }
    state.kindGroup.style.display = '';
    const fixedKind = staticKind();
    state.kindToggle.style.display = fixedKind ? 'none' : '';
    state.kindStaticEl.style.display = fixedKind ? '' : 'none';
    if (fixedKind) {
      setHtml(state.kindStaticEl, `<span class="txf-kind-pill txf-kind-pill-${fixedKind.kind.toLowerCase()}">${fixedKind.kind}</span>`);
      setHtml(state.billSuggestEl, '');
      state.billSuggestEl.style.display = 'none';
      setHtml(state.kindHintEl, fixedKind.offset || fixedKind.transferLeg
        ? escapeHtml(fixedKind.why)
        : (fixedKind.kind === 'Income' && state.spreadOn
          ? 'Not spending. While spread (below), it adds to the weekly budget.'
          : `${fixedKind.why ? fixedKind.why + ' ' : ''}Not counted in the weekly allowance.`));
      return;
    }
    const eff = effectiveKind();
    const investLeg = investLegEdit();
    state.kindToggle.querySelector('[data-kind="Fixed"]').style.display = investLeg ? 'none' : '';
    state.kindToggle.querySelector('[data-kind="Transfer"]').style.display = investLeg ? '' : 'none';
    setToggle('txf-kind-toggle', 'kind', eff.kind);
    if (investLeg) {
      setHtml(state.billSuggestEl, '');
      state.billSuggestEl.style.display = 'none';
      const reset = eff.rule === 'manual' ? ' <button type="button" class="txf-link-btn" data-kind-action="auto">Use automatic</button>' : '';
      setHtml(state.kindHintEl, (eff.kind === 'Transfer' ? 'Not counted in the weekly allowance.' : 'Into an investment account: counts toward the weekly allowance.') + reset);
      return;
    }

    // Bill link line: the linked bill (with Unlink), or a suggestion.
    const linked = state.billId ? billById(state.billId) : null;
    const suggestion = state.billId ? null : suggestedBill();
    if (state.billId) {
      const label = linked ? `<b>${escapeHtml(linked.name)}</b> (${escapeHtml(state.billId)})` : `<b>${escapeHtml(state.billId)}</b>`;
      setHtml(state.billSuggestEl, `<span>Linked to bill ${label}</span><button type="button" class="txf-link-btn" data-bill-action="unlink">Unlink</button>`);
      state.billSuggestEl.style.display = '';
    } else if (suggestion) {
      setHtml(state.billSuggestEl, `<span>Looks like bill <b>${escapeHtml(suggestion.name)}</b> (${escapeHtml(suggestion.id)})</span>` +
        `<button type="button" class="txf-link-btn" data-bill-action="link" data-bill-id="${escapeHtml(suggestion.id)}">Link</button>` +
        `<button type="button" class="txf-link-btn txf-link-btn-muted" data-bill-action="dismiss" data-bill-id="${escapeHtml(suggestion.id)}">Not this</button>`);
      state.billSuggestEl.style.display = '';
    } else {
      setHtml(state.billSuggestEl, '');
      state.billSuggestEl.style.display = 'none';
    }

    const counts = eff.kind === 'Variable'
      ? (stealActive() ? 'From the hole, not the weekly allowance.' : 'Counts toward the weekly allowance.')
      : 'Not counted in the weekly allowance.';
    const why = {
      manual: 'Set by you.',
      bill: 'Fixed because it’s linked to a bill.',
      'auto-insert': 'Fixed because it’s an auto-inserted bill row.',
      payee: `Set by this payee’s Kind on the Payees page.`,
      default: '',
    }[eff.rule];
    const reset = eff.rule === 'manual'
      ? ' <button type="button" class="txf-link-btn" data-kind-action="auto">Use automatic</button>'
      : '';
    setHtml(state.kindHintEl, `${why ? why + ' ' : ''}${counts}${reset}`);
  }

  // Only rewrites when the markup changed. renderKind() runs on the payee
  // field's 'change' (blur) -- which fires between pointerdown and click on
  // a Link / Unlink button -- and replacing the button there would eat the
  // tap.
  function setHtml(el, html) {
    if (el.dataset.html !== html) {
      el.innerHTML = html;
      el.dataset.html = html;
    }
  }

  function onKindClick(e) {
    const btn = e.target.closest('[data-kind]');
    if (!btn) return;
    state.kindManual = true;
    state.kindTouched = true;
    state.kindChoice = btn.dataset.kind;
    renderKind();
  }

  function onKindHintClick(e) {
    const btn = e.target.closest('[data-kind-action="auto"]');
    if (!btn) return;
    state.kindManual = false;
    state.kindTouched = true;
    renderKind();
  }

  function onBillSuggestClick(e) {
    const btn = e.target.closest('[data-bill-action]');
    if (!btn) return;
    const action = btn.dataset.billAction;
    if (action === 'link') {
      state.billId = btn.dataset.billId;
      // Linking a bill is the point of the tap: drop a hand-set Variable
      // so the row reads Fixed (a manual Kind would outrank the link).
      if (state.kindManual) { state.kindManual = false; state.kindTouched = true; }
    } else if (action === 'unlink') {
      state.billId = '';
    } else if (action === 'dismiss') {
      state.billDismissed.add(btn.dataset.billId);
    }
    renderKind();
  }

  // ── Category (Category system C3) ───────────────────────────────────────
  // What the money was for, next to Kind -- see api/_lib/categories.js and
  // shared/category-ui.js. The server decides the stored category; this
  // previews the rules so the button shows what will be saved:
  //   - a category you picked (Category Rule "manual") shows as picked
  //   - linked to a bill with a category -> the bill's
  //   - the payee's default category (Payees page) -> that
  //   - an edit whose category came from a payee rule or the bank's label,
  //     with the payee unchanged -> what it already has
  //   - otherwise Uncategorised (expenses) / none (income).
  // A category is only sent when the person picked one or reset it
  // (catTouched). Picking one for a payee with a different default offers
  // "Always use … for <payee>", which sets the payee's default after the
  // save. Hidden for transfers, and when shared/category-ui.js isn't loaded.
  function payeeEntry() {
    const key = state.payeeEl.value.trim().toLowerCase();
    return key ? payeeCache.find((x) => x.name.trim().toLowerCase() === key) || null : null;
  }

  function categoryType() {
    return getToggle('txf-type-toggle', 'type') === 'Income' ? 'Income' : 'Expense';
  }

  // What the automatic rules may give this row: Income-group categories
  // for income, the rest for expenses (same as resolveCategory() server-side).
  function fitsType(name) {
    const c = global.CategoryUI && global.CategoryUI.lookup(name);
    if (!c) return false;
    return (c.group === 'Income') === (categoryType() === 'Income');
  }

  // What a person may pick: income takes any category (a spending one makes
  // it an offset), expenses any but Income's. Same as categoryFitsManual().
  function fitsManual(name) {
    const c = global.CategoryUI && global.CategoryUI.lookup(name);
    if (!c) return false;
    return categoryType() === 'Income' ? true : c.group !== 'Income';
  }

  function autoCategory() {
    const bill = state.billId ? billById(state.billId) : null;
    if (bill && bill.category && fitsType(bill.category)) return { category: bill.category, rule: 'bill' };
    const p = payeeEntry();
    if (p && p.category && fitsType(p.category)) return { category: p.category, rule: 'payee' };
    const o = state.catOriginal;
    if (o && o.category && o.category !== 'Uncategorised' && (o.rule === 'bank-label' || /^rule\b/i.test(o.rule || '')) &&
        o.payee.trim().toLowerCase() === state.payeeEl.value.trim().toLowerCase() && fitsType(o.category)) {
      return { category: o.category, rule: o.rule };
    }
    return categoryType() === 'Income' ? { category: null, rule: 'default' } : { category: 'Uncategorised', rule: 'default' };
  }

  function effectiveCategory() {
    if (state.catManual && state.catChoice && fitsManual(state.catChoice)) return { category: state.catChoice, rule: 'manual' };
    return autoCategory();
  }

  function renderCategory() {
    if (!state.catGroup) return;
    const CUI = global.CategoryUI;
    const kindNow = staticKind();
    if (!CUI || investLegEdit() || (kindNow && (kindNow.kind === 'Transfer' || kindNow.transferLeg))) {
      state.catGroup.style.display = 'none';
      return;
    }
    state.catGroup.style.display = '';
    renderSplit();
    if (splitActive()) return;
    const eff = effectiveCategory();
    const label = eff.category ? CUI.nameChip(eff.category, { manual: eff.rule === 'manual' }) : '<span class="txf-cat-none">None</span>';
    setHtml(state.catBtn, `${label}<span class="txf-cat-change">Change</span>`);
    const why = {
      manual: 'Picked by you.',
      bill: 'From the linked bill.',
      payee: 'This payee’s default (Payees page).',
      'bank-label': 'From the bank’s own label.',
      default: eff.category ? 'No rule matched yet. Pick one, or set a default for this payee.' : '',
    }[eff.rule] || (/^rule\b/i.test(eff.rule) ? `From payee rule ${eff.rule.replace(/^rule\s*/i, '')}.` : '');
    const reset = eff.rule === 'manual'
      ? ' <button type="button" class="txf-link-btn" data-cat-action="auto">Use automatic</button>'
      : '';
    setHtml(state.catHintEl, `${why}${reset}`);

    // "Always use X for <payee>": only for a picked category the payee
    // doesn't already default to.
    const p = payeeEntry();
    const payee = state.payeeEl.value.trim();
    // Not for an offset: a payee's default is for its spending, and a
    // refund's category shouldn't become one by accident.
    const isOffsetPick = CUI.isOffset(eff.category, categoryType());
    const offer = eff.rule === 'manual' && payee && !isOffsetPick && !(p && p.category && p.category.toLowerCase() === eff.category.toLowerCase());
    state.catRememberEl.style.display = offer ? '' : 'none';
    if (offer) {
      state.catRememberText.textContent = `Always use ${eff.category} for ${payee}`;
    } else {
      state.catRememberCb.checked = false;
    }
  }

  async function onCategoryClick() {
    if (!global.CategoryUI) return;
    const eff = effectiveCategory();
    let value;
    try {
      value = await global.CategoryUI.pick({
        title: 'Category',
        current: eff.category,
        type: categoryType(),
        allowAuto: true,
        autoLabel: 'Automatic',
      });
    } catch (err) {
      showToast('Couldn’t load categories: ' + err.message);
      return;
    }
    if (value === null || value === undefined) return;
    state.catTouched = true;
    if (value === 'auto') {
      state.catManual = false;
      state.catChoice = '';
    } else {
      state.catManual = true;
      state.catChoice = value;
    }
    renderKind(); // re-renders the category too; an income offset changes Kind
    renderCatGrid(); // the phone grid and chip show the pick too
    renderChips();
  }

  function onCategoryHintClick(e) {
    if (!e.target.closest('[data-cat-action="auto"]')) return;
    state.catManual = false;
    state.catChoice = '';
    state.catTouched = true;
    renderKind();
  }

  // Adds category / categoryManual to a save payload -- only when the
  // person picked or reset it. Transfers never carry one.
  function addCategoryToPayload(payload) {
    if (!state.catTouched || payload.type === 'Transfer' || splitActive()) return;
    const manual = !!(state.catManual && state.catChoice && fitsManual(state.catChoice));
    payload.categoryManual = manual;
    if (manual) payload.category = state.catChoice;
  }

  // ── Split (api/_lib/splits.js) ───────────────────────────────────────
  // One row, several category lines that add up to its amount. Offered on
  // Variable expenses and on income; transfers and Fixed rows stay whole.
  // Each line can spread over weeks like a whole row, except a spending
  // category on income (a refund), which never spreads.
  // A line can also be a transfer: money that went to (or, on income, came
  // from) another of your accounts. The server writes that account's entry.
  //
  // The lines are saved with a second call after the row itself
  // (transactions-update { action: 'split' }), or with the row on Add (`split` in the payload).
  const SPLIT_MIN_LINES = 2;
  const SPLIT_MAX_LINES = 20;

  function canSplit() {
    const mode = getToggle('txf-type-toggle', 'type');
    if (mode !== 'Expense' && mode !== 'Income') return false;
    const txn = state.editingRow !== null ? state.editingTxn : null;
    if (txn && txn.transfer) return false;
    if (mode === 'Income') return true;
    return effectiveKind().kind === 'Variable';
  }
  function splitActive() {
    return !!(state && state.splitOn && canSplit());
  }
  function splitAmount(l) {
    return Number(digitsOnly(String(l.amount || ''))) || 0;
  }
  function splitTotal() {
    return state.splitLines.reduce((a, l) => a + splitAmount(l), 0);
  }
  // Transfer lines (l.transfer): l.account, and l.month on a card.
  function splitTransferAccount(l) {
    return l.transfer && l.account ? accountByName(l.account) : null;
  }
  function splitLineIsCard(l) {
    const a = splitTransferAccount(l);
    return !!a && !isCashAccountType(a.type);
  }
  // Money into an investment account counts in the weekly budget unless
  // taken out, like a whole transfer (kinds.js rule "invest").
  function splitLineIsInvest(l) {
    return isInvestAccount(splitTransferAccount(l)) && getToggle('txf-type-toggle', 'type') === 'Expense';
  }
  // Bank money paying a card pays the last closed statement; anything else
  // lands on the card's current one.
  function splitLineMonth(l) {
    if (!splitLineIsCard(l)) return '';
    if (l.month) return l.month;
    const pays = getToggle('txf-type-toggle', 'type') === 'Expense' && currentSofIsCash();
    return pays ? guessPaidStatementMonth(state.dateInput.value) : guessBillingMonth(state.dateInput.value, false);
  }
  function rowAmount() {
    return Number(digitsOnly(state.amountInput.value)) || 0;
  }
  // A spending category on income: a refund line, which never spreads.
  function splitLineIsRefund(l) {
    return categoryType() === 'Income' && !!l.category && !!global.CategoryUI && global.CategoryUI.isOffset(l.category, 'Income');
  }
  function splitLinesFromTxn(txn) {
    const lines = txn && txn.split && Array.isArray(txn.split.lines) ? txn.split.lines : [];
    return lines.map((l) => ({
      category: l.category || '',
      amount: formatAmountDisplay(digitsOnly(String(Math.abs(Math.round(Number(l.amount) || 0))))),
      spreadWeeks: Number.isInteger(l.spreadWeeks) && l.spreadWeeks >= 1 ? l.spreadWeeks : null,
      memo: l.memo || '',
      steal: !!l.steal,
      transfer: !!l.transferAccount,
      account: l.transferAccount || '',
      paymentId: l.paymentId || '',
      month: l.month || '',
      inBudget: l.inBudget !== false,
    }));
  }
  // The lines as the server takes them.
  function splitPayload() {
    return state.splitLines.map((l) => (l.transfer ? {
      transferAccount: l.account,
      paymentId: l.paymentId || '',
      month: splitLineMonth(l),
      category: splitLineIsInvest(l) && l.inBudget !== false ? 'Investing' : 'Transfer',
      amount: splitAmount(l),
      spreadWeeks: splitLineIsInvest(l) && l.inBudget !== false ? (l.spreadWeeks || null) : null,
      memo: l.memo || '',
      steal: false,
    } : {
      category: l.category,
      amount: splitAmount(l),
      spreadWeeks: splitLineIsRefund(l) || splitLineSteal(l) ? null : (l.spreadWeeks || null),
      memo: l.memo || '',
      steal: splitLineSteal(l),
    }));
  }
  function splitKey(lines) {
    return JSON.stringify((lines || []).map((l) => [String(l.category).toLowerCase(), l.amount, l.spreadWeeks || null, l.memo || '', !!l.steal, l.transferAccount || '', l.month || '']));
  }
  // Why the lines can't be saved yet, or ''.
  function splitProblem() {
    const lines = state.splitLines;
    if (lines.length < SPLIT_MIN_LINES) return 'A split needs at least two lines.';
    if (lines.some((l) => l.transfer && !l.account)) return 'Pick an account for every transfer.';
    if (lines.some((l) => l.transfer && l.account === state.sofEl.value)) return `The transfer needs a different account than ${state.sofEl.value}.`;
    if (lines.some((l) => !l.transfer && !l.category)) return 'Pick a category for every line.';
    if (lines.some((l) => !splitAmount(l))) return 'Every line needs an amount.';
    const left = rowAmount() - splitTotal();
    if (left > 0) return `${formatRp(left)} still to split.`;
    if (left < 0) return `The lines are ${formatRp(-left)} more than the amount.`;
    return '';
  }

  const SPREAD_OPTIONS = [2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 26, 52];
  // Spending: blank = counted whole this week. Income: blank = not in the
  // weekly budget at all, 1 = added to this week (same as a whole row).
  function splitWeeksSelect(l, i) {
    const income = splitLineIsIncome(l);
    const opts = (income ? [1] : []).concat(SPREAD_OPTIONS);
    if (l.spreadWeeks && opts.indexOf(l.spreadWeeks) < 0) opts.push(l.spreadWeeks);
    opts.sort((a, b) => a - b);
    const label = (n) => (n === 1 ? 'This week' : `${n} weeks`);
    return `<select class="txf-split-weeks" data-split-field="spreadWeeks" data-i="${i}" aria-label="Spread line ${i + 1}">` +
      `<option value="">${income ? 'Not in budget' : 'This week'}</option>` +
      opts.map((n) => `<option value="${n}"${l.spreadWeeks === n ? ' selected' : ''}>${label(n)}</option>`).join('') +
      '</select>';
  }
  // A transfer line's first cell: the other account.
  function splitAccountSelect(l, i) {
    const names = (state.accountsCache || []).map((a) => a.name).filter((n) => n !== state.sofEl.value);
    if (l.account && names.indexOf(l.account) < 0) names.push(l.account);
    const dir = getToggle('txf-type-toggle', 'type') === 'Income' ? 'From' : 'To';
    return `<select class="txf-split-acct" data-split-field="account" data-i="${i}" aria-label="${dir} account for line ${i + 1}">` +
      `<option value="">${dir} account…</option>` +
      names.map((n) => `<option value="${escapeHtml(n)}"${n === l.account ? ' selected' : ''}>${dir} ${escapeHtml(n)}</option>`).join('') +
      '</select>';
  }
  function splitTransferMeta(l, i) {
    if (splitLineIsCard(l)) {
      return `<label class="txf-split-month">Statement <input type="month" data-split-field="month" data-i="${i}" value="${escapeHtml(splitLineMonth(l))}" aria-label="Statement month for line ${i + 1}" /></label>`;
    }
    if (!splitLineIsInvest(l)) return '';
    const off = l.inBudget === false;
    const opts = SPREAD_OPTIONS.slice();
    if (l.spreadWeeks > 1 && opts.indexOf(l.spreadWeeks) < 0) opts.push(l.spreadWeeks);
    opts.sort((a, b) => a - b);
    return `<select class="txf-split-weeks" data-split-field="spreadWeeks" data-i="${i}" aria-label="Weekly budget for line ${i + 1}">` +
      `<option value="off"${off ? ' selected' : ''}>Not in budget</option><option value=""${!off && !(l.spreadWeeks > 1) ? ' selected' : ''}>This week</option>` +
      opts.map((n) => `<option value="${n}"${!off && l.spreadWeeks === n ? ' selected' : ''}>${n} weeks</option>`).join('') +
      '</select>';
  }
  // A spending line (not a refund, not income) can be paid by the hole.
  function splitLineCanSteal(l) {
    return getToggle('txf-type-toggle', 'type') === 'Expense' && !!l.category && !splitLineIsRefund(l) && !splitLineIsIncome(l);
  }
  function splitLineSteal(l) {
    return !!l.steal && splitLineCanSteal(l);
  }
  function splitLineIsIncome(l) {
    const c = l.category && global.CategoryUI ? global.CategoryUI.lookup(l.category) : null;
    return !!(c && c.group === 'Income');
  }

  function renderSplit() {
    const can = canSplit();
    state.splitToggleBtn.style.display = can ? '' : 'none';
    const on = splitActive();
    state.splitToggleBtn.textContent = on ? 'Don’t split' : 'Split';
    state.catSingleEl.style.display = on ? 'none' : '';
    state.splitEl.style.display = on ? '' : 'none';
    if (!on) return;
    const CUI = global.CategoryUI;
    const html = state.splitLines.map((l, i) => {
      const chip = l.category && CUI ? CUI.nameChip(l.category) : '<span class="txf-cat-none">Pick</span>';
      const stolen = splitLineSteal(l);
      const weeks = splitLineIsRefund(l) || stolen ? '' : splitWeeksSelect(l, i);
      const hole = splitLineCanSteal(l)
        ? `<button type="button" class="txf-split-hole${stolen ? ' on' : ''}" data-split-act="steal" data-i="${i}" aria-pressed="${stolen}">From the hole</button>`
        : '';
      const meta = l.transfer ? splitTransferMeta(l, i) : weeks + hole;
      const first = l.transfer
        ? splitAccountSelect(l, i)
        : `<button type="button" class="txf-split-cat" data-split-act="cat" data-i="${i}" aria-haspopup="dialog" aria-label="Category for line ${i + 1}">${chip}</button>`;
      return `<div class="txf-split-line">
        ${first}
        <span class="txf-split-rp">Rp</span>
        <input class="txf-split-amt" type="text" inputmode="numeric" placeholder="0" data-split-field="amount" data-i="${i}" value="${escapeHtml(l.amount || '')}" aria-label="Amount for line ${i + 1}" />
        <button type="button" class="txf-split-x" data-split-act="remove" data-i="${i}" aria-label="Remove line ${i + 1}">&times;</button>
        ${meta ? `<div class="txf-split-meta">${meta}</div>` : ''}
      </div>`;
    }).join('');
    // Rebuilding the inputs would drop focus mid-typing: only when the set
    // of lines (not just an amount) changed.
    const shape = JSON.stringify([(state.accountsCache || []).length, state.sofEl.value, getToggle('txf-type-toggle', 'type')].concat(state.splitLines.map((l) => [l.transfer, l.account, l.inBudget, splitLineMonth(l), l.category, l.spreadWeeks, splitLineIsRefund(l), !!(CUI && CUI.lookup(l.category)), splitLineSteal(l)])));
    if (state.splitLinesEl.dataset.shape !== shape || state.splitLinesEl.childElementCount !== state.splitLines.length) {
      state.splitLinesEl.innerHTML = html;
      state.splitLinesEl.dataset.shape = shape;
    }
    state.splitAddBtn.style.display = state.splitLines.length >= SPLIT_MAX_LINES ? 'none' : '';
    state.splitAddTransferBtn.style.display = state.splitAddBtn.style.display;
    renderSplitLeft();
  }

  function renderSplitLeft() {
    const left = rowAmount() - splitTotal();
    state.splitLeftEl.textContent = left >= 0 ? `${formatRp(left)} left` : `${formatRp(-left)} over`;
    state.splitLeftEl.classList.toggle('txf-split-off', left !== 0);
  }

  function onSplitToggle() {
    if (splitActive()) {
      state.splitOn = false;
    } else {
      state.splitOn = true;
      if (!state.splitLines.length) {
        const eff = effectiveCategory();
        const first = eff.category && eff.category !== 'Uncategorised' ? eff.category : '';
        const amt = rowAmount();
        state.splitLines = [
          { category: first, amount: amt ? formatAmountDisplay(String(amt)) : '', spreadWeeks: null, memo: '' },
          { category: '', amount: '', spreadWeeks: null, memo: '' },
        ];
      }
    }
    state.formError.style.display = 'none';
    renderKind();
  }

  function onSplitAdd() {
    if (state.splitLines.length >= SPLIT_MAX_LINES) return;
    const left = rowAmount() - splitTotal();
    state.splitLines.push({ category: '', amount: left > 0 ? formatAmountDisplay(String(left)) : '', spreadWeeks: null, memo: '' });
    renderSplit();
  }

  // + Transfer: takes over the line still waiting for a category, if any.
  function onSplitAddTransfer() {
    const blank = state.splitLines.find((l) => !l.transfer && !l.category && !splitAmount(l));
    if (!blank && state.splitLines.length >= SPLIT_MAX_LINES) return;
    const left = rowAmount() - splitTotal();
    const line = blank || { category: '', amount: '', spreadWeeks: null, memo: '' };
    Object.assign(line, { transfer: true, account: '', paymentId: '', month: '', inBudget: true, steal: false, amount: left > 0 ? formatAmountDisplay(String(left)) : '' });
    if (!blank) state.splitLines.push(line);
    renderSplit();
  }

  async function onSplitClick(e) {
    const btn = e.target.closest('[data-split-act]');
    if (!btn) return;
    const i = Number(btn.dataset.i);
    const line = state.splitLines[i];
    if (!line) return;
    if (btn.dataset.splitAct === 'remove') {
      state.splitLines.splice(i, 1);
      renderSplit();
      return;
    }
    if (btn.dataset.splitAct === 'steal') {
      line.steal = !line.steal;
      renderSplit();
      return;
    }
    if (!global.CategoryUI) return;
    let value;
    try {
      value = await global.CategoryUI.pick({ title: `Line ${i + 1}`, current: line.category, type: categoryType() });
    } catch (err) {
      showToast('Couldn’t load categories: ' + err.message);
      return;
    }
    if (!value || value === 'auto') return;
    line.category = value;
    if (splitLineIsRefund(line) || (line.spreadWeeks === 1 && !splitLineIsIncome(line))) line.spreadWeeks = null;
    renderSplit();
  }

  function onSplitInput(e) {
    const el = e.target.closest('[data-split-field]');
    if (!el) return;
    const line = state.splitLines[Number(el.dataset.i)];
    if (!line) return;
    if (el.dataset.splitField === 'amount') {
      line.amount = formatAmountDisplay(digitsOnly(el.value));
      if (el.value !== line.amount) el.value = line.amount;
      renderSplitLeft();
    } else if (el.dataset.splitField === 'account') {
      if (line.account === el.value) return; // 'input' and 'change' both land here
      line.account = el.value;
      line.month = '';
      line.spreadWeeks = null;
      line.inBudget = true;
      renderSplit();
      const again = state.splitLinesEl.querySelector(`select[data-split-field="account"][data-i="${el.dataset.i}"]`);
      if (again) again.focus();
    } else if (el.dataset.splitField === 'month') {
      line.month = el.value;
    } else if (el.dataset.splitField === 'spreadWeeks') {
      line.inBudget = el.value !== 'off';
      line.spreadWeeks = Number(el.value) || null;
    }
  }

  // Edit: the split lines to save after the row, or null when they didn't
  // change. Read before the form closes (the next open resets them).
  function splitEditLines() {
    const want = splitActive() ? splitPayload() : [];
    return splitKey(want) === state.splitOriginal ? null : want;
  }

  // After the row itself saved (Edit): the split call, when the lines
  // changed or Split was turned off. Returns an error message or ''.
  async function saveSplitAfterEdit(rowNumber, payload, lines) {
    try {
      const res = await fetch('/api/transactions-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mnab-Token': WRITE_TOKEN },
        body: JSON.stringify({ action: 'split', rowNumber, expect: { payee: payload.payee, amount: Number(payload.amount) }, lines }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      return '';
    } catch (err) {
      return err.message;
    }
  }

  // After a successful save: "Always use X for <payee>" sets the payee's
  // default (Payees column F). Best-effort; the transaction is saved either
  // way.
  function rememberPayeeCategory(payload, remember) {
    if (remember === undefined) remember = state.catRememberCb.checked;
    if (!remember || !payload.categoryManual || !payload.category || !payload.payee) return;
    const name = payload.payee;
    const category = payload.category;
    global.CategoryUI.setPayeeDefault(name, category).then(() => {
      const key = name.toLowerCase();
      const p = payeeCache.find((x) => x.name.trim().toLowerCase() === key);
      if (p) p.category = category;
      if (!state.toastHasActions) showToast(`${name} now defaults to ${category}`); // don't push an Undo off screen
    }).catch((err) => {
      showToast('Saved, but couldn’t set the payee’s category: ' + err.message);
    });
  }

  // Adds kind / kindManual / billId to a save payload -- only the parts the
  // person actually changed (see the section comment above).
  function addKindToPayload(payload) {
    if (payload.type !== 'Expense') return;
    if (state.kindTouched) {
      payload.kindManual = !!state.kindManual;
      if (state.kindManual) payload.kind = state.kindChoice;
    }
    if (state.billId !== state.billIdOriginal) payload.billId = state.billId || '';
  }

  // ── Investments: a transfer to or from an investment account ────────────
  // Money moving into an investment account from a cash/bank or card one is
  // a Buy; out of one into a cash/bank account, a Sell. The transfer can log
  // that activity on /investments in the same save, linked to the pair by
  // its Payment ID (api/_lib/invest-links.js, reconcile.js planInvestment),
  // so it isn't entered twice. Works for a new Transfer and for Convert to
  // transfer. Units (and an optional price) are asked for on an account
  // tracked in units, and on one with nothing logged yet.
  let investModes = null; // { [account key]: 'holdings' | 'balance' | 'new' }
  let investModesP = null;
  const lc = (s) => String(s || '').trim().toLowerCase();
  function isInvestAccount(a) {
    return !!a && /invest/i.test(String(a.type || ''));
  }
  function loadInvestModes() {
    if (!investModesP) {
      investModesP = fetch('/api/accounts-list?action=investments')
        .then((r) => r.json())
        .then((d) => {
          if (d.error) throw new Error(d.error);
          const m = {};
          (d.accounts || []).forEach((a) => {
            const flows = (a.activities || []).some((x) => x.type === 'Buy' || x.type === 'Sell');
            m[lc(a.name)] = a.mode === 'holdings' ? 'holdings' : (flows ? 'balance' : 'new');
          });
          investModes = m;
        })
        .catch(() => { investModesP = null; investModes = investModes || {}; });
    }
    return investModesP;
  }
  // { account, type } when this transfer is a Buy or a Sell, else null.
  function investSide() {
    if (!isTransferMode()) return null;
    let from;
    let to;
    if (isConvertMode()) {
      if (isConvertCardPayment()) return null;
      ({ from, to } = convertAccounts());
    } else {
      from = accountByName(state.sofEl.value);
      to = accountByName(state.transferToEl.value);
    }
    if (!from || !to) return null;
    const fi = isInvestAccount(from);
    const ti = isInvestAccount(to);
    if (ti && !fi) return { account: to.name, type: 'Buy' };
    if (fi && !ti) return { account: from.name, type: 'Sell' };
    return null;
  }
  function investMode(side) {
    return investModes ? (investModes[lc(side.account)] || 'new') : null;
  }
  function renderInvest() {
    const side = investSide();
    if (!side) { state.investEl.style.display = 'none'; return; }
    state.investEl.style.display = '';
    state.investTitle.textContent = `Also log a ${side.type.toLowerCase()} on ${side.account}`;
    const mode = investMode(side);
    if (!mode) loadInvestModes().then(() => { if (state.overlay.classList.contains('open')) renderInvest(); });
    const units = state.investOn.checked && (mode === 'holdings' || mode === 'new');
    state.investUnitsRow.style.display = units ? '' : 'none';
    state.investUnits.placeholder = mode === 'holdings' ? '0,00' : 'optional';
  }
  // "1.234,56" -> 1234.56; a lone dot is the decimal point (a phone keypad's).
  function parseDecimal(v) {
    let t = String(v || '').trim().replace(/\s/g, '');
    if (!t) return null;
    if (t.includes(',') || (t.match(/\./g) || []).length > 1) t = t.replace(/\./g, '').replace(',', '.');
    const n = Number(t);
    return Number.isFinite(n) ? n : NaN;
  }
  // The payload's `investment`, or an { error } to show. undefined = not an
  // investment transfer.
  function investPayload() {
    const side = investSide();
    if (!side) return undefined;
    if (!state.investOn.checked) return { log: false };
    const shown = state.investUnitsRow.style.display !== 'none';
    const units = shown ? parseDecimal(state.investUnits.value) : null;
    const price = shown ? parseDecimal(state.investPrice.value) : null;
    if (Number.isNaN(units) || Number.isNaN(price)) return { error: 'Use digits for units and price, with a comma for decimals (10,92).' };
    if (investMode(side) === 'holdings' && units == null) {
      return { error: `Add the units for the ${side.type.toLowerCase()}, or untick “Also log a ${side.type.toLowerCase()}”.` };
    }
    if (price != null && units == null) return { error: 'Add the units too, or leave the price blank.' };
    return { log: true, units, price };
  }
  // The units field, on whichever panel shows it (phones: the account tray).
  function showInvestField() {
    if (state.panel !== 'account') setPanel('account');
    const inp = state.investUnitsRow.style.display !== 'none' ? state.investUnits : state.investOn;
    setTimeout(() => { inp.scrollIntoView({ block: 'nearest' }); inp.focus(); }, 0);
  }
  function investToast(data, base) {
    if (data.investmentError) return [`${base}, but the ${(data.investmentType || 'investment').toLowerCase()} wasn’t logged: ${data.investmentError}`, 7000];
    if (data.investment) return [`${base} · ${data.investment.type.toLowerCase()} logged on ${data.investment.account}`];
    return [base];
  }

  // ── Transfer between two accounts ───────────────────────────────────────
  // The third Type option, offered on Add only. Moving money between two of
  // your own accounts is written as the same two-leg, Transfer=TRUE shape a
  // card payment uses -- an Expense on the "from" account and an Income on
  // the "to" account, sharing one Payment ID -- so both balances move while
  // the "<>TRUE" Transfer criteria keep it out of spend/income. The
  // Payment ID gets a 'trf_' prefix so the existing undo-payment path
  // deletes both legs (and doesn't treat it as a card-statement payment).
  // See api/reconcile.js's
  // actionTransfer.
  //
  // In this mode the Account (SOF) select is relabelled "From account" and
  // is the from-leg; a second select picks the to-leg. Payee is hidden --
  // each leg's payee is generated ("Transfer to X" / "Transfer from Y"),
  // same convention as Add Payment's "Payment to/from" -- so these never
  // land in the Payees registry either. Only a card leg gets a billing
  // month; the existing Billing month field is the from-leg's.
  function isTransferMode() {
    return getToggle('txf-type-toggle', 'type') === 'Transfer';
  }

  function accountByName(name) {
    return (state.accountsCache || []).find((a) => a.name === name);
  }

  function toAccountIsCash() {
    const acct = accountByName(state.transferToEl.value);
    return isCashAccountType(acct ? acct.type : undefined);
  }

  // Every account except the one being transferred from. Starts on a
  // placeholder rather than guessing (same "make it an explicit pick" rule
  // as Convert's card select), but keeps the current pick across a
  // re-render if it's still valid.
  function populateTransferTo() {
    const from = state.sofEl.value;
    const prev = state.transferToEl.value;
    const options = (state.accountsCache || []).filter((a) => a.name !== from);
    state.transferToEl.innerHTML = '<option value="">Choose an account…</option>' +
      options.map((a) => `<option value="${escapeHtml(a.name)}">${escapeHtml(a.name)}</option>`).join('');
    state.transferToEl.value = options.some((a) => a.name === prev) ? prev : '';
    if (state.panel === 'account') renderSofList();
  }

  function refreshToMonthGuess() {
    if (state.toMonthTouched && state.toMonthInput.value) return;
    state.toMonthInput.value = state.transferToEl.value && state.dateInput.value
      ? guessBillingMonth(state.dateInput.value, toAccountIsCash())
      : '';
  }

  function updateTransferHint() {
    const from = state.sofEl.value;
    const to = state.transferToEl.value;
    renderInvest();
    renderKind(); // into an investment account reads Variable
    if (!from || !to) {
      state.transferHintEl.innerHTML = '';
      state.transferHintEl.style.display = 'none';
      return;
    }
    const buy = investSide();
    const lines = [
      `Adds money going out of <b>${escapeHtml(from)}</b> and the same amount coming into <b>${escapeHtml(to)}</b>.`,
      buy && buy.type === 'Buy'
        ? `Counts toward the weekly budget (Variable). Change it from the ${escapeHtml(from)} entry’s Kind.`
        : 'Both are marked as a transfer, so this doesn’t count as spending or income.',
    ];
    const toAcct = accountByName(to);
    if (toAcct && !isCashAccountType(toAcct.type)) {
      lines.push(`Paying off a card statement? Use <b>Add Payment</b> on ${escapeHtml(to)}’s account page instead, so the statement gets marked Paid.`);
    }
    state.transferHintEl.innerHTML = lines.map((l) => `<div>${l}</div>`).join('');
    state.transferHintEl.style.display = 'block';
  }

  // Shows/hides the transfer-only fields for whichever Type is active.
  // Called on every Type toggle and on open(). On the Edit sheet, Transfer
  // means "convert this row" (see the Convert to transfer section above):
  // this row's account is fixed, the second select picks the other side,
  // and Payee is hidden like a new transfer's -- the server renames the row
  // "Transfer to X" / "Payment to X" (the hint says which).
  function applyTypeMode() {
    const transfer = isTransferMode();
    renderKind();
    const convert = transfer && isConvertMode();
    state.payeeGroup.style.display = transfer ? 'none' : '';
    state.transferToGroup.style.display = transfer ? '' : 'none';
    state.sofEl.disabled = convert;
    state.tray.classList.toggle('txf-sof-locked', convert);
    state.tray.classList.toggle('txf-transfer', transfer);
    if (convert) {
      const out = convertThisIsFrom();
      state.sofLabel.textContent = out ? 'From account (this entry)' : 'To account (this entry)';
      state.transferToLabel.textContent = out ? 'To account' : 'From account';
      state.deleteLink.style.display = 'none';
      populateTransferTo();
      refreshToMonthGuess();
      refreshConvertUI();
      return;
    }
    // Leaving convert mode (or never in it): undo its relabelling.
    restoreStatementMonth();
    state.pairBlock.style.display = 'none';
    billedRequestToken++;
    state.billedEl.textContent = '';
    state.saveBtn.textContent = 'Save';
    syncFooter();
    state.transferToLabel.textContent = 'To account';
    state.toMonthLabel.textContent = 'To billing month';
    state.toMonthRow.style.display = transfer ? '' : 'none';
    state.sofLabel.textContent = transfer ? 'From account' : 'Account';
    state.monthLabel.textContent = transfer ? 'From billing month' : 'Billing month';
    if (state.editingRow !== null) state.deleteLink.style.display = 'block';
    if (transfer) {
      populateTransferTo();
      refreshToMonthGuess();
      updateTransferHint();
    } else {
      state.transferHintEl.style.display = 'none';
      renderInvest();
    }
  }

  async function handleTransferSave(keepOpen) {
    const payload = {
      action: 'transfer',
      fromAccount: state.sofEl.value,
      toAccount: state.transferToEl.value,
      amount: digitsOnly(state.amountInput.value),
      date: state.dateInput.value,
      fromMonth: currentSofIsCash() ? '' : state.monthInput.value,
      toMonth: toAccountIsCash() ? '' : state.toMonthInput.value,
      cleared: getToggle('txf-status-toggle', 'status'),
      notes: state.notesEl.value.trim(),
      investment: investPayload(),
    };
    if (payload.investment && payload.investment.error) {
      state.formError.textContent = payload.investment.error;
      state.formError.style.display = 'block';
      showInvestField();
      return;
    }
    if (!payload.toAccount) {
      state.formError.textContent = 'Choose the account to transfer to.';
      state.formError.style.display = 'block';
      focusField(state.transferToEl);
      return;
    }
    if (payload.fromAccount === payload.toAccount) {
      state.formError.textContent = 'From and To must be different accounts.';
      state.formError.style.display = 'block';
      return;
    }
    if (!payload.fromAccount || !payload.amount || Number(payload.amount) <= 0 || !payload.date
      || (!currentSofIsCash() && !payload.fromMonth) || (!toAccountIsCash() && !payload.toMonth)) {
      state.formError.textContent = 'Accounts, amount, date, and the card’s billing month are required.';
      state.formError.style.display = 'block';
      return;
    }

    setSaving(true);
    state.formError.style.display = 'none';
    try {
      const res = await fetch('/api/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mnab-Token': WRITE_TOKEN },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      if (keepOpen) open(null, { keep: { sof: payload.fromAccount, date: payload.date, type: 'Transfer' } });
      else close();
      showToast(...investToast(data, 'Transfer saved'));
      if (typeof state.options.onSaved === 'function') state.options.onSaved(payload, false);
    } catch (err) {
      state.formError.textContent = err.message;
      state.formError.style.display = 'block';
    } finally {
      setSaving(false);
    }
  }

  // Whether the currently-selected SOF is a cash/bank/investment account
  // (vs. a credit card) -- see guessBillingMonth(). Defaults to true when the
  // accounts list hasn't loaded yet or the selected name isn't found, same
  // "unknown reads as cash" convention as isCashAccountType() itself.
  function currentSofIsCash() {
    const accounts = state.accountsCache || [];
    const acct = accounts.find((a) => a.name === state.sofEl.value);
    return isCashAccountType(acct ? acct.type : undefined);
  }

  // Renders the Payee <datalist> from payeeCache, ordered by distance to
  // state.capturedPosition when a position is available (payees with no
  // stored coordinate sort after ones that have one), or plain alphabetical
  // otherwise -- see issue #52. Re-called both after a fresh /api/payees-list
  // fetch and whenever geolocation resolves (which can happen after the
  // initial fetch already rendered the alphabetical fallback).
  function renderPayeeOptions() {
    const pos = state.capturedPosition;
    let ordered;
    if (pos) {
      ordered = payeeCache.slice().sort((a, b) => {
        const da = a.lat != null && a.lon != null ? haversineKm(pos, a) : Infinity;
        const db = b.lat != null && b.lon != null ? haversineKm(pos, b) : Infinity;
        if (da !== db) return da - db;
        return a.name.localeCompare(b.name);
      });
    } else {
      ordered = payeeCache.slice().sort((a, b) => a.name.localeCompare(b.name));
    }
    state.payeeOrdered = ordered;
    renderPayeeSuggest();
  }

  // Payee suggestions under the field (replaces the old <datalist>, which
  // was clumsy on iPhone). Typing: payees containing the text, those that
  // start with it first. Empty field: the nearest payees with a saved
  // location, once the position is known. Tapping one fills the field.
  const SUGGEST_MAX = 8;
  const SUGGEST_NEAR_KM = 2;
  function renderPayeeSuggest() {
    const el = state.payeeSuggEl;
    if (!el) return;
    const q = state.payeeEl.value.trim().toLowerCase();
    const pos = state.capturedPosition;
    const ordered = state.payeeOrdered || [];
    let list;
    if (q) {
      const hits = ordered.filter((p) => { const n = p.name.trim().toLowerCase(); return n !== q && n.includes(q); });
      list = hits.filter((p) => p.name.trim().toLowerCase().startsWith(q)).concat(hits.filter((p) => !p.name.trim().toLowerCase().startsWith(q)));
    } else if (pos) {
      list = ordered.filter((p) => p.lat != null && p.lon != null && haversineKm(pos, p) <= SUGGEST_NEAR_KM);
    } else {
      list = [];
    }
    const html = list.slice(0, SUGGEST_MAX).map((p) => {
      const km = pos && p.lat != null && p.lon != null ? haversineKm(pos, p) : null;
      const meta = km != null && km <= SUGGEST_NEAR_KM ? formatDistanceKm(km) : (p.category && p.category !== 'Uncategorised' ? p.category : '');
      return `<button type="button" class="txf-sugg" data-payee="${escapeHtml(p.name)}">${escapeHtml(p.name)}${meta ? ` <span class="txf-sugg-meta">${escapeHtml(meta)}</span>` : ''}</button>`;
    }).join('');
    setHtml(el, html);
  }

  function onPayeeSuggestClick(e) {
    const b = e.target.closest('[data-payee]');
    if (!b) return;
    state.payeeEl.value = b.dataset.payee;
    state.payeeEl.dispatchEvent(new Event('input', { bubbles: true }));
    state.payeeEl.dispatchEvent(new Event('change', { bubbles: true }));
    if (!isDocked()) state.payeeEl.blur(); // closes the phone keyboard; the tray comes back
  }

  // Populates the Payee field's <datalist> with every known payee (now read
  // from the `Payees` tab, not `transactions` -- see issue #52) so typing
  // offers native browser autocomplete. Best-effort: the field stays a
  // normal free-text input either way, so a failure here just means no
  // suggestions rather than a broken form.
  async function loadPayees() {
    try {
      const res = await fetch('/api/payees-list');
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      payeeCache = data.payees || [];
      renderPayeeOptions();
      if (state.overlay.classList.contains('open')) renderKind(); // payee Kind overrides just arrived
    } catch (err) {
      // Silent -- autocomplete is a nice-to-have, not worth surfacing an error for.
    }
  }

  function hideLocToggle() {
    if (!state.locToggle) return;
    state.locToggle.style.display = 'none';
    state.locToggle.classList.remove('active');
    state.locHint.style.display = 'none';
    if (state.locDist) state.locDist.textContent = '';
  }

  function updateLocHint() {
    if (!state.locHint) return;
    state.locHint.textContent = state.locationEnabled
      ? 'This payee’s saved location will be updated to here.'
      : 'This payee’s saved location will NOT be updated.';
    state.locHint.style.display = 'block';
  }

  function formatDistanceKm(km) {
    return km < 1 ? Math.round(km * 1000) + 'm' : km.toFixed(1) + 'km';
  }

  // Distance from the captured device position to whichever payee is
  // currently typed into the field, shown right under the location-pin
  // toggle -- reuses the same haversineKm() already used to rank the
  // datalist (see issue #52 follow-up), just run once more against a
  // single payee instead of sorting all of them. Only shows a number when
  // BOTH a position is known and the typed name matches a payee that
  // already has a stored coordinate -- a new/unmatched payee or one with
  // no location on file yet just leaves this blank, same slot either way
  // so nothing shifts position.
  function updateDistanceLabel() {
    if (!state.locDist) return;
    const pos = state.capturedPosition;
    const typed = state.payeeEl.value.trim().toLowerCase();
    const match = pos && typed
      ? payeeCache.find((p) => p.name.trim().toLowerCase() === typed)
      : null;
    state.locDist.textContent = (match && match.lat != null && match.lon != null)
      ? formatDistanceKm(haversineKm(pos, match))
      : '';
  }

  // Location capture is offered for edit opens too, not just new
  // transactions (see issue #52's original, more conservative edit-mode
  // exclusion -- relaxed per a follow-up request: editing an existing row
  // doesn't *guarantee* you're at the payee, but you might well still be
  // -- e.g. fixing a typo/amount moments after logging it -- so the same
  // best-effort, non-blocking capture + opt-in toggle is offered either
  // way). Never blocks the form, and a denial/timeout/error just leaves the
  // toggle hidden and the Payee list in its alphabetical fallback order.
  // Guarded by locRequestToken so a callback that resolves after the sheet
  // has since been closed/reopened (e.g. for a different transaction) is
  // ignored.
  function requestLocation() {
    const token = ++locRequestToken;
    if (!global.navigator || !navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (token !== locRequestToken) return; // stale -- form moved on since this was requested
        state.capturedPosition = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        state.locationEnabled = true; // defaults on -- logging while at/near the payee is still the common case
        state.locToggle.style.display = 'flex';
        state.locToggle.classList.add('active');
        updateLocHint();
        renderPayeeOptions();
        updateDistanceLabel();
      },
      () => { /* denied/unavailable/timeout -- silent, toggle just stays hidden */ },
      { enableHighAccuracy: false, timeout: 6000, maximumAge: 120000 }
    );
  }

  // opts.prefillAmount (add-mode only): pre-fills the Amount field with a raw
  // digit string/number and focuses Payee instead of Amount once open -- used
  // by the home page's ?amount= quick-add deep link (see issue #30) so a Siri
  // Shortcut only has to prompt for the amount before handing off here.
  //
  // opts.payNow (edit-mode only): the Bills page's Pay button on a bill
  // whose auto-insert row is still Pending. Opens that row dated today, with
  // the billing month re-guessed from today, so saving it records the
  // payment (and clears Pending) instead of adding a second row.
  //
  // opts.type / opts.spread (add-mode only): start as that type ('Expense'
  // or 'Income') with Spread switched on.
  //
  // opts.shortcut (add-mode only): a transaction shortcut (Home's quick-add
  // chips, api/_lib/shortcuts.js) whose payee, account or amount is asked
  // each time. Starts as its type with everything it sets filled in
  // (category and kind as picked), and focuses the first blank field.
  //
  // opts.prefill (add-mode only): { payee, sof, amount, notes, billId } --
  // the Bills page's Pay button on a bill with no auto-insert row yet. The
  // new row is linked to the bill (Source ID), so it counts as Paid and
  // InstallmentsBills.gs's duplicate protection skips that cycle.
  function open(txn, opts) {
    opts = opts || {};
    state.formError.style.display = 'none';
    // One side panel at a time: others (shared/filter-drawer.js) close.
    document.dispatchEvent(new CustomEvent('mnab:drawer-open', { detail: { id: 'txf' } }));
    state.overlay.classList.add('open');
    const todayStr = todayISO();
    state.monthTouched = false;
    const isEditOpen = !!(txn && state.options.supportEditDelete);
    state.editingTxn = isEditOpen ? txn : null;
    state.saveBtn.style.display = '';
    // On Add, Transfer writes a fresh two-leg pair. On Edit it converts this
    // row into one leg of a pair (see "Convert to transfer") -- offered only
    // for a row that isn't already a leg of one.
    state.editingRow = isEditOpen ? txn.rowNumber : null;
    state.transferBtn.style.display = !isEditOpen || canConvertToTransfer() ? '' : 'none';
    state.toMonthTouched = false;
    state.convertBaseType = isEditOpen && txn.type === 'Income' ? 'Income' : 'Expense';
    state.candidates = [];
    state.linkRow = null;
    state.pairDeclined = new Set();
    state.investOn.checked = true;
    state.investUnits.value = '';
    state.investPrice.value = '';
    state.statementMonthApplied = false;
    state.billDismissed = new Set();
    state.prefillSof = null;
    state.kindTouched = false;
    state.billId = isEditOpen && txn.billId ? txn.billId : '';
    state.billIdOriginal = state.billId;
    state.kindManual = !!(isEditOpen && txn.kindRule === 'manual' && (txn.kind === 'Fixed' || txn.kind === 'Variable' || (txn.kind === 'Transfer' && txn.investOut)));
    state.kindChoice = state.kindManual ? txn.kind : 'Variable';
    state.catTouched = false;
    state.catManual = !!(isEditOpen && txn.categoryRule === 'manual' && txn.category);
    state.catChoice = state.catManual ? txn.category : '';
    state.catOriginal = isEditOpen ? { category: txn.category || null, rule: txn.categoryRule || '', payee: txn.payee || '' } : null;
    if (state.catRememberCb) state.catRememberCb.checked = false;
    state.spreadOriginal = isEditOpen && Number.isInteger(txn.spreadWeeks) && txn.spreadWeeks > 0 ? txn.spreadWeeks : null;
    state.spreadOn = !!state.spreadOriginal;
    state.spreadN = state.spreadOriginal || SPREAD_DEFAULT;
    state.stealOriginal = !!(isEditOpen && txn.steal);
    state.stealOn = state.stealOriginal;
    state.splitLines = isEditOpen ? splitLinesFromTxn(txn) : [];
    state.splitOn = state.splitLines.length > 0;
    state.splitOriginal = splitKey(isEditOpen && txn.split && !txn.split.error ? state.splitLines.map((l, i) => ({ amount: splitAmount(l), spreadWeeks: l.inBudget === false ? null : l.spreadWeeks, memo: l.memo, steal: l.steal, transferAccount: l.account, month: l.month, category: l.transfer ? (txn.split.lines[i].inBudget ? 'Investing' : 'Transfer') : l.category })) : []);
    if (isEditOpen && txn.split && (txn.split.error || (txn.split.lines || []).some((l) => l.legMissing))) state.splitOriginal = 'error'; // always resave a broken split
    candidatesToken++;
    clearTimeout(candidatesTimer);
    if (isEditOpen) state.transferToEl.value = '';

    // Location capture is offered for edit opens too, not just new
    // transactions (see issue #52's original, more conservative edit-mode
    // exclusion -- relaxed per a follow-up request: editing an existing row
    // doesn't *guarantee* you're at the payee, but you might well still be
    // -- e.g. fixing a typo/amount moments after logging it -- so the same
    // best-effort, non-blocking capture + opt-in toggle is offered either
    // way. requestLocation() itself bumps locRequestToken, which is what
    // invalidates any still-in-flight request from a previous open.
    state.capturedPosition = null;
    state.locationEnabled = false;
    hideLocToggle();
    requestLocation();
    renderPayeeOptions();

    if (isEditOpen) {
      state.editingRow = txn.rowNumber;
      state.sheetTitle.textContent = 'Edit transaction';
      state.payeeEl.value = txn.payee;
      state.sofEl.value = txn.sof;
      state.amountInput.value = formatAmountDisplay(digitsOnly(String(Math.round(txn.amount))));
      state.notesEl.value = txn.notes || '';
      if (opts.payNow) {
        state.sheetTitle.textContent = 'Pay bill';
        state.dateInput.value = todayStr;
        state.monthInput.value = guessBillingMonth(todayStr, currentSofIsCash());
        state.monthTouched = false; // follow the date if they change it
      } else {
        state.dateInput.value = txn.date || todayStr;
        state.monthInput.value = currentSofIsCash() ? '' : (txn.month || guessBillingMonth(state.dateInput.value, false));
        state.monthTouched = true; // editing an existing row -- don't override its saved month on open
      }
      setToggle('txf-type-toggle', 'type', txn.type);
      setToggle('txf-status-toggle', 'status', txn.cleared === 'Cleared' ? 'Cleared' : 'Uncleared');
      state.deleteLink.style.display = 'block';
      // A payee rule from this row's original bank text (/payees Rules tab).
      state.ruleLink.href = '/payees/?rule-from=' + encodeURIComponent(txn.rowNumber);
      state.ruleLink.style.display = 'block';
      // An edit whose save failed ("Not saved" toast → Edit): the row as it
      // was, with the unsaved changes on top, so a save sends them again.
      if (opts.restore) applyRestore(opts.restore);
    } else {
      state.editingRow = null;
      state.sheetTitle.textContent = 'Add transaction';
      state.payeeEl.value = '';
      // Default the Source of Funds to whatever the host page says is
      // currently being viewed (e.g. the account detail screen on the
      // Accounts page), via the getDefaultSof() option -- applied here in
      // open() itself, not by a page-level click listener on the FAB, so it
      // covers every way an add-transaction sheet can be opened (FAB tap,
      // the "N" hardware-keyboard shortcut below, or any future trigger)
      // and every viewport uniformly. Falls back to leaving the field as-is
      // when the page doesn't supply one or has nothing to default to yet.
      const defaultSof = typeof state.options.getDefaultSof === 'function'
        ? state.options.getDefaultSof()
        : null;
      if (defaultSof) state.sofEl.value = defaultSof;
      const prefill = opts.prefill || null;
      state.prefillSof = prefill && prefill.sof ? prefill.sof : null;
      if (state.prefillSof) state.sofEl.value = state.prefillSof;
      state.amountInput.value = opts.prefillAmount != null
        ? formatAmountDisplay(digitsOnly(String(opts.prefillAmount)))
        : (prefill && prefill.amount != null ? formatAmountDisplay(digitsOnly(String(Math.round(prefill.amount)))) : '');
      state.notesEl.value = prefill && prefill.notes ? prefill.notes : '';
      if (prefill) {
        state.sheetTitle.textContent = 'Pay bill';
        state.payeeEl.value = prefill.payee || '';
        if (prefill.billId) state.billId = prefill.billId; // billIdOriginal stays '' so the save sends it
      }
      const sc = opts.shortcut || null;
      if (sc) {
        if (sc.payee) state.payeeEl.value = sc.payee;
        if (sc.account) { state.prefillSof = sc.account; state.sofEl.value = sc.account; }
        if (sc.amount) state.amountInput.value = formatAmountDisplay(digitsOnly(String(Math.round(sc.amount))));
        if (sc.notes) state.notesEl.value = sc.notes;
        if (sc.category) { state.catManual = true; state.catChoice = sc.category; state.catTouched = true; }
        if (sc.kind && sc.type !== 'Income') { state.kindManual = true; state.kindChoice = sc.kind; state.kindTouched = true; }
        if (sc.spreadWeeks > 1) { state.spreadOn = true; state.spreadN = sc.spreadWeeks; }
      }
      state.dateInput.value = todayStr;
      state.monthInput.value = guessBillingMonth(todayStr, currentSofIsCash());
      // opts.type ('Expense' / 'Income') and opts.spread (start with the
      // spread switched on): Home's "+ Spread expense" / "+ Spread income".
      const startType = sc ? sc.type : opts.type;
      setToggle('txf-type-toggle', 'type', startType === 'Income' ? 'Income' : 'Expense');
      if (opts.spread) state.spreadOn = true;
      // Default to Uncleared -- most transactions are logged before they've
      // actually posted/cleared on the account, so Uncleared is the more
      // accurate starting state. Cleared is still one tap away.
      setToggle('txf-status-toggle', 'status', 'Uncleared');
      // opts.keep (Save & add another): the next one starts with the same
      // type, account and date.
      const keep = opts.keep || null;
      if (keep) {
        if (keep.type) setToggle('txf-type-toggle', 'type', keep.type);
        if (keep.sof) { state.prefillSof = keep.sof; state.sofEl.value = keep.sof; }
        if (keep.date) state.dateInput.value = keep.date;
        state.monthInput.value = guessBillingMonth(state.dateInput.value, currentSofIsCash());
      }
      if (opts.restore) applyRestore(opts.restore);
      state.deleteLink.style.display = 'none';
      state.ruleLink.style.display = 'none';
    }
    applyTypeMode();
    updateAmountColor();
    resizeAmountInput();
    renderKind();

    // Phone layout: start on the keypad. A pre-filled amount is "fresh": the
    // first digit typed replaces it, like a calculator.
    state.keypadFresh = !!digitsOnly(state.amountInput.value);
    state.amountInput.classList.toggle('txf-amount-fresh', state.keypadFresh);
    state.sheet.classList.remove('txf-typing');
    setPanel('keypad');
    applyDock();
    syncViewport();
    renderPayeeSuggest();
    syncFooter();
    renderChips();

    // Autofocus the amount field for a new transaction so typing the amount
    // can start immediately -- but not when editing an existing one, where
    // jumping straight to the amount could be surprising / cause an
    // accidental edit before the rest of the fields have been reviewed
    // (Payee is focused instead). If the amount arrived pre-filled
    // (opts.prefillAmount), focus Payee next instead, since Amount is
    // already done. ModalA11y.open() applies this focus target, then keeps
    // Tab cycling within the sheet and wires Escape to close() -- see that
    // file's header comment.
    const sc = !isEditOpen && opts.shortcut;
    // On phones the amount takes the in-app keypad (no phone keyboard), so
    // focusing it is safe on every open; Payee only when a shortcut asks
    // for one.
    const phoneFocus = sc && sc.amount && !sc.payee ? state.payeeEl : state.amountInput;
    const focusTarget = !isDocked() ? phoneFocus : sc
      ? (!sc.amount ? state.amountInput : !sc.payee ? state.payeeEl : !sc.account ? state.sofEl : state.amountInput)
      : isEditOpen || opts.prefill
        ? state.payeeEl
        : (opts.prefillAmount != null ? state.payeeEl : state.amountInput);
    ModalA11y.open(state.overlay, { focus: focusTarget, onClose: close });
  }

  // opts.restore: a payload whose save failed ("Not saved" toast → Edit).
  // On an edit, spread and steal are put back only when the payload changed
  // them (it carries those keys only then).
  function applyRestore(r) {
    setToggle('txf-type-toggle', 'type', r.type === 'Income' ? 'Income' : 'Expense');
    state.payeeEl.value = r.payee || '';
    if (r.sof) { state.prefillSof = r.sof; state.sofEl.value = r.sof; }
    state.amountInput.value = formatAmountDisplay(digitsOnly(String(r.amount || '')));
    state.notesEl.value = r.notes || '';
    if (r.date) state.dateInput.value = r.date;
    if (r.month && !currentSofIsCash()) { state.monthInput.value = r.month; state.monthTouched = true; }
    if (r.cleared) setToggle('txf-status-toggle', 'status', r.cleared);
    if (r.categoryManual && r.category) { state.catManual = true; state.catChoice = r.category; state.catTouched = true; }
    if (r.kindManual && r.kind) { state.kindManual = true; state.kindChoice = r.kind; state.kindTouched = true; }
    if (r.spreadWeeks > 1) { state.spreadOn = true; state.spreadN = r.spreadWeeks; }
    else if (Object.prototype.hasOwnProperty.call(r, 'spreadWeeks')) state.spreadOn = false;
    if (Object.prototype.hasOwnProperty.call(r, 'steal')) state.stealOn = !!r.steal;
    if (r.billId) state.billId = r.billId;
  }

  function close() {
    ModalA11y.close(state.overlay);
    state.overlay.classList.remove('open');
    state.sheet.classList.remove('txf-typing');
    applyDock();
    syncViewport();
  }

  // ── Layout: phone tray / wide-screen dock ───────────────────────────────
  const DOCK_QUERY = '(min-width: 1024px)';
  function isDocked() {
    return !!(global.matchMedia && global.matchMedia(DOCK_QUERY).matches);
  }
  function isOpen() {
    return !!(state && state.overlay.classList.contains('open'));
  }

  // From 1024px the form is a panel beside the page (html.txf-docked makes
  // room for it); below that it covers the screen, and the page behind
  // mustn't scroll (html.txf-locked).
  function applyDock() {
    const root = document.documentElement;
    const open = isOpen();
    const docked = isDocked();
    root.classList.toggle('txf-docked', open && docked);
    root.classList.toggle('txf-locked', open && !docked);
    // The keypad types the amount on phones, so the phone keyboard stays down.
    state.amountInput.setAttribute('inputmode', docked ? 'numeric' : 'none');
  }

  // iPhone: the keyboard shrinks the visual viewport, not the layout one, so
  // a fixed full-height sheet slides under it. Size and place the overlay to
  // the visual viewport instead.
  function syncViewport() {
    const vv = global.visualViewport;
    const ov = state.overlay;
    if (!vv || !isOpen() || isDocked()) {
      ov.style.removeProperty('--txf-vvh');
      ov.style.height = '';
      ov.style.transform = '';
      return;
    }
    ov.style.setProperty('--txf-vvh', vv.height + 'px');
    ov.style.height = vv.height + 'px';
    ov.style.transform = vv.offsetTop ? `translateY(${vv.offsetTop}px)` : '';
  }

  const PANEL_TITLES = { keypad: 'Amount', account: 'Account', date: 'Date', category: 'Category', more: 'More' };
  function setPanel(name) {
    state.panel = name;
    state.tray.dataset.panel = name;
    let title = PANEL_TITLES[name] || '';
    if (name === 'account' && isTransferMode()) title = 'Accounts';
    if (name === 'category' && splitActive()) title = 'Split';
    state.trayTitle.textContent = title;
    state.chipBtns.forEach((b) => {
      const on = b.dataset.panel === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-expanded', on ? 'true' : 'false');
    });
    if (name === 'account' && isTransferMode()) {
      // Open on the side still to pick; Convert's own account is fixed.
      const toFirst = isConvertMode() || (state.sofEl.value && !state.transferToEl.value);
      state.acctStep = toFirst ? 'to' : 'from';
      state.tray.classList.toggle('txf-step-to', toFirst);
    }
    if (name === 'account') renderSofList();
    if (name === 'date') renderQuickDates();
    if (name === 'category') renderCatGrid();
    state.trayBody.scrollTop = 0;
  }

  // Shows the panel holding `el`, then focuses it (validation errors).
  function focusField(el) {
    const panel = el && el.closest && el.closest('.txf-panel');
    if (panel && !isDocked()) setPanel(panel.dataset.panel);
    if (el) el.focus();
  }

  // Wide screens: Save & add another (Add only) and Save & close; an edit
  // gets one Save button carrying the header button's label.
  function syncFooter() {
    if (!state.foot) return;
    const isAdd = state.editingRow === null;
    state.foot.classList.toggle('txf-foot-single', !isAdd);
    state.saveCloseBtn.innerHTML = isAdd
      ? 'Save &amp; close <kbd>Ctrl &#8629;</kbd>'
      : `${escapeHtml(state.saveBtn.textContent)} <kbd>&#8629;</kbd>`;
  }

  function setSaving(on) {
    [state.saveBtn, state.saveNextBtn, state.saveCloseBtn].forEach((b) => { if (b) b.disabled = on; });
  }

  // ── Detail chips (phones) ───────────────────────────────────────────────
  function setChip(btn, label, value, colour) {
    btn.querySelector('.txf-chip-label').textContent = label;
    const dot = colour ? `<span class="txf-chip-dot" style="--ctg:${escapeHtml(colour)}"></span>` : '';
    setHtml(btn.querySelector('.txf-chip-value'), `${dot}<span>${escapeHtml(value)}</span>`);
  }

  function isoOffset(days) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function dayLabel(iso) {
    if (!iso) return 'Pick a date';
    if (iso === isoOffset(0)) return 'Today';
    if (iso === isoOffset(-1)) return 'Yesterday';
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return `${WEEKDAYS[dt.getDay()]} ${d} ${SHORT_MONTHS[m - 1]}`;
  }

  function renderChips() {
    if (!state || !state.chipBtns || !isOpen()) return;
    const [acc, date, cat, more] = state.chipBtns;
    const transfer = isTransferMode();
    if (transfer) {
      const to = state.transferToEl.value;
      setChip(acc, isConvertMode() && !convertThisIsFrom() ? 'From → this account' : 'From → To', `${state.sofEl.value || '?'} → ${to || 'choose'}`);
    } else {
      setChip(acc, 'Account', state.sofEl.value || 'Choose');
    }
    // The billing month only shows when it isn't the date's own month.
    const iso = state.dateInput.value;
    const mv = state.statementMonthApplied || !currentSofIsCash() ? state.monthInput.value : '';
    const ownMonth = iso ? iso.slice(0, 7) : '';
    const monthNote = mv && mv !== ownMonth ? ` · for ${SHORT_MONTHS[Number(mv.slice(5, 7)) - 1]}` : '';
    setChip(date, 'Date', dayLabel(iso) + monthNote);

    const catShown = state.catGroup.style.display !== 'none';
    cat.hidden = !catShown;
    if (catShown) {
      if (splitActive()) {
        setChip(cat, 'Category', `Split · ${state.splitLines.length} lines`);
      } else {
        const eff = effectiveCategory();
        const CUI = global.CategoryUI;
        setChip(cat, 'Category', eff.category || 'None', eff.category && CUI ? CUI.colourFor(eff.category) : null);
      }
    }

    const parts = [];
    if (state.kindGroup.style.display !== 'none') {
      const fixed = staticKind();
      parts.push(fixed ? fixed.kind : effectiveKind().kind);
    }
    parts.push(getToggle('txf-status-toggle', 'status') || 'Uncleared');
    if (state.spreadGroup.style.display !== 'none' && state.spreadOn) parts.push(`${state.spreadN} wk`);
    if (stealActive()) parts.push('Hole');
    if (state.notesEl.value.trim()) parts.push('Note');
    setChip(more, 'More', parts.join(' · '));
    if (state.panel === 'category') renderCatGrid();
    // The docked panel shows every panel at once, so its month steppers
    // follow the date/account guesses too.
    if (state.panel === 'date' || isDocked()) renderQuickDates();
  }

  let chipsFrame = 0;
  function scheduleChips() {
    if (chipsFrame) return;
    chipsFrame = (global.requestAnimationFrame || setTimeout)(() => { chipsFrame = 0; renderChips(); });
  }

  // ── Tray panels (phones) ────────────────────────────────────────────────
  function onKeypad(e) {
    const b = e.target.closest('[data-key]');
    if (!b) return;
    const k = b.dataset.key;
    let d = digitsOnly(state.amountInput.value);
    if (state.keypadFresh) {
      state.keypadFresh = false;
      state.amountInput.classList.remove('txf-amount-fresh');
      if (k !== 'del') d = '';
    }
    if (k === 'del') d = d.slice(0, -1);
    else d = (d + k).replace(/^0+/, '');
    if (d.length > 13) return;
    state.amountInput.value = formatAmountDisplay(d);
    state.amountInput.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Phones: the account selects shown as tappable lists, built from each
  // select's own options (the To list already leaves out the From account).
  function optListHtml(select) {
    const cur = select.value;
    return Array.from(select.options).filter((o) => o.value).map((o) => {
      const on = o.value === cur;
      const acct = (state.accountsCache || []).find((a) => a.name === o.value);
      const meta = acct && acct.type ? String(acct.type) : '';
      return `<button type="button" class="txf-opt${on ? ' active' : ''}" role="option" aria-selected="${on}" data-value="${escapeHtml(o.value)}">` +
        `<span>${escapeHtml(o.textContent)}</span>${meta ? `<span class="txf-opt-meta">${escapeHtml(meta)}</span>` : ''}</button>`;
    }).join('');
  }
  function renderSofList() {
    setHtml(state.sofListEl, optListHtml(state.sofEl));
    if (isTransferMode()) {
      setHtml(state.toListEl, optListHtml(state.transferToEl));
      renderAcctTabs();
    }
  }

  // Phones, Transfer: From and To are two tabs over one list at a time.
  // Stacked, the To list started below every From account (10+ cards), out
  // of sight in the short tray.
  function setAcctStep(step) {
    state.acctStep = step;
    state.tray.classList.toggle('txf-step-to', step === 'to');
    renderAcctTabs();
    state.trayBody.scrollTop = 0;
  }
  function renderAcctTabs() {
    const short = (t) => t.replace(/ account| \(this entry\)/g, '');
    [[state.sofEl, state.sofLabel, 'from'], [state.transferToEl, state.transferToLabel, 'to']].forEach(([sel, lab, step]) => {
      const b = state.acctTabsEl.querySelector(`[data-step="${step}"]`);
      b.querySelector('.txf-acct-tab-l').textContent = short(lab.textContent);
      b.querySelector('.txf-acct-tab-v').textContent = sel.value || 'Choose';
      const on = state.acctStep === step;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  function onAcctTabClick(e) {
    const b = e.target.closest('[data-step]');
    if (b) setAcctStep(b.dataset.step);
  }

  function onSofListClick(e) {
    const b = e.target.closest('[data-value]');
    if (!b) return;
    const select = e.currentTarget === state.toListEl ? state.transferToEl : state.sofEl;
    if (select.disabled) return;
    select.value = b.dataset.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    renderSofList();
    // Picked From with no To yet: on to the To tab.
    if (isTransferMode() && select === state.sofEl && !state.transferToEl.value) {
      setAcctStep('to');
      return;
    }
    // A transfer needs both accounts before going back to the keypad. One to
    // or from an investment account stays here: its "Also log a buy" block
    // (and units) sits under the lists.
    if (!isTransferMode() || (state.sofEl.value && state.transferToEl.value)) {
      if (isTransferMode() && investSide()) {
        renderInvest();
        state.investEl.scrollIntoView({ block: 'nearest' });
      } else {
        setPanel('keypad');
      }
    }
  }

  function renderQuickDates() {
    const cur = state.dateInput.value;
    setHtml(state.quickDatesEl, [0, -1, -2].map((off) => {
      const iso = isoOffset(off);
      const [, m, d] = iso.split('-').map(Number);
      const name = off === 0 ? 'Today' : off === -1 ? 'Yesterday' : WEEKDAYS[new Date(iso + 'T00:00:00').getDay()];
      return `<button type="button" class="txf-qd${iso === cur ? ' active' : ''}" data-date="${iso}">${name}<small>${d} ${SHORT_MONTHS[m - 1]}</small></button>`;
    }).join(''));
    renderDateRows();
  }

  // Billing month as ‹ Mon YYYY › steppers (from and to on a transfer), on
  // phones and in the docked panel alike; the month inputs stay hidden and
  // hold the value.
  function monthText(v) {
    if (!v) return 'Choose';
    return `${SHORT_MONTHS[Number(v.slice(5, 7)) - 1]} ${v.slice(0, 4)}`;
  }
  function renderDateRows() {
    const iso = state.dateInput.value;
    const quick = [0, -1, -2].map(isoOffset);
    state.otherDateVal.textContent = iso && !quick.includes(iso) ? `${dayLabel(iso)} ›` : 'Pick ›';
    state.otherDateInput.value = iso || '';
    // Only a card leg has a month: a card payment's statement month, the
    // account's own on a card, the other leg's on a transfer to a card.
    const rows = [];
    if (state.statementMonthApplied || !currentSofIsCash()) rows.push([state.monthInput, state.monthLabel.textContent, 'from']);
    if (isTransferMode() && state.toMonthRow.style.display !== 'none' && !toAccountIsCash()) rows.push([state.toMonthInput, state.toMonthLabel.textContent, 'to']);
    // Re-rendering replaces the buttons: keep keyboard focus on the one
    // that was pressed.
    const focused = document.activeElement && state.monthStepsEl.contains(document.activeElement)
      ? document.activeElement : null;
    const refocus = focused && focused.dataset.monthStep
      ? `[data-month-step="${focused.dataset.monthStep}"][data-month-key="${focused.dataset.monthKey}"]` : '';
    setHtml(state.monthStepsEl, rows.map(([input, label, key]) =>
      `<div class="txf-date-row txf-month-step"><span>${escapeHtml(label)}</span><span class="txf-stepper">` +
      `<button type="button" data-month-step="-1" data-month-key="${key}" aria-label="Earlier month">&#8249;</button>` +
      `<span class="txf-stepper-val">${escapeHtml(monthText(input.value))}</span>` +
      `<button type="button" data-month-step="1" data-month-key="${key}" aria-label="Later month">&#8250;</button></span></div>`).join(''));
    if (refocus && !state.monthStepsEl.contains(document.activeElement)) {
      const b = state.monthStepsEl.querySelector(refocus);
      if (b) b.focus();
    }
  }
  function onMonthStepClick(e) {
    const b = e.target.closest('[data-month-step]');
    if (!b) return;
    const input = b.dataset.monthKey === 'to' ? state.toMonthInput : state.monthInput;
    const base = input.value || (state.dateInput.value || todayISO()).slice(0, 7);
    const d = new Date(Number(base.slice(0, 4)), Number(base.slice(5, 7)) - 1, 1);
    d.setMonth(d.getMonth() + Number(b.dataset.monthStep));
    input.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    input.dispatchEvent(new Event('input', { bubbles: true })); // marks it hand-set
    input.dispatchEvent(new Event('change', { bubbles: true }));
    renderDateRows();
  }
  function onOtherDateChange() {
    if (!state.otherDateInput.value) return;
    state.dateInput.value = state.otherDateInput.value;
    state.dateInput.dispatchEvent(new Event('input', { bubbles: true }));
    state.dateInput.dispatchEvent(new Event('change', { bubbles: true }));
    renderQuickDates();
  }

  function onQuickDateClick(e) {
    const b = e.target.closest('[data-date]');
    if (!b) return;
    state.dateInput.value = b.dataset.date;
    state.dateInput.dispatchEvent(new Event('input', { bubbles: true }));
    state.dateInput.dispatchEvent(new Event('change', { bubbles: true }));
    renderQuickDates();
  }

  // Category grid (phones): the categories this type can take, in their
  // groups' order, after Search (opens the full picker) and Automatic.
  function renderCatGrid() {
    const CUI = global.CategoryUI;
    const data = state.catData;
    const show = !!(CUI && data && !splitActive());
    state.catGroup.classList.toggle('txf-has-grid', show);
    if (!show) { setHtml(state.catGridEl, ''); return; }
    const type = categoryType();
    const eff = effectiveCategory();
    const current = eff.rule === 'manual' && eff.category ? eff.category.toLowerCase() : '';
    let usable = data.categories.filter((c) => {
      if (type === 'Expense' && c.group === 'Income') return false;
      return c.active || c.name.toLowerCase() === current;
    });
    if (type === 'Income') usable = usable.filter((c) => c.group === 'Income').concat(usable.filter((c) => c.group !== 'Income'));
    const auto = autoCategory();
    let html = '<button type="button" class="txf-cat-opt txf-cat-opt-plain txf-cat-search" data-cat-more="1">Search categories</button>';
    html += `<button type="button" class="txf-cat-opt txf-cat-opt-plain${current ? '' : ' active'}" data-cat="auto">Automatic${auto.category ? ` · ${escapeHtml(auto.category)}` : ''}</button>`;
    html += usable.map((c) => {
      const on = c.name.toLowerCase() === current;
      return `<button type="button" class="txf-cat-opt${on ? ' active' : ''}" data-cat="${escapeHtml(c.name)}" style="--ctg:${escapeHtml(c.colour || '#9ca3af')}"><span class="ctg-dot" aria-hidden="true"></span>${escapeHtml(c.name)}</button>`;
    }).join('');
    setHtml(state.catGridEl, html);
  }

  function onCatGridClick(e) {
    if (e.target.closest('[data-cat-more]')) { onCategoryClick(); return; }
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    const value = b.dataset.cat;
    state.catTouched = true;
    if (value === 'auto') { state.catManual = false; state.catChoice = ''; }
    else { state.catManual = true; state.catChoice = value; }
    renderKind();
    renderCatGrid();
    renderChips();
    // Stay if "Always use X for <payee>" is now offered; else back to the keypad.
    if (state.catRememberEl.style.display === 'none') setPanel('keypad');
  }

  // Wide screens: Enter saves (Add: and starts the next one), Ctrl/Cmd+Enter
  // saves and closes. Phones: Enter (the keyboard's Done) just closes the
  // keyboard.
  function onSheetKeydown(e) {
    if (e.key !== 'Enter' || e.isComposing || e.defaultPrevented) return;
    const t = e.target;
    const tag = t && t.tagName;
    if (tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A' || tag === 'SELECT') return;
    if (tag !== 'INPUT') return;
    if (!isDocked()) {
      e.preventDefault();
      t.blur();
      return;
    }
    e.preventDefault();
    const isAdd = state.editingRow === null;
    handleSave({ keepOpen: isAdd && !(e.ctrlKey || e.metaKey) });
  }

  // Keeps payeeCache in sync with our OWN successful save, without an extra
  // /api/payees-list round-trip. This mirrors upsertPayee()'s own decision
  // logic server-side (see api/_lib/sheets.js) using the exact payload we
  // just POSTed and already know was accepted (handleSave only calls this
  // after `data.error` came back empty): existing payee + coords sent ->
  // overwrite; existing payee + no coords sent -> leave as-is; no matching
  // payee -> add one. Matching is case-insensitive to mirror the server's
  // own normalizePayeeName(), so "alpha cafe" doesn't get spliced in as a
  // second, distinct-looking entry next to a cached "Alpha Cafe". Called
  // after both new-transaction and edit saves -- transactions-update.js
  // now also upserts the Payees registry (mirroring transactions-add.js),
  // so an edit that left the location-pin toggle on has a coordinate
  // update to splice into the cache too, same as a new transaction would.
  function upsertLocalPayeeCache(name, lat, lon) {
    const trimmedName = String(name || '').trim();
    if (!trimmedName) return;
    const key = trimmedName.toLowerCase();
    const hasCoords = lat != null && lon != null;
    const existing = payeeCache.find((p) => p.name.trim().toLowerCase() === key);
    if (existing) {
      if (hasCoords) { existing.lat = lat; existing.lon = lon; }
    } else {
      payeeCache.push({ name: trimmedName, lat: hasCoords ? lat : null, lon: hasCoords ? lon : null, kind: null, category: null });
    }
  }

  // opts.keepOpen (Add only, wide screens' "Save & add another" / Enter):
  // the form clears for the next one, keeping type, account and date.
  async function handleSave(opts) {
    const keepOpen = !!(opts && opts.keepOpen === true);
    const isEdit = state.options.supportEditDelete && state.editingRow !== null;
    if (!isEdit && isTransferMode()) return handleTransferSave(keepOpen);
    if (isEdit && isTransferMode()) return handleConvertSave();

    const payload = {
      payee: state.payeeEl.value.trim(),
      type: getToggle('txf-type-toggle', 'type'),
      sof: state.sofEl.value,
      amount: digitsOnly(state.amountInput.value),
      date: state.dateInput.value,
      month: currentSofIsCash() ? '' : state.monthInput.value, // cards only
      cleared: getToggle('txf-status-toggle', 'status'),
      notes: state.notesEl.value.trim(),
    };

    // A captured position can be sent on either a new transaction or an
    // edit -- see requestLocation()/open(). Whether it actually overwrites
    // the payee's stored coordinate is entirely up to the location-pin
    // toggle's on/off state, same as before (see the toggle click handler
    // in mount() below); this just stops gating the whole thing on isEdit.
    if (state.capturedPosition && state.locationEnabled) {
      payload.lat = state.capturedPosition.lat;
      payload.lon = state.capturedPosition.lon;
      payload.updatePayeeLocation = true;
    } else {
      payload.updatePayeeLocation = false;
    }

    addKindToPayload(payload);
    addCategoryToPayload(payload);
    addSpreadToPayload(payload, isEdit);
    addStealToPayload(payload, isEdit);

    if (!payload.payee || !payload.sof || !payload.amount || !payload.date || (!currentSofIsCash() && !payload.month)) {
      state.formError.textContent = 'Payee, account, amount, date, and month are required.';
      state.formError.style.display = 'block';
      return;
    }
    if (splitActive()) {
      const problem = splitProblem();
      if (problem) {
        state.formError.textContent = problem;
        state.formError.style.display = 'block';
        return;
      }
      if (!isEdit) payload.split = splitPayload();
    }

    // Neither a new row nor an edit waits for the sheet: the form closes (or
    // clears for the next one) at once and the save finishes in the
    // background -- a toast with Undo (new rows) once it lands, or Retry /
    // Edit if it fails.
    if (!isEdit) { startAdd(payload, keepOpen); return; }
    startEdit(payload);
  }

  function startEdit(payload) {
    const job = {
      payload,
      rowNumber: state.editingRow,
      txn: state.editingTxn,
      remember: !!state.catRememberCb.checked,
      splitLines: splitEditLines(),
    };
    close();
    sendEdit(job);
  }

  async function sendEdit(job) {
    const { payload } = job;
    const label = `${Money.payee(payload.payee)} ${Money.full(payload.amount)}`;
    showToast(`Saving ${label}…`, 0);
    let data = {};
    try {
      const res = await fetch('/api/transactions-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mnab-Token': WRITE_TOKEN },
        body: JSON.stringify({ ...payload, rowNumber: job.rowNumber }),
      });
      try { data = await res.json(); } catch (_) { data = {}; }
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    } catch (err) {
      showToast(`Not saved: ${label}. ${err.message}`, 0, [
        { label: 'Retry', run: () => sendEdit(job) },
        { label: 'Edit', run: () => open(job.txn, { restore: payload }) },
      ], { bad: true });
      return;
    }
    const splitErr = job.splitLines ? await saveSplitAfterEdit(job.rowNumber, payload, job.splitLines) : '';
    const syncErr = !splitErr && data.splitSyncError;
    upsertLocalPayeeCache(payload.payee, payload.lat, payload.lon);
    renderPayeeOptions();
    // A leg of a transfer linked to an investment buy / sell: the server
    // moved the other leg and the activity too (api/_lib/investments.js
    // syncFromLeg), so the list refetches to show the other leg.
    const inv = data.investment;
    const invMsg = inv && inv.error ? `Saved, but the linked ${inv.type ? inv.type.toLowerCase() : 'investment'} wasn’t updated: ${inv.error}`
      : inv ? `Saved · ${label} · other leg and ${inv.account} ${inv.type.toLowerCase()} updated` : '';
    showToast(splitErr ? `Saved, but not split: ${splitErr}` : syncErr ? `Saved, but the split’s transfer didn’t follow: ${syncErr}` : (invMsg || `Saved · ${label}`), splitErr || syncErr || (inv && inv.error) ? 6000 : undefined);
    rememberPayeeCategory(payload, job.remember);
    requestBudgetCheck();
    // The row as it is now, so a list can patch just this row instead of
    // refetching (null when the lines changed or the server couldn't say).
    const row = job.splitLines || splitErr || inv ? null : savedRow(job.txn, payload, data);
    if (typeof state.options.onSaved === 'function') state.options.onSaved(payload, true, { rowNumber: job.rowNumber, row });
  }

  // The row a save produced, in the shape /api/transactions-list sends, for a
  // page to patch its own copy: `base` (the row as listed; null for a new
  // one) with the saved fields and what the server decided (Kind, Category,
  // bill, spread, steal) laid over it. null when the page should refetch
  // instead: the server didn't settle Kind and Category (`data.complete`),
  // or the row is or becomes a split (its lines come back from the list).
  function savedRow(base, payload, data) {
    if (!data || !data.complete || payload.split || (base && base.split)) return null;
    const rowNumber = (base && base.rowNumber) || data.rowNumber;
    if (!rowNumber) return null;
    const row = Object.assign(
      { transfer: false, paymentId: null, billId: null, spreadWeeks: null, steal: false, split: null },
      base || {},
      {
        rowNumber,
        payee: payload.payee,
        type: payload.type === 'Income' ? 'Income' : 'Expense',
        sof: payload.sof,
        date: payload.date,
        month: payload.month,
        cleared: payload.cleared,
        amount: Number(payload.amount),
        notes: payload.notes || '',
        pending: false,
        kind: data.kind,
        kindRule: data.kindRule,
        category: data.category,
        categoryGroup: data.categoryGroup,
        categoryRule: data.categoryRule,
      },
    );
    if (data.billId !== undefined) row.billId = data.billId || null;
    if (data.spreadWeeks !== undefined) row.spreadWeeks = data.spreadWeeks || null;
    if (data.steal !== undefined) row.steal = !!data.steal;
    return row;
  }

  function startAdd(payload, keepOpen) {
    const remember = !!state.catRememberCb.checked;
    if (keepOpen) open(null, { keep: { sof: payload.sof, date: payload.date, type: payload.type } });
    else close();
    sendAdd(payload, remember);
  }

  async function sendAdd(payload, remember) {
    const label = `${Money.payee(payload.payee)} ${Money.full(payload.amount)}`;
    showToast(`Saving ${label}…`, 0);
    let data = {};
    try {
      const res = await fetch('/api/transactions-add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mnab-Token': WRITE_TOKEN },
        body: JSON.stringify(payload),
      });
      try { data = await res.json(); } catch (_) { data = {}; }
      if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    } catch (err) {
      showToast(`Not saved: ${label}. ${err.message}`, 0, [
        { label: 'Retry', run: () => sendAdd(payload, remember) },
        { label: 'Edit', run: () => open(null, { restore: payload }) },
      ], { bad: true });
      return;
    }
    upsertLocalPayeeCache(payload.payee, payload.lat, payload.lon);
    renderPayeeOptions();
    const added = { rowNumber: data.rowNumber || null, payload };
    const undo = added.rowNumber ? [{ label: 'Undo', run: () => undoAdd(added) }] : null;
    if (data.splitError) showToast(`Saved, but not split: ${data.splitError}`, 6000, undo);
    else showToast(`Saved · ${label}`, 5000, undo);
    rememberPayeeCategory(payload, remember);
    requestBudgetCheck();
    const row = data.splitError ? null : savedRow(null, payload, data);
    if (typeof state.options.onSaved === 'function') state.options.onSaved(payload, false, { rowNumber: added.rowNumber, row });
  }

  async function undoAdd(added) {
    showToast('Undoing…', 0);
    try {
      await undoQuickAdd(added);
    } catch (err) {
      showToast(`Couldn’t undo: ${err.message}`, 5000, null, { bad: true });
      return;
    }
    showToast('Removed');
    if (typeof state.options.onDeleted === 'function') state.options.onDeleted(added.rowNumber);
    else if (typeof state.options.onSaved === 'function') state.options.onSaved(added.payload, false);
  }

  // Debt Exit WS8: a save can push this week's Variable spending past the
  // warning threshold (70% by default) or over budget -- or, after a fix
  // (match, re-kind, delete), back under, which re-arms an alert that
  // already fired. Exported for the pages' bulk Match / Set Kind actions. The server decides
  // and sends the push at most once per week (PushLog tab), so this just
  // asks. Fire-and-forget: keepalive lets it finish if the page navigates,
  // and a failure only means the warning waits for the next check.
  function requestBudgetCheck() {
    try {
      fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'budget-check' }),
        keepalive: true,
      }).catch(() => {});
    } catch (_) { /* fetch unavailable: nothing to do */ }
  }

  async function handleDelete() {
    if (state.editingRow === null) return;
    if (!confirm('Delete this transaction?')) return;
    try {
      const res = await fetch('/api/transactions-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rowNumber: state.editingRow }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      const deletedRow = state.editingRow;
      close();
      showToast('Deleted');
      requestBudgetCheck();
      if (typeof state.options.onDeleted === 'function') state.options.onDeleted(deletedRow);
    } catch (err) {
      state.formError.textContent = err.message;
      state.formError.style.display = 'block';
    }
  }

  function mount(rootEl, options) {
    options = options || {};
    rootEl.innerHTML = FORM_HTML;

    state = {
      options,
      editingRow: null,
      monthTouched: false,
      capturedPosition: null,
      locationEnabled: false,
      accountsCache: [],
      overlay: rootEl.querySelector('#txf-overlay'),
      sheetTitle: rootEl.querySelector('#txf-sheet-title'),
      sheetClose: rootEl.querySelector('#txf-sheet-close'),
      fab: rootEl.querySelector('#txf-fab'),
      toast: rootEl.querySelector('#txf-toast'),
      formError: rootEl.querySelector('#txf-form-error'),
      amountInput: rootEl.querySelector('#txf-f-amount'),
      amountCurrency: rootEl.querySelector('#txf-amount-currency'),
      payeeEl: rootEl.querySelector('#txf-f-payee'),
      payeeSuggEl: rootEl.querySelector('#txf-payee-sugg'),
      payeeOrdered: [],
      sheet: rootEl.querySelector('#txf-sheet'),
      tray: rootEl.querySelector('#txf-tray'),
      trayBody: rootEl.querySelector('#txf-tray-body'),
      trayTitle: rootEl.querySelector('#txf-tray-title'),
      trayDone: rootEl.querySelector('#txf-tray-done'),
      keypadEl: rootEl.querySelector('#txf-keypad'),
      chipBtns: Array.from(rootEl.querySelectorAll('#txf-chips .txf-chip')),
      sofListEl: rootEl.querySelector('#txf-sof-list'),
      toListEl: rootEl.querySelector('#txf-to-list'),
      acctTabsEl: rootEl.querySelector('#txf-acct-tabs'),
      acctStep: 'from',
      quickDatesEl: rootEl.querySelector('#txf-quick-dates'),
      otherDateVal: rootEl.querySelector('#txf-other-date-val'),
      otherDateInput: rootEl.querySelector('#txf-other-date-input'),
      monthStepsEl: rootEl.querySelector('#txf-month-steps'),
      catGridEl: rootEl.querySelector('#txf-cat-grid'),
      catData: null,
      panel: 'keypad',
      keypadFresh: false,
      foot: rootEl.querySelector('#txf-foot'),
      saveNextBtn: rootEl.querySelector('#txf-save-next'),
      saveCloseBtn: rootEl.querySelector('#txf-save-close'),
      toastMsg: rootEl.querySelector('#txf-toast-msg'),
      toastActions: rootEl.querySelector('#txf-toast-actions'),
      toastHasActions: false,
      locToggle: rootEl.querySelector('#txf-loc-toggle'),
      locHint: rootEl.querySelector('#txf-loc-hint'),
      locDist: rootEl.querySelector('#txf-loc-dist'),
      sofEl: rootEl.querySelector('#txf-f-sof'),
      dateInput: rootEl.querySelector('#txf-f-date'),
      monthInput: rootEl.querySelector('#txf-f-month'),
      notesEl: rootEl.querySelector('#txf-f-notes'),
      saveBtn: rootEl.querySelector('#txf-save-btn'),
      deleteLink: rootEl.querySelector('#txf-delete-link'),
      ruleLink: rootEl.querySelector('#txf-rule-link'),
      editingTxn: null,
      convertBaseType: 'Expense',
      candidates: [],
      linkRow: null,
      pairDeclined: new Set(),
      statementMonthApplied: false,
      monthBeforeStatement: '',
      pairBlock: rootEl.querySelector('#txf-pair-block'),
      pairTitle: rootEl.querySelector('#txf-pair-title'),
      pairList: rootEl.querySelector('#txf-pair-list'),
      billedEl: rootEl.querySelector('#txf-billed-check'),
      transferToLabel: rootEl.querySelector('#txf-to-label'),
      toMonthLabel: rootEl.querySelector('#txf-to-month-label'),
      transferBtn: rootEl.querySelector('#txf-type-transfer-btn'),
      payeeGroup: rootEl.querySelector('#txf-payee-group'),
      sofLabel: rootEl.querySelector('#txf-sof-label'),
      monthLabel: rootEl.querySelector('#txf-month-label'),
      transferToGroup: rootEl.querySelector('#txf-transfer-to-group'),
      transferToEl: rootEl.querySelector('#txf-f-to'),
      toMonthRow: rootEl.querySelector('#txf-to-month-row'),
      toMonthInput: rootEl.querySelector('#txf-f-to-month'),
      transferHintEl: rootEl.querySelector('#txf-transfer-hint'),
      investEl: rootEl.querySelector('#txf-invest'),
      investOn: rootEl.querySelector('#txf-invest-on'),
      investTitle: rootEl.querySelector('#txf-invest-title'),
      investUnitsRow: rootEl.querySelector('#txf-invest-units-row'),
      investUnits: rootEl.querySelector('#txf-invest-units'),
      investPrice: rootEl.querySelector('#txf-invest-price'),
      toMonthTouched: false,
      kindGroup: rootEl.querySelector('#txf-kind-group'),
      kindToggle: rootEl.querySelector('#txf-kind-toggle'),
      kindStaticEl: rootEl.querySelector('#txf-kind-static'),
      kindHintEl: rootEl.querySelector('#txf-kind-hint'),
      billSuggestEl: rootEl.querySelector('#txf-bill-suggest'),
      catGroup: rootEl.querySelector('#txf-cat-group'),
      catBtn: rootEl.querySelector('#txf-cat-btn'),
      catHintEl: rootEl.querySelector('#txf-cat-hint'),
      catRememberEl: rootEl.querySelector('#txf-cat-remember'),
      catRememberCb: rootEl.querySelector('#txf-cat-remember-cb'),
      catRememberText: rootEl.querySelector('#txf-cat-remember-text'),
      catSingleEl: rootEl.querySelector('#txf-cat-single'),
      splitToggleBtn: rootEl.querySelector('#txf-split-toggle'),
      splitEl: rootEl.querySelector('#txf-split'),
      splitLinesEl: rootEl.querySelector('#txf-split-lines'),
      splitAddBtn: rootEl.querySelector('#txf-split-add'),
      splitAddTransferBtn: rootEl.querySelector('#txf-split-add-transfer'),
      splitLeftEl: rootEl.querySelector('#txf-split-left'),
      splitOn: false,
      splitLines: [],
      splitOriginal: '[]',
      catManual: false,
      catTouched: false,
      catChoice: '',
      catOriginal: null,
      kindManual: false,
      kindTouched: false,
      kindChoice: 'Variable',
      billId: '',
      billIdOriginal: '',
      billDismissed: new Set(),
      stealGroup: rootEl.querySelector('#txf-steal-group'),
      stealCb: rootEl.querySelector('#txf-steal-cb'),
      stealHintEl: rootEl.querySelector('#txf-steal-hint'),
      stealOn: false,
      stealOriginal: false,
      spreadGroup: rootEl.querySelector('#txf-spread-group'),
      spreadCb: rootEl.querySelector('#txf-spread-cb'),
      spreadRow: rootEl.querySelector('#txf-spread-row'),
      spreadNEl: rootEl.querySelector('#txf-spread-n'),
      spreadUnitEl: rootEl.querySelector('#txf-spread-unit'),
      spreadHintEl: rootEl.querySelector('#txf-spread-hint'),
      spreadLabelEl: rootEl.querySelector('#txf-spread-label'),
      spreadOn: false,
      spreadN: 4,
      spreadOriginal: null,
    };

    if (options.showFab === false) {
      state.fab.style.display = 'none';
    }

    state.amountInput.addEventListener('input', () => {
      state.amountInput.value = formatAmountDisplay(digitsOnly(state.amountInput.value));
      resizeAmountInput();
    });

    rootEl.querySelectorAll('#txf-type-toggle .txf-toggle-btn').forEach((b) =>
      b.addEventListener('click', () => {
        const wasConvert = isConvertMode();
        setToggle('txf-type-toggle', 'type', b.dataset.type);
        // On Edit, Expense/Income decide which side of a conversion this
        // row is -- remember the last one picked before Transfer.
        if (b.dataset.type !== 'Transfer') state.convertBaseType = b.dataset.type;
        state.formError.style.display = 'none';
        applyTypeMode();
        updateAmountColor();
        if (isConvertMode() && !wasConvert) fetchCandidates();
      }));
    rootEl.querySelectorAll('#txf-status-toggle .txf-toggle-btn').forEach((b) =>
      b.addEventListener('click', () => setToggle('txf-status-toggle', 'status', b.dataset.status)));

    state.locToggle.addEventListener('click', () => {
      state.locationEnabled = !state.locationEnabled;
      state.locToggle.classList.toggle('active', state.locationEnabled);
      updateLocHint();
    });
    // Recompute the distance label as the Payee field changes -- typing,
    // picking a datalist suggestion, or clearing it all fire 'input'.
    state.payeeEl.addEventListener('input', updateDistanceLabel);

    state.monthInput.addEventListener('input', () => { state.monthTouched = true; });
    state.dateInput.addEventListener('change', () => {
      if (!state.monthTouched) state.monthInput.value = guessBillingMonth(state.dateInput.value, currentSofIsCash());
    });
    // Switching to a card fills in its month if there's none (only cards
    // have one).
    state.sofEl.addEventListener('change', () => {
      if ((!state.monthTouched || !state.monthInput.value) && state.dateInput.value) {
        state.monthInput.value = guessBillingMonth(state.dateInput.value, currentSofIsCash());
      }
      // The To list excludes whatever From now is (and drops the To pick if
      // it just became the From account).
      if (isTransferMode()) applyTypeMode();
    });

    state.transferToEl.addEventListener('change', () => {
      state.formError.style.display = 'none';
      if (isConvertMode()) {
        if (state.linkRow && state.linkRow.sof !== state.transferToEl.value) state.linkRow = null;
        refreshToMonthGuess();
        refreshConvertUI();
        return;
      }
      refreshToMonthGuess();
      updateTransferHint();
    });
    state.pairList.addEventListener('click', onPairClick);
    state.investOn.addEventListener('change', renderInvest);
    // Decimals are written with a comma; iOS's decimal keypad offers only ".".
    [state.investUnits, state.investPrice].forEach((inp) => inp.addEventListener('input', () => {
      const v = inp.value.replace(/\./g, ',');
      const i = v.indexOf(',');
      const fixed = i < 0 ? v : v.slice(0, i + 1) + v.slice(i + 1).replace(/,/g, '');
      if (fixed !== inp.value) inp.value = fixed;
    }));
    state.toMonthInput.addEventListener('input', () => { state.toMonthTouched = true; });
    state.dateInput.addEventListener('change', () => { if (isTransferMode()) refreshToMonthGuess(); });

    // Convert mode: the statement month follows the date until edited by
    // hand; amount/date edits re-query the other-half candidates and the
    // statement check.
    state.monthInput.addEventListener('input', () => {
      if (state.statementMonthApplied) state.statementMonthTouched = true;
      if (isConvertMode()) refreshBilledCheck();
    });
    state.dateInput.addEventListener('change', () => {
      if (!isConvertMode()) return;
      if (state.statementMonthApplied && !state.statementMonthTouched) {
        state.monthInput.value = guessPaidStatementMonth(state.dateInput.value);
      }
      refreshConvertUI();
      scheduleCandidates();
    });
    state.amountInput.addEventListener('input', () => {
      if (!isConvertMode()) return;
      refreshBilledCheck();
      scheduleCandidates();
    });

    state.kindToggle.addEventListener('click', onKindClick);
    state.kindHintEl.addEventListener('click', onKindHintClick);
    state.billSuggestEl.addEventListener('click', onBillSuggestClick);
    state.catBtn.addEventListener('click', onCategoryClick);
    state.catHintEl.addEventListener('click', onCategoryHintClick);
    state.splitToggleBtn.addEventListener('click', onSplitToggle);
    state.splitAddBtn.addEventListener('click', onSplitAdd);
    state.splitAddTransferBtn.addEventListener('click', onSplitAddTransfer);
    [state.sofEl, state.dateInput].forEach((el) => el.addEventListener('change', () => { if (splitActive()) renderSplit(); }));
    state.splitLinesEl.addEventListener('click', onSplitClick);
    state.splitLinesEl.addEventListener('input', onSplitInput);
    state.splitLinesEl.addEventListener('change', onSplitInput);
    state.amountInput.addEventListener('input', () => { if (splitActive()) renderSplitLeft(); else renderSteal(); });
    state.spreadCb.addEventListener('change', onSpreadToggle);
    state.stealCb.addEventListener('change', onStealToggle);
    state.spreadRow.addEventListener('click', onSpreadStep);
    state.dateInput.addEventListener('change', renderSpread);
    state.dateInput.addEventListener('input', renderSpread);
    // Category names and colours for the button; re-render once they land.
    if (global.CategoryUI) {
      global.CategoryUI.load().then((data) => {
        state.catData = data;
        if (state.overlay.classList.contains('open')) renderKind(); // Kind too: an income offset depends on the category list
      }).catch(() => {});
    }
    // The preview depends on payee (override, bill match), amount (bill
    // match) and notes ("Auto-insert").
    [state.payeeEl, state.amountInput, state.notesEl].forEach((el) => el.addEventListener('input', renderKind));
    state.payeeEl.addEventListener('change', renderKind);

    state.fab.addEventListener('click', () => open(null));
    state.sheetClose.addEventListener('click', close);
    state.overlay.addEventListener('click', (e) => { if (e.target === state.overlay) close(); });
    state.saveBtn.addEventListener('click', () => handleSave());
    state.saveNextBtn.addEventListener('click', () => handleSave({ keepOpen: true }));
    state.saveCloseBtn.addEventListener('click', () => handleSave());

    // Phone tray, chips and suggestions.
    state.chipBtns.forEach((b) => b.addEventListener('click', () => setPanel(state.panel === b.dataset.panel ? 'keypad' : b.dataset.panel)));
    state.trayDone.addEventListener('click', () => setPanel('keypad'));
    // Keypad keys mustn't take focus (it would leave the amount field).
    state.keypadEl.addEventListener('pointerdown', (e) => { if (e.target.closest('[data-key]')) e.preventDefault(); });
    state.keypadEl.addEventListener('click', onKeypad);
    state.amountInput.addEventListener('focus', () => { if (!isDocked() && state.panel !== 'keypad') setPanel('keypad'); });
    // Typing on a hardware keyboard ends "fresh" too.
    state.amountInput.addEventListener('keydown', () => { state.keypadFresh = false; state.amountInput.classList.remove('txf-amount-fresh'); });
    state.sofListEl.addEventListener('click', onSofListClick);
    state.toListEl.addEventListener('click', onSofListClick);
    state.acctTabsEl.addEventListener('click', onAcctTabClick);
    state.quickDatesEl.addEventListener('click', onQuickDateClick);
    state.monthStepsEl.addEventListener('click', onMonthStepClick);
    state.otherDateInput.addEventListener('change', onOtherDateChange);
    state.catGridEl.addEventListener('click', onCatGridClick);
    // A suggestion tap must not blur Payee first: the keyboard closing
    // would move the chips out from under the finger before the click.
    state.payeeSuggEl.addEventListener('pointerdown', (e) => { if (e.target.closest('[data-payee]')) e.preventDefault(); });
    state.payeeSuggEl.addEventListener('click', onPayeeSuggestClick);
    state.payeeEl.addEventListener('input', renderPayeeSuggest);
    state.payeeEl.addEventListener('focus', () => { if (!isDocked()) state.sheet.classList.add('txf-typing'); renderPayeeSuggest(); });
    state.payeeEl.addEventListener('blur', () => { state.sheet.classList.remove('txf-typing'); });
    state.sheet.addEventListener('keydown', onSheetKeydown);
    ['input', 'change', 'click'].forEach((ev) => state.sheet.addEventListener(ev, scheduleChips));
    if (global.visualViewport) {
      global.visualViewport.addEventListener('resize', syncViewport);
      global.visualViewport.addEventListener('scroll', syncViewport);
    }
    global.addEventListener('resize', () => { if (isOpen()) { applyDock(); syncViewport(); } });
    // Another side panel opening (shared/filter-drawer.js) closes this one.
    document.addEventListener('mnab:drawer-open', (e) => {
      if (isOpen() && (!e.detail || e.detail.id !== 'txf')) close();
    });
    state.deleteLink.addEventListener('click', handleDelete);

    // "N" hardware-keyboard shortcut (issue #60): pressing N opens Add
    // transaction, but only while focus isn't in a text field -- an on-screen
    // (soft) keyboard's key taps land on the focused input as normal
    // 'input'/'change' events, not as global 'keydown' events with a plain
    // key value, so this can't misfire while actually typing "n" into a
    // field on a phone. It's meant for an external/hardware keyboard where
    // nothing text-editable has focus. Skipped entirely on pages that hide
    // the FAB (showFab: false) and while the sheet is already open.
    document.addEventListener('keydown', (e) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== 'n' && e.key !== 'N') return;
      if (state.fab.style.display === 'none') return;
      if (state.overlay.classList.contains('open')) return;
      const t = e.target;
      const tag = t && t.tagName;
      const isTextField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable);
      if (isTextField) return;
      e.preventDefault();
      open(null);
    });

    state.accountsReady = loadAccounts();
    loadPayees();
    loadBillRegistry();

    // ?add=1 opens Add transaction on load (issue #69): the sidebar's Add
    // button sends pages without their own + button here. The param is
    // dropped from the URL so a reload doesn't reopen the form.
    if (state.fab.style.display !== 'none' && global.location && /[?&]add=1(&|$)/.test(global.location.search)) {
      const url = new URL(global.location.href);
      url.searchParams.delete('add');
      global.history.replaceState(null, '', url.pathname + url.search + url.hash);
      open(null);
    }
  }

  // ── Quick add (transaction shortcuts) ─────────────────────────────────
  // Home's quick-add chips (api/_lib/shortcuts.js). A shortcut with payee,
  // account and amount all set saves without opening the form: dated today,
  // Uncleared, billing month guessed for its account, category / kind as
  // the shortcut sets them (else automatic). Same endpoint and payload as
  // handleSave(), so the server treats it like any other add. Resolves to
  // { rowNumber, payload }; rejects with the server's message.
  async function quickAdd(sc) {
    if (!sc || !sc.payee || !sc.account || !(Number(sc.amount) > 0)) throw new Error('This shortcut needs a payee, account and amount to save in one tap.');
    await state.accountsReady;
    const acct = (state.accountsCache || []).find((a) => a.name === sc.account);
    if (!acct) throw new Error(`There's no account called ${sc.account}.`);
    const date = todayISO();
    const payload = {
      payee: sc.payee,
      type: sc.type === 'Income' ? 'Income' : 'Expense',
      sof: acct.name,
      amount: String(Math.round(Number(sc.amount))),
      date,
      month: guessBillingMonth(date, isCashAccountType(acct.type)),
      cleared: 'Uncleared',
      notes: sc.notes || '',
      updatePayeeLocation: false,
    };
    if (sc.category) { payload.category = sc.category; payload.categoryManual = true; }
    if (sc.kind && payload.type === 'Expense') { payload.kind = sc.kind; payload.kindManual = true; }
    if (sc.spreadWeeks > 1) payload.spreadWeeks = sc.spreadWeeks;
    const res = await fetch('/api/transactions-add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Mnab-Token': WRITE_TOKEN },
      body: JSON.stringify(payload),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* no body */ }
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    upsertLocalPayeeCache(payload.payee);
    renderPayeeOptions();
    requestBudgetCheck();
    return { rowNumber: data.rowNumber || null, payload };
  }

  // Undo for quickAdd: deletes that row, only if it still holds that
  // payee and amount (transactions-delete's expect check).
  async function undoQuickAdd(added) {
    if (!added || !added.rowNumber) throw new Error('Couldn’t find the new row. Delete it from Transactions.');
    const res = await fetch('/api/transactions-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Mnab-Token': WRITE_TOKEN },
      body: JSON.stringify({ rowNumber: added.rowNumber, expect: { payee: added.payload.payee, amount: added.payload.amount } }),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* no body */ }
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
    requestBudgetCheck();
  }

  global.TransactionForm = { mount, open, close, savedRow, todayISO, guessBillingMonth, isCashAccountType, toast: showToast, requestBudgetCheck, quickAdd, undoQuickAdd };
})(window);
