/* Kind visibility (Debt Exit plan, follow-up to WS1/WS4).
 *
 * Every transaction has a Kind -- Variable / Fixed / Transfer / Income, see
 * api/_lib/kinds.js -- and only Variable counts toward the weekly allowance.
 * Until this module the Kind was only visible by opening a row's edit
 * sheet (and only for Expense rows), so there was no way to check at a
 * glance what the weekly budget was counting. This module is the one place
 * the list pages get:
 *
 *   KindUI.badge(txn)            -> small coloured pill for a row ('' if
 *                                   the row has no Kind, e.g. old API data)
 *   KindUI.describe(txn)         -> { kind, why, counts } plain-text lines
 *                                   for titles / the form
 *   KindUI.filterChipsHTML(id)   -> the Variable / Fixed / Transfer / Income
 *                                   chip row, then Hole / Spread, plus
 *                                   KindUI.wireFilter()
 *   KindUI.matches(txn, kinds)   -> does this row pass the chip filter
 *                                   (kinds: array of picked chips; empty =
 *                                   every row). Kinds OR together, tags OR
 *                                   together, and the two groups AND.
 *   KindUI.quickMenu(anchor, txn)-> the Kind cell's menu: resolves with
 *                                   { kind, budget } or null (see below)
 *   KindUI.bulkAction            -> the "Set kind" entry for BulkSelect's
 *                                   `actions` (a `choices` action, see
 *                                   shared/bulk-actions.js)
 *   KindUI.applyBulk(rowNumbers, choice)
 *                                -> POSTs transactions-update
 *                                   { action: 'setKind' } in one request and
 *                                   returns { updated, skipped }
 *
 * Pairs with shared/kind-ui.css; every class is prefixed knd-.
 */
