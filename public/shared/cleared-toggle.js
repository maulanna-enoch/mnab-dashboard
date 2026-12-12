/*
 * ClearedToggle -- the instant C toggle (Transactions + Account detail).
 *
 *   ClearedToggle.toggle(txn, { onChange })
 *
 * Flips the row in memory at once (txn.cleared, txn.isCleared if the row has
 * it, and txn.pending = false -- clearing or unclearing is reviewing the row,
 * issue #89) and calls onChange(txn, { type: 'toggle' }) so the page can patch
 * that one row's DOM. Nothing waits for the network and nothing re-renders
 * the list.
 *
 * Saving: taps are collected for DEBOUNCE_MS and sent as ONE
 * `transactions-update { action: 'set-cleared', changes }` call (Cleared +
 * Pending cells only, see api/_lib/cleared.js), so ticking down a statement
 * costs one request, not one per row. Batches go out one after another, in
 * order. When a batch lands, onChange(txn, { type: 'saved' }); if it fails,
 * each row that hasn't been tapped again since goes back to how it was,
 * onChange(txn, { type: 'revert' }), and a toast offers Retry.
 *
 * A refetch that lands while a tap is still unsaved would paint the old
 * state back -- pages pass fresh rows through applyPending() first.
 *
 * markHTML(txn) renders the checkbox mark; isUnsaved(rowNumber) marks it as
 * saving (a faint dot); pop(el) plays the tap animation; bindTap(el, fn)
 * fires on mouse-down (no click delay) and on click for touch/pen.
 */
