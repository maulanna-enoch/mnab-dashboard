// "Where it went" (Debt Exit plan WS8): Variable spending by category and
// payee for one week or one pay cycle ("month").
//
// Uses the same lines as the weekly budget (api/_lib/week.js,
// variableLines): Kind = Variable only, counted on the swipe date, pending
// and uncleared rows included. Each
// line carries the category classifyTransactionCategory() gave its row
// (api/_lib/categories.js); a Variable row nothing matched is
// "Uncategorised".
//
// Periods:
//   week   week_start_day .. the day before the next one (Wed..Tue default)
//   month  the pay cycle of the swipe date: 25th .. 24th (PAYROLL_DAY,
//          api/_lib/envelopes.js), named after the payday's month, as
//          envelopes and the Average view count them
// offset 0 is the period containing "today" (Jakarta), -1 the one before…
// A week can also look ahead (offset 1..MAX_FUTURE_WEEKS): a future week
// holds what's already committed to it and `budget` sets that against the
// week's allowance, spread income and spread expenses (rollover is unknown
// that far ahead, so it's left out).
// A future week has no comparison (compare.total is null).
//
// Comparison: a finished period is compared with the whole period before
// it. The current, unfinished one is compared with the same number of days
// at the start of the period before ("vs same point last week"), so a
// Wednesday morning isn't measured against a whole week.
//
// Allowance: weekly_allowance_rp for a week; for a month the weekly
// allowance × days in the month / 7. Null when it isn't set. With envelopes
// (api/_lib/envelopes.js), options.allowanceFor(weekStartDay) gives each
// week its own allowance (the day-to-day total minus that pay cycle's
// envelope funding), and a month adds up its days at 1/7 of their week's.
//
// Envelopes: options.envelopeOf(line) names the envelope a line is paid
// from (null = the weekly budget). In a week those lines are left out of the totals,
// categories, payees and comparison -- so "Where it went" counts exactly
// what the weekly budget counts -- and listed apart in `envelopes`. A
// category detail still covers all of the category's lines, and says which
// envelope pays for them (`detail.envelope`).
//
// A month is all day-to-day spending instead (Dec 2026): envelope lines
// count in the totals, categories, payees and comparison like any other,
// each category saying which envelope pays for it (`envelope`), and
// spread expenses count whole in the month bought (as the Average view
// does). `envelopes` still says how much of the total came from envelopes,
// and `budgetTotal` how much from the weekly budget.
//
// Spent from the hole (api/_lib/txn-steals.js): flagged items are out of
// the weekly budget and envelopes, so a week never sees them. A month
// counts them too (options.holeRows, fetchBudgetContext().holeRows), whole
// on their date, each line `hole: true`; `hole` totals them and each
// category says how much of it was (`holeAmount`).
//
// Suggested funding (`detail.suggest`): a month's category says what to fund
// it with, for the page's shortcut to /manage: { envelope, amount, estimate }.
// `envelope` is the category's active envelope now (options.envelopes), null
// when it has none. `amount` is what the month spent on everything in that
// envelope's categories, or on this category alone without one, spending
// from the hole included. The month in progress is scaled up to the whole
// cycle (`estimate: true`) by the Average view's run rate (averages.js), and
// is never below what's already spent.
//
// Spread expenses (api/_lib/week.js spreadExpenseLines): a spread purchase's
// part 1 is spending in the week it was bought; its later parts come off
// each later week's allowance and are not spending (isSpreadDeduction),
// exactly as the weekly budget counts them -- so they're left out of the
// totals, categories, payees and category detail. `spread.expenses` says
// how much came off this period's allowance; ?action=allowance
// (api/_lib/allowance.js) lists them.
//
// Pure functions only; the endpoint is
// GET /api/cashflow-summary?action=where (api/cashflow-summary.js).

const { variableLines, spreadExpenseLines, isSpreadDeduction, spreadBoosts, boostForWeek, weekStartFor, jakartaToday, dayFromIso, isoFromDay, MAX_SPREAD_WEEKS } = require('./week');
const { cycleOfDay, paydayOf, addMonths: addCycles, monthLabel } = require('./envelopes');

const UNCATEGORISED = 'Uncategorised';
const DEFAULT_TOP_PAYEES = 10;
const HISTORY_PERIODS = 12;
const MAX_OFFSET = 520;
// Weeks ahead: as far as the longest spread can reach.
const MAX_FUTURE_WEEKS = MAX_SPREAD_WEEKS;

