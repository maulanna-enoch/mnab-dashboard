const { fetchInstallmentRows, fetchTransactionRows, fetchSettings, fetchBudgetContext, fetchStealsRows, getSheetsClient, getWriteSheetsClient } = require('./_lib/sheets');
const { endImpacts } = require('./_lib/outlook-impact');
const { withTransactionSteals } = require('./_lib/txn-steals');
const { applyLoans } = require('./_lib/loans');
const { ManageError } = require('./_lib/manage');
const { addBill, updateBill, endBill } = require('./_lib/bills-write');
const { fetchAccountsForReconcile, todayWIBDate } = require('./_lib/reconcile');
const { buildBillsPage, buildCycle, paidOffFor, MAX_CYCLE_OFFSET } = require('./_lib/bills-page');
const { activeInMonth, committedInMonth, currentJakartaMonth, parseMonth, addMonths, monthOf, isOpenEndDate } = require('./_lib/bills');

// Up to Dec 2030 from late 2026 is ~50 months; 72 leaves headroom.
const MAX_COMMITTED_MONTHS = 72;

// GET ?action=registry (WS1) -- every installmentsbills row that has its
// permanent IB-n ID, for the transaction form's "is this a bill?"
// suggestion (see suggestBills in api/_lib/kinds.js). Lives here because
// the 12-function cap is full. WS2 adds kind / starts / ends / totalMonths;
// the Category system (C2) adds category.
async function actionRegistry(res) {
  const rows = await fetchInstallmentRows();
  const bills = rows
    .filter((r) => r.id)
    .map((r) => ({
      id: r.id,
      name: r.name,
      sof: r.sof,
      amount: r.amount,
      isActive: r.isActive,
      isBill: r.isBill,
      kind: r.kind,
      kindSet: r.kindSet,
      dayOfMonth: r.dayOfMonth,
      startsMonth: r.startDate ? monthOf(r.startDate) : null,
      endsMonth: isOpenEndDate(r.endDate) ? null : monthOf(r.endDate),
      totalMonths: r.totalMonths,
      category: r.category, // Category system C2: the bill's category, or null
    }));
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
  res.status(200).json({ bills, updatedAt: new Date().toISOString() });
}

// GET ?action=committed[&from=YYYY-MM][&months=N] (WS2) -- what the
// registry commits in each month: totals overall and per Kind, plus the
// rows. `from` defaults to this Jakarta month, `months` to 1 (max 72).
// This is what WS3 (drop-off timeline, committed as % of salary) and WS6
// (debt projection) read. Lives here because the 12-function cap is full.
async function actionCommitted(req, res) {
  const q = req.query || {};
  const from = q.from ? parseMonth(q.from) : currentJakartaMonth();
  if (!from) {
    res.status(400).json({ error: 'Bad "from": use YYYY-MM, e.g. ?from=2027-01' });
    return;
  }
  const n = q.months === undefined ? 1 : Number(q.months);
  if (!Number.isInteger(n) || n < 1 || n > MAX_COMMITTED_MONTHS) {
    res.status(400).json({ error: `Bad "months": a whole number from 1 to ${MAX_COMMITTED_MONTHS}` });
    return;
  }
  const rows = await fetchInstallmentRows();
  const months = [];
  for (let i = 0; i < n; i += 1) months.push(committedInMonth(rows, addMonths(from, i)));
  const unsetKinds = rows.filter((r) => r.isActive && !r.kindSet).length;
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
  res.status(200).json({ from, months, unsetKinds, updatedAt: new Date().toISOString() });
}

