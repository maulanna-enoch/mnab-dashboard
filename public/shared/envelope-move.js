/* Move money between two envelopes, or an envelope and the weekly budget
 * (api/_lib/envelopes.js "Moves"). One sheet, used by Home's Envelopes card
 * and /manage; load after shared/modal-a11y.js, with envelope-move.css.
 *
 *   EnvelopeMove.canMove(pockets)            two places to move between?
 *   EnvelopeMove.open({ pockets, pocket, onSaved })
 *       pockets = `pockets` of ?action=week / ?action=envelopes:
 *       [{ name, weekly, balance, sinking? }]. pocket = the one that was
 *       tapped: money goes to it when it's below 0, else comes from it.
 *       onSaved() runs after a move and after its Undo.
 *   EnvelopeMove.listHTML(moves)             rows for a <ul>, each with Undo
 *   EnvelopeMove.bindList(el, getMoves, onSaved)   once, on the <ul>
 *
 * Moves are dated today by the server, which also refuses one bigger than
 * what the source holds. */
(function () {
  'use strict';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const digits = (s) => String(s == null ? '' : s).replace(/\D/g, '');
  const fmtAmount = (s) => { const d = digits(s); return d ? Number(d).toLocaleString('id-ID') : ''; };
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dayMonth = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}` : ''; };
  const monthYear = (ym) => { const m = /^(\d{4})-(\d{2})$/.exec(ym || ''); return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : ''; };
  const SWAP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 4v16M4 16l4 4 4-4M16 20V4M12 8l4-4 4 4"/></svg>';

  async function post(action, body) {
    const res = await fetch(`/api/cashflow-summary?action=${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let d = {};
    try { d = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok || d.error) throw new Error(d.error || `HTTP ${res.status}`);
    return d;
  }
  const removeMove = (m) => post('move-delete', { rowNumber: m.rowNumber, original: { date: m.date, from: m.from, to: m.to, rp: m.rp } });

  // ---- sheet and toast, added to the page on first use --------------------
  let overlay = null;
  let sheet = null;
  let toastEl = null;
  let toastTimer = null;
  function build() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.className = 'evm-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'evm-title');
    overlay.innerHTML = '<div class="evm-sheet"></div>';
    sheet = overlay.firstChild;
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    toastEl = document.createElement('div');
    toastEl.className = 'evm-toast';
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');
    document.body.append(overlay, toastEl);
  }
  function close() {
    overlay.classList.remove('open');
    ModalA11y.close(overlay);
  }
  // undo: optional function behind an Undo button.
  function toast(text, undo) {
    build();
    toastEl.innerHTML = `<span>${esc(text)}</span>${undo ? '<button type="button">Undo</button>' : ''}`;
    if (undo) toastEl.querySelector('button').addEventListener('click', undo);
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), undo ? 6000 : 3500);
  }

  const canMove = (pockets) => (pockets || []).length > 1;

  // What a Sinking fund asks for on each payday that's left, with `balance`
  // in it (envelopes.js sinkingMissing): money already spent from it counts.
  const perPayday = (s, balance) => {
    const spent = s.spentTotal || 0;
    return Math.ceil(Math.max(0, Math.max(s.amountNeeded, spent) - (balance + spent)) / s.paydaysAfter);
  };

  // From / To to start with.
  function startPair(pockets, tapped) {
    const byBalance = pockets.slice().sort((a, b) => b.balance - a.balance);
    const lowest = byBalance[byBalance.length - 1];
    let from = null;
    let to = null;
    if (tapped && tapped.balance < 0) to = tapped;
    else if (tapped) from = tapped;
    if (!to) to = lowest.balance < 0 && lowest !== from ? lowest : null;
    if (!from) from = byBalance.find((p) => p !== to);
    if (!to) to = pockets.find((p) => p.weekly && p !== from) || pockets.find((p) => p !== from);
    return { from, to };
  }

  function open(opts) {
    const pockets = (opts && opts.pockets) || [];
    if (!canMove(pockets)) return;
    build();
    const onSaved = (opts && opts.onSaved) || (() => {});
    let { from, to } = startPair(pockets, pockets.find((p) => p.name === opts.pocket) || null);
    let typed = false; // once typed, changing From / To keeps the amount

    const options = (sel) => pockets.map((p) => `<option value="${esc(p.name)}"${p === sel ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
    const side = (id, label) => `
      <div class="evm-side">
        <label class="evm-pick"><span>${label}</span><select id="${id}"></select></label>
        <div class="evm-bal" id="${id}-bal"></div>
      </div>`;
    sheet.innerHTML = `
      <h2 id="evm-title">Move money</h2>
      <div class="evm-pair">
        ${side('evm-from', 'From')}
        <button type="button" class="evm-swap" id="evm-swap" aria-label="Swap From and To">${SWAP}</button>
        ${side('evm-to', 'To')}
      </div>
      <label class="evm-field"><span>Amount</span><input id="evm-rp" class="evm-amt" inputmode="numeric" autocomplete="off" placeholder="0" /></label>
      <div class="evm-chips" id="evm-chips"></div>
      <div class="evm-hint" id="evm-hint"></div>
      <label class="evm-field"><span>Note</span><input id="evm-notes" maxlength="200" autocomplete="off" /></label>
      <div class="evm-error" id="evm-error" role="alert"></div>
      <div class="evm-actions">
        <button type="button" class="evm-btn" id="evm-cancel">Cancel</button>
        <button type="button" class="evm-btn primary" id="evm-save">Move</button>
      </div>`;
    const $ = (id) => sheet.querySelector(`#${id}`);
    const amount = () => Number(digits($('evm-rp').value)) || 0;
    const missing = () => (to.balance < 0 ? -to.balance : 0);

    // The amount to start with: what the destination is short, as far as the
    // source can cover it.
    function prefill() {
      if (typed) return;
      const rp = Math.max(0, Math.min(missing(), from.balance));
      $('evm-rp').value = rp ? fmtAmount(rp) : '';
    }
    function balance(p, delta) {
      const cls = (n) => (n < 0 ? ' class="neg"' : '');
      const now = `<span${cls(p.balance)}>${esc(Money.full(p.balance))}</span>`;
      return delta ? `${now} <span class="arrow" aria-label="becomes">→</span> <strong${cls(p.balance + delta)}>${esc(Money.full(p.balance + delta))}</strong>` : now;
    }
    function draw() {
      const rp = amount();
      const tooMuch = rp > Math.max(0, from.balance);
      $('evm-from').innerHTML = options(from);
      $('evm-to').innerHTML = options(to);
      $('evm-from-bal').innerHTML = balance(from, -rp);
      $('evm-to-bal').innerHTML = balance(to, rp);
      const chips = [];
      const all = Math.max(0, from.balance);
      const cover = Math.min(missing(), all);
      if (cover > 0) chips.push(['Cover', cover]);
      if (all > 0 && all !== cover) chips.push(['All', all]);
      $('evm-chips').innerHTML = chips.map(([label, n]) => `<button type="button" data-rp="${n}">${label} <span>${esc(Money.full(n))}</span></button>`).join('');
      // Sinking funds: what the paydays that are left change by.
      const hints = [[from, -rp], [to, rp]].filter(([p]) => p.sinking && rp && !tooMuch).map(([p, delta]) => {
        const s = p.sinking;
        if (!(s.paydaysAfter > 0)) return delta < 0 ? `${p.name}: no payday left before ${monthYear(s.neededBy)}` : '';
        const diff = perPayday(s, p.balance + delta) - perPayday(s, p.balance);
        return diff ? `${p.name}: ${diff > 0 ? '+' : '−'}${Money.full(Math.abs(diff))} per payday to ${monthYear(s.neededBy)}` : '';
      }).filter(Boolean);
      $('evm-hint').innerHTML = hints.map((h) => `<div>${esc(h)}</div>`).join('');
      $('evm-error').textContent = tooMuch ? `${from.name} only has ${Money.full(all)} left.` : '';
      $('evm-save').disabled = !rp || tooMuch;
    }
    // Picking the pocket on the other side swaps the two.
    function pick(which, name) {
      const p = pockets.find((x) => x.name === name);
      if (which === 'from') { if (p === to) to = from; from = p; } else { if (p === from) from = to; to = p; }
      prefill();
      draw();
    }
    $('evm-from').addEventListener('change', (e) => pick('from', e.target.value));
    $('evm-to').addEventListener('change', (e) => pick('to', e.target.value));
    $('evm-swap').addEventListener('click', () => { [from, to] = [to, from]; prefill(); draw(); });
    $('evm-rp').addEventListener('input', (e) => { typed = true; e.target.value = fmtAmount(e.target.value); draw(); });
    $('evm-chips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-rp]');
      if (!b) return;
      typed = true;
      $('evm-rp').value = fmtAmount(b.dataset.rp);
      draw();
    });
    $('evm-cancel').addEventListener('click', close);
    const save = async () => {
      const btn = $('evm-save');
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = 'Moving…';
      try {
        const { move } = await post('move-save', { from: from.name, to: to.name, rp: amount(), notes: $('evm-notes').value });
        close();
        toast(`${Money.full(move.rp)} · ${move.from} → ${move.to}`, () => undo(move, onSaved));
        onSaved();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Move';
        $('evm-error').textContent = err.message;
      }
    };
    $('evm-save').addEventListener('click', save);
    ['evm-rp', 'evm-notes'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }));

    prefill();
    draw();
    overlay.classList.add('open');
    ModalA11y.open(overlay, { focus: $('evm-rp'), onClose: close });
  }

  async function undo(move, onSaved) {
    try {
      await removeMove(move);
      toast('Move undone');
      onSaved();
    } catch (err) {
      toast(err.message);
    }
  }

  // ---- history ------------------------------------------------------------
  const listHTML = (moves) => (moves || []).map((m, i) => `
    <li><span class="evm-main"><span class="evm-route">${esc(m.from)} → ${esc(m.to)}</span><span class="evm-when">${esc([dayMonth(m.date), m.notes && Money.note(m.notes)].filter(Boolean).join(' · '))}</span></span>
      <span class="evm-n">${esc(Money.full(m.rp))}</span>
      <button type="button" class="evm-undo" data-evm="${i}" aria-label="${esc(`Undo ${m.from} to ${m.to}, ${dayMonth(m.date)}`)}">Undo</button></li>`).join('');

  // Undo asks once more in place: the first tap turns it into "Sure?".
  function bindList(el, getMoves, onSaved) {
    el.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-evm]');
      if (!b || b.disabled) return;
      if (!b.classList.contains('sure')) {
        b.classList.add('sure');
        b.textContent = 'Sure?';
        setTimeout(() => { if (b.isConnected && !b.disabled) { b.classList.remove('sure'); b.textContent = 'Undo'; } }, 3000);
        return;
      }
      const m = (getMoves() || [])[Number(b.dataset.evm)];
      if (!m) return;
      b.disabled = true;
      await undo(m, onSaved);
      if (b.isConnected) { b.disabled = false; b.classList.remove('sure'); b.textContent = 'Undo'; }
    });
  }

  window.EnvelopeMove = { canMove, open, listHTML, bindList };
})();
