// Weekly budget engine (Debt Exit plan, WS4).
//
// Answers "how much variable spending is left this week?" from:
//   - the Settings tab (WS0): weekly_allowance_rp, week_start_day,
//     rollover_enabled, rollover_cap_rp, budget_start_date
//   - classified transactions (WS1): only Kind = Variable counts
//
// Rules:
//   - A week runs from week_start_day (Wednesday by default) to the day
//     before the next one (Wednesday -> Tuesday). "Today" is the calendar
//     date in Jakarta (UTC+7, no DST), never the server's local date.
//   - A transaction counts in the week of its Date -- the day of the swipe
//     for cards, not the statement month. Pending and uncleared rows count.
//   - An Income row with a hand-picked spending category (a refund, a
//     reimbursement) is Variable too, with rule "offset" (api/_lib/kinds.js):
//     its line amount is NEGATIVE, so it takes money off the week's spent
//     -- and off its category in Where it went. A week's spent, or a
//     category's total, can therefore end below zero.
//   - Rollover (when rollover_enabled): what a week had left carries into
//     the next. A positive carry is capped at rollover_cap_rp (blank = no
//     cap). A negative carry (overspend) reduces the next week, but a week
//     never starts below 0 -- overspend beyond a whole week's allowance is
//     not carried further. With rollover off, every week starts fresh.
//   - The rollover chain starts at budget_start_date's week (carry 0
//     there). If that setting is blank, it starts at the oldest week of the
//     returned history, so carries can shift as that window slides; a
//     warning says so.
//   - The current allowance is applied to every week (the Settings tab
//     keeps no history of past allowances) -- unless options.allowanceFor
//     gives a week its own (envelopes: api/_lib/envelopes.js).
//   - Envelopes: options.envelopeOf(line) names the envelope a Variable
//     line is paid from, or null. Those lines leave the weekly budget (and
//     its history) and are counted against their envelope instead; this
//     week's are listed in `envelopeTransactions`.
//   - Moves: options.moves lists money moved by hand between envelopes and
//     the weekly budget ({ day, amount: + in, - out }, envelopes.js). It
//     changes `available` in the week of its day by exactly that much (after
//     the floor below), so `left`, rollover, `kept` and the streak follow:
//     moving money in keeps a week, it isn't overspending. Like a boost,
//     unspent money moved in isn't cut by the cap.
//   - Spread income ("boosts"): a plain Income row (Kind Income -- not a
//     transfer, not an offset) with `Spread Weeks` = N adds its amount to
//     the allowance of N budget weeks, starting with the week of its Date:
//     floor(amount / N) a week, the last week taking the remainder so the
//     total is exact. A week's available = allowance + boost + carry-in
//     (never below 0). Unspent boost is NOT cut by rollover_cap_rp: the cap
//     applies to the allowance part only (carry-out <= cap + that week's
//     boost).
//   - Spread expenses (the mirror of spread income): a Variable Expense row
//     (not an offset) with `Spread Weeks` = N counts in N budget weeks,
//     starting with the week of its Date, split the same way (floor(amount /
//     N) a week, the last week taking the remainder). Part 1 stays on the
//     purchase day; each later part sits on its week's first day and is
//     flagged `spreadCarried`. Only weekly-budget lines spread: a line paid
//     from an envelope counts there whole, on its date. Each part carries
//     `spread: { weeks, weekNumber, total, remaining, lastWeekEnds }`.
//     Part 1 is ordinary spending in the purchase week (in `spent` and
//     `transactions`, with its `spread` info). Each later part is NOT
//     spending: it comes off that week's allowance instead (`spreadOut`),
//     the mirror of spread income adding to it -- a week pays only for what
//     earlier weeks bought (isSpreadDeduction). available = max(0, allowance
//     + boost + carry-in) - spreadOut, so `left`, rollover, `kept` and the
//     streak come out exactly as when every part counted as spending. The
//     current week lists its deductions in `spreadExpenses` and reports
//     parts still to come as `spreadAhead`.
//
// Dates are handled as whole day numbers (days since 1970-01-01) built from
// date parts -- never toISOString() on a local Date, which shifts WIB dates
// back a day (see MNAB-project-state.md, "Known bug patterns").
//
// Pure functions only, no Sheets API: the endpoint is
// GET /api/cashflow-summary?action=week (api/cashflow-summary.js).

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HISTORY_WEEKS = 12;
const MAX_HISTORY_WEEKS = 104;

const pad2 = (n) => String(n).padStart(2, '0');

