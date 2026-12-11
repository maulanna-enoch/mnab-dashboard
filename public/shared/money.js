/*
 * Money — the one place the dashboard formats rupiah for display.
 *
 *   Money.full(n, { signed })   "Rp 1.234.567"  (non-breaking space after Rp)
 *   Money.short(n, { signed })  "Rp26,1jt" / "Rp850rb" / "Rp1,2M" / "Rp500"
 *   Money.plain(n, { signed })  "1.234.567"     (figures printed beside an
 *                                                 amount input, no "Rp")
 *
 * Amounts are rounded to whole rupiah. Negative values get a real minus
 * sign (U+2212, "−Rp 1.234"); { signed: true } also puts "+" on positives.
 * null / undefined / NaN format as 0, so no page prints "Rp NaN".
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
    const n = Math.round(toNumber(v));
    return signOf(n, opts) + 'Rp' + NBSP + group(Math.abs(n));
  }

  function plain(v, opts) {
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
    const n = Math.round(toNumber(v));
    return signOf(n, opts) + 'Rp' + shortAbs(Math.abs(n));
  }

  root.Money = { full, short, plain };
})(typeof window !== 'undefined' ? window : globalThis);
