// Actual hole and debt projection (Debt Exit plan, WS6).
//
// Two questions:
//   1. How big is the hole right now?  -> actualHole()
//   2. When is it paid off?            -> projectDebt()
//
// ---- 1. Actual hole ------------------------------------------------------
//
// Read from the `Steals` log (apps-script/Steals.gs): Steal rows minus
// Payback rows, counting two kinds of debt -- the same figure as "Owed to
// future" on the Steals Summary tab:
//   savings  RESERVE_TYPES: taken from savings, put back from what's left
//   loans    LOAN_TYPES: repaid by a fixed installment that's in Bills
//            (api/_lib/loans.js works those paybacks out). They ignore
//            hole_start_date.
// A credit card cash advance or paylater is left out (paying that bill next
// month isn't a payback, so it would never come off the total).
// RESERVE_TYPES and LOAN_TYPES must stay in step with STEALS_CONFIG in
// Steals.gs. LEGACY_RESERVE_TYPES maps
// type names Steals.gs no longer offers onto the current one, so rows logged
// before a rename still count (Penarikan Reksadana and Tabungan / Dana
// Darurat were merged into Penarikan RD/Tbgn on 29 Nov 2026).
//
// Rows dated before hole_start_date (Settings) are ignored when it's set,
// and rows dated after today are ignored (not happened yet).
//
// ---- 2. Projection -------------------------------------------------------
//
// A straight port of the Claude Sheet's "Payoff plan" tab, one row per
// statement month, starting the month after this one (the hole today is
// this month's figure, like the sheet's "Hole today" for Nov 2026):
//
//   holeStart  = last month's holeLeft (first month: the actual hole)
//   fee        = holeStart * feeRate                       (sheet col I)
//   bills      = bills committed that month                (sheet col C)
//   extra      = THR (its month only) + raise uplift       (sheet col D)
//   capacity   = salary + extra - bills - dayToDay
//   holeLeft   = max(0, holeStart + fee - capacity)        (sheet col F)
//   spare      = max(0, capacity - (holeStart + fee))      (sheet col G)
//   paidDown   = holeStart + fee - holeLeft                (sheet col E)
//
//   Loans (not in the sheet): the scheduled principal of a loan's
//   installments comes off the hole by itself, because `bills` already
//   holds the payment. capacity only pays the rest of the hole, and only
//   savings carry the fee: a loan's interest is in its installment.
//     holeLeft = max(0, rest + fee - capacity) + loans still scheduled
//   A loan with no linked (or a switched-off) bill is part of the rest.
//
//   Debt-free month = the month after the LAST month that still has a hole
//   (sheet B1, "debt-free for good"); null if it's still open at the end.
//
// Units don't matter: the sheet runs it with salary = 1 and everything as a
// fraction of salary; MNAB runs it in rupiah. Same function either way.
//
// Inputs that differ from the sheet only in where they come from:
//   - dayToDay  = month by month from inputs.dayToDayFor when the caller
//                 has it (api/_lib/envelopes.js: daytoday_monthly_rp plus
//                 the freed-bills boost, which grows as bills end); else
//                 day_to_day_monthly_rp when the caller worked it out
//                 (weekly allowance * 52 / 12 + envelope funding); else
//                 weekly_allowance_rp * 52 / 12 (the sheet's weekly
//                 allowance is the monthly figure * 12 / 52)
//   - split     = this month's salary - bills - dayToDay: what's left for
//                 the hole (negative = borrowing more). Home shows it
//                 under the debt card.
//   - bills     = the installmentsbills registry (WS2). A bill counts from
//                 its Starts month (blank = always) until its "first
//                 statement free" month, which is the sheet's rule:
//                 paid by card -> Ends day <= 12 ? Ends month + 1 : + 2;
//                 paid from cash -> Ends month + 1. Ends blank or 2099+ =
//                 never ends. Paid by card = Kind "Card bill", or an
//                 installment whose SOF is a credit card account.
//   - THR       = one payment in thr_date's month: thr_rp if set, else
//                 min(12, full months from job_start_date to thr_date) / 12
//                 * salary; times thr_share_pct. Like the sheet, only that
//                 one THR is modelled.
//   - raises    = from first_raise_date, (1 + raise_pct)^(whole years
//                 since + 1) - 1, as extra income on top of salary.
//
// "At your pace" runs the same projection with dayToDay moved by the
// average weekly over/under-spend of recent completed weeks (WS4), and
// "last week moved it" compares the estimated debt-free DATE with and
// without last week's over/under-spend added to today's hole. The
// estimated date interpolates inside the debt-free month (how much of that
// month's room the last bit of hole uses up), so a small change shows as
// days rather than as nothing.
//
// Months are 'YYYY-MM' strings. Pure functions only, no Sheets API: the
// endpoint is GET /api/cashflow-summary?action=debt.