// [start, end] day numbers of the period `offset` periods from the one
// containing `today`.
function periodBounds(period, today, offset, weekStartIndex) {
  if (period === 'month') {
    const cycle = addCycles(cycleOfDay(today), offset);
    return { start: paydayOf(cycle), end: paydayOf(addCycles(cycle, 1)) - 1, cycle };
  }
  const start = weekStartFor(today, weekStartIndex) + offset * 7;
  return { start, end: start + 6 };
}

function lineCategory(l) {
  return l.category || UNCATEGORISED;
}

// Lines -> [{name, group, amount, count}] by category, biggest first,
// Uncategorised last whatever its size (it's a to-do, not a category).
// withEnvelope: also `envelope`, the envelope(s) paying for the category's
// lines (null = none), and `envelopeAmount`.
function byCategory(lines, withEnvelope) {
  const map = new Map();
  lines.forEach((l) => {
    const name = lineCategory(l);
    const c = map.get(name) || { name, group: l.category ? (l.categoryGroup || null) : null, amount: 0, count: 0, envs: new Set(), envAmount: 0, holeAmount: 0 };
    c.amount += l.amount;
    c.count += 1;
    if (l.envelope) { c.envs.add(l.envelope); c.envAmount += l.amount; }
    if (l.hole) c.holeAmount += l.amount;
    map.set(name, c);
  });
  return Array.from(map.values()).map(({ envs, envAmount, holeAmount, ...c }) => (withEnvelope
    ? { ...c, envelope: envs.size ? [...envs].join(', ') : null, envelopeAmount: envAmount, holeAmount }
    : c)).sort((a, b) => {
    if ((a.name === UNCATEGORISED) !== (b.name === UNCATEGORISED)) return a.name === UNCATEGORISED ? 1 : -1;
    return b.amount - a.amount || a.name.localeCompare(b.name);
  });
}

// Lines -> [{name, amount, count, category}] by payee, biggest first. A
// payee's category is the one most of its spending here went to.
function byPayee(lines) {
  const map = new Map();
  lines.forEach((l) => {
    const name = String(l.payee || '').trim() || '(no payee)';
    const key = name.toLowerCase();
    const p = map.get(key) || { name, amount: 0, count: 0, cats: new Map() };
    p.amount += l.amount;
    p.count += 1;
    const cat = lineCategory(l);
    p.cats.set(cat, (p.cats.get(cat) || 0) + l.amount);
    map.set(key, p);
  });
  return Array.from(map.values())
    .map((p) => {
      let category = null;
      let best = -Infinity;
      p.cats.forEach((amt, cat) => { if (amt > best) { best = amt; category = cat; } });
      return { name: p.name, amount: p.amount, count: p.count, category };
    })
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
}

function sum(lines) {
  return lines.reduce((s, l) => s + l.amount, 0);
}

// Short per-category summary for one set of lines: what the Home card
// shows. Every category, so the bar adds up.
function summariseByCategory(lines) {
  return byCategory(lines).map((c) => ({ name: c.name, group: c.group, amount: c.amount, count: c.count }));
}