// 'YYYY-MM-DD' -> day number, or null when not a real date.
function dayFromIso(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const check = new Date(t);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return t / DAY_MS;
}

function isoFromDay(day) {
  const d = new Date(day * DAY_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

// A transaction's Date from fetchTransactionRows() is serialToDate(serial):
// a Date at UTC midnight of the sheet's calendar date (plus any time-of-day
// fraction). Its UTC parts ARE the calendar date.
function dayFromSheetDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return Math.floor(date.getTime() / DAY_MS);
}

// Today's calendar date in Jakarta, as a day number.
function jakartaToday(nowMs) {
  return Math.floor(((nowMs === undefined ? Date.now() : nowMs) + JAKARTA_OFFSET_MS) / DAY_MS);
}

// 0 = Sunday ... 6 = Saturday. Day 0 (1970-01-01) was a Thursday.
function weekdayOfDay(day) {
  return (((day + 4) % 7) + 7) % 7;
}

// First day of the budget week containing `day`.
function weekStartFor(day, weekStartIndex) {
  const back = (weekdayOfDay(day) - weekStartIndex + 7) % 7;
  return day - back;
}

// Rows -> the Variable spending lines, each with its day number.
// Returns { lines, undatedCount }.
function variableLines(rows) {
  const lines = [];
  let undatedCount = 0;
  (rows || []).forEach((r) => {
    if (r.kind !== 'Variable') return;
    const day = r.hasDate === false ? null : dayFromSheetDate(r.date);
    if (day === null) { undatedCount += 1; return; }
    const line = {
      day,
      rowNumber: r.rowNumber,
      date: isoFromDay(day),
      payee: r.payee,
      sof: r.sof,
      // Offsets (Income rows that are Variable) count as negative spending.
      amount: (r.type === 'Income' ? -1 : 1) * Math.round(Number(r.amount) || 0),
      offset: r.type === 'Income',
      isPending: !!r.isPending,
      isCleared: !!r.isCleared,
      kindRule: r.kindRule || null,
      category: r.category || null,
      categoryGroup: r.categoryGroup || null,
      // Spread expense (see spreadExpenseLines): Expense rows only.
      spreadWeeks: r.type === 'Income' ? null : parseSpreadWeeks(r.spreadWeeks),
      // One line of a split transaction (api/_lib/splits.js): which one.
      ...(r.splitLine ? { splitLine: r.splitLine, splitCount: r.splitCount, splitMemo: r.splitMemo || '' } : {}),
    };
    lines.push(line);
  });
  return { lines, undatedCount };
}

// Spread Weeks: whole number 1..52, else null (blank / 0 / junk = not spread).
const MAX_SPREAD_WEEKS = 52;
function parseSpreadWeeks(v) {
  if (v === undefined || v === null || v === '' || v === false) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1 || Math.floor(n) !== n || n > MAX_SPREAD_WEEKS) return null;
  return n;
}

// Rows -> spread-income boosts. Each: { rowNumber, payee, sof, date, amount,
// weeks, firstWeek (day number of its first week's start), parts[] }.
// Only plain Income (kind Income) counts: a transfer or an offset can't be
// spread. Undated rows are skipped.
function spreadBoosts(rows, weekStartIndex) {
  const out = [];
  (rows || []).forEach((r) => {
    if (r.type !== 'Income' || r.kind !== 'Income' || r.isTransfer) return;
    const weeks = parseSpreadWeeks(r.spreadWeeks);
    if (!weeks) return;
    const day = r.hasDate === false ? null : dayFromSheetDate(r.date);
    if (day === null) return;
    const amount = Math.round(Number(r.amount) || 0);
    if (amount <= 0) return;
    const per = Math.floor(amount / weeks);
    const parts = [];
    for (let i = 0; i < weeks; i += 1) parts.push(i === weeks - 1 ? amount - per * (weeks - 1) : per);
    out.push({
      rowNumber: r.rowNumber,
      ...(r.splitLine ? { splitLine: r.splitLine, category: r.category || null } : {}),
      payee: r.payee,
      sof: r.sof,
      date: isoFromDay(day),
      amount,
      weeks,
      firstWeek: weekStartFor(day, weekStartIndex),
      parts,
    });
  });
  return out;
}