(function (global) {
  const DEBOUNCE_MS = 400;

  const queue = new Map();    // rowNumber -> item waiting to be sent
  const unsaved = new Map();  // rowNumber -> { cleared, version } queued or in flight
  const versions = new Map(); // rowNumber -> taps so far (a newer tap wins over an older result)
  let timer = null;
  let chain = Promise.resolve();
  let inFlight = 0;

  function isCleared(txn) {
    if (txn.cleared === 'Cleared') return true;
    if (txn.cleared === 'Uncleared') return false;
    return !!txn.isCleared;
  }

  function setState(txn, cleared, pending) {
    txn.cleared = cleared ? 'Cleared' : 'Uncleared';
    if ('isCleared' in txn) txn.isCleared = cleared;
    if (pending !== undefined) txn.pending = pending;
  }

  function toggle(txn, opts) {
    const onChange = (opts && opts.onChange) || function () {};
    const rowNumber = txn.rowNumber;
    const queued = queue.get(rowNumber);
    // `before` is the last state the server knew (or will know once an
    // in-flight batch lands): kept from the first tap of this batch.
    const before = queued ? queued.before : { cleared: isCleared(txn), pending: !!txn.pending };
    const next = !isCleared(txn);
    setState(txn, next, false);
    const version = (versions.get(rowNumber) || 0) + 1;
    versions.set(rowNumber, version);
    queue.set(rowNumber, { txn, cleared: next, before, onChange, version });
    unsaved.set(rowNumber, { cleared: next, version });
    haptic();
    onChange(txn, { type: 'toggle' });
    clearTimeout(timer);
    timer = setTimeout(flush, DEBOUNCE_MS);
    return next;
  }

  function flush(opts) {
    clearTimeout(timer);
    timer = null;
    if (!queue.size) return chain;
    const items = [...queue.values()];
    queue.clear();
    inFlight++;
    chain = chain.then(() => send(items, opts)).finally(() => { inFlight--; });
    return chain;
  }

  async function send(items, opts) {
    const changes = items.map((it) => ({ rowNumber: it.txn.rowNumber, cleared: it.cleared ? 'Cleared' : 'Uncleared' }));
    try {
      const res = await fetch('/api/transactions-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set-cleared', changes }),
        keepalive: !!(opts && opts.keepalive),
      });
      let data = {};
      try { data = await res.json(); } catch (e) { /* non-JSON error page */ }
      if (!res.ok || data.error) throw new Error(data.error || `Save failed (${res.status})`);
      items.forEach((it) => {
        const u = unsaved.get(it.txn.rowNumber);
        if (u && u.version === it.version) unsaved.delete(it.txn.rowNumber);
        it.onChange(it.txn, { type: 'saved' });
      });
    } catch (err) {
      const reverted = [];
      items.forEach((it) => {
        const rowNumber = it.txn.rowNumber;
        if (versions.get(rowNumber) !== it.version) return; // tapped again since: that tap decides
        unsaved.delete(rowNumber);
        setState(it.txn, it.before.cleared, it.before.pending);
        reverted.push(it);
        it.onChange(it.txn, { type: 'revert' });
      });
      if (reverted.length) {
        toast(
          reverted.length === 1 ? 'Couldn’t save cleared' : `Couldn’t save ${reverted.length} cleared changes`,
          [{ label: 'Retry', run: () => reverted.forEach((it) => { if (isCleared(it.txn) !== it.cleared) toggle(it.txn, { onChange: it.onChange }); }) }],
        );
      }
    }
  }

  // Fresh rows from a refetch: put back any tap the server hasn't saved yet.
  // onFlip(txn, wasCleared) lets a page adjust totals it got from the server.
  function applyPending(list, onFlip) {
    if (!unsaved.size || !Array.isArray(list)) return list;
    list.forEach((t) => {
      const u = unsaved.get(t.rowNumber);
      if (!u) return;
      const was = isCleared(t);
      setState(t, u.cleared, false);
      if (was !== u.cleared && onFlip) onFlip(t, was);
    });
    return list;
  }

  function isUnsaved(rowNumber) { return unsaved.has(rowNumber); }
  function isIdle() { return !queue.size && !inFlight; }

  // -- feel --------------------------------------------------------------

  const CHECK_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function markHTML(txn) {
    const on = isCleared(txn);
    const saving = isUnsaved(txn.rowNumber);
    return `<span class="clr-mark${on ? ' on' : ''}${saving ? ' clr-saving' : ''}" role="checkbox" aria-checked="${on}" aria-label="${on ? 'Cleared' : 'Uncleared'}">${CHECK_SVG}</span>`;
  }

  function pop(el) {
    if (!el) return;
    el.classList.remove('clr-pop');
    void el.offsetWidth; // restart the animation on a quick second tap
    el.classList.add('clr-pop');
  }

  // Mouse: act on pointerdown, so the tick changes as the button goes down.
  // Touch / pen: wait for click, so starting a scroll on the cell doesn't
  // toggle it. No preventDefault: the pages' document mousedown handlers
  // (closing an open keyboard edit row) still need to see the press.
  function bindTap(el, fn) {
    let handledDown = false;
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      e.stopPropagation();
      handledDown = true;
      fn(e);
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (handledDown) { handledDown = false; return; }
      fn(e);
    });
  }

  const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // Android: Vibration API. iOS Safari has none, but toggling a native
  // <input type="checkbox" switch> inside a user gesture plays the system
  // haptic (iOS 18+); older iOS just does nothing.
  function haptic() {
    try {
      if (typeof navigator.vibrate === 'function' && !IS_IOS) { navigator.vibrate(8); return; }
      if (!IS_IOS) return;
      const label = document.createElement('label');
      label.setAttribute('aria-hidden', 'true');
      label.style.display = 'none';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.setAttribute('switch', '');
      label.appendChild(input);
      document.head.appendChild(label);
      label.click();
      label.remove();
    } catch (e) { /* haptics are a nicety */ }
  }

  function toast(msg, actions) {
    if (global.TransactionForm && typeof global.TransactionForm.toast === 'function') {
      global.TransactionForm.toast(msg, 6000, actions, { bad: true });
    } else {
      alert(msg);
    }
  }

  // Leaving the page (or backgrounding the app): send what's queued now,
  // with keepalive so the request survives the unload.
  function flushNow() { if (queue.size) flush({ keepalive: true }); }
  window.addEventListener('pagehide', flushNow);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNow(); });

  global.ClearedToggle = {
    toggle, flush, applyPending, isCleared, isUnsaved, isIdle, markHTML, pop, bindTap,
    DEBOUNCE_MS,
  };
})(window);