// rows: classified transaction rows (fetchClassifiedTransactionRows).
// settings: parseSettings() values.
// options: { period: 'week'|'month', offset (<= 0), asOf 'YYYY-MM-DD',
//            nowMs, category, topPayees,
//            envelopeOf(line), allowanceFor(weekStartDay),  (fetchBudgetContext().weekOptions)
//            envelopes: [{ name, active, categories: [names] }]  (fetchBudgetContext().envelopes.envelopes;
//            leave out when the sheet has no envelopes set up) }
function computeWhere(rows, settings, options = {}) {
  const s = settings || {};
  const warnings = [];
  const period = options.period === 'month' ? 'month' : 'week';
  const weekStartIndex = Number.isInteger(s.week_start_index) && s.week_start_index >= 0 ? s.week_start_index : 3;
  const weekly = typeof s.weekly_allowance_rp === 'number' ? s.weekly_allowance_rp : null;

  let offset = options.offset === undefined ? 0 : Number(options.offset);
  const maxAhead = period === 'week' ? MAX_FUTURE_WEEKS : 0;
  if (!Number.isInteger(offset) || offset > maxAhead || offset < -MAX_OFFSET) {
    throw new Error(`Invalid "offset" ${options.offset} -- expected a whole number from -${MAX_OFFSET} to ${maxAhead}`);
  }

  let today = jakartaToday(options.nowMs);
  if (options.asOf) {
    const d = dayFromIso(options.asOf);
    if (d === null) throw new Error(`Invalid "date" ${options.asOf} -- expected YYYY-MM-DD`);
    today = d;
  }

  const { lines: raw, undatedCount } = variableLines(rows);
  if (undatedCount) warnings.push(`${undatedCount} Variable transaction(s) have no date and aren't counted.`);
  const envelopeOf = typeof options.envelopeOf === 'function' ? options.envelopeOf : null;
  const allowanceFor = typeof options.allowanceFor === 'function' ? options.allowanceFor : null;
  // Budget lines (what the weekly budget counts) vs envelope lines. Spread
  // expenses are split into their weekly parts after the split, as in
  // computeWeek, so a period counts only its share of a spread purchase.
  const budgetRaw = [];
  const envAll = [];
  raw.forEach((l) => {
    const env = envelopeOf ? envelopeOf(l) : null;
    if (env) envAll.push({ ...l, envelope: env });
    else budgetRaw.push(l);
  });
  const splitLines = spreadExpenseLines(budgetRaw, weekStartIndex);
  const all = splitLines.filter((l) => !isSpreadDeduction(l));
  const spreadParts = splitLines.filter(isSpreadDeduction);
  // Every line, budget (spread) and envelope, already tagged.
  const everything = all.concat(envAll);
  // What the period counts: a week, the weekly budget's lines; a month,
  // every day-to-day line, spread purchases whole on their date.
  const isMonth = period === 'month';
  const holeAll = isMonth && Array.isArray(options.holeRows)
    ? variableLines(options.holeRows).lines.map((l) => ({ ...l, hole: true }))
    : [];
  const counted = isMonth ? budgetRaw.concat(envAll, holeAll) : all;
  const pool = isMonth ? counted : everything;

  const cur = periodBounds(period, today, offset, weekStartIndex);
  const prev = periodBounds(period, today, offset - 1, weekStartIndex);
  const inProgress = today >= cur.start && today <= cur.end;
  const future = cur.start > today;
  const daysTotal = cur.end - cur.start + 1;
  const daysElapsed = future ? 0 : (inProgress ? today - cur.start + 1 : daysTotal);
  // Unfinished period: compare with the same number of days of the last one.
  const prevEnd = inProgress ? Math.min(prev.end, prev.start + daysElapsed - 1) : prev.end;

  const inRange = (a, b) => (l) => l.day >= a && l.day <= b;
  const lines = counted.filter(inRange(cur.start, cur.end));
  const prevLines = counted.filter(inRange(prev.start, prevEnd));

  const prevByCat = new Map(byCategory(prevLines).map((c) => [c.name, c.amount]));
  // A week that hasn't started has nothing to compare with (null).
  const categories = byCategory(lines, isMonth).map((c) => ({ ...c, compareAmount: future ? null : (prevByCat.get(c.name) || 0) }));

  const payeesAll = byPayee(lines);
  let top = Number(options.topPayees);
  if (!Number.isInteger(top) || top < 1) top = DEFAULT_TOP_PAYEES;
  const rest = payeesAll.slice(top);

  let allowance = null;
  if (allowanceFor) {
    if (period === 'week') allowance = allowanceFor(cur.start);
    else {
      let a = 0;
      for (let d = cur.start; d <= cur.end; d += 1) a += allowanceFor(weekStartFor(d, weekStartIndex)) / 7;
      allowance = Math.round(a);
    }
  } else if (weekly !== null) allowance = period === 'week' ? weekly : Math.round((weekly * daysTotal) / 7);

  // Spread-expense parts that come off this period's allowance.
  const parts = spreadParts.filter(inRange(cur.start, cur.end));
  const spread = { expenses: sum(parts), count: parts.length };

  // Envelope spending in this period, by envelope and category.
  const envLines = envAll.filter(inRange(cur.start, cur.end));
  const envPrev = envAll.filter(inRange(prev.start, prevEnd));
  const envMap = new Map();
  envLines.forEach((l) => {
    const e = envMap.get(l.envelope) || { name: l.envelope, amount: 0, count: 0, lines: [] };
    e.amount += l.amount;
    e.count += 1;
    e.lines.push(l);
    envMap.set(l.envelope, e);
  });
  const envPrevBy = new Map();
  envPrev.forEach((l) => envPrevBy.set(l.envelope, (envPrevBy.get(l.envelope) || 0) + l.amount));
  const envelopes = {
    total: sum(envLines),
    count: envLines.length,
    compareTotal: future ? null : sum(envPrev),
    items: Array.from(envMap.values())
      .map((e) => ({
        name: e.name,
        amount: e.amount,
        count: e.count,
        compareAmount: future ? null : (envPrevBy.get(e.name) || 0),
        // compareAmount: all of the category's spending in the comparison
        // period, envelope or not (as the category detail compares), so a
        // first envelope week isn't shown as "new".
        categories: byCategory(e.lines).map((c) => ({
          name: c.name,
          group: c.group,
          amount: c.amount,
          count: c.count,
          compareAmount: future ? null : sum(pool.filter((l) => l.day >= prev.start && l.day <= prevEnd && lineCategory(l) === c.name)),
        })),
      }))
      .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name)),
  };

  const out = {
    period,
    offset,
    today: isoFromDay(today),
    start: isoFromDay(cur.start),
    end: isoFromDay(cur.end),
    inProgress,
    future,
    daysElapsed,
    daysTotal,
    // A pay cycle's name ("Nov 2026" = 25 Nov - 24 Dec); null for a week.
    label: isMonth ? monthLabel(cur.cycle) : null,
    total: sum(lines),
    count: lines.length,
    // How much of total came from the weekly budget (a month also counts
    // envelopes; a week counts only this).
    budgetTotal: isMonth ? sum(lines.filter((l) => !l.envelope && !l.hole)) : sum(lines),
    // Spent from the hole this period (a month only; a week never counts it).
    hole: (() => { const h = lines.filter((l) => l.hole); return { total: sum(h), count: h.length }; })(),
    compare: {
      start: isoFromDay(prev.start),
      end: isoFromDay(prevEnd),
      total: future ? null : sum(prevLines),
      partial: inProgress,
    },
    allowance,
    spread,
    envelopes,
    categories,
    payees: payeesAll.slice(0, top),
    morePayees: { count: rest.length, amount: sum(rest) },
    warnings,
  };

  // A future week: what's committed to it against what it will have.
  if (future && period === 'week') {
    const spreadIncome = boostForWeek(spreadBoosts(rows, weekStartIndex), cur.start).total;
    const committed = out.total;
    out.budget = {
      allowance,
      spreadIncome,
      spreadExpenses: spread.expenses,
      committed,
      left: allowance === null ? null : allowance + spreadIncome - spread.expenses - committed,
    };
  }

  if (options.category) {
    const want = String(options.category).trim().toLowerCase();
    const match = (l) => lineCategory(l).toLowerCase() === want;
    // All of the category's lines, budget and envelope alike.
    const both = pool;
    const mine = both.filter((l) => l.day >= cur.start && l.day <= cur.end && match(l));
    const mineEnvelopes = [...new Set(mine.filter((l) => l.envelope).map((l) => l.envelope))];
    const history = [];
    for (let i = HISTORY_PERIODS - 1; i >= 0; i -= 1) {
      const b = periodBounds(period, today, offset - i, weekStartIndex);
      const amt = sum(both.filter((l) => l.day >= b.start && l.day <= b.end && match(l)));
      history.push({ start: isoFromDay(b.start), end: isoFromDay(b.end), amount: amt, current: i === 0 });
    }
    const found = categories.find((c) => c.name.toLowerCase() === want);
    const prevBoth = both.filter((l) => l.day >= prev.start && l.day <= prevEnd && match(l));
    const named = found || mine.find((l) => l.category) || null;
    out.detail = {
      name: found ? found.name : (named && named.category ? named.category : String(options.category).trim()),
      group: found ? found.group : (named && named.category ? (named.categoryGroup || null) : null),
      amount: sum(mine),
      count: mine.length,
      compareAmount: future ? null : sum(prevBoth),
      // The envelope paying for this category in this period (null = the
      // weekly budget), and how much of it came from there.
      envelope: mineEnvelopes.length ? mineEnvelopes.join(', ') : null,
      envelopeAmount: sum(mine.filter((l) => l.envelope)),
      holeAmount: sum(mine.filter((l) => l.hole)),
      history,
      payees: byPayee(mine).map(({ category, ...p }) => p),
      transactions: mine
        .slice()
        .sort((a, b) => b.day - a.day || b.rowNumber - a.rowNumber)
        .map(({ day, ...l }) => l),
    };
    const isUncat = want === UNCATEGORISED.toLowerCase();
    if (isMonth && !isUncat && Array.isArray(options.envelopes)) {
      const env = options.envelopes.find((e) => e.active && (e.categories || []).some((c) => c.toLowerCase() === want));
      const names = new Set(env ? env.categories.map((c) => c.toLowerCase()) : [want]);
      const theirs = lines.filter((l) => names.has(lineCategory(l).toLowerCase()));
      const spent = sum(theirs);
      const amount = inProgress
        ? Math.max(spent, Math.round((sum(theirs.filter((l) => l.day <= today)) * daysTotal) / daysElapsed))
        : spent;
      if (amount > 0) out.detail.suggest = { envelope: env ? env.name : null, amount, estimate: inProgress };
    }
  }
  return out;
}

module.exports = {
  computeWhere,
  summariseByCategory,
  byCategory,
  byPayee,
  periodBounds,
  UNCATEGORISED,
  MAX_FUTURE_WEEKS,
};