(function (global) {
  const KINDS = ['Variable', 'Fixed', 'Transfer', 'Income'];
  // Filter tags beside the Kinds: paid from the hole, spread over weeks.
  const TAGS = ['Hole', 'Spread'];
  const CHIPS = KINDS.concat(TAGS);
  // Spread choices in the quick menu (the form's stepper goes 1–52).
  const QUICK_SPREAD = [2, 3, 4, 6, 8, 12, 26, 52];

  const WHY = {
    manual: 'set by you',
    bill: 'linked to a bill',
    'auto-insert': 'auto-inserted bill row',
    payee: 'from the payee’s Kind',
    default: 'automatic',
    transfer: 'marked as a transfer',
    invest: 'into an investment account, counted as spending',
    income: 'income',
    offset: 'income with a spending category, taken off spending',
  };

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function kindOf(txn) {
    const k = txn && txn.kind;
    return KINDS.includes(k) ? k : null;
  }

  function describe(txn) {
    const kind = kindOf(txn);
    if (!kind) return null;
    const rule = txn.kindRule || '';
    return {
      kind,
      rule,
      manual: rule === 'manual',
      why: WHY[rule] || '',
      counts: kind === 'Variable',
    };
  }

  function badge(txn) {
    const d = describe(txn);
    if (!d) return '';
    const counted = d.rule === 'offset' ? 'gives back to' : (d.counts ? 'counts toward' : 'not counted in');
    const title = `${d.kind}${d.why ? ' · ' + d.why : ''} · ${counted} the weekly allowance`;
    const mark = d.manual ? '<span class="knd-manual" aria-hidden="true">✎</span>' : '';
    const html = `<span class="knd-badge knd-${d.kind.toLowerCase()}" title="${escapeHtml(title)}">${d.kind}${mark}</span>`;
    const spread = spreadPill(txn);
    return spread ? `${html} ${spread}` : html;
  }

  // Spread income / spread expense (api/_lib/week.js): "4-wk spread" on a
  // plain Income or Variable Expense row with Spread Weeks set, else ''.
  // Pages that hide the Variable badge (Transactions' card list) show it on
  // its own.
  function spreadPill(txn, opts) {
    const d = describe(txn);
    // From the hole (api/_lib/txn-steals.js): paid by the hole, whole, so
    // it shows in place of any spread.
    if (d && txn.steal && !(txn.split && !txn.split.error) && d.kind === 'Variable' && d.rule !== 'offset' && txn.type !== 'Income') {
      return `<span class="knd-spread knd-hole" title="From the hole · not in the weekly budget">Hole</span>`;
    }
    const n = txn && txn.spreadWeeks;
    if (!d || !Number.isInteger(n) || n < 1) return '';
    if (txn.split && !txn.split.error) return ''; // its lines spread instead
    const income = d.kind === 'Income';
    const expense = d.kind === 'Variable' && d.rule !== 'offset' && txn.type !== 'Income';
    if (!income && !expense) return '';
    const t = income
      ? `Spread over ${n} week${n === 1 ? '' : 's'} of the weekly budget`
      : `Counted over ${n} week${n === 1 ? '' : 's'} of the weekly budget (unless an envelope pays for its category)`;
    const short = opts && opts.short;
    const why = d.why && d.why !== d.kind.toLowerCase() ? ' · ' + d.why : '';
    const title = short ? `${d.kind}${why} · ${t.charAt(0).toLowerCase()}${t.slice(1)}` : t;
    const mark = short && d.manual ? '<span class="knd-manual" aria-hidden="true">✎</span>' : '';
    return `<span class="knd-spread${income ? '' : ' knd-spread-out'}" title="${escapeHtml(title)}">${n}${short ? ' wk' : '-wk spread'}${mark}</span>`;
  }

  // Kind column of the wide tables (Transactions, Account detail, >=1024px).
  // The column fits one pill, so a spread row shows "4 wk" in place of its
  // Variable / Income pill (the Kind moves into the tooltip); every other
  // row shows its Kind pill alone.
  function cellBadge(txn) {
    const spread = spreadPill(txn, { short: true });
    if (spread) return spread;
    const d = describe(txn);
    if (!d) return '';
    const counted = d.rule === 'offset' ? 'gives back to' : (d.counts ? 'counts toward' : 'not counted in');
    const title = `${d.kind}${d.why ? ' · ' + d.why : ''} · ${counted} the weekly allowance`;
    const mark = d.manual ? '<span class="knd-manual" aria-hidden="true">✎</span>' : '';
    return `<span class="knd-badge knd-${d.kind.toLowerCase()}" title="${escapeHtml(title)}">${d.kind}${mark}</span>`;
  }

  function validSplit(txn) { return !!(txn && txn.split && !txn.split.error && Array.isArray(txn.split.lines)); }

  // Hole: the row (or one of its split lines) is paid by the hole.
  function isHole(txn) {
    if (!txn) return false;
    if (validSplit(txn)) return txn.split.lines.some((l) => l.steal);
    return /knd-hole/.test(spreadPill(txn));
  }
  // Spread: the row (or one of its split lines) is spread over weeks.
  function isSpread(txn) {
    if (!txn) return false;
    if (validSplit(txn)) return txn.split.lines.some((l) => !l.steal && Number.isInteger(l.spreadWeeks) && l.spreadWeeks >= 1);
    const pill = spreadPill(txn);
    return !!pill && !/knd-hole/.test(pill);
  }
  const TAG_TEST = { Hole: isHole, Spread: isSpread };

  // picked: Kinds and tags. Nothing picked = every row.
  function matches(txn, picked) {
    if (!picked || !picked.length) return true;
    const kinds = picked.filter((k) => KINDS.includes(k));
    const tags = picked.filter((k) => TAGS.includes(k));
    if (kinds.length && !kinds.includes(kindOf(txn))) return false;
    if (tags.length && !tags.some((t) => TAG_TEST[t](txn))) return false;
    return true;
  }

  // Turns a ?kind= value ("Variable,Hole") into a clean, ordered array.
  function parseKinds(raw) {
    const picked = String(raw || '').split(',').map((s) => s.trim());
    return CHIPS.filter((k) => picked.includes(k));
  }

  // Multi-select: each chip toggles on its own; none on = show everything.
  function filterChipsHTML(id) {
    return `<div class="knd-filter" id="${id}" role="group" aria-label="Filter by kind (pick any; none = all)">` +
      KINDS.map((k) => `<button type="button" class="knd-chip knd-chip-${k.toLowerCase()}" data-kind-filter="${k}" aria-pressed="false">${k}</button>`).join('') +
      '<span class="knd-filter-gap" aria-hidden="true"></span>' +
      TAGS.map((k) => `<button type="button" class="knd-chip knd-chip-tag knd-chip-${k.toLowerCase()}" data-kind-filter="${k}" aria-pressed="false">${k}</button>`).join('') +
      '</div>';
  }

  // Wires a chip row rendered by filterChipsHTML(). A tap toggles that chip;
  // `onChange(kinds)` gets the picked Kinds in KINDS order (empty = all).
  // Returns a setter so the host can restore a saved selection.
  function wireFilter(el, onChange) {
    function picked() {
      return CHIPS.filter((k) => {
        const b = el.querySelector(`[data-kind-filter="${k}"]`);
        return b && b.getAttribute('aria-pressed') === 'true';
      });
    }
    function set(kinds) {
      const want = kinds || [];
      el.querySelectorAll('[data-kind-filter]').forEach((b) => {
        b.setAttribute('aria-pressed', want.includes(b.dataset.kindFilter) ? 'true' : 'false');
      });
    }
    el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-kind-filter]');
      if (!btn) return;
      btn.setAttribute('aria-pressed', btn.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
      onChange(picked());
    });
    return set;
  }

  // Counts per Kind for the chip labels ("Variable 12").
  function updateCounts(el, list) {
    const counts = {};
    CHIPS.forEach((k) => { counts[k] = 0; });
    list.forEach((t) => {
      const k = kindOf(t);
      if (k) counts[k] += 1;
      if (isHole(t)) counts.Hole += 1;
      if (isSpread(t)) counts.Spread += 1;
    });
    el.querySelectorAll('[data-kind-filter]').forEach((b) => {
      const v = b.dataset.kindFilter;
      b.innerHTML = `${v} <span class="knd-chip-count">${counts[v] || 0}</span>`;
    });
  }


  // ── Quick menu on the Kind cell ─────────────────────────────────────
  // What the menu can change for a row, or null when it has nothing to
  // offer (transfers, split rows, income given a spending category).
  //   kinds:  the Kind section (Expense rows only)
  //   hole:   the Hole option (Expense rows)
  //   spread: the spread choices (Expense rows; plain Income starts at 1)
  function quickOptions(txn) {
    const d = describe(txn);
    if (!d) return null;
    // The paying leg of a transfer into an investment account: counts as
    // Variable by default; can be taken out of the budget (Transfer).
    if (txn.transfer && txn.investOut) return { kinds: true, hole: false, spread: QUICK_SPREAD, income: false, invest: true };
    if (txn.transfer || d.kind === 'Transfer') return null;
    if (validSplit(txn)) return null;
    if (txn.type === 'Income') {
      if (d.kind !== 'Income') return null; // an offset: its category decides
      return { kinds: false, hole: false, spread: [1].concat(QUICK_SPREAD), income: true };
    }
    return { kinds: true, hole: true, spread: QUICK_SPREAD, income: false };
  }

  // The row's current budget choice: 'hole', a week count, or 'normal'.
  function budgetOf(txn) {
    if (txn.steal) return 'hole';
    const n = txn.spreadWeeks;
    return Number.isInteger(n) && n >= 1 ? n : 'normal';
  }

  let openMenu = null;
  function closeQuickMenu() { if (openMenu) openMenu.close(null); }

  // Opens the menu under `anchor`: one list of outcomes, each a single
  // tap that saves and closes. Resolves with what was picked:
  //   { budget: 'normal' | 'hole' | <weeks> }   This week / From the hole /
  //                                              Spread N (Variable)
  //   { kind: 'Fixed' | 'auto' }                 Fixed / Reset to automatic
  // or null (closed with nothing picked, or nothing to offer).
  // Keys: W H F A pick a row, S jumps to the spread weeks, arrows move,
  // Enter picks, Esc closes.
  function quickMenu(anchor, txn) {
    closeQuickMenu();
    const opts = quickOptions(txn);
    if (!opts) return Promise.resolve(null);
    const d = describe(txn);
    const isVar = d.kind === 'Variable';
    const budget = budgetOf(txn);
    const live = opts.income || isVar; // the budget choice only applies to these
    const cur = d.kind === 'Transfer' ? 'transfer' : !live ? 'fixed' : budget; // the one row that's on
    const item = (attrs, label, on, key, sub) =>
      `<button type="button" class="knd-qm-opt knd-qm-item${on ? ' on' : ''}" ${attrs} aria-pressed="${on ? 'true' : 'false'}"${key ? ` aria-keyshortcuts="${key}"` : ''}>` +
      `<span class="knd-qm-dot" aria-hidden="true"></span><span class="knd-qm-text">${label}${sub ? ` <span class="knd-qm-sub">${sub}</span>` : ''}</span>` +
      (key ? `<kbd class="knd-qm-key">${key.toUpperCase()}</kbd>` : '') + '</button>';
    const weeks = opts.spread.slice();
    if (typeof budget === 'number' && !weeks.includes(budget)) { weeks.push(budget); weeks.sort((x, y) => x - y); }
    const spreadOn = typeof cur === 'number';
    const spreadRow =
      `<div class="knd-qm-spread${spreadOn ? ' on' : ''}" role="group" aria-label="Spread over weeks">` +
      `<span class="knd-qm-dot" aria-hidden="true"></span><span class="knd-qm-text">Spread</span>` +
      '<span class="knd-qm-weeks">' +
      weeks.map((n) => `<button type="button" class="knd-qm-opt knd-qm-wk${cur === n ? ' on' : ''}" data-qm-budget="${n}" aria-pressed="${cur === n}" aria-label="Spread over ${n} week${n === 1 ? '' : 's'}">${n}</button>`).join('') +
      '</span><kbd class="knd-qm-key">S</kbd></div>';
    let html = '';
    if (opts.invest) {
      html += item('data-qm-budget="normal"', 'This week', cur === 'normal', 'w', 'Variable') +
        spreadRow +
        '<div class="knd-qm-sep" role="separator"></div>' +
        item('data-qm-kind="Transfer"', 'Transfer', cur === 'transfer', 't', 'not in the budget');
      if (d.manual) html += item('data-qm-kind="auto"', 'Reset to automatic', false, 'a');
    } else if (opts.income) {
      html += item('data-qm-budget="normal"', 'Not in the weekly budget', cur === 'normal', 'w') + spreadRow;
    } else {
      html += item('data-qm-budget="normal"', 'This week', cur === 'normal', 'w', 'Variable') +
        item('data-qm-budget="hole"', 'From the hole', cur === 'hole', 'h') +
        spreadRow +
        '<div class="knd-qm-sep" role="separator"></div>' +
        item('data-qm-kind="Fixed"', 'Fixed', cur === 'fixed', 'f', 'not in the budget');
      if (d.manual) html += item('data-qm-kind="auto"', 'Reset to automatic', false, 'a');
    }

    const el = document.createElement('div');
    el.className = 'knd-qm';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'How this counts');
    el.innerHTML = html;
    document.body.appendChild(el);

    function place() {
      const r = anchor.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const vw = document.documentElement.clientWidth;
      const vh = window.innerHeight;
      let left = Math.min(Math.max(8, r.left), vw - w - 8);
      let top = r.bottom + 4;
      if (top + h > vh - 8 && r.top - h - 4 > 8) top = r.top - h - 4;
      el.style.left = `${Math.round(left)}px`;
      el.style.top = `${Math.round(Math.max(8, top))}px`;
    }
    const weeksEl = el.querySelector('.knd-qm-weeks');
    function showWeeks() {
      const target = weeksEl.querySelector('.knd-qm-opt.on') || weeksEl.querySelector('[data-qm-budget="4"]') || weeksEl.querySelector('.knd-qm-opt');
      if (target) target.focus({ preventScroll: true });
    }
    place();

    return new Promise((resolve) => {
      const lastFocus = document.activeElement;
      let done = false;
      function close(result) {
        if (done) return;
        done = true;
        el.remove();
        document.removeEventListener('pointerdown', onOutside, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', onAway);
        window.removeEventListener('scroll', onAway, true);
        openMenu = null;
        if (lastFocus && document.contains(lastFocus) && !result) lastFocus.focus({ preventScroll: true });
        resolve(result);
      }
      function onOutside(e) { if (!el.contains(e.target)) close(null); }
      function onAway(e) { if (!(e && e.target && el.contains(e.target))) close(null); }
      function pick(b) {
        if (b.dataset.qmKind) { close({ kind: b.dataset.qmKind }); return; }
        const v = b.dataset.qmBudget;
        if (v) close({ budget: v === 'normal' || v === 'hole' ? v : Number(v) });
      }
      function onKey(e) {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const k = e.key;
        if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); return; }
        if (k.toLowerCase() === 's') { e.preventDefault(); e.stopPropagation(); showWeeks(); return; }
        const map = { f: '[data-qm-kind="Fixed"]', t: '[data-qm-kind="Transfer"]', a: '[data-qm-kind="auto"]', w: '[data-qm-budget="normal"]', h: '[data-qm-budget="hole"]' };
        const sel = map[k.toLowerCase()];
        if (sel) {
          const b = el.querySelector(sel);
          e.preventDefault(); e.stopPropagation();
          if (b) pick(b);
          return;
        }
        if (k === 'ArrowRight' || k === 'ArrowLeft' || k === 'ArrowDown' || k === 'ArrowUp') {
          const all = Array.from(el.querySelectorAll('.knd-qm-opt')).filter((b) => b.offsetParent !== null);
          const i = all.indexOf(document.activeElement);
          const step = k === 'ArrowRight' || k === 'ArrowDown' ? 1 : -1;
          const next = all[(i + step + all.length) % all.length];
          e.preventDefault(); e.stopPropagation();
          if (next) next.focus({ preventScroll: true });
          return;
        }
        if (k === 'Tab') { // keep focus inside the menu
          const all = Array.from(el.querySelectorAll('.knd-qm-opt')).filter((b) => b.offsetParent !== null);
          const i = all.indexOf(document.activeElement);
          const next = all[(i + (e.shiftKey ? -1 : 1) + all.length) % all.length];
          e.preventDefault(); e.stopPropagation();
          if (next) next.focus({ preventScroll: true });
          return;
        }
        if (k === 'Enter' || k === ' ') {
          const b = document.activeElement && document.activeElement.closest && document.activeElement.closest('.knd-qm-opt');
          if (b && el.contains(b)) { e.preventDefault(); e.stopPropagation(); pick(b); }
          return;
        }
        // Any other key stays with the menu (row keys don't fire under it).
        e.stopPropagation();
      }
      el.addEventListener('click', (e) => {
        const b = e.target.closest('.knd-qm-opt');
        if (b) pick(b);
      });
      // Opened by this same click: listen from the next tick.
      setTimeout(() => {
        if (done) return;
        document.addEventListener('pointerdown', onOutside, true);
        window.addEventListener('resize', onAway);
        window.addEventListener('scroll', onAway, true);
      }, 0);
      document.addEventListener('keydown', onKey, true);
      openMenu = { close };
      const first = el.querySelector('.knd-qm-opt.on') || el.querySelector('.knd-qm-opt');
      if (first) first.focus({ preventScroll: true });
    });
  }

  // Turns a quick-menu pick into the save fields for transactions-update
  // (beside the row's own fields). Mirrors the form: Hole and Spread are
  // one or the other, and both only on a Variable expense, so a pick that
  // needs Variable sets it by hand, and Fixed drops them.
  function quickPayload(txn, pick) {
    const out = {};
    if (!pick) return null;
    const d = describe(txn) || {};
    const isIncome = txn.type === 'Income';
    const hadSteal = !!txn.steal;
    const hadSpread = Number.isInteger(txn.spreadWeeks) && txn.spreadWeeks >= 1;
    if (pick.kind) {
      if (pick.kind === 'auto') {
        if (!d.manual) return null; // already automatic
        out.kindManual = false;
      } else {
        if (d.manual && d.kind === pick.kind) return null;
        out.kindManual = true;
        out.kind = pick.kind;
      }
      if (pick.kind === 'Fixed' || pick.kind === 'Transfer') {
        if (hadSteal) out.steal = false;
        if (hadSpread) out.spreadWeeks = null;
      }
      return out;
    }
    const b = pick.budget;
    if (!isIncome && d.kind !== 'Variable') { out.kindManual = true; out.kind = 'Variable'; }
    const want = { steal: b === 'hole', spread: typeof b === 'number' ? b : null };
    if (want.steal !== hadSteal) out.steal = want.steal;
    if ((want.spread || null) !== (hadSpread ? txn.spreadWeeks : null)) out.spreadWeeks = want.spread;
    return Object.keys(out).length ? out : null;
  }

  // BulkSelect action. Income and Transfer rows can't be given a Kind by
  // hand (rules 1-2 in api/_lib/kinds.js always win), so the server skips
  // them and says how many.
  const bulkAction = {
    key: 'setKind',
    label: 'Set kind',
    hotkey: 'k',
    choices: [
      { value: 'Variable', label: 'Variable', hotkey: 'v' },
      { value: 'Fixed', label: 'Fixed', hotkey: 'f' },
      { value: 'auto', label: 'Automatic', hotkey: 'a' },
    ],
  };

  async function applyBulk(rowNumbers, choice) {
    const res = await fetch('/api/transactions-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'setKind', rowNumbers, kind: choice }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    return data;
  }

  // One-line result for a toast/alert after a bulk Set kind.
  function bulkSummary(result) {
    const updated = (result && result.updated) || 0;
    const skipped = (result && result.skipped) || 0;
    if (!skipped) return null;
    return `${updated} updated. ${skipped} skipped: Income and Transfer rows always keep their own Kind.`;
  }

  global.KindUI = {
    KINDS,
    TAGS,
    describe,
    isHole,
    isSpread,
    quickOptions,
    quickMenu,
    quickPayload,
    closeQuickMenu,
    badge,
    cellBadge,
    spreadPill,
    matches,
    parseKinds,
    filterChipsHTML,
    wireFilter,
    updateCounts,
    bulkAction,
    applyBulk,
    bulkSummary,
  };
})(window);
