// Monthly averages by category (Where it went › Average): what each
// category spends in a typical pay cycle, for sizing envelopes.
//
// Counts every Variable line (api/_lib/week.js variableLines), weekly
// budget and envelope alike, so a category reads the same before and after
// it moves into an envelope. Counted on the swipe date; pending and
// uncleared rows in, proposed import duplicates out; refunds (Variable
// Income rows) count as negative spending. A spread expense counts in full
// in the cycle it was bought: this is what was spent, not what came off
// the allowance.
//
// Periods are pay cycles (25th -> 24th, named after the payday's month, as
// envelopes are funded; api/_lib/envelopes.js). The window is the last
// `months` cycles that have finished (the current one is left out), and
// never starts before the first cycle with any Variable spending, so a
// short history isn't averaged with empty months. A cycle in the window
// with nothing in a category counts as 0 for it.
//
// The current cycle stays out of every average, but each category also
// carries what it has spent so far this cycle (`current`) and a run rate:
// that amount scaled from the days elapsed to the whole cycle
// (spent x daysTotal / daysElapsed, today counted as elapsed). A category
// with spending only this cycle is listed with an average of 0.
//
// Envelopes: each category is grouped by the envelope that pays for it
// *now* (the Categories tab's Envelope column), whatever paid for it in
// the window. options.envelopes = fetchBudgetContext().envelopes.envelopes.
//
// Pure functions only; the endpoint is
// GET /api/cashflow-summary?action=averages&months=6 (api/cashflow-summary.js).

const { variableLines, jakartaToday, dayFromIso, isoFromDay } = require('./week');
const { cycleOfDay, paydayOf, addMonths, monthLabel } = require('./envelopes');

const UNCATEGORISED = 'Uncategorised';
const WINDOWS = [3, 6, 12];
const DEFAULT_MONTHS = 6;

const key = (s) => String(s == null ? '' : s).trim().toLowerCase();

function cycleBounds(ym) {
  return { start: paydayOf(ym), end: paydayOf(addMonths(ym, 1)) - 1 };
}

