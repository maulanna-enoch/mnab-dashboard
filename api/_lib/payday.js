// Payday screen (Debt Exit plan, WS8): how this pay period's salary splits.
//
// For the pay period running from the latest payday up to the next one:
//
//   in   salary (+ any extra income: THR, bonus, other Income rows)
//   out  bills due before next payroll     (one summary row)
//        card statements due this cycle,   (one summary row)
//          less their day-to-day swipes
//        the fee on the hole               (Steals sources itemised)
//        envelopes funded this payday      (itemised)
//        weekly allowances                 (itemised by week)
//   left = in - out: what this period adds to (or takes from) the hole.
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
// Day-to-day card swipes: a statement due this cycle is mostly the previous
// weeks' Variable spending, which the allowances and envelopes of the
// period it was swiped in already count. Counting the whole statement AND
// this period's allowances charged day-to-day twice (one month's worth),
// so each statement here counts only its non-day-to-day charges (bills,
// installments, fees, cash advances, anything Fixed): amount - the Kind
// Variable rows on it (split lines read one by one; offsets net off).
// The full amount and the day-to-day part are returned too.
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
// ---- Envelopes and weekly allowances (day-to-day) ----------------------------
//
// Day-to-day money is the weekly allowances plus the envelopes
// (api/_lib/envelopes.js), read through the same budget context as Home,
// so the numbers match it:
//   envelopes   what every active envelope is funded with on this payday:
//               the funding of the pay cycle (25th-24th) the Bills cycle
//               above is in.
//   allowances  one per allowance week that STARTS inside the period
//               (week_start_day, default Wednesday): usually 4, 5 when the
//               period holds five week-start days. A week that started
//               before payday belongs to the previous period. Each week's
//               amount is that week's allowance: worked out from
//               daytoday_monthly_rp minus its cycle's envelope funding when
//               that's set, else weekly_allowance_rp.
//   spread      extra income with Spread Weeks set is added to weekly
//               budgets (api/_lib/week.js), so it's spent from the
//               allowance, not free: its full amount counts as committed.
//               Spread income from an earlier period was covered then.
//
// inputs.envelopesAt(asOf) returns applyEnvelopes()'s result as of a date
// (fetchBudgetContext().envelopesAsOf). It's called with the Bills cycle's
// reference date, so a salary that lands a day or two early already gets
// the coming cycle's envelopes and allowances. Without it (tests),
// weekly_allowance_rp is used and there are no envelopes.
//
// Dates: whole day numbers built from date parts (api/_lib/week.js); never
// toISOString() on a local Date. Pure: no Sheets API. The endpoint is
// GET /api/cashflow-summary?action=payday (handlePayday below).

const {
  weekStartFor,
  jakartaToday,
  dayFromIso,
  isoFromDay,
  dayFromSheetDate,
  isProposedImportDuplicate,
  parseSpreadWeeks,
} = require('./week');
const { cycleOfDay, monthLabel: cycleLabel } = require('./envelopes');
const { isReserveType, actualHole } = require('./debt');
const { buildBillsPage, PAYROLL_DAY } = require('./bills-page');
const { isCreditCardType } = require('./statements');

const DEFAULT_PAYDAY = 25;
const PAYDAY_WINDOW_DAYS = 7;
const USUAL_WEEKS = 4;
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
    if (isProposedImportDuplicate(r)) return;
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

// Steals log -> one payback line per source, reserve types only.
function stealsPaybacks(rows, { today, startDate, feeRate }) {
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
    const upcoming = dates.filter((d) => d >= today);
    const rollDate = upcoming.length ? upcoming[0] : (dates.length ? dates[dates.length - 1] : null);
    const fee = owed * feeRate;
    items.push({ source: g.source, type: g.type, owed: round(owed), fee: round(fee), total: round(owed + fee), rollDate });
  });
  // Soonest rollover first; no date last; then biggest.
  items.sort((a, b) => String(a.rollDate || '9999').localeCompare(String(b.rollDate || '9999')) || b.owed - a.owed);
  return items;
}

// Allowance weeks that start in [start, next).
function allowanceWeeks(start, next, today, weekStartIndex) {
  let ws = weekStartFor(start, weekStartIndex);
  if (ws < start) ws += 7;
  const weeks = [];
  let n = 0;
  for (; ws < next; ws += 7) {
    n += 1;
    const end = ws + 6;
    let status;
    if (end < today) status = 'past';
    else if (ws <= today) status = 'now';
    else if (ws - 7 <= today) status = 'next';
    else status = 'later';
    weeks.push({ n, start: isoFromDay(ws), end: isoFromDay(end), status, crossesPayroll: end >= next });
  }
  return weeks;
}