// Boost total for the week starting `ws`, plus which boosts fed it.
function boostForWeek(boosts, ws) {
  let total = 0;
  const from = [];
  boosts.forEach((b) => {
    const i = (ws - b.firstWeek) / 7;
    if (i < 0 || i >= b.weeks || Math.floor(i) !== i) return;
    total += b.parts[i];
    from.push({
      rowNumber: b.rowNumber,
      ...(b.splitLine ? { splitLine: b.splitLine, category: b.category } : {}),
      payee: b.payee,
      sof: b.sof,
      date: b.date,
      amount: b.amount,
      weeks: b.weeks,
      weekNumber: i + 1,
      thisWeek: b.parts[i],
      remaining: b.parts.slice(i + 1).reduce((a, n) => a + n, 0),
      lastWeekEnds: isoFromDay(b.firstWeek + b.weeks * 7 - 1),
    });
  });
  return { total, from };
}

// Spread expenses: weekly-budget lines -> the same lines with every spread
// expense (spreadWeeks >= 2, positive, not an offset) replaced by its N
// weekly parts. Call it on budget lines only, after envelope lines have
// been taken out, so a part dated after an envelope's start never moves
// into that envelope.
function spreadExpenseLines(lines, weekStartIndex) {
  const out = [];
  (lines || []).forEach((l) => {
    const n = l.spreadWeeks;
    if (!Number.isInteger(n) || n < 2 || l.offset || !(l.amount > 0)) { out.push(l); return; }
    const per = Math.floor(l.amount / n);
    const first = weekStartFor(l.day, weekStartIndex);
    const lastWeekEnds = isoFromDay(first + n * 7 - 1);
    for (let i = 0; i < n; i += 1) {
      const last = i === n - 1;
      out.push({
        ...l,
        day: i === 0 ? l.day : first + i * 7,
        amount: last ? l.amount - per * (n - 1) : per,
        spreadCarried: i > 0,
        spread: { weeks: n, weekNumber: i + 1, total: l.amount, remaining: last ? 0 : l.amount - per * (i + 1), lastWeekEnds },
      });
    }
  });
  return out;
}

// A spread-expense part that comes off its week's allowance: parts 2..N.
// Part 1 is spending in the week it was bought (Dec 2026: a week's
// deductions are only what earlier weeks bought).
function isSpreadDeduction(l) {
  return !!(l.spread && l.spreadCarried);
}

// Today's soft budget: the per-day figure as it stood at the end of
// yesterday -- (available - spent before today) / days left, today
// included -- so it holds still all day instead of dropping with each
// purchase like perDay does. On the week's first day that's available / 7.
// Nothing is blocked: overToday only drives a warning (Home's amber banner
// and the day-over push in ./alerts.js). nextPerDay is what each day after
// today gets from what's left of the week (null on the last day).
// All null when there's no allowance or the setting is off.
function todaySoftBudget(week, lines, today, daysLeft, enabled) {
  const none = { todayBudget: null, spentToday: null, todayLeft: null, overToday: false, nextPerDay: null };
  if (!enabled || week.left === null || week.available === null) return none;
  let spentBefore = 0;
  let spentToday = 0;
  lines.forEach((l) => {
    // A carried spread part was bought in an earlier week: never "today's".
    if (l.day < today || l.spreadCarried) spentBefore += l.amount;
    else if (l.day === today) spentToday += l.amount;
  });
  const todayBudget = Math.max(0, Math.floor((week.available - spentBefore) / daysLeft));
  return {
    todayBudget,
    spentToday,
    todayLeft: todayBudget - spentToday,
    overToday: spentToday > todayBudget,
    nextPerDay: daysLeft > 1 ? Math.max(0, Math.floor(week.left / (daysLeft - 1))) : null,
  };
}

function stripDay(line) {
  const { day, ...rest } = line;
  return rest;
}

// A spread-expense part as the allowance lists it (same shape as a boost's
// `from` entry): the purchase, which week of the spread, this week's part.
function spreadPartInfo(l) {
  return {
    rowNumber: l.rowNumber,
    ...(l.splitLine ? { splitLine: l.splitLine } : {}),
    category: l.category || null,
    payee: l.payee,
    sof: l.sof,
    date: l.date,
    amount: l.spread.total,
    weeks: l.spread.weeks,
    weekNumber: l.spread.weekNumber,
    thisWeek: l.amount,
    remaining: l.spread.remaining,
    lastWeekEnds: l.spread.lastWeekEnds,
  };
}

