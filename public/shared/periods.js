/* Date periods for transaction filters: Today, budget weeks, pay cycles,
 * statement months and custom ranges, all as one string that fits a URL.
 *
 *   ''                 all dates
 *   'today'
 *   'week' / 'week:-1' this budget week / N weeks from it (starts on
 *                      week_start_day, Settings; Wednesday by default)
 *   'cycle' / 'cycle:2026-11'
 *                      this pay cycle / a named one. Cycles run 25th ->
 *                      24th and are named after the payday's month, as in
 *                      api/_lib/envelopes.js (PAYROLL_DAY): 'cycle:2026-11'
 *                      = 25 Nov - 24 Dec.
 *   'stmt:2026-11'     statement month: each row's Month column (the
 *                      billing month), not its date. 'stmt:__none' = rows
 *                      with no Month.
 *   'range:FROM:TO'    dates FROM..TO (YYYY-MM-DD; either may be blank)
 *
 *   Periods.resolve(period, { today, weekStartIndex }) ->
 *     { period, type: 'all'|'date'|'stmt', from, to, month, label,
 *       short, offset, prev, next }
 *     prev / next: the period one step back / on, for weeks and cycles.
 *   Periods.matches(txn, resolved)
 *
 * Dates are built from their parts, never with toISOString() (Jakarta is
 * UTC+7, so that shifts local dates back a day). Also loads in Node for
 * tests: module.exports = Periods.
 */