// inputs: {
//   settings    parseSettings().values
//   txRows      fetchBudgetContext().rows (split rows as one row per line)
//   ledgerRows  fetchBudgetContext().ledgerRows (one per transactions row,
//               for the Bills page's statements); defaults to txRows
//   registry    fetchInstallmentRows()
//   accounts    fetchAccountsForReconcile().accounts
//   stealsRows  fetchStealsRows(), or null when there's no tab
//   today       'YYYY-MM-DD' (Jakarta)
//   envelopesAt optional (asOf 'YYYY-MM-DD') -> applyEnvelopes() result
// }
function computePayday(inputs) {
  const s = inputs.settings || {};
  const warnings = [];
  const today = dayFromIso(inputs.today);
  if (today === null) throw new Error(`Invalid "date" ${inputs.today} -- expected YYYY-MM-DD`);
  const paydayDay = Number.isInteger(s.payday_day_of_month) && s.payday_day_of_month >= 1 && s.payday_day_of_month <= 31
    ? s.payday_day_of_month : DEFAULT_PAYDAY;
  const expectedSalary = typeof s.monthly_salary_rp === 'number' ? s.monthly_salary_rp : null;
  const weekStartIndex = Number.isInteger(s.week_start_index) && s.week_start_index >= 0 ? s.week_start_index : 3;
  const feeRate = typeof s.hole_fee_pct === 'number' ? s.hole_fee_pct : 0.01;
  const accounts = inputs.accounts || [];
  const cardNames = new Set(accounts.filter((a) => isCreditCardType(a.type)).map((a) => norm(a.name)));

  // ---- period + salary ----
  const lines = incomeLines(inputs.txRows, cardNames);
  const p = payPeriod(today, paydayDay, lines, expectedSalary);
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
    warnings.push(expectedSalary === null
      ? 'No salary found this period and monthly_salary_rp is not set.'
      : 'No salary transaction found yet -- using monthly_salary_rp from Settings.');
  }
  if (p.startSource === 'setting') {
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
  const billsRef = Math.max(today, p.anchor);
  const page = buildBillsPage({
    registry: inputs.registry || [],
    txns: inputs.ledgerRows || inputs.txRows || [],
    accounts,
    salary: salaryAmount,
    today: new Date(billsRef * DAY_MS),
  });
  const billItems = page.cycle.items.filter((i) => i.type === 'bill');
  const stmtItems = page.cycle.items.filter((i) => i.type === 'statement');
  const billsTotal = billItems.reduce((a, i) => a + (Number(i.amount) || 0), 0);
  // Budget rows (split lines expanded) carry the Kind of every line.
  const budgetRows = inputs.txRows || inputs.ledgerRows || [];
  const stmtLines = stmtItems.map((i) => {
    const full = Number(i.amount) || 0;
    const dayToDay = Math.max(0, Math.min(full, dayToDayOnStatement(budgetRows, i.sof, i.statementMonth)));
    return { card: i.sof, month: i.statementMonth, status: i.status, full: round(full), dayToDay: round(dayToDay), counted: round(full - dayToDay) };
  });
  const stmtFull = stmtLines.reduce((a, l) => a + l.full, 0);
  const stmtDayToDay = stmtLines.reduce((a, l) => a + l.dayToDay, 0);
  const stmtTotal = stmtFull - stmtDayToDay;
  if (paydayDay !== PAYROLL_DAY) {
    warnings.push(`Bills and card statements follow the Bills page's cycle (${page.cycle.start} to ${page.cycle.payroll}), which runs from the ${PAYROLL_DAY}th, not payday_day_of_month.`);
  }
  if (page.unsetKinds) warnings.push(`${page.unsetKinds} active bill(s) have no Kind yet; they're placed by the old Ends-year rule.`);

  // ---- Steals paybacks ----
  let hole = null;
  let paybacks = [];
  if (inputs.stealsRows === null || inputs.stealsRows === undefined) {
    warnings.push('No "Steals" tab found -- no paybacks counted.');
  } else {
    const startDate = s.hole_start_date || null;
    hole = actualHole(inputs.stealsRows, { today: inputs.today, startDate });
    paybacks = stealsPaybacks(inputs.stealsRows, { today: inputs.today, startDate, feeRate });
  }
  const nextIso = isoFromDay(p.next);
  paybacks.forEach((i) => { i.rollsThisPeriod = !!i.rollDate && i.rollDate < nextIso; });
  const principal = paybacks.reduce((a, i) => a + i.owed, 0);
  const fees = paybacks.reduce((a, i) => a + i.fee, 0);
  const rolling = paybacks.filter((i) => i.rollsThisPeriod);

  // ---- envelopes + allowances (day-to-day) ----
  const env = typeof inputs.envelopesAt === 'function' ? inputs.envelopesAt(isoFromDay(billsRef)) : null;
  const allowanceFor = env && env.weekOptions && typeof env.weekOptions.allowanceFor === 'function'
    ? env.weekOptions.allowanceFor : null;
  const envSettings = (env && env.settings) || s;
  const allowance = typeof envSettings.weekly_allowance_rp === 'number' ? envSettings.weekly_allowance_rp : null;
  const cycle = cycleOfDay(billsRef);
  const envFunding = env && typeof env.fundingFor === 'function' ? Math.round(env.fundingFor(cycle)) : 0;
  const envItems = env && env.summary
    ? (env.summary.envelopes || [])
      .filter((e) => e.active && e.started && (Number(e.funded) || 0) > 0)
      .map((e) => ({ name: e.name, kind: e.kind, funded: Math.round(e.funded), overridden: !!e.overridden, balance: round(e.balance) }))
    : [];

  const weeks = allowanceWeeks(p.start, p.next, today, weekStartIndex);
  if (allowanceFor === null && allowance === null) warnings.push('Neither daytoday_monthly_rp nor weekly_allowance_rp is set -- allowances count as 0.');
  weeks.forEach((w) => { w.amount = allowanceFor ? allowanceFor(dayFromIso(w.start)) : (allowance || 0); });
  const baseAllow = weeks.reduce((a, w) => a + w.amount, 0);
  const sameWeekly = weeks.length && weeks.every((w) => w.amount === weeks[0].amount) ? weeks[0].amount : null;
  const spreadItems = extraItems.filter((i) => i.spreadWeeks);
  const spreadTotal = spreadItems.reduce((a, l) => a + l.amount, 0);
  const allowTotal = baseAllow + spreadTotal;

  // ---- what's left ----
  const totalIn = (salaryAmount || 0) + extraTotal;
  const committed = billsTotal + stmtTotal + fees + envFunding + allowTotal;
  const left = totalIn - committed;
  const reborrow = left < 0 ? -left : 0;
  const holeBefore = hole ? round(hole.amount) : null;
  const holeAfter = hole ? round(Math.max(0, hole.amount - left)) : null;
  // Same, if the extra income were kept aside instead of used (preview).
  // (Without it, its spread part isn't committed either.)
  const leftWithoutExtra = left - extraTotal + spreadTotal;
  const holeAfterWithoutExtra = hole ? round(Math.max(0, hole.amount - leftWithoutExtra)) : null;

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
    },
    salary,
    extraIncome: { total: round(extraTotal), count: extraItems.length, items: extraItems },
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
      full: round(stmtFull),
      dayToDay: round(stmtDayToDay),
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
    envelopes: {
      cycle,
      cycleLabel: cycleLabel(cycle),
      count: envItems.length,
      total: envFunding,
      pct: pctOf(envFunding, base),
      items: envItems,
    },
    allowances: {
      weekly: sameWeekly,
      derived: !!allowanceFor,
      weekStartDay: s.week_start_day || 'Wednesday',
      count: weeks.length,
      usual: USUAL_WEEKS,
      unusual: weeks.length !== USUAL_WEEKS,
      base: round(baseAllow),
      spread: round(spreadTotal),
      spreadCount: spreadItems.length,
      total: round(allowTotal),
      pct: pctOf(allowTotal, base),
      weeks,
    },
    dayToDay: { total: round(envFunding + allowTotal), pct: pctOf(envFunding + allowTotal, base) },
    committed: round(committed),
    whatsLeft: round(left),
    reborrow: round(reborrow),
    hole: { before: holeBefore, after: holeAfter, change: hole ? holeAfter - holeBefore : null },
    withoutExtra: { whatsLeft: round(leftWithoutExtra), holeAfter: holeAfterWithoutExtra },
    warnings,
  };
}