// settings: the `values` object from parseSettings().
// options: { nowMs, asOf ('YYYY-MM-DD'), historyWeeks, includeTransactions,
//            envelopeOf(line) -> name | null, allowanceFor(weekStartDay) -> Rp,
//            moves: [{ day, amount, ... }] }
function computeWeek(rows, settings, options = {}) {
  const warnings = [];
  const s = settings || {};
  const weekStartIndex = Number.isInteger(s.week_start_index) && s.week_start_index >= 0 ? s.week_start_index : 3;
  const allowance = typeof s.weekly_allowance_rp === 'number' ? s.weekly_allowance_rp : null;
  const rolloverEnabled = s.rollover_enabled !== false;
  const rolloverCap = typeof s.rollover_cap_rp === 'number' ? s.rollover_cap_rp : null;

  let today = jakartaToday(options.nowMs);
  if (options.asOf) {
    const d = dayFromIso(options.asOf);
    if (d === null) throw new Error(`Invalid "date" ${options.asOf} -- expected YYYY-MM-DD`);
    today = d;
  }

  let historyWeeks = Number(options.historyWeeks);
  if (!Number.isInteger(historyWeeks) || historyWeeks < 0) historyWeeks = DEFAULT_HISTORY_WEEKS;
  historyWeeks = Math.min(historyWeeks, MAX_HISTORY_WEEKS);

  const currentStart = weekStartFor(today, weekStartIndex);
  const windowStart = currentStart - historyWeeks * 7;

  let chainStart = windowStart;
  let budgetStart = null;
  if (s.budget_start_date) {
    const d = dayFromIso(s.budget_start_date);
    if (d !== null) {
      budgetStart = weekStartFor(d, weekStartIndex);
      chainStart = budgetStart;
    }
  } else if (rolloverEnabled && allowance !== null) {
    warnings.push('budget_start_date is not set -- rollover is counted from the oldest week shown, so carried amounts can change as weeks pass.');
  }
  if (allowance === null) warnings.push('weekly_allowance_rp is not set -- showing spending only.');

  const { lines: allLines, undatedCount } = variableLines(rows);
  const envelopeOf = typeof options.envelopeOf === 'function' ? options.envelopeOf : null;
  const budgetLines = [];
  const envelopeLines = [];
  allLines.forEach((l) => {
    const env = envelopeOf ? envelopeOf(l) : null;
    if (env) envelopeLines.push({ ...l, envelope: env });
    else budgetLines.push(l);
  });
  // Later spread-expense parts come off their week's allowance; the rest
  // (part 1 included) is spending.
  const split = spreadExpenseLines(budgetLines, weekStartIndex);
  const lines = split.filter((l) => !isSpreadDeduction(l));
  const spreadParts = split.filter(isSpreadDeduction);
  const allowanceFor = typeof options.allowanceFor === 'function' ? options.allowanceFor : null;
  const boosts = spreadBoosts(rows, weekStartIndex);
  if (undatedCount) warnings.push(`${undatedCount} Variable transaction(s) have no date and aren't counted in any week.`);

  // Spend per week start, over every week the chain or window touches.
  const firstWeek = Math.min(chainStart, windowStart);
  const spentByWeek = new Map();
  const linesByWeek = new Map();
  const spreadByWeek = new Map();
  const partsByWeek = new Map();
  let spreadAhead = 0;
  const movesByWeek = new Map();
  (options.moves || []).forEach((m) => {
    const ws = weekStartFor(m.day, weekStartIndex);
    if (!movesByWeek.has(ws)) movesByWeek.set(ws, []);
    movesByWeek.get(ws).push(m);
  });
  lines.forEach((l) => {
    const ws = weekStartFor(l.day, weekStartIndex);
    if (ws < firstWeek || ws > currentStart) return;
    spentByWeek.set(ws, (spentByWeek.get(ws) || 0) + l.amount);
    if (!linesByWeek.has(ws)) linesByWeek.set(ws, []);
    linesByWeek.get(ws).push(l);
  });
  spreadParts.forEach((l) => {
    const ws = weekStartFor(l.day, weekStartIndex);
    if (ws > currentStart) { spreadAhead += l.amount; return; }
    if (ws < firstWeek) return;
    spreadByWeek.set(ws, (spreadByWeek.get(ws) || 0) + l.amount);
    if (!partsByWeek.has(ws)) partsByWeek.set(ws, []);
    partsByWeek.get(ws).push(l);
  });

  const weeks = [];
  let carry = 0;
  for (let ws = firstWeek; ws <= currentStart; ws += 7) {
    const spent = spentByWeek.get(ws) || 0;
    const spreadOut = spreadByWeek.get(ws) || 0;
    const beforeStart = ws < chainStart;
    const wb = boostForWeek(boosts, ws);
    const week = {
      start: isoFromDay(ws),
      end: isoFromDay(ws + 6),
      spent,
      transactionCount: (linesByWeek.get(ws) || []).length,
      beforeBudgetStart: beforeStart,
      boost: wb.total,
      spreadOut,
      moved: 0,
    };
    if (ws === currentStart) week.boosts = wb.from;
    if (allowance !== null && !beforeStart) {
      const carryIn = rolloverEnabled ? carry : 0;
      const weekAllowance = allowanceFor ? allowanceFor(ws) : allowance;
      // Spread parts come off after the floor, so left = what it was when
      // they counted as spending.
      const moves = movesByWeek.get(ws) || [];
      const moved = moves.reduce((a, m) => a + m.amount, 0);
      week.moved = moved;
      if (moves.length) week.moves = moves.map(stripDay);
      const available = Math.max(0, weekAllowance + wb.total + carryIn) + moved - spreadOut;
      const left = available - spent;
      let carryOut = 0;
      if (rolloverEnabled) {
        carryOut = left;
        // The cap limits carried allowance only; unspent boost, and money
        // moved in, carry in full.
        if (carryOut > 0 && rolloverCap !== null) carryOut = Math.min(carryOut, rolloverCap + wb.total + Math.max(0, moved));
      }
      Object.assign(week, { allowance: weekAllowance, carryIn, available, left, carryOut, kept: spent <= available });
      carry = carryOut;
    } else {
      Object.assign(week, { allowance, carryIn: null, available: null, left: null, carryOut: null, kept: null });
    }
    weeks.push(week);
  }

  const current = weeks[weeks.length - 1];
  const daysLeft = currentStart + 6 - today + 1; // today included
  current.today = isoFromDay(today);
  current.daysLeft = daysLeft;
  // Spread expenses: what this week carries in from earlier purchases, and
  // what's still to come in the weeks after it.
  const currentParts = (partsByWeek.get(currentStart) || []).slice().sort((a, b) => a.day - b.day || a.rowNumber - b.rowNumber);
  current.spreadIn = currentParts.filter((l) => l.spreadCarried).reduce((a, l) => a + l.amount, 0);
  current.spreadAhead = spreadAhead;
  current.spreadExpenses = currentParts.map(spreadPartInfo);
  current.perDay = current.left === null ? null : Math.max(0, Math.floor(current.left / daysLeft));
  Object.assign(current, todaySoftBudget(current, linesByWeek.get(currentStart) || [], today, daysLeft, s.daily_soft_budget_enabled !== false));
  // Not settled until the week ends.
  delete current.carryOut;
  delete current.kept;
  const currentLines = (linesByWeek.get(currentStart) || []).slice().sort((a, b) => b.day - a.day || b.rowNumber - a.rowNumber);
  if (options.includeTransactions !== false) current.transactions = currentLines.map(stripDay);
  const currentEnvelopeLines = envelopeLines.filter((l) => weekStartFor(l.day, weekStartIndex) === currentStart);
  current.envelopeSpent = currentEnvelopeLines.reduce((a, l) => a + l.amount, 0);
  if (options.includeTransactions !== false) {
    current.envelopeTransactions = currentEnvelopeLines
      .sort((a, b) => b.day - a.day || b.rowNumber - a.rowNumber)
      .map(stripDay);
  }

  const history = weeks.filter((w) => {
    const d = dayFromIso(w.start);
    return d >= windowStart && d < currentStart;
  });

  // Consecutive completed weeks (newest first) that stayed within budget.
  let streak = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].kept !== true) break;
    streak += 1;
  }

  return {
    today: isoFromDay(today),
    settings: {
      weekStartDay: s.week_start_day || 'Wednesday',
      weeklyAllowance: allowance,
      rolloverEnabled,
      rolloverCap,
      budgetStartDate: budgetStart === null ? null : isoFromDay(budgetStart),
    },
    week: current,
    history,
    streak,
    warnings,
  };
}

module.exports = {
  computeWeek,
  todaySoftBudget,
  variableLines,
  spreadBoosts,
  boostForWeek,
  spreadExpenseLines,
  isSpreadDeduction,
  spreadPartInfo,
  parseSpreadWeeks,
  MAX_SPREAD_WEEKS,
  weekStartFor,
  weekdayOfDay,
  jakartaToday,
  dayFromIso,
  isoFromDay,
  dayFromSheetDate,
  DEFAULT_HISTORY_WEEKS,
  MAX_HISTORY_WEEKS,
};