// rows: classified rows with splits expanded (fetchBudgetContext().rows).
// options: { months: 3|6|12, asOf 'YYYY-MM-DD', nowMs,
//            envelopes: [{ name, active, kind, monthlyRp, funded, categories: [names] }] }
function computeAverages(rows, options = {}) {
  const requested = options.months === undefined ? DEFAULT_MONTHS : Number(options.months);
  if (!WINDOWS.includes(requested)) {
    throw new Error(`Invalid "months" ${options.months} -- expected ${WINDOWS.join(', ')}`);
  }
  let today = jakartaToday(options.nowMs);
  if (options.asOf) {
    const d = dayFromIso(options.asOf);
    if (d === null) throw new Error(`Invalid "date" ${options.asOf} -- expected YYYY-MM-DD`);
    today = d;
  }
  const warnings = [];
  const { lines, undatedCount } = variableLines(rows);
  if (undatedCount) warnings.push(`${undatedCount} Variable transaction(s) have no date and aren't counted.`);

  const currentCycle = cycleOfDay(today);
  const lastCycle = addMonths(currentCycle, -1);
  let firstCycle = addMonths(currentCycle, -requested);
  const earliest = lines.reduce((m, l) => (m === null || l.day < m ? l.day : m), null);
  if (earliest !== null) {
    const c = cycleOfDay(earliest);
    if (c > firstCycle) firstCycle = c;
  }
  const cycles = [];
  for (let c = firstCycle; c <= lastCycle; c = addMonths(c, 1)) cycles.push(c);
  const n = cycles.length;
  const idxOf = new Map(cycles.map((c, i) => [c, i]));

  // Current envelope of each category (active envelopes only).
  const envOfCat = new Map();
  const envList = (options.envelopes || []).filter((e) => e && e.active !== false);
  envList.forEach((e) => (e.categories || []).forEach((c) => envOfCat.set(key(c), e.name)));

  // This cycle so far (up to today; later-dated rows are left out).
  const curBounds = cycleBounds(currentCycle);
  const daysTotal = curBounds.end - curBounds.start + 1;
  const daysElapsed = Math.min(daysTotal, today - curBounds.start + 1);
  const runRate = (amt) => Math.round((amt * daysTotal) / daysElapsed);

  const cats = new Map();
  lines.forEach((l) => {
    const isCurrent = l.day >= curBounds.start && l.day <= today;
    const i = idxOf.get(cycleOfDay(l.day));
    if (i === undefined && !isCurrent) return;
    const name = l.category || UNCATEGORISED;
    const k = key(name);
    let c = cats.get(k);
    if (!c) {
      c = { name, group: l.category ? (l.categoryGroup || null) : null, envelope: l.category ? (envOfCat.get(k) || null) : null, total: 0, count: 0, months: new Array(n).fill(0), current: 0 };
      cats.set(k, c);
    }
    if (isCurrent) { c.current += l.amount; return; }
    c.total += l.amount;
    c.count += 1;
    c.months[i] += l.amount;
  });

  const avg = (t) => (n ? Math.round(t / n) : 0);
  const list = Array.from(cats.values())
    .map((c) => ({
      name: c.name,
      group: c.group,
      envelope: c.envelope,
      average: avg(c.total),
      total: c.total,
      count: c.count,
      months: c.months,
      max: c.months.reduce((m, v) => Math.max(m, v), 0),
      activeMonths: c.months.filter((v) => v !== 0).length,
      current: c.current,
      runRate: runRate(c.current),
    }))
    .sort((a, b) => {
      if ((a.name === UNCATEGORISED) !== (b.name === UNCATEGORISED)) return a.name === UNCATEGORISED ? 1 : -1;
      return b.average - a.average || a.name.localeCompare(b.name);
    });

  const monthTotals = (subset) => cycles.map((_, i) => subset.reduce((s, c) => s + c.months[i], 0));
  const budget = list.filter((c) => !c.envelope);
  const envelopes = envList
    .map((e) => {
      const mine = list.filter((c) => c.envelope === e.name);
      const total = mine.reduce((s, c) => s + c.total, 0);
      const current = mine.reduce((s, c) => s + c.current, 0);
      return {
        name: e.name,
        kind: e.kind || null,
        // This pay cycle's funding (an override if there is one), else the
        // envelope's Monthly Rp.
        funding: typeof e.funded === 'number' ? e.funded : (typeof e.monthlyRp === 'number' ? e.monthlyRp : null),
        average: avg(total),
        total,
        months: monthTotals(mine),
        current,
        runRate: runRate(current),
        categories: mine,
      };
    })
    .filter((e) => e.categories.length || e.funding);

  const total = list.reduce((s, c) => s + c.total, 0);
  const currentTotal = list.reduce((s, c) => s + c.current, 0);
  const budgetTotal = budget.reduce((s, c) => s + c.total, 0);
  return {
    months: n,
    requested,
    windows: WINDOWS,
    today: isoFromDay(today),
    start: n ? isoFromDay(cycleBounds(cycles[0]).start) : null,
    end: n ? isoFromDay(cycleBounds(cycles[n - 1]).end) : null,
    cycles: cycles.map((c, i) => {
      const b = cycleBounds(c);
      return { cycle: c, label: monthLabel(c), start: isoFromDay(b.start), end: isoFromDay(b.end), total: list.reduce((s, x) => s + x.months[i], 0) };
    }),
    current: {
      cycle: currentCycle,
      label: monthLabel(currentCycle),
      start: isoFromDay(curBounds.start),
      end: isoFromDay(curBounds.end),
      daysElapsed,
      daysTotal,
      total: currentTotal,
      runRate: runRate(currentTotal),
    },
    average: avg(total),
    budgetAverage: avg(budgetTotal),
    envelopeAverage: avg(total - budgetTotal),
    envelopes,
    categories: budget,
    warnings,
  };
}

module.exports = { computeAverages, WINDOWS, DEFAULT_MONTHS, UNCATEGORISED };
