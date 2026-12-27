// Payday screen (Debt Exit plan, WS8): what this salary has to pay.
//
// Cash view: day-to-day spending goes on cards, so a payday pays the
// PREVIOUS month's card statements (day-to-day swipes included) and bills;
// this month's swipes land on the next statement and are next payday's job.
// For the pay period running from the latest payday up to the next one:
//
//   in   salary (+ any extra income: THR, bonus, other Income rows)
//   out  bills due before next payroll     (one summary row)
//        card statements due this cycle,   (one summary row, full amount)
//        day-to-day paid from bank         (Variable rows NOT on a card,
//          or e-wallet, so far this period  dated in the period; itemised)
//        the fee on the hole               (Steals sources itemised)
//   left = in - out + already in the hole - already put back:
//        what this period still adds to (or takes from) the hole.
//
// Two figures, on purpose:
//   hole   the running period: A -> X, the Steals log the day before the
//          period started -> today. What really happened, not a sum
//          (hole.actual = true). The upcoming period, or a running one that
//          hasn't moved the hole yet (or whose A is before
//          hole_start_date): X -> X - left, the plan.
//   left   what in and out say is still to go to (or come from) somewhere.
// So consecutive paydays chain on the log: A -> X, then X -> Z. A running
// period's `left` never carries over: a shortfall nobody logged as a steal
// was paid some other way and isn't in the hole.
//
// The log already holds what this period did to it, so `left` nets it out:
//   already in the hole  items flagged Steal on the statements above
//                        (api/_lib/txn-steals.js), paid in full in `out`,
//                        plus Steal rows logged this period
//   already put back     Payback rows logged this period (a Buy marked
//                        "puts back a steal" writes one): that money has
//                        left the salary / extra income
// Savings and loans, like the hole itself.
//
// Loans (api/_lib/loans.js): an installment is already in `out` (bills or a
// card statement), and its principal takes itself off the hole. So those
// paybacks are never in "already put back", and `left` never includes them:
//   X -> X - left - principal still due by the next payday
// The fee is on savings only: a loan's interest is in its installment.
//
// Shown with "Already in the hole" but not part of in or out: withdrawn = Sells
// marked "Covers the hole" on /investments this period. Other Sells and
// Transfers out of savings aren't counted: they can be for anything. It
// moves cash, not the hole: compare it with the flagged items to see whether
// enough was taken out.
//        The hole (Steals log) goes from `before` to before - left.
//        Positive = goes to the hole; negative = the hole grows by it.
//
// ---- The pay period ------------------------------------------------------
//
// Nominal payday = payday_day_of_month (Settings, default 25; clamped to
// the month's length). Payroll can land early when that day is a weekend
// or a holiday, so the real start is the date of the salary transaction
// when one is found within PAYDAY_WINDOW_DAYS of the nominal day; otherwise
// the nominal day (period.startSource says which). The period ends the
// day before the NEXT nominal payday (an early credit next month isn't
// known until it happens).
//
// The salary transaction: Kind = Income (not a transfer, not on a credit
// card -- refunds and cashback land there), in that window. Rows with
// Category = Salary win (several are summed, e.g. a split payroll). Failing
// that, the largest Income row of at least half of monthly_salary_rp (any
// size when that setting is blank). None -> monthly_salary_rp is used as
// the expected salary and the page says so.
//
// ---- The upcoming payday (prep) ------------------------------------------
//
// `payday` ('YYYY-MM-DD') asks for the period of that nominal payday. When
// it's after the current period's, the NEXT period is worked out instead,
// ahead of time: expected salary (unless a salary row is already dated
// there), the Bills page's cycle for that payday (seen from today, so a
// statement that hasn't closed is an estimate) and today's hole. Once the
// salary lands, even early, that same date is the current period, so a link
// made before payday keeps opening the right one.
//
// ---- Bills and card statements ---------------------------------------------
//
// Reuses the Bills page's own cycle (api/_lib/bills-page.js, WS3) so the
// two summary rows always match what /installments/ lists: cash bills due
// in the cycle, and card statements due in it (worked out from
// transactions, api/_lib/statements.js -- the Diary is gone). Amounts are
// the full amounts, paid or not: they're all paid out of this salary.
// That cycle runs from the 25th (PAYROLL_DAY there), so when
// payday_day_of_month is set to another day a warning says the two
// disagree.
//
// Each statement line also reports `dayToDay`: its Kind Variable rows
// (split lines read one by one; offsets net off), i.e. what last month's
// day-to-day actually cost. Information only: it's part of the amount.
//
// ---- Day-to-day from bank ----------------------------------------------------
//
// Kind Variable rows (budget rows, so split lines count one by one; offsets
// net off) that are not transfers, not on a credit card, and dated inside the
// period: QRIS, e-wallet top-ups,
// cash. Actual spending so far, not a forecast: weekly allowances and
// envelope funding aren't counted here, because what's spent from them on
// a card is paid by next payday's statement.
//
// ---- Steals (the hole) -------------------------------------------------------
//
// The hole isn't paid back from one salary: a source that comes due is
// rolled (re-borrowed), which leaves the hole the same size. So only the
// fee is committed; the principal is not. The sources are still listed,
// from the Steals log, reserve types only (the same rule and RESERVE_TYPES
// as the actual hole in api/_lib/debt.js), grouped by Source: owed = steals
// - paybacks. Fee = owed * hole_fee_pct (per 30 days, the same rate the
// projection charges on the whole hole). Rollover date = the Due Date of
// that source's steal rows: the earliest one on or after today, else the
// latest one; `rollsThisPeriod` when it's before next payday. The log's own
// Fee column (what a steal cost when it was taken) isn't used.
//
// Dates: whole day numbers built from date parts (api/_lib/week.js); never
// toISOString() on a local Date. Pure: no Sheets API. The endpoint is
// Sells marked "Covers the hole" on /investments (the Investments tab's
// Steal column, api/_lib/investments.js) dated in [start, next) days.
// rows: parseActivities().rows.
function withdrawnForHole(rows, start, next) {
  const from = isoFromDay(start);
  const to = isoFromDay(next);
  const items = (rows || [])
    .filter((r) => r.type === 'Sell' && r.steal && r.date >= from && r.date < to)
    .map((r) => ({ date: r.date, account: r.account, amount: round(Math.abs(Number(r.amount) || 0)), notes: r.notes || '', rowNumber: r.rowNumber }))
    .sort((x, y) => y.date.localeCompare(x.date) || y.rowNumber - x.rowNumber);
  return { total: items.reduce((t, i) => t + i.amount, 0), count: items.length, items };
}