// GET ?action=paid-off -- installments finished in the last 12 months
// (api/_lib/bills-page.js paidOffInstallments), for Home's Paid off banner.
async function actionPaidOff(res) {
  const sheets = getSheetsClient();
  const [registry, txns, { accounts }] = await Promise.all([
    fetchInstallmentRows(),
    fetchTransactionRows(),
    fetchAccountsForReconcile(sheets),
  ]);
  const today = todayWIBDate();
  const paidOff = paidOffFor({ registry, txns, accounts, today });
  const iso = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-${String(today.getUTCDate()).padStart(2, '0')}`;
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
  res.status(200).json({ today: iso, paidOff });
}

// GET ?action=page (WS3) -- everything the Bills page shows, in one
// request: this pay cycle's checklist (bills, installments and card
// statements, each Paid / Due soon / Late), the per-kind sections, recent
// card statements, the drop-off timeline and committed-as-%-of-salary.
// Rules in api/_lib/bills-page.js. Lives here because the 12-function cap
// is full. Optional &offset=N picks another pay cycle for the cycle view
// (see cycleOffset below).
async function actionPage(req, res) {
  const offset = cycleOffset(req, res);
  if (offset === null) return;
  const sheets = getSheetsClient();
  const [registry, txns, { accounts }, settings] = await Promise.all([
    fetchInstallmentRows(),
    fetchTransactionRows(),
    fetchAccountsForReconcile(sheets),
    fetchSettings(sheets),
  ]);
  const salary = settings && settings.values ? settings.values.monthly_salary_rp : null;
  const page = buildBillsPage({ registry, txns, accounts, salary, today: todayWIBDate(), cycleOffset: offset });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...page, updatedAt: new Date().toISOString() });
}

// GET ?action=impact&groups=IB-1,IB-2;IB-7 -- what each group of
// installments ending buys you: the weekly allowance boost and how many
// days sooner the debt-free date gets (api/_lib/outlook-impact.js). Groups
// are separated by ";", IDs inside a group by ",". The Bills page asks
// for it after the page loads (Outlook's drop chips, the celebration), so
// ?action=page and Payday don't pay for the extra reads.
const MAX_IMPACT_GROUPS = 30;
async function actionImpact(req, res) {
  const raw = String((req.query && req.query.groups) || '');
  const groups = raw.split(';').map((g) => g.split(',').map((x) => x.trim()).filter(Boolean)).filter((g) => g.length);
  if (!groups.length || groups.length > MAX_IMPACT_GROUPS || groups.some((g) => g.some((id) => !/^IB-\d+$/.test(id)))) {
    res.status(400).json({ error: `Bad "groups": up to ${MAX_IMPACT_GROUPS} groups of IB-n IDs, e.g. ?groups=IB-1,IB-2;IB-7` });
    return;
  }
  const t = todayWIBDate();
  const today = `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
  const [ctx, logRows] = await Promise.all([fetchBudgetContext({ asOf: today }), fetchStealsRows()]);
  const state = applyLoans(withTransactionSteals(logRows, ctx.stealRows), ctx.billRows, { today });
  const result = endImpacts({
    settings: ctx.settings,
    stealsRows: state.rows,
    loans: state.loans,
    billRows: ctx.billRows,
    isCardRow: ctx.isCardRow,
    billsFor: ctx.billsFor,
    dayToDayFor: ctx.dayToDayFor,
    today,
  }, groups);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...result, today, updatedAt: new Date().toISOString() });
}

// ?offset=N for the cycle view: 0 = the pay cycle today is in, -1 the one
// before, +1 the one after (|N| up to MAX_CYCLE_OFFSET). Writes a 400 and
// returns null when it's bad.
function cycleOffset(req, res) {
  const raw = req.query && req.query.offset;
  if (raw === undefined || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || Math.abs(n) > MAX_CYCLE_OFFSET) {
    res.status(400).json({ error: `Bad "offset": a whole number from -${MAX_CYCLE_OFFSET} to ${MAX_CYCLE_OFFSET}` });
    return null;
  }
  return n;
}

// GET ?action=cycle&offset=N -- just the cycle view for one pay cycle, for
// stepping back and forth on the Bills page without rebuilding the rest.
async function actionCycle(req, res) {
  const offset = cycleOffset(req, res);
  if (offset === null) return;
  const sheets = getSheetsClient();
  const [registry, txns, { accounts }] = await Promise.all([
    fetchInstallmentRows(),
    fetchTransactionRows(),
    fetchAccountsForReconcile(sheets),
  ]);
  const cycle = buildCycle({ registry, txns, accounts, today: todayWIBDate(), offset });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ cycle, updatedAt: new Date().toISOString() });
}

// Registry writes (rules in api/_lib/bills-write.js), all POST:
//   ?action=bill-add    { bill }                         -> { id, rowNumber, bill }
//   ?action=bill-update { id, expected, bill | amount, scope?, from? } -> { id, rowNumber, bill, scope, from, split, pendingUpdated }
//   ?action=bill-end    { id, expected, lastMonth }      -> { id, rowNumber, endsMonth, active }
// bill: { kind, name, sof, amount, dayOfMonth, starts, ends | payments,
// category, remarks }. expected: what the page showed ({ name, sof, amount,
// starts, ends, dayOfMonth }); 409 when the row no longer matches.
const BILL_WRITES = { 'bill-add': addBill, 'bill-update': updateBill, 'bill-end': endBill };
async function actionBillWrite(req, res, action) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: `Use POST for ?action=${action}` });
    return;
  }
  try {
    const result = await BILL_WRITES[action](getWriteSheetsClient(), req.body || {});
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(result);
  } catch (err) {
    if (err instanceof ManageError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    throw err;
  }
}

module.exports = async (req, res) => {
  try {
    const action = req.query && req.query.action;
    if (Object.prototype.hasOwnProperty.call(BILL_WRITES, action)) return await actionBillWrite(req, res, action);
    if (req.query && req.query.action === 'page') return await actionPage(req, res);
    if (req.query && req.query.action === 'paid-off') return await actionPaidOff(res);
    if (req.query && req.query.action === 'impact') return await actionImpact(req, res);
    if (req.query && req.query.action === 'cycle') return await actionCycle(req, res);
    if (req.query && req.query.action === 'registry') return await actionRegistry(res);
    if (req.query && req.query.action === 'committed') return await actionCommitted(req, res);

    const rows = await fetchInstallmentRows();
    const month = currentJakartaMonth();

    let total = 0;
    let activeCount = 0;

    // Installments that pay this month (Starts..Ends cover it).
    for (const r of rows) {
      if (!r.isBill && activeInMonth(r, month)) {
        total += r.amount;
        activeCount += 1;
      }
    }

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate');
    res.status(200).json({
      total,
      activeCount,
      month,
      rowsRead: rows.length,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
