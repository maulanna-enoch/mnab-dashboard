/*
 * Money — the one place the dashboard formats rupiah for display.
 *
 *   Money.full(n, { signed })   "Rp 1.234.567"  (non-breaking space after Rp)
 *   Money.short(n, { signed })  "Rp26,1jt" / "Rp850rb" / "Rp1,2M" / "Rp500"
 *   Money.plain(n, { signed })  "1.234.567"     (figures printed beside an
 *                                                 amount input, no "Rp")
 *   Money.payee(name)           the name as is; "Gr•••" while hidden
 *   Money.note(text)            the text as is; "••••" while hidden
 *
 * Amounts are rounded to whole rupiah. Negative values get a real minus
 * sign (U+2212, "−Rp 1.234"); { signed: true } also puts "+" on positives.
 * null / undefined / NaN format as 0, so no page prints "Rp NaN".
 *
 * Hide Amounts and Payees: while it's on (per device, localStorage
 * mnab-hide-amounts) every call returns a mask instead -- "Rp ••••",
 * "Rp••••", "••••" (sign included), a payee's first two characters plus
 * "•••", a whole note as "••••" -- and <html> carries .mnab-amounts-hidden.
 * Empty payees and notes stay empty, so callers keep their "(no payee)".
 * Pages that manage payees (the Add/Edit form, Payees & rules, inline
 * table editors) show real names. { reveal: true } skips
 * the mask: for places where you type or check an amount (the Add/Edit
 * form, the reconcile sheet). Money.toggle() / setHidden() save the choice
 * and reload the page so everything re-renders; with a sheet open (.open)
 * the reload waits until it closes, so unsaved input isn't lost. Other tabs
 * follow through the storage event.
 *
 * Loaded in <head> on every page (right after theme.js), so page scripts
 * and every shared module can call it. Pages keep their old helper names
 * (formatIDR, rp, shortIDR…) as one-line wrappers around these.
 *
 * Not for amount inputs (they keep their own digit grouping while typing)
 * and not for api/: payee-rule-match.js's formatIdr writes into the sheet.
 */
(function (root) {
  'use strict';

  const MINUS = '−';
  const NBSP = ' ';
  const MASK = '\u2022\u2022\u2022\u2022';
  const HIDE_KEY = 'mnab-hide-amounts';

  function readHidden() {
    try { return JSON.parse(root.localStorage.getItem(HIDE_KEY) || 'null') === true; } catch (e) { return false; }
  }
  let hidden = typeof document !== 'undefined' && readHidden();
  function applyClass() {
    if (typeof document !== 'undefined') document.documentElement.classList.toggle('mnab-amounts-hidden', hidden);
  }
  applyClass();
  const masked = (opts) => hidden && !(opts && opts.reveal);

  function toNumber(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  // 1234567 -> "1.234.567" (a non-negative integer).
  function group(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }
  function signOf(n, opts) {
    if (n < 0) return MINUS;
    return opts && opts.signed && n > 0 ? '+' : '';
  }
  // Tenths as an integer -> "26,1" / "3" (no ",0").
  function tenths(t) {
    const whole = Math.floor(t / 10);
    const frac = t % 10;
    return group(whole) + (frac ? ',' + frac : '');
  }

  function full(v, opts) {
    if (masked(opts)) return 'Rp' + NBSP + MASK;
    const n = Math.round(toNumber(v));
    return signOf(n, opts) + 'Rp' + NBSP + group(Math.abs(n));
  }

  function plain(v, opts) {
    if (masked(opts)) return MASK;
    const n = Math.round(toNumber(v));
    return signOf(n, opts) + group(Math.abs(n));
  }

  // Each unit is picked after rounding, so 999.600 is "Rp1jt", not "Rp1.000rb".
  function shortAbs(a) {
    if (a < 1e3) return String(a);
    const rb = Math.round(a / 1e3);
    if (rb < 1e3) return rb + 'rb';
    const jt = Math.round(a / 1e5);
    if (jt < 1e4) return tenths(jt) + 'jt';
    return tenths(Math.round(a / 1e8)) + 'M';
  }

  function short(v, opts) {
    if (masked(opts)) return 'Rp' + MASK;
    const n = Math.round(toNumber(v));
    return signOf(n, opts) + 'Rp' + shortAbs(Math.abs(n));
  }

  function payee(name, opts) {
    const s = name == null ? '' : String(name);
    if (!s.trim() || !masked(opts)) return s;
    return Array.from(s.trim()).slice(0, 2).join('') + '\u2022\u2022\u2022';
  }
  function note(text, opts) {
    const s = text == null ? '' : String(text);
    return s.trim() && masked(opts) ? MASK : s;
  }

  // Reload so every page re-renders through the formatters above. An open
  // sheet (the shared .open convention) may hold unsaved input: wait.
  let waitTimer = null;
  function reloadWhenIdle() {
    clearInterval(waitTimer);
    const idle = () => !document.querySelector('.open');
    if (idle()) { root.location.reload(); return; }
    waitTimer = setInterval(() => { if (idle()) { clearInterval(waitTimer); root.location.reload(); } }, 400);
  }
  function setHidden(v) {
    hidden = !!v;
    try { root.localStorage.setItem(HIDE_KEY, JSON.stringify(hidden)); } catch (e) { /* private mode */ }
    applyClass();
    reloadWhenIdle();
  }
  function toggle() { setHidden(!hidden); }
  function isHidden() { return hidden; }

  if (typeof document !== 'undefined') {
    root.addEventListener('storage', (e) => {
      if (e.key !== HIDE_KEY) return;
      const v = readHidden();
      if (v === hidden) return;
      hidden = v;
      applyClass();
      reloadWhenIdle();
    });
  }

  root.Money = { full, short, plain, payee, note, isHidden, setHidden, toggle };
})(typeof window !== 'undefined' ? window : globalThis);