// GET /api/cashflow-summary?action=payday (handlePayday below).

const {
  jakartaToday,
  dayFromIso,
  isoFromDay,
  dayFromSheetDate,
  parseSpreadWeeks,
} = require('./week');
const { isReserveType, isHoleType, actualHole } = require('./debt');
const { applyLoans, upcomingPrincipal } = require('./loans');
const { buildBillsPage, payCycle, PAYROLL_DAY } = require('./bills-page');
const { isCreditCardType } = require('./statements');
const { withTransactionSteals, stealsOnStatement } = require('./txn-steals');

const DEFAULT_PAYDAY = 25;
const PAYDAY_WINDOW_DAYS = 7;
const SALARY_CATEGORY = 'salary';
const MIN_SALARY_SHARE = 0.5;
const DAY_MS = 24 * 60 * 60 * 1000;

const round = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : n);
const pctOf = (n, base) => (base ? Math.round((n / base) * 1000) / 10 : null);
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

// Day number of `dayOfMonth` in month (y, m0), clamped to the month length.
function nominalPayday(y, m0, dayOfMonth) {
  const first = new Date(Date.UTC(y, m0, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(dayOfMonth, last)) / DAY_MS;
}

function ymOfDay(day) {
  const d = new Date(day * DAY_MS);
  return { y: d.getUTCFullYear(), m0: d.getUTCMonth() };
}

// Rows -> Income-kind lines that can be pay: not a transfer, not on a card.
function incomeLines(rows, cardNames) {
  const out = [];
  (rows || []).forEach((r) => {
    if (r.kind !== 'Income' || r.isTransfer || r.type !== 'Income') return;
    if (cardNames.has(norm(r.sof))) return;
    const day = r.hasDate === false ? null : dayFromSheetDate(r.date);
    if (day === null) return;
    out.push({
      day,
      rowNumber: r.rowNumber,
      // One transactions row can give several Income lines when split.
      lineKey: r.splitLine ? `${r.rowNumber}:${r.splitLine}` : String(r.rowNumber),
      date: isoFromDay(day),
      payee: r.payee,
      sof: r.sof,
      amount: Math.round(Number(r.amount) || 0),
      category: r.category || null,
      spreadWeeks: parseSpreadWeeks(r.spreadWeeks),
      isPending: !!r.isPending,
    });
  });
  return out;
}

// The salary line(s) in [from, to], or null.
function findSalary(lines, from, to, expected) {
  const inWindow = lines.filter((l) => l.day >= from && l.day <= to && l.amount > 0);
  const tagged = inWindow.filter((l) => norm(l.category) === SALARY_CATEGORY);
  if (tagged.length) return { lines: tagged, how: 'category' };
  const floor = typeof expected === 'number' && expected > 0 ? expected * MIN_SALARY_SHARE : 0;
  const big = inWindow.filter((l) => l.amount >= floor).sort((a, b) => b.amount - a.amount || b.day - a.day);
  if (big.length) return { lines: [big[0]], how: expected ? 'largest' : 'largest-unchecked' };
  return null;
}

// Signed sum of the Kind Variable rows (split lines included) on one card's
// statement month: expenses +, offsets -, like the statement's own amount.
function dayToDayOnStatement(rows, card, month) {
  const c = norm(card);
  let sum = 0;
  (rows || []).forEach((r) => {
    if (r.kind !== 'Variable' || r.isTransfer || r.month !== month || norm(r.sof) !== c) return;
    const a = Math.abs(Number(r.amount) || 0);
    sum += r.type === 'Income' ? -a : a;
  });
  return sum;
}

// The current pay period. Returns { start, next, anchor, salary, startSource }.
function payPeriod(today, paydayDay, lines, expectedSalary) {
  const { y, m0 } = ymOfDay(today);
  const anchors = [nominalPayday(y, m0, paydayDay), nominalPayday(y, m0 - 1, paydayDay)];
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i];
    const found = findSalary(lines, a - PAYDAY_WINDOW_DAYS, Math.min(today, a + PAYDAY_WINDOW_DAYS), expectedSalary);
    const am = ymOfDay(a);
    const next = nominalPayday(am.y, am.m0 + 1, paydayDay);
    if (found) {
      const start = Math.min(...found.lines.map((l) => l.day));
      return { start, next, anchor: a, salary: found, startSource: 'transaction' };
    }
    if (a <= today) return { start: a, next, anchor: a, salary: null, startSource: 'setting' };
  }
  // Unreachable: the previous month's payday is always <= today.
  return null;
}

