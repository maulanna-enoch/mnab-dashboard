/* Filter drawer: a bottom sheet below 1024px, a panel docked on the right
 * from 1024px (same place and width as the Add/Edit form's docked panel).
 * The page supplies the markup; this file only opens and closes it.
 *
 *   <div class="fdr-overlay" id="x" role="dialog" aria-label="Filters">
 *     <div class="fdr-sheet">
 *       <div class="fdr-head"><span class="fdr-title">Filters</span>
 *         <span class="fdr-esc">Esc</span>
 *         <button type="button" class="fdr-close" data-fdr-close aria-label="Close">×</button></div>
 *       <div class="fdr-body">…</div>
 *       <div class="fdr-foot">…</div>
 *     </div>
 *   </div>
 *
 *   const d = FilterDrawer.mount(el, { id: 'filters', onToggle(open) {} })
 *   d.open() / d.close() / d.toggle() / d.isOpen()
 *
 * One side panel at a time: opening fires `mnab:drawer-open` on document
 * with { id }, and every panel that hears another id closes itself
 * (shared/transaction-form.js does the same as 'txf').
 *
 * The open class is fdr-open, not .open, so the page's row keys (which
 * back off while any `.open` overlay is up) keep working beside the docked
 * panel. html.fdr-docked (from 1280px, see the CSS) makes room for it;
 * html.fdr-locked stops the page behind the phone sheet from scrolling.
 */
(function (global) {
  const DOCK_QUERY = '(min-width: 1024px)';
  const isDocked = () => !!(global.matchMedia && global.matchMedia(DOCK_QUERY).matches);

  function mount(el, opts) {
    const o = opts || {};
    const id = o.id || 'filters';
    let lastFocus = null;

    function isOpen() { return el.classList.contains('fdr-open'); }

    function applyDock() {
      const root = document.documentElement;
      const open = isOpen();
      root.classList.toggle('fdr-docked', open && isDocked());
      root.classList.toggle('fdr-locked', open && !isDocked());
    }

    function open() {
      if (isOpen()) return;
      lastFocus = document.activeElement;
      document.dispatchEvent(new CustomEvent('mnab:drawer-open', { detail: { id } }));
      el.classList.add('fdr-open');
      applyDock();
      const first = el.querySelector('[data-fdr-focus]') || el.querySelector('.fdr-close');
      if (first) first.focus({ preventScroll: true });
      if (o.onToggle) o.onToggle(true);
    }

    function close() {
      if (!isOpen()) return;
      el.classList.remove('fdr-open');
      applyDock();
      if (lastFocus && document.contains(lastFocus) && el.contains(document.activeElement)) {
        lastFocus.focus({ preventScroll: true });
      }
      if (o.onToggle) o.onToggle(false);
    }

    function toggle() { if (isOpen()) close(); else open(); }

    // Phone: a tap on the dimmed page closes the sheet.
    el.addEventListener('click', (e) => {
      if (e.target === el) close();
      if (e.target.closest('[data-fdr-close]')) close();
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
    });
    document.addEventListener('mnab:drawer-open', (e) => {
      if (!e.detail || e.detail.id !== id) close();
    });
    global.addEventListener('resize', () => { if (isOpen()) applyDock(); });

    return { open, close, toggle, isOpen };
  }

  global.FilterDrawer = { mount };
})(window);