// GET /api/cashflow-summary?action=payday[&date=YYYY-MM-DD]. The Sheets
// modules are required here, not at the top, so computePayday() can be
// tested in Node without googleapis.
async function handlePayday(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  // Settings, transactions and the bill registry come through
  // fetchBudgetContext(), like every other weekly-budget reader, so the
  // allowances and envelopes match Home.
  const { fetchBudgetContext, fetchStealsRows, getSheetsClient } = require('./sheets');
  const { fetchAccountsForReconcile } = require('./reconcile');
  const sheets = getSheetsClient();
  const today = q.date ? String(q.date) : isoFromDay(jakartaToday());
  const [ctx, { accounts }, stealsRows] = await Promise.all([
    fetchBudgetContext({ asOf: today }),
    fetchAccountsForReconcile(sheets),
    fetchStealsRows(sheets),
  ]);
  const settingsWarnings = ctx.settingsWarnings;
  let result;
  try {
    result = computePayday({
      settings: ctx.settings,
      txRows: ctx.rows,
      ledgerRows: ctx.ledgerRows,
      registry: ctx.billRows,
      accounts,
      stealsRows,
      today,
      envelopesAt: ctx.envelopesAsOf,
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
  USUAL_WEEKS,
  nominalPayday,
  incomeLines,
  findSalary,
  payPeriod,
  stealsPaybacks,
  allowanceWeeks,
  dayToDayOnStatement,
  computePayday,
  handlePayday,
};