const { addMonths, isOpenEndDate, monthOf } = require('./bills');
const { LOAN_TYPES, isLoanType, upcomingPrincipal } = require('./loans');

const RESERVE_TYPES = ['Penarikan RD/Tbgn'];
const LEGACY_RESERVE_TYPES = {
  'Penarikan Reksadana': 'Penarikan RD/Tbgn',
  'Tabungan / Dana Darurat': 'Penarikan RD/Tbgn',
};
const DEFAULT_HORIZON_MONTHS = 60;
const DEFAULT_PACE_WEEKS = 4;
const WEEKS_PER_MONTH = 52 / 12;
// Sheet B1 treats anything at or under 0.00001 (of salary) as paid off.
const PAID_OFF_EPSILON = 0.00001;

const DAY_MS = 24 * 60 * 60 * 1000;
const pad2 = (n) => String(n).padStart(2, '0');

function norm(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}
const RESERVE_BY_NORM = new Map(RESERVE_TYPES.map((t) => [norm(t), t]));
Object.keys(LEGACY_RESERVE_TYPES).forEach((old) => RESERVE_BY_NORM.set(norm(old), LEGACY_RESERVE_TYPES[old]));

// The current reserve type a Steals Type counts under, or null.
function reserveTypeOf(type) {
  return RESERVE_BY_NORM.get(norm(type)) || null;
}

function isReserveType(type) {
  return reserveTypeOf(type) !== null;
}

// Counted in the hole at all?
function isHoleType(type) {
  return isReserveType(type) || isLoanType(type);
}

// rows: from fetchStealsRows(), through applyLoans() (api/_lib/loans.js) -- { rowNumber, date ('YYYY-MM-DD' | null),
// direction, type, source, amount }.
// options: { today ('YYYY-MM-DD'), startDate ('YYYY-MM-DD' | null) }
function actualHole(rows, options = {}) {
  const today = options.today || null;
  const startDate = options.startDate || null;
  const byType = {};
  const net = { savings: 0, loans: 0 };
  let steals = 0;
  let paybacks = 0;
  let counted = 0;
  const skipped = { notReserve: 0, beforeStart: 0, future: 0, undated: 0, unknownDirection: 0 };

  (rows || []).forEach((r) => {
    const amount = Number(r.amount) || 0;
    if (amount <= 0 || r.replaced) return;
    if (!r.date) { skipped.undated += 1; return; }
    const loan = isLoanType(r.type);
    if (startDate && r.date < startDate && !loan) { skipped.beforeStart += 1; return; }
    if (today && r.date > today) { skipped.future += 1; return; }
    if (!isHoleType(r.type)) { skipped.notReserve += 1; return; }
    const dir = norm(r.direction);
    if (dir !== 'steal' && dir !== 'payback') { skipped.unknownDirection += 1; return; }
    const key = loan ? LOAN_TYPES[0] : reserveTypeOf(r.type);
    net[loan ? 'loans' : 'savings'] += dir === 'steal' ? amount : -amount;
    if (!byType[key]) byType[key] = { type: key, steals: 0, paybacks: 0, owed: 0 };
    if (dir === 'steal') { steals += amount; byType[key].steals += amount; }
    else { paybacks += amount; byType[key].paybacks += amount; }
    byType[key].owed = byType[key].steals - byType[key].paybacks;
    counted += 1;
  });

  // Each part stops at 0: putting back more savings than was taken doesn't
  // pay off a loan.
  const savings = Math.max(0, net.savings);
  const loans = Math.max(0, net.loans);
  return {
    amount: savings + loans,
    savings,
    loans,
    steals,
    paybacks,
    rowsCounted: counted,
    skipped,
    byType: [...RESERVE_TYPES, ...LOAN_TYPES].filter((t) => byType[t]).map((t) => byType[t]),
    startDate,
  };
}

