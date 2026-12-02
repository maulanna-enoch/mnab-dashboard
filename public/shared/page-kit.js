/* Shared helpers for simple list-and-sheet pages (/settings, /steals); pair
 * with shared/page-kit.css and load after shared/modal-a11y.js.
 *
 *   PageKit.esc(s)  .rp(n)  .digits(s)  .fmtAmount(s)  .dmy('YYYY-MM-DD')
 *   PageKit.monthLabel('YYYY-MM', long?)  .icon.back / .icon.chev
 *   PageKit.getJson(url) / .postJson(url, body)   reject with the API's error
 *   PageKit.toast(msg)
 *   PageKit.sheet.open(html, focusSelector) / .close()
 *   PageKit.sheet.el                 the sheet element (query inside it)
 *   PageKit.sheet.val(selector)      an input's value, '' when missing
 *   PageKit.sheet.busy(button, fn)   disables the button while fn runs and
 *                                    shows fn's error in .pk-form-error
 * The overlay and toast elements are added to <body> on load. Inputs marked
 * data-amount get thousands separators as you type. */
(function () {
  'use strict';
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const svg = (d, cls) => `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rp = (n) => (n == null || n === '' ? '–' : (n < 0 ? '−' : '') + 'Rp ' + Math.abs(Math.round(n)).toLocaleString('id-ID'));
  const digits = (s) => String(s == null ? '' : s).replace(/\D/g, '');
  const fmtAmount = (s) => { const d = digits(s); return d ? Number(d).toLocaleString('id-ID') : ''; };
  // 'YYYY-MM-DD' -> dd/mm/yyyy from its parts (never via Date parsing).
  const dmy = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || ''); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
  const monthLabel = (ym, long) => { if (!ym) return ''; const [y, m] = ym.split('-').map(Number); return `${(long ? MONTHS_LONG : MONTHS)[m - 1]} ${y}`; };

  async function getJson(url) {
    const res = await fetch(url, { cache: 'no-store' });
    const d = await res.json();
    if (!res.ok || d.error) throw new Error(d.error || `HTTP ${res.status}`);
    return d;
  }
  async function postJson(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    let d = {};
    try { d = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok || d.error) throw Object.assign(new Error(d.error || `HTTP ${res.status}`), { status: res.status, data: d });
    return d;
  }

  const overlay = document.createElement('div');
  overlay.className = 'pk-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'pk-sheet-title');
  overlay.innerHTML = '<div class="pk-sheet"></div>';
  const sheetEl = overlay.firstChild;
  const toastEl = document.createElement('div');
  toastEl.className = 'pk-toast';
  toastEl.setAttribute('role', 'status');
  toastEl.setAttribute('aria-live', 'polite');
  document.addEventListener('DOMContentLoaded', () => document.body.append(overlay, toastEl));
  if (document.readyState !== 'loading') document.body.append(overlay, toastEl);

  let toastTimer = null;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
  }

  const sheet = {
    el: sheetEl,
    open(html, focusSel) {
      sheetEl.innerHTML = html;
      overlay.classList.add('open');
      ModalA11y.open(overlay, { focus: focusSel ? sheetEl.querySelector(focusSel) : null, onClose: sheet.close });
      sheetEl.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', sheet.close));
      sheetEl.querySelectorAll('[data-amount]').forEach((i) => i.addEventListener('input', () => { i.value = fmtAmount(i.value); }));
    },
    close() {
      overlay.classList.remove('open');
      ModalA11y.close(overlay);
    },
    val(sel) { const el = sheetEl.querySelector(sel); return el ? el.value : ''; },
    error(msg) { const el = sheetEl.querySelector('.pk-form-error'); if (el) el.textContent = msg || ''; },
    async busy(btn, fn) {
      const label = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Saving…';
      sheet.error('');
      try { await fn(); } catch (err) { sheet.error(err.message); } finally { btn.disabled = false; btn.textContent = label; }
    },
  };
  overlay.addEventListener('click', (e) => { if (e.target === overlay) sheet.close(); });

  window.PageKit = {
    esc, rp, digits, fmtAmount, dmy, monthLabel, getJson, postJson, toast, sheet,
    icon: { back: svg('M15 5l-7 7 7 7'), chev: svg('M9 5l7 7-7 7', 'pk-chev') },
  };
})();