// Steals log rows (not flagged transactions) of one direction that the hole
// already holds and that are dated in [start, next). Same rules as actualHole().
function loggedInPeriod(rows, direction, { start, next, today, startDate }) {
  const from = isoFromDay(start);
  const to = isoFromDay(next);
  return (rows || []).filter((r) => norm(r.direction) === direction && isHoleType(r.type) && Number(r.amount) > 0
    && !r.fromBill && !r.fromTransaction && !r.replaced
    && r.date && r.date >= from && r.date < to && r.date <= today && !(startDate && r.date < startDate && isReserveType(r.type)))
    .map((r) => ({ date: r.date, source: r.source || r.type, amount: round(Number(r.amount)), notes: r.reason || r.notes || '', rowNumber: r.rowNumber }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.rowNumber - a.rowNumber);
}

// The pay period after `cur` (see "The upcoming payday" above).
function upcomingPeriod(cur, paydayDay, lines, expectedSalary) {
  const a = cur.next;
  const { y, m0 } = ymOfDay(a);
  const next = nominalPayday(y, m0 + 1, paydayDay);
  const found = findSalary(lines, a - PAYDAY_WINDOW_DAYS, a + PAYDAY_WINDOW_DAYS, expectedSalary);
  const start = found ? Math.min(...found.lines.map((l) => l.day)) : a;
  return { start, next, anchor: a, salary: found, startSource: found ? 'transaction' : 'setting' };
}

// Whole Bills-page cycles from the one `today` is in to the one `day` is in.
function cyclesAhead(today, day) {
  const a = payCycle(new Date(today * DAY_MS)).start;
  const b = payCycle(new Date(day * DAY_MS)).start;
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
}

// Steals log -> one payback line per source, reserve types only.
// `rollFrom`: rollover dates before it are over (default today).
function stealsPaybacks(rows, { today, startDate, feeRate, rollFrom = today }) {
  const bySource = new Map();
  (rows || []).forEach((r) => {
    const amount = Number(r.amount) || 0;
    if (amount <= 0 || !r.date) return;
    if (startDate && r.date < startDate) return;
    if (r.date > today) return;
    if (!isReserveType(r.type)) return;
    const dir = norm(r.direction);
    if (dir !== 'steal' && dir !== 'payback') return;
    const key = norm(r.source) || norm(r.type);
    if (!bySource.has(key)) bySource.set(key, { source: r.source || r.type, type: r.type, steals: 0, paybacks: 0, dueDates: [] });
    const g = bySource.get(key);
    if (dir === 'steal') {
      g.steals += amount;
      if (r.dueDate) g.dueDates.push(r.dueDate);
    } else {
      g.paybacks += amount;
    }
  });
  const items = [];
  bySource.forEach((g) => {
    const owed = g.steals - g.paybacks;
    if (owed <= 0.5) return;
    const dates = g.dueDates.slice().sort();
    const upcoming = dates.filter((d) => d >= rollFrom);
    const rollDate = upcoming.length ? upcoming[0] : (dates.length ? dates[dates.length - 1] : null);
    const fee = owed * feeRate;
    items.push({ source: g.source, type: g.type, owed: round(owed), fee: round(fee), total: round(owed + fee), rollDate });
  });
  // Soonest rollover first; no date last; then biggest.
  items.sort((a, b) => String(a.rollDate || '9999').localeCompare(String(b.rollDate || '9999')) || b.owed - a.owed);
  return items;
}

// inputs: {
//   settings    parseSettings().values
//   txRows      fetchBudgetContext().rows (split rows as one row per line)
//   ledgerRows  fetchBudgetContext().ledgerRows (one per transactions row,
//               for the Bills page's statements); defaults to txRows
//   registry    fetchInstallmentRows()
//   accounts    fetchAccountsForReconcile().accounts
//   stealsRows  fetchStealsRows(), or null when there's no tab
//   txSteals    fetchBudgetContext().stealRows: flagged transactions as
//               steal rows (api/_lib/txn-steals.js); optional
//   investmentRows  Investments tab activities (parseActivities().rows);
//               optional
//   today       'YYYY-MM-DD' (Jakarta)
//   payday      'YYYY-MM-DD', optional: a payday after the current period's
//               gives the upcoming period
// }
function computePayday(inputs) {
  const s = inputs.settings || {};
  const warnings = [];
  const today = dayFromIso(inputs.today);
  if (today === null) throw new Error(`Invalid "date" ${inputs.today} -- expected YYYY-MM-DD`);
  const paydayDay = Number.isInteger(s.payday_day_of_month) && s.payday_day_of_month >= 1 && s.payday_day_of_month <= 31
    ? s.payday_day_of_month : DEFAULT_PAYDAY;
  const expectedSalary = typeof s.monthly_salary_rp === 'number' ? s.monthly_salary_rp : null;
  const feeRate = typeof s.hole_fee_pct === 'number' ? s.hole_fee_pct : 0.01;
  const accounts = inputs.accounts || [];
  const cardNames = new Set(accounts.filter((a) => isCreditCardType(a.type)).map((a) => norm(a.name)));

  // ---- period + salary ----
  const lines = incomeLines(inputs.txRows, cardNames);
  const cur = payPeriod(today, paydayDay, lines, expectedSalary);
  const wanted = inputs.payday ? dayFromIso(inputs.payday) : null;
  if (inputs.payday && wanted === null) throw new Error(`Invalid "payday" ${inputs.payday} -- expected YYYY-MM-DD`);
  const upcoming = wanted !== null && wanted > cur.anchor;
  const p = upcoming ? upcomingPeriod(cur, paydayDay, lines, expectedSalary) : cur;
  let salaryAmount = null;
  let salary;
  const salaryRows = new Set();
  if (p.salary) {
    p.salary.lines.forEach((l) => salaryRows.add(l.lineKey));
    salaryAmount = p.salary.lines.reduce((a, l) => a + l.amount, 0);
    salary = {
      amount: salaryAmount,
      source: 'transaction',
      how: p.salary.how,
      date: isoFromDay(Math.min(...p.salary.lines.map((l) => l.day))),
      payee: p.salary.lines[0].payee,
      sof: p.salary.lines[0].sof,
      rows: [...new Set(p.salary.lines.map((l) => l.rowNumber))],
      expected: expectedSalary,
    };
    if (p.salary.how === 'largest-unchecked') warnings.push('Salary is a guess: the largest Income near payday (set monthly_salary_rp, or tag the row with Category Salary).');
    else if (p.salary.how === 'largest') warnings.push('Salary picked as the largest Income near payday. Tag it with Category Salary to make it certain.');
  } else {
    salaryAmount = expectedSalary;
    salary = { amount: expectedSalary, source: expectedSalary === null ? null : 'setting', how: null, date: null, payee: null, sof: null, rows: [], expected: expectedSalary };
    if (expectedSalary === null) warnings.push('No salary found this period and monthly_salary_rp is not set.');
    else if (!upcoming) warnings.push('No salary transaction found yet -- using monthly_salary_rp from Settings.');
  }
  if (p.startSource === 'setting' && !upcoming) {
    warnings.push(`Pay period starts on payday_day_of_month (${paydayDay}); payroll can land earlier when that day is a weekend or holiday.`);
  }

  // ---- extra income: Income in the period that isn't the salary ----
  const extraItems = lines
    .filter((l) => l.day >= p.start && l.day < p.next && !salaryRows.has(l.lineKey))
    .sort((a, b) => a.day - b.day)
    .map(({ day, lineKey, ...rest }) => rest);
  const extraTotal = extraItems.reduce((a, l) => a + l.amount, 0);

  // ---- bills + statements: the Bills page's cycle ----
  // Look at the cycle as of the later of today and the nominal payday, so a
  // salary that landed a day or two early already shows the new cycle.
  // The upcoming period steps the cycle ahead instead and keeps the real
  // today, so nothing reads as closed or late before it is.
  const billsRef = upcoming ? today : Math.max(today, p.anchor);
  const page = buildBillsPage({
    registry: inputs.registry || [],
    txns: inputs.ledgerRows || inputs.txRows || [],
    accounts,
    salary: salaryAmount,
    today: new Date(billsRef * DAY_MS),
    cycleOffset: upcoming ? cyclesAhead(today, p.anchor) : 0,
  });
  const billItems = page.cycle.items.filter((i) => i.type === 'bill');
  const stmtItems = page.cycle.items.filter((i) => i.type === 'statement');
  const billsTotal = billItems.reduce((a, i) => a + (Number(i.amount) || 0), 0);
  // Budget rows (split lines expanded) carry the Kind of every line.
  const budgetRows = inputs.txRows || inputs.ledgerRows || [];
  const stmtLines = stmtItems.map((i) => {
    const full = Number(i.amount) || 0;
    const dayToDay = Math.max(0, Math.min(full, dayToDayOnStatement(budgetRows, i.sof, i.statementMonth)));
    return { card: i.sof, month: i.statementMonth, status: i.status, estimated: !!i.estimated, amount: round(full), dayToDay: round(dayToDay) };
  });
  const stmtTotal = stmtLines.reduce((a, l) => a + l.amount, 0);

  // ---- from the hole: flagged items on those statements ----
  const txSteals = inputs.txSteals || [];
  const fromHoleItems = [];
  stmtItems.forEach((i) => {
    txSteals.forEach((st) => {
      if (stealsOnStatement([st], i.sof, i.statementMonth)) {
        fromHoleItems.push({ date: st.date, payee: st.payee, sof: st.sof, category: st.category, amount: round(st.amount), rowNumber: st.txRow, splitLine: st.splitLine });
      }
    });
  });
  fromHoleItems.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const fromHoleTotal = fromHoleItems.reduce((a, i) => a + i.amount, 0);
  const stmtDayToDay = stmtLines.reduce((a, l) => a + l.dayToDay, 0);

  // ---- day-to-day paid from bank / e-wallet, so far this period ----
  const bankItems = [];
  budgetRows.forEach((r) => {
    if (r.kind !== 'Variable' || r.isTransfer || cardNames.has(norm(r.sof))) return;
    const day = r.hasDate === false ? null : dayFromSheetDate(r.date);
    if (day === null || day < p.start || day >= p.next) return;
    const a = Math.abs(Number(r.amount) || 0);
    bankItems.push({ day, date: isoFromDay(day), payee: r.payee, sof: r.sof, category: r.category || null, amount: round(r.type === 'Income' ? -a : a), rowNumber: r.rowNumber });
  });
  bankItems.sort((a, b) => b.day - a.day || b.rowNumber - a.rowNumber);
  const bankTotal = bankItems.reduce((a, i) => a + i.amount, 0);
  if (paydayDay !== PAYROLL_DAY) {
    warnings.push(`Bills and card statements follow the Bills page's cycle (${page.cycle.start} to ${page.cycle.payroll}), which runs from the ${PAYROLL_DAY}th, not payday_day_of_month.`);
  }
  if (page.unsetKinds) warnings.push(`${page.unsetKinds} active bill(s) have no Kind yet; they're placed by the old Ends-year rule.`);

  // ---- withdrawn: Sells marked Covers the hole this period ----
  const withdrawn = withdrawnForHole(inputs.investmentRows, p.start, p.next);

  // ---- Steals paybacks ----
  let hole = null;
  let paybacks = [];
  const loanState = applyLoans(withTransactionSteals(inputs.stealsRows, txSteals), inputs.registry, { today: inputs.today });
  const allSteals = loanState.rows;
  if (allSteals === null || allSteals === undefined) {
    warnings.push('No "Steals" tab found -- no paybacks counted.');
  } else {
    loanState.warnings.forEach((w) => warnings.push(w));
    const startDate = s.hole_start_date || null;
    hole = actualHole(allSteals, { today: inputs.today, startDate });
    paybacks = stealsPaybacks(allSteals, {
      today: inputs.today,
      startDate,
      feeRate,
      rollFrom: upcoming ? isoFromDay(Math.max(today, p.start)) : inputs.today,
    });
  }
  const nextIso = isoFromDay(p.next);
  const startIso = isoFromDay(p.start);
  paybacks.forEach((i) => {
    i.rollsThisPeriod = !!i.rollDate && i.rollDate < nextIso && (!upcoming || i.rollDate >= startIso);
  });
  // The running period: the hole it started with, once it has moved.
  const holeNow = hole ? hole.amount : null;
  let holeOpened = null;
  if (hole && !upcoming) {
    const eve = isoFromDay(p.start - 1);
    const from = s.hole_start_date || null;
    if (!from || from <= eve) holeOpened = actualHole(allSteals, { today: eve, startDate: from });
  }
  const actual = holeOpened !== null && round(holeOpened.amount) !== round(holeNow);
  // The fee is on the savings part of the hole the period starts with.
  const feeOn = actual ? holeOpened : hole;
  const principal = feeOn ? feeOn.savings : 0;
  const fees = principal * feeRate;
  const rolling = paybacks.filter((i) => i.rollsThisPeriod);

  // ---- what's left ----
  const span = { start: p.start, next: p.next, today: inputs.today, startDate: s.hole_start_date || null };
  const loggedSteals = hole ? loggedInPeriod(allSteals, 'steal', span) : [];
  const putBackItems = hole ? loggedInPeriod(allSteals, 'payback', span) : [];
  const alreadyTotal = fromHoleTotal + loggedSteals.reduce((a, i) => a + i.amount, 0);
  const putBackTotal = putBackItems.reduce((a, i) => a + i.amount, 0);
  const totalIn = (salaryAmount || 0) + extraTotal;
  const committed = billsTotal + stmtTotal + bankTotal + fees;
  const left = totalIn - committed + alreadyTotal - putBackTotal;
  const reborrow = left < 0 ? -left : 0;
  // What installments took off the hole this period, and still will by the
  // next payday. `left` pays the rest of the hole, never a scheduled loan.
  const ahead = upcomingPrincipal(loanState.loans, inputs.today);
  const scheduled = ahead.reduce((a, x) => a + x.amount, 0);
  const loansDue = ahead.filter((x) => x.date < nextIso).reduce((a, x) => a + x.amount, 0);
  const loansPaid = upcoming ? 0 : (allSteals || []).filter((r) => r.fromBill && r.date >= startIso).reduce((a, r) => a + r.amount, 0);
  const planned = (net) => round(Math.max(0, holeNow - scheduled - net) + scheduled - loansDue);
  const holeBefore = hole ? round(actual ? holeOpened.amount : holeNow) : null;
  const holePlanned = hole ? planned(left) : null;
  const holeAfter = actual ? round(holeNow) : holePlanned;
  // Same, if the extra income were kept aside instead of used (preview).
  // What was already put back can't be kept aside any more.
  const buffer = Math.max(0, extraTotal - putBackTotal);
  const leftWithoutExtra = left - buffer;
  const holeAfterWithoutExtra = hole ? planned(leftWithoutExtra) : null;

  const base = salaryAmount || null;
  return {
    today: inputs.today,
    period: {
      start: isoFromDay(p.start),
      nextPayday: isoFromDay(p.next),
      end: isoFromDay(p.next - 1),
      days: p.next - p.start,
      nominalStart: isoFromDay(p.anchor),
      startSource: p.startSource,
      paydayDay,
      upcoming,
    },
    // Nominal paydays of the two periods the page can show.
    paydays: { current: isoFromDay(cur.anchor), upcoming: isoFromDay(cur.next) },
    salary,
    extraIncome: { total: round(extraTotal), count: extraItems.length, items: extraItems },
    alreadyInHole: { total: round(alreadyTotal), count: fromHoleItems.length + loggedSteals.length, items: fromHoleItems, logged: loggedSteals },
    putBack: { total: round(putBackTotal), count: putBackItems.length, items: putBackItems },
    withdrawn,
    totalIn: round(totalIn),
    bills: {
      count: billItems.length,
      total: round(billsTotal),
      pct: pctOf(billsTotal, base),
      paidCount: billItems.filter((i) => i.status === 'paid').length,
      lateCount: billItems.filter((i) => i.status === 'late').length,
      cycleStart: page.cycle.start,
      cyclePayroll: page.cycle.payroll,
    },
    statements: {
      count: stmtItems.length,
      total: round(stmtTotal),
      pct: pctOf(stmtTotal, base),
      dayToDay: round(stmtDayToDay),
      estimatedCount: stmtLines.filter((l) => l.estimated && l.status !== 'paid').length,
      lines: stmtLines,
      paid: round(stmtItems.reduce((a, i) => a + (Number(i.paidAmount) || 0), 0)),
      remaining: round(stmtItems.reduce((a, i) => a + (i.status === 'paid' ? 0 : Number(i.remaining) || 0), 0)),
      paidCount: stmtItems.filter((i) => i.status === 'paid').length,
    },
    steals: {
      count: paybacks.length,
      principal: round(principal),
      fees: round(fees),
      // Only the fee is committed: sources that come due are rolled.
      total: round(fees),
      pct: pctOf(fees, base),
      feeRate,
      rollingCount: rolling.length,
      rolling: round(rolling.reduce((a, i) => a + i.owed, 0)),
      items: paybacks,
    },
    bank: {
      count: bankItems.length,
      total: round(bankTotal),
      pct: pctOf(bankTotal, base),
      items: bankItems.map(({ day, ...rest }) => rest),
    },
    committed: round(committed),
    whatsLeft: round(left),
    reborrow: round(reborrow),
    hole: { before: holeBefore, after: holeAfter, change: hole ? holeAfter - holeBefore : null, actual, planned: holePlanned, savings: hole ? round(hole.savings) : null, loans: hole ? round(hole.loans) : null, loansPaid: round(loansPaid), loansDue: round(loansDue) },
    withoutExtra: { buffer: round(buffer), whatsLeft: round(leftWithoutExtra), holeAfter: holeAfterWithoutExtra },
    warnings,
  };
}

// GET /api/cashflow-summary?action=payday[&date=YYYY-MM-DD][&payday=YYYY-MM-DD]. The Sheets
// modules are required here, not at the top, so computePayday() can be
// tested in Node without googleapis.
async function handlePayday(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  if (q.payday && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.payday))) {
    res.status(400).json({ error: 'Invalid "payday" -- expected YYYY-MM-DD' });
    return;
  }
  // Settings, transactions (split lines expanded) and the bill registry
  // come through fetchBudgetContext(), like every other budget reader.
  const { fetchBudgetContext, fetchStealsRows, getSheetsClient, fetchTabWithHeader } = require('./sheets');
  const { INVESTMENTS_TAB, parseActivities } = require('./investments');
  const { fetchAccountsForReconcile } = require('./reconcile');
  const sheets = getSheetsClient();
  const today = q.date ? String(q.date) : isoFromDay(jakartaToday());
  const [ctx, { accounts }, stealsRows, investmentValues] = await Promise.all([
    fetchBudgetContext({ asOf: today }),
    fetchAccountsForReconcile(sheets),
    fetchStealsRows(sheets),
    fetchTabWithHeader(sheets, `'${INVESTMENTS_TAB}'!A1:Z`),
  ]);
  const settingsWarnings = ctx.settingsWarnings;
  let result;
  try {
    result = computePayday({
      settings: ctx.settings,
      txRows: ctx.rows,
      ledgerRows: ctx.ledgerRows,
      txSteals: ctx.stealRows,
      registry: ctx.billRows,
      accounts,
      stealsRows,
      investmentRows: parseActivities(investmentValues).rows,
      today,
      payday: q.payday ? String(q.payday) : null,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...result, settingsWarnings, updatedAt: new Date().toISOString() });
}

module.exports = {
  DEFAULT_PAYDAY,
  PAYDAY_WINDOW_DAYS,
  nominalPayday,
  incomeLines,
  findSalary,
  payPeriod,
  upcomingPeriod,
  stealsPaybacks,
  dayToDayOnStatement,
  withdrawnForHole,
  computePayday,
  handlePayday,
};