// ---- dates ---------------------------------------------------------------

function parseIso(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  return m ? { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : null;
}

function monthOfIso(s) {
  const p = parseIso(s);
  return p ? `${p.y}-${pad2(p.m)}` : null;
}

function daysInMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function dayNumber(iso) {
  const p = parseIso(iso);
  return p ? Date.UTC(p.y, p.m - 1, p.d) / DAY_MS : null;
}

function monthDiff(from, to) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

// Full months of service, as the sheet's Assumptions!B7.
function fullMonthsBetween(fromIso, toIso) {
  const a = parseIso(fromIso);
  const b = parseIso(toIso);
  if (!a || !b) return null;
  return (b.y - a.y) * 12 + (b.m - a.m) - (b.d < a.d ? 1 : 0);
}

// ---- bills ---------------------------------------------------------------

// The sheet's "First statement free" column, as a 'YYYY-MM', or null when
// the bill never ends.
function firstFreeMonth(row, paidByCard) {
  if (isOpenEndDate(row.endDate)) return null;
  const endMonth = monthOf(row.endDate);
  if (!paidByCard) return addMonths(endMonth, 1);
  return addMonths(endMonth, row.endDate.getUTCDate() <= 12 ? 1 : 2);
}

// Registry rows (fetchInstallmentRows) -> month -> total committed, with the
// sheet's timing. isCardRow(row) says whether a row is paid by card.
function planBillsFn(rows, isCardRow) {
  const prepared = (rows || [])
    .filter((r) => r.isActive && Number(r.amount) > 0)
    .map((r) => ({
      amount: Number(r.amount),
      startMonth: r.startDate ? monthOf(r.startDate) : null,
      freeMonth: firstFreeMonth(r, !!(isCardRow && isCardRow(r))),
    }));
  return (month) => prepared.reduce((sum, r) => {
    if (r.startMonth && month < r.startMonth) return sum;
    if (r.freeMonth && month >= r.freeMonth) return sum;
    return sum + r.amount;
  }, 0);
}

// ---- extra income --------------------------------------------------------

// settings: parseSettings().values. Returns { fn, thr, raise, warnings }.
function extraIncomeFn(settings, salary) {
  const s = settings || {};
  const warnings = [];
  let thr = null;
  if (s.thr_date) {
    const month = monthOfIso(s.thr_date);
    const share = typeof s.thr_share_pct === 'number' ? s.thr_share_pct : 1;
    let gross = null;
    let basis = null;
    if (typeof s.thr_rp === 'number') {
      gross = s.thr_rp;
      basis = 'thr_rp';
    } else if (s.job_start_date) {
      const months = fullMonthsBetween(s.job_start_date, s.thr_date);
      if (months !== null && months >= 1) {
        gross = (Math.min(12, months) / 12) * salary;
        basis = `${Math.min(12, months)}/12 of salary`;
      } else {
        warnings.push('thr_date is before a full month of service -- no THR counted.');
      }
    } else {
      warnings.push('thr_date is set but neither thr_rp nor job_start_date is -- no THR counted.');
    }
    if (gross !== null) thr = { month, amount: gross * share, gross, share, basis };
  }

  let raise = null;
  if (s.first_raise_date && typeof s.raise_pct === 'number' && s.raise_pct > 0) {
    raise = { pct: s.raise_pct, fromMonth: monthOfIso(s.first_raise_date) };
  }

  const fn = (month) => {
    let extra = 0;
    if (thr && month === thr.month) extra += thr.amount;
    if (raise && month >= raise.fromMonth) {
      const years = Math.floor(monthDiff(raise.fromMonth, month) / 12) + 1;
      extra += (Math.pow(1 + raise.pct, years) - 1) * salary;
    }
    return extra;
  };
  return { fn, thr, raise, warnings };
}

// ---- simulation ----------------------------------------------------------

// The Payoff plan, month by month.
// p: { startMonth, months, hole, salary, feeRate, dayToDay,
//      billsFor(month), extraFor(month), dayToDayFor(month) }
// dayToDayFor, when given, replaces dayToDay month by month; dayToDayDelta
// (optional) is added on top either way ("at your pace").
// p.hole is the whole hole at startMonth, scheduled loan principal included.
// loanPays: Map month -> { amount, day } of that principal (day = the last
// payment's day). loose: loans outside the schedule, which carry no fee.
function simulate(p) {
  const months = Number.isInteger(p.months) && p.months > 0 ? p.months : DEFAULT_HORIZON_MONTHS;
  const eps = PAID_OFF_EPSILON * (p.salary || 1);
  const rows = [];
  const loanPays = p.loanPays || new Map();
  let loanLeft = [...loanPays.values()].reduce((a, x) => a + x.amount, 0);
  let rest = Math.max(0, (Number(p.hole) || 0) - loanLeft);
  const loose = p.loose || 0;
  for (let i = 0; i < months; i += 1) {
    const month = addMonths(p.startMonth, i);
    const bills = p.billsFor ? p.billsFor(month) : 0;
    const extra = p.extraFor ? p.extraFor(month) : 0;
    const holeStart = rest + loanLeft;
    const fee = Math.max(0, rest - loose) * p.feeRate;
    const dayToDay = (p.dayToDayFor ? p.dayToDayFor(month) : p.dayToDay) + (p.dayToDayDelta || 0);
    const capacity = p.salary + extra - bills - dayToDay;
    const restStart = rest;
    const pay = loanPays.get(month) || { amount: 0, day: null };
    rest = Math.max(0, restStart + fee - capacity);
    loanLeft = Math.max(0, loanLeft - pay.amount);
    const holeLeft = rest + loanLeft;
    const spare = Math.max(0, capacity - (restStart + fee));
    rows.push({ month, bills, extra, dayToDay, holeStart, fee, capacity, paidDown: holeStart + fee - holeLeft, holeLeft, spare, restStart, restLeft: rest, loanPaid: pay.amount, loanDay: pay.day, loanLeft });
  }

  // Sheet B1: "Not by <end>" if the last month still has a hole; else the
  // month after the last month with one; else (never had one) the first.
  const last = rows[rows.length - 1];
  const clearing = (leftOf) => {
    if (leftOf(last) > eps) return null;
    let lastWithHole = -1;
    rows.forEach((r, i) => { if (leftOf(r) > eps) lastWithHole = i; });
    return lastWithHole + 1;
  };
  const clearingIndex = clearing((r) => r.holeLeft);
  const debtFreeMonth = clearingIndex === null ? null
    : (clearingIndex === 0 ? rows[0].month : addMonths(rows[clearingIndex - 1].month, 1));

  // Estimated day inside the clearing month: the share of that month's
  // room the remaining hole (plus fee) uses up, or the day of the last
  // installment when that's later.
  const dateIn = (index, withLoans) => {
    if (index === null) return null;
    const r = rows[index];
    if (!r) return `${addMonths(last.month, 1)}-01`;
    const owed = r.restStart + r.fee;
    let frac = 0;
    if (owed > eps && r.capacity > 0) frac = Math.min(1, owed / r.capacity);
    const dim = daysInMonth(r.month);
    let day = Math.max(1, Math.min(dim, Math.ceil(frac * dim)));
    if (withLoans && r.loanPaid > 0 && r.loanDay) day = Math.max(day, r.loanDay);
    return `${r.month}-${pad2(day)}`;
  };
  const estimatedDate = dateIn(clearingIndex, true);
  // When the part paid from what's left is gone. Without loans it's the
  // same date; with them, it's the one your spending can move.
  const restDate = dateIn(clearing((r) => r.restLeft), false);

  let peak = null;
  rows.forEach((r) => { if (!peak || r.holeLeft > peak.amount) peak = { month: r.month, amount: r.holeLeft }; });

  return { rows, debtFreeMonth, estimatedDate, restDate, peak, horizonEnd: last.month };
}

function daysBetween(a, b) {
  if (!a || !b) return null;
  return dayNumber(b) - dayNumber(a);
}

// ---- pace from the weekly budget (WS4) -----------------------------------

// week: computeWeek() output. Completed weeks with an allowance, newest
// last. Deviation = spent - (allowance + boost) (overspend positive), before
// rollover -- rollover moves money between weeks, it doesn't change the
// total spent. A week's boost (spread income, api/_lib/week.js) is money
// that already came in, so spending it isn't overspending. Money moved from
// an envelope (or to one) is the same day-to-day money in another pocket, so
// it counts as that week's budget too.
function weeklyDeviations(week) {
  if (!week || !Array.isArray(week.history)) return [];
  return week.history
    .filter((w) => !w.beforeBudgetStart && typeof w.allowance === 'number')
    .map((w) => {
      const boost = typeof w.boost === 'number' ? w.boost : 0;
      // Spread-expense parts come off the allowance rather than counting as
      // spent (api/_lib/week.js); for the pace they're still spending.
      const spent = w.spent + (typeof w.spreadOut === 'number' ? w.spreadOut : 0);
      const moved = typeof w.moved === 'number' ? w.moved : 0;
      return { start: w.start, end: w.end, spent, allowance: w.allowance, boost, moved, deviation: spent - w.allowance - boost - moved };
    });
}

// ---- the whole answer ----------------------------------------------------

const round = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : n);
const pct = (n, salary) => (typeof n === 'number' && salary ? Math.round((n / salary) * 10000) / 10000 : null);

