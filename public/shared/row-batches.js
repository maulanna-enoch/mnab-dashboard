/*
 * shared/row-batches.js: draws a long list of rows a batch at a time.
 *
 *   const batches = RowBatches.create({
 *     container: listEl,              // rows go in here (a <div> or a <tbody>)
 *     html: (item, i, items) => '…',  // one row's markup (may start with a date header)
 *     wire: (els) => { … },           // listeners for rows just drawn (top-level elements)
 *     key: (item) => item.rowNumber,  // for ensureKey()
 *   });
 *   batches.render(visible);          // replaces the rows
 *
 * Why: building every row at once made Transactions take ~2.4s per filter
 * tap on a phone with 1,374 rows (62,000 elements). Only the rows near the
 * screen are drawn; the rest follow as you scroll, through a sentinel
 * watched by an IntersectionObserver. The data is untouched: filters,
 * search, totals and select-all still run over the full list, so callers
 * keep their row-number lists exactly as before.
 *
 * render() keeps your place: it draws batches until the screen you were
 * looking at is covered again, then puts the scroll position back, so a
 * refetch after an edit 400 rows down doesn't jump to the top.
 *
 * Anything that looks rows up in the DOM (keyboard highlight, "restore by
 * rowNumber") must call ensure(index) / ensureKey(key) first: a row that
 * isn't drawn yet has no element. Code that patches a drawn row in place
 * (cleared tick, select checkbox) already null-checks and needs nothing:
 * an undrawn row reads the current state when it's drawn.
 */
(function (global) {
  'use strict';

  const BATCH = 100;
  const AHEAD_PX = 1200; // draw the next batch this far before the end comes into view

  function scrollerOf(el) {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
    }
    return document.scrollingElement || document.documentElement;
  }

  function create(opts) {
    const container = opts.container;
    const size = opts.size || BATCH;
    let items = [];
    let drawn = 0;
    let observer = null;

    // The sentinel sits right after the list (after the <table> for a
    // <tbody>), so it scrolls into range exactly when the last row does.
    const anchor = container.tagName === 'TBODY' ? container.closest('table') : container;
    const sentinel = document.createElement('div');
    sentinel.className = 'rb-sentinel';
    sentinel.setAttribute('aria-hidden', 'true');
    sentinel.style.cssText = 'height:1px;margin-top:-1px;pointer-events:none;';
    anchor.after(sentinel);

    function visible() { return container.offsetParent !== null || container.getClientRects().length > 0; }

    function drawNext() {
      if (drawn >= items.length) return false;
      const end = Math.min(items.length, drawn + size);
      let html = '';
      for (let i = drawn; i < end; i++) html += opts.html(items[i], i, items);
      const last = container.lastElementChild;
      container.insertAdjacentHTML('beforeend', html);
      const fresh = [];
      for (let el = last ? last.nextElementSibling : container.firstElementChild; el; el = el.nextElementSibling) fresh.push(el);
      drawn = end;
      if (opts.wire && fresh.length) opts.wire(fresh, items);
      return true;
    }

    function watch() {
      if (!('IntersectionObserver' in global)) {
        // Very old browser: draw everything, as before this module existed.
        while (drawNext()) { /* keep going */ }
        return;
      }
      if (!observer) {
        observer = new IntersectionObserver((entries) => {
          if (!entries.some((e) => e.isIntersecting)) return;
          drawNext();
          // Still in range (a tall screen, or a fast fling)? The observer
          // won't fire again until the sentinel leaves and re-enters, so
          // re-check after this batch is laid out.
          requestAnimationFrame(() => {
            if (drawn < items.length && sentinel.getBoundingClientRect().top < global.innerHeight + AHEAD_PX) {
              drawNext();
            }
          });
        }, { rootMargin: `0px 0px ${AHEAD_PX}px 0px` });
        observer.observe(sentinel);
      } else {
        // Re-arm so a list that's already in range draws on.
        observer.unobserve(sentinel);
        observer.observe(sentinel);
      }
    }

    // Replaces the rows with `list`, keeping the reader's scroll position.
    function render(list, renderOpts) {
      const keepPlace = !(renderOpts && renderOpts.top);
      items = list || [];
      drawn = 0;
      const scroller = scrollerOf(container);
      const before = scroller.scrollTop;
      container.innerHTML = '';
      drawNext();
      if (keepPlace && visible()) {
        // Cover what was on screen before (plus one screen), so the page is
        // as tall there as it was and the scroll position can be put back.
        const want = before + scroller.clientHeight * 2;
        const isPage = scroller === (document.scrollingElement || document.documentElement);
        while (drawn < items.length) {
          const base = isPage ? 0 : scroller.getBoundingClientRect().top;
          const top = sentinel.getBoundingClientRect().top - base + scroller.scrollTop;
          if (top >= want) break;
          drawNext();
        }
        if (scroller.scrollTop !== before) scroller.scrollTop = before;
      }
      watch();
    }

    // Forgets the rows without drawing anything, for a caller that's about
    // to put an empty-state message or "Loading…" in the container.
    function reset() {
      items = [];
      drawn = 0;
    }

    // Draws on until item `index` has an element. Returns false if out of range.
    function ensure(index) {
      if (index < 0 || index >= items.length) return false;
      while (drawn <= index && drawNext()) { /* keep going */ }
      return true;
    }

    function ensureKey(k) {
      if (!opts.key) return false;
      const index = items.findIndex((it) => opts.key(it) === k);
      return index === -1 ? false : ensure(index);
    }

    return {
      render,
      reset,
      ensure,
      ensureKey,
      more: drawNext,
      drawnCount: () => drawn,
      total: () => items.length,
      items: () => items,
    };
  }

  // Every element matching `selector` among `els` or inside them, for wire().
  function within(els, selector) {
    const out = [];
    els.forEach((el) => {
      if (el.matches(selector)) out.push(el);
      el.querySelectorAll(selector).forEach((m) => out.push(m));
    });
    return out;
  }

  global.RowBatches = { create, within, BATCH };
})(window);
