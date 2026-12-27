// The allowance view (Where it went → Allowance): how each week's weekly
// allowance is built, for a strip of weeks around one week.
//
//   allowance = max(0, base + rolled over + spread income) + moved - spread expenses
//
// exactly as the weekly budget works it out (api/_lib/week.js): `available`
// there. Per week:
//   base            the weekly allowance (options.allowanceFor), with its
//                   parts when envelopes work it out (options.allowanceInfo:
//                   day-to-day total, envelope funding of the pay cycle)
//   carryIn         rolled over from the week before; null for weeks that
//                   haven't started (not known yet) and before the budget
//                   start date
//   incomes         spread income parts feeding the week (boostForWeek)
//   expenses        spread expense parts coming off it: parts 2..N of
//                   purchases from earlier weeks (isSpreadDeduction); part 1
//                   is spending in the purchase week
//   moves / moved   money moved by hand from (+) or to (-) envelopes that week
//   spent / left    weekly-budget spending and what's left; null ahead
//
// Weeks: `back` weeks before the chosen one, the chosen one (offset weeks
// from this week), and `ahead` after it. A week ahead reaches as far as the
// longest spread can.
//
// Pure functions only; the endpoint is
// GET /api/cashflow-summary?action=allowance (api/cashflow-summary.js).

const {
  computeWeek, variableLines, spreadExpenseLines, isSpreadDeduction, spreadPartInfo, spreadBoosts, boostForWeek,
  weekStartFor, jakartaToday, dayFromIso, isoFromDay, MAX_SPREAD_WEEKS, MAX_HISTORY_WEEKS,
} = require('./week');

const DEFAULT_BACK = 3;
const DEFAULT_AHEAD = 4;
const MAX_AHEAD = MAX_SPREAD_WEEKS;
const MAX_BACK = MAX_HISTORY_WEEKS - 8;

const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);

// options: { offset, back, ahead, nowMs, asOf,
//            envelopeOf, allowanceFor, allowanceInfo, moves }  (fetchBudgetContext().weekOptions)
function computeAllowance(rows, settings, options = {}) {
  const s = settings || {};
  const weekStartIndex = Number.isInteger(s.week_start_index) && s.week_start_index >= 0 ? s.week_start_index : 3;
  const weekly = typeof s.weekly_allowance_rp === 'number' ? s.weekly_allowance_rp : null;

  const offset = options.offset === undefined ? 0 : Number(options.offset);
  if (!Number.isInteger(offset) || offset > MAX_AHEAD || offset < -MAX_BACK) {
    throw new Error(`Invalid "offset" ${options.offset} -- expected a whole number from -${MAX_BACK} to ${MAX_AHEAD}`);
  }
  const back = Number.isInteger(options.back) && options.back >= 0 ? Math.min(options.back, 12) : DEFAULT_BACK;
  const ahead = Number.isInteger(options.ahead) && options.ahead >= 0 ? Math.min(options.ahead, 12) : DEFAULT_AHEAD;

  let today = jakartaToday(options.nowMs);
  if (options.asOf) {
    const d = dayFromIso(options.asOf);
    if (d === null) throw new Error(`Invalid "date" ${options.asOf} -- expected YYYY-MM-DD`);
    today = d;
  }
  const currentStart = weekStartFor(today, weekStartIndex);
  const chosen = currentStart + offset * 7;
  const first = chosen - back * 7;
  const last = Math.min(chosen + ahead * 7, currentStart + MAX_AHEAD * 7);

  // Past and current weeks: straight from the weekly budget, so rollover,
  // spent and left match Home.
  const historyWeeks = Math.max(0, Math.min(MAX_HISTORY_WEEKS, (currentStart - first) / 7));
  const wk = computeWeek(rows, s, {
    nowMs: options.nowMs,
    asOf: options.asOf,
    historyWeeks,
    includeTransactions: false,
    envelopeOf: options.envelopeOf,
    allowanceFor: options.allowanceFor,
    moves: options.moves,
  });
  const known = new Map(wk.history.concat([wk.week]).map((w) => [w.start, w]));

  // Spread parts by week (weekly-budget lines only, envelopes taken out
  // first, as computeWeek does) and spread income.
  const envelopeOf = typeof options.envelopeOf === 'function' ? options.envelopeOf : null;
  const { lines } = variableLines(rows);
  const parts = spreadExpenseLines(lines.filter((l) => !(envelopeOf && envelopeOf(l))), weekStartIndex).filter(isSpreadDeduction);
  const partsByWeek = new Map();
  parts.forEach((l) => {
    const ws = weekStartFor(l.day, weekStartIndex);
    if (!partsByWeek.has(ws)) partsByWeek.set(ws, []);
    partsByWeek.get(ws).push(l);
  });
  const boosts = spreadBoosts(rows, weekStartIndex);
  const allowanceFor = typeof options.allowanceFor === 'function' ? options.allowanceFor : null;
  const allowanceInfo = typeof options.allowanceInfo === 'function' ? options.allowanceInfo : null;

  const weeks = [];
  for (let ws = first; ws <= last; ws += 7) {
    const start = isoFromDay(ws);
    const k = known.get(start) || null;
    const future = ws > currentStart;
    const beforeBudgetStart = !!(k && k.beforeBudgetStart);
    const base = k ? k.allowance : (allowanceFor ? allowanceFor(ws) : weekly);
    const info = allowanceInfo && base !== null && !beforeBudgetStart ? allowanceInfo(ws) : null;
    const wb = boostForWeek(boosts, ws);
    const mine = (partsByWeek.get(ws) || []).slice().sort((a, b) => b.amount - a.amount || a.rowNumber - b.rowNumber);
    const spreadExpenses = sum(mine, (l) => l.amount);
    const carryIn = k && typeof k.carryIn === 'number' ? k.carryIn : null;
    let allowance = null;
    if (base !== null && !beforeBudgetStart) {
      allowance = k && typeof k.available === 'number'
        ? k.available
        : Math.max(0, base + wb.total + (carryIn || 0)) - spreadExpenses;
    }
    weeks.push({
      start,
      end: isoFromDay(ws + 6),
      offset: (ws - currentStart) / 7,
      current: ws === currentStart,
      future,
      chosen: ws === chosen,
      beforeBudgetStart,
      base: beforeBudgetStart ? null : base,
      baseParts: info ? { dayToDay: info.dayToDay, envelopes: info.envelopes, cycle: info.cycle } : null,
      carryIn: future ? null : carryIn,
      spreadIncome: wb.total,
      incomes: wb.from,
      spreadExpenses,
      expenses: mine.map(spreadPartInfo),
      moved: (k && k.moved) || 0,
      moves: (k && k.moves) || [],
      allowance,
      spent: k && !future ? k.spent : null,
      left: k && !future && typeof k.left === 'number' ? k.left : null,
    });
  }

  return {
    today: isoFromDay(today),
    offset,
    weekStartDay: s.week_start_day || 'Wednesday',
    rolloverEnabled: s.rollover_enabled !== false,
    weeks,
    warnings: wk.warnings,
  };
}

module.exports = { computeAllowance, DEFAULT_BACK, DEFAULT_AHEAD, MAX_AHEAD, MAX_BACK };