function publicRows(rows, salary) {
  return rows.map((r) => ({
    month: r.month,
    bills: round(r.bills),
    dayToDay: round(r.dayToDay),
    extraIncome: round(r.extra),
    holeStart: round(r.holeStart),
    fee: round(r.fee),
    paidDown: round(r.paidDown),
    holeLeft: round(r.holeLeft),
    spare: round(r.spare),
    holeLeftPct: pct(r.holeLeft, salary),
  }));
}

// inputs: {
//   settings      parseSettings().values
//   stealsRows    applyLoans() rows, or null when there's no tab
//   loans         applyLoans() loans (optional): their scheduled principal
//   loanWarnings  applyLoans() warnings (optional)
//   billRows      fetchInstallmentRows()
//   isCardRow     (row) => boolean
//   week          computeWeek() result (for pace and last week), optional
//   today         'YYYY-MM-DD' (Jakarta)
//   dayToDayFor   (month) -> day-to-day total, optional (fetchBudgetContext)
// }
// options: { months, paceWeeks, includeMonths }
function projectDebt(inputs, options = {}) {
  const s = inputs.settings || {};
  const warnings = [];
  const today = inputs.today;
  const currentMonth = monthOfIso(today);
  const salary = typeof s.monthly_salary_rp === 'number' ? s.monthly_salary_rp : null;
  const allowance = typeof s.weekly_allowance_rp === 'number' ? s.weekly_allowance_rp : null;
  const feeRate = typeof s.hole_fee_pct === 'number' ? s.hole_fee_pct : 0.01;

  let hole = null;
  if (inputs.stealsRows === null || inputs.stealsRows === undefined) {
    warnings.push('No "Steals" tab found -- set it up from Finances › Setup › Steals from the Future….');
  } else {
    hole = actualHole(inputs.stealsRows, { today, startDate: s.hole_start_date || null });
    if (!s.hole_start_date) warnings.push('hole_start_date is not set -- the hole counts every Steals row.');
    if (hole.skipped.undated) warnings.push(`${hole.skipped.undated} Steals row(s) have no date and aren't counted.`);
    if (hole.skipped.unknownDirection) warnings.push(`${hole.skipped.unknownDirection} Steals row(s) have a Direction other than Steal/Payback and aren't counted.`);
    (inputs.loanWarnings || []).forEach((w) => warnings.push(w));
  }

  const out = {
    today,
    currentMonth,
    hole: hole && {
      amount: round(hole.amount),
      savings: round(hole.savings),
      loans: round(hole.loans),
      pctOfSalary: pct(hole.amount, salary),
      steals: round(hole.steals),
      paybacks: round(hole.paybacks),
      rowsCounted: hole.rowsCounted,
      skipped: hole.skipped,
      byType: hole.byType.map((t) => ({ type: t.type, steals: round(t.steals), paybacks: round(t.paybacks), owed: round(t.owed) })),
      startDate: hole.startDate,
      reserveTypes: RESERVE_TYPES,
      loanTypes: LOAN_TYPES,
    },
    inputs: null,
    plan: null,
    pace: null,
    lastWeek: null,
    warnings,
  };

  if (salary === null) warnings.push('monthly_salary_rp is not set -- no projection.');
  const dayToDaySet = typeof s.day_to_day_monthly_rp === 'number';
  if (allowance === null && !dayToDaySet) warnings.push('weekly_allowance_rp is not set -- no projection.');
  if (!hole || salary === null || (allowance === null && !dayToDaySet)) return out;

  const billsFor = planBillsFn(inputs.billRows, inputs.isCardRow);
  const extra = extraIncomeFn(s, salary);
  extra.warnings.forEach((w) => warnings.push(w));
  const dayToDayFor = typeof inputs.dayToDayFor === 'function' ? inputs.dayToDayFor : null;
  const flatDayToDay = dayToDaySet ? s.day_to_day_monthly_rp : allowance * WEEKS_PER_MONTH;
  // This calendar month's figure (the split below); the projection itself
  // goes month by month.
  const dayToDay = dayToDayFor ? dayToDayFor(currentMonth) : flatDayToDay;
  const envelopeFunding = typeof s.envelope_funding_monthly_rp === 'number' ? s.envelope_funding_monthly_rp : 0;
  const startMonth = addMonths(currentMonth, 1);
  const months = Number.isInteger(options.months) && options.months > 0 ? Math.min(options.months, 240) : DEFAULT_HORIZON_MONTHS;
  const base = { startMonth, months, salary, feeRate, billsFor, extraFor: extra.fn, dayToDay: flatDayToDay, dayToDayFor };

  // Loan principal the installments still pay: what's left of this month
  // comes off before the projection starts, the rest month by month.
  const loanPays = new Map();
  let loanThisMonth = 0;
  let scheduled = 0;
  upcomingPrincipal(inputs.loans, today).forEach((x) => {
    scheduled += x.amount;
    const m = monthOfIso(x.date);
    if (m === currentMonth) { loanThisMonth += x.amount; return; }
    const cur = loanPays.get(m) || { amount: 0, day: null };
    loanPays.set(m, { amount: cur.amount + x.amount, day: Math.max(cur.day || 0, Number(x.date.slice(8, 10))) });
  });
  base.loanPays = loanPays;
  base.loose = Math.max(0, hole.loans - scheduled);
  const holeAhead = Math.max(0, hole.amount - loanThisMonth);

  const plan = simulate({ ...base, hole: holeAhead });

  out.inputs = {
    salary: round(salary),
    weeklyAllowance: allowance === null ? null : round(allowance),
    envelopeFunding: round(envelopeFunding),
    dayToDayMonthly: round(dayToDay),
    dayToDayPct: pct(dayToDay, salary),
    feeRate,
    billsThisMonth: round(billsFor(currentMonth)),
    billsThisMonthPct: pct(billsFor(currentMonth), salary),
    thr: extra.thr && { month: extra.thr.month, amount: round(extra.thr.amount), basis: extra.thr.basis, share: extra.thr.share },
    raise: extra.raise,
    startMonth,
    horizonEnd: plan.horizonEnd,
  };
  // Option B check: salary - this month's bills - day-to-day = toward the hole.
  const billsNow = billsFor(currentMonth);
  const towardHole = salary - billsNow - dayToDay;
  out.split = {
    month: currentMonth,
    salary: round(salary),
    bills: round(billsNow),
    dayToDay: round(dayToDay),
    // Part of dayToDay that comes from bills that have ended (freed bills).
    freed: typeof s.daytoday_monthly_rp === 'number' && dayToDayFor ? round(dayToDay - s.daytoday_monthly_rp) : 0,
    weekly: allowance === null ? null : round(allowance),
    envelopes: round(envelopeFunding),
    towardHole: round(towardHole),
    towardHolePct: pct(towardHole, salary),
  };
  if (!extra.thr) warnings.push('No THR in the projection (thr_date not set).');
  if (!extra.raise) warnings.push('No raises in the projection (first_raise_date not set).');

  out.plan = {
    debtFreeMonth: plan.debtFreeMonth,
    estimatedDate: plan.estimatedDate,
    restDate: plan.restDate,
    peak: plan.peak && { month: plan.peak.month, amount: round(plan.peak.amount), pct: pct(plan.peak.amount, salary) },
    peakAfterThr: null,
  };
  // Sheet B2: the highest hole left in the months after the THR month.
  if (extra.thr) {
    const after = plan.rows.filter((r) => r.month > extra.thr.month);
    if (after.length) {
      const top = after.reduce((a, r) => (r.holeLeft > a.holeLeft ? r : a), after[0]);
      out.plan.peakAfterThr = { month: top.month, amount: round(top.holeLeft), pct: pct(top.holeLeft, salary) };
    }
  }
  if (options.includeMonths !== false) out.plan.months = publicRows(plan.rows, salary);

  // At your pace: recent average weekly over/under-spend.
  const devs = weeklyDeviations(inputs.week);
  const paceWeeks = Number.isInteger(options.paceWeeks) && options.paceWeeks > 0 ? options.paceWeeks : DEFAULT_PACE_WEEKS;
  const recent = devs.slice(-paceWeeks);
  if (recent.length) {
    const avg = recent.reduce((a, w) => a + w.deviation, 0) / recent.length;
    const paced = simulate({ ...base, hole: holeAhead, dayToDayDelta: avg * WEEKS_PER_MONTH });
    out.pace = {
      weeks: recent.length,
      avgWeeklyDeviation: round(avg),
      debtFreeMonth: paced.debtFreeMonth,
      estimatedDate: paced.estimatedDate,
      restDate: paced.restDate,
      daysVsPlan: daysBetween(plan.restDate, paced.restDate),
    };
  }

  // Last week: its over/under-spend added to (or taken off) today's hole.
  const lw = devs[devs.length - 1];
  const loansAhead = [...loanPays.values()].reduce((a, x) => a + x.amount, 0);
  const moveRest = (h, by) => loansAhead + Math.max(0, h - loansAhead + by);
  if (lw) {
    const moved = simulate({ ...base, hole: moveRest(holeAhead, lw.deviation) });
    out.lastWeek = {
      start: lw.start,
      end: lw.end,
      spent: round(lw.spent),
      allowance: round(lw.allowance),
      boost: round(lw.boost),
      deviation: round(lw.deviation),
      // Positive = pushed the debt-free date later.
      movedDays: daysBetween(plan.restDate, moved.restDate),
      withoutItDate: plan.restDate,
      withItDate: moved.restDate,
    };
  }

  return out;
}

module.exports = {
  RESERVE_TYPES,
  DEFAULT_HORIZON_MONTHS,
  DEFAULT_PACE_WEEKS,
  isReserveType,
  isHoleType,
  reserveTypeOf,
  actualHole,
  firstFreeMonth,
  planBillsFn,
  extraIncomeFn,
  fullMonthsBetween,
  simulate,
  weeklyDeviations,
  projectDebt,
};