(function (global) {
  const PAYROLL_DAY = 25;
  const NO_MONTH = '__none';
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

  const pad2 = (n) => String(n).padStart(2, '0');

  // Day numbers (days since 1970-01-01, calendar dates with no time zone).
  function dayOf(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return null;
    return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000);
  }
  function isoOf(day) {
    const d = new Date(day * 86400000);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  function parts(iso) {
    const d = new Date(dayOf(iso) * 86400000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), wd: d.getUTCDay() };
  }
  function addMonths(ym, n) {
    const m = /^(\d{4})-(\d{2})$/.exec(ym);
    const idx = +m[1] * 12 + (+m[2] - 1) + n;
    return `${Math.floor(idx / 12)}-${pad2((idx % 12) + 1)}`;
  }
  function monthLabel(ym) {
    const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
    return m ? `${MONTHS[+m[2] - 1]} ${m[1]}` : String(ym || '');
  }

  function weekStartIndexOf(name) {
    const i = WEEKDAYS.indexOf(String(name || '').trim().toLowerCase());
    return i >= 0 ? i : 3;
  }
  function weekStart(today, weekStartIndex) {
    const t = dayOf(today);
    const wd = new Date(t * 86400000).getUTCDay();
    return t - ((wd - weekStartIndex + 7) % 7);
  }
  function cycleOf(iso) {
    const p = parts(iso);
    const ym = `${p.y}-${pad2(p.m + 1)}`;
    return p.d >= PAYROLL_DAY ? ym : addMonths(ym, -1);
  }
  function cycleRange(ym) {
    const from = `${ym}-${pad2(PAYROLL_DAY)}`;
    const to = isoOf(dayOf(`${addMonths(ym, 1)}-${pad2(PAYROLL_DAY)}`) - 1);
    return { from, to };
  }

  // "Wed 10 – Tue 16 Dec", "Sat 27 Dec – Fri 2 Jan", "25 Nov – 24 Dec".
  function rangeLabel(from, to, withDay) {
    const a = parts(from);
    const b = parts(to);
    const day = (p) => (withDay ? `${DAYS[p.wd]} ` : '');
    const yearB = a.y !== b.y;
    const left = a.m === b.m && a.y === b.y ? `${day(a)}${a.d}` : `${day(a)}${a.d} ${MONTHS[a.m]}${a.y !== b.y ? ` ${a.y}` : ''}`;
    return `${left} – ${day(b)}${b.d} ${MONTHS[b.m]}${yearB ? ` ${b.y}` : ''}`;
  }
  function dayLabel(iso) {
    const p = parts(iso);
    return `${DAYS[p.wd]} ${p.d} ${MONTHS[p.m]}`;
  }

  function resolve(period, ctx) {
    const c = ctx || {};
    const today = c.today;
    const wsi = Number.isInteger(c.weekStartIndex) ? c.weekStartIndex : 3;
    const p = String(period || '');
    const all = { period: '', type: 'all', from: '', to: '', month: '', label: '', short: '', offset: null, prev: null, next: null };
    if (!p) return all;

    if (p === 'today') {
      return { ...all, period: p, type: 'date', from: today, to: today, label: dayLabel(today), short: 'Today' };
    }

    let m = /^week(?::(-?\d+))?$/.exec(p);
    if (m) {
      const offset = m[1] ? parseInt(m[1], 10) : 0;
      const start = weekStart(today, wsi) + offset * 7;
      const from = isoOf(start);
      const to = isoOf(start + 6);
      const short = offset === 0 ? 'This week' : offset === -1 ? 'Last week' : offset === 1 ? 'Next week' : `Week of ${dayLabel(from).replace(/^\w+ /, '')}`;
      const key = (o) => (o === 0 ? 'week' : `week:${o}`);
      return { ...all, period: key(offset), type: 'date', from, to, label: rangeLabel(from, to, true), short, offset, prev: key(offset - 1), next: key(offset + 1) };
    }

    m = /^cycle(?::(\d{4}-\d{2}))?$/.exec(p);
    if (m) {
      const current = cycleOf(today);
      const ym = m[1] || current;
      const { from, to } = cycleRange(ym);
      const diff = (() => {
        const a = /^(\d{4})-(\d{2})$/.exec(ym);
        const b = /^(\d{4})-(\d{2})$/.exec(current);
        return (+a[1] * 12 + +a[2]) - (+b[1] * 12 + +b[2]);
      })();
      const short = diff === 0 ? 'This cycle' : diff === -1 ? 'Last cycle' : `${monthLabel(ym)} cycle`;
      const key = (y) => (y === current ? 'cycle' : `cycle:${y}`);
      return { ...all, period: key(ym), type: 'date', from, to, month: ym, label: rangeLabel(from, to, false), short, offset: diff, prev: key(addMonths(ym, -1)), next: key(addMonths(ym, 1)) };
    }

    m = /^stmt:(\d{4}-\d{2}|__none)$/.exec(p);
    if (m) {
      const month = m[1];
      const short = month === NO_MONTH ? 'No statement month' : `${monthLabel(month)} statement`;
      const key = (y) => `stmt:${y}`;
      return {
        ...all, period: p, type: 'stmt', month, label: short, short,
        prev: month === NO_MONTH ? null : key(addMonths(month, -1)),
        next: month === NO_MONTH ? null : key(addMonths(month, 1)),
      };
    }

    m = /^range:(\d{4}-\d{2}-\d{2})?:(\d{4}-\d{2}-\d{2})?$/.exec(p);
    if (m && (m[1] || m[2])) {
      const from = m[1] || '';
      const to = m[2] || '';
      let label;
      if (from && to) label = from === to ? dayLabel(from) : rangeLabel(from, to, false);
      else if (from) label = `From ${dayLabel(from)}`;
      else label = `Until ${dayLabel(to)}`;
      return { ...all, period: p, type: 'date', from, to, label, short: label };
    }
    return all;
  }

  function matches(t, r) {
    if (!r || r.type === 'all') return true;
    if (r.type === 'stmt') return r.month === NO_MONTH ? !t.month : t.month === r.month;
    if (r.from && (!t.date || t.date < r.from)) return false;
    if (r.to && (!t.date || t.date > r.to)) return false;
    return true;
  }

  const Periods = { resolve, matches, cycleOf, cycleRange, weekStartIndexOf, monthLabel, addMonths, NO_MONTH, PAYROLL_DAY };
  if (typeof module !== 'undefined' && module.exports) module.exports = Periods;
  if (global) global.Periods = Periods;
})(typeof window !== 'undefined' ? window : null);
