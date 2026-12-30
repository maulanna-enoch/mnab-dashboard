// The Bills page (Debt Exit plan WS3), worked out in one pass so the page
// makes a single request. Pure: no Sheets API, so it's testable in Node.
//
// The page has three views, one question each:
//   cycle        "What do I have to pay before payroll, and what's done?"
//                Only money leaving a cash account: bills paid from cash
//                and card statements. Anything charged to a card is listed
//                inside the statement it lands on, never as its own item,
//                so nothing is counted twice.
//   commitments  "What am I signed up for?" Grouped by how it's paid:
//                from cash, or on each card (with that card's statements).
//   outlook      "When does it get lighter?" Committed (Rp and % of salary)
//                from 3 months back to 9 ahead, and the drop-off timeline
//                that explains it.
//
// Inputs:
//   registry  fetchInstallmentRows() rows (api/_lib/bills.js has the rules)
//   txns      fetchTransactionRows() rows (billId = Source ID, isPending,
//             isTransfer, type, amount > 0, sof, month 'YYYY-MM', date)
//   accounts  fetchAccountsForReconcile() accounts (type, statementDueDay)
//   salary    Settings monthly_salary_rp, or null
//   today     a Jakarta calendar day as a UTC-midnight Date
//
// Pay cycle: pay lands on the 25th (PAYROLL_DAY, same as api/_lib/morning.js
// and public/index.html). "Before payroll" means due on or after the last
// 25th and before the next one.
//
// A registry row is "on a card" when its SOF is a credit card account
// (Accounts Type contains "credit"); otherwise it's paid from cash. Kind
// only decides how a row is described (installments get n/total).
//
// A cash item counts as paid for one due date when a transaction carries
// its Bill ID (Source ID), isn't Pending (an auto-inserted row stays Pending
// until you confirm it), and is dated after the previous due date and before
// the next one -- so an early or a late payment both count. A card item goes
// by its rows' SOF and billing Month instead (see statementContents), the
// same rule as the statement's amount in api/_lib/statements.js.
//
// An unpaid cash bill also carries `payTxn` when that window holds a still-
// Pending auto-insert row: the page's Pay button opens that row (dated
// today) instead of adding a second one, so paying before the due date
// never leaves the auto-insert behind as a duplicate.
//
// Every date out of here is 'YYYY-MM-DD'; every month is 'YYYY-MM'.

const { activeInMonth, inDateRange, committedInMonth, isOpenEndDate, monthOf, addMonths, totalMonths, installmentNumber,
  KIND_INSTALLMENT } = require('./bills');
const { statementsFor, isCreditCardType, isCovered, STATEMENT_CLOSE_DAY, STATUS_OPEN, STATUS_BILLED, STATUS_PAID } = require('./statements');

const PAYROLL_DAY = 25;
const DUE_SOON_DAYS = 3;
const MISMATCH_TOLERANCE = 0.5;
const COMMITTED_BACK = 3; // months before this one
const COMMITTED_AHEAD = 9; // months after this one
const DROP_OFF_MONTHS = 60; // about five years ahead, past 2030
const STATEMENT_HISTORY = 3; // open statement + the two before it
const PAID_OFF_MONTHS = 12; // how far back Outlook lists finished installments
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const STATUS_LATE = 'late';
const STATUS_DUE_SOON = 'due-soon';
const STATUS_UPCOMING = 'upcoming';
const STATUS_PAID_ITEM = 'paid';
const STATUS_CHARGED = 'charged';
const STATUS_EXPECTED = 'expected';
const STATUS_INSERTED = 'inserted'; // a still-Pending auto-insert row is on the statement
const STATUS_OPEN_STATEMENT = 'open';

// How far the Cycle view can step back or ahead from the current pay cycle.
const MAX_CYCLE_OFFSET = 12;

function utcDay(y, m0, d) {
  return new Date(Date.UTC(y, m0, d));
}

function clampedDay(y, m0, d) {
  const last = utcDay(y, m0 + 1, 0).getUTCDate();
  return utcDay(y, m0, Math.min(d, last));
}

function iso(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function parseIsoDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  return m ? utcDay(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function monthsBetween(fromMonth, toMonth) {
  const [fy, fm] = fromMonth.split('-').map(Number);
  const [ty, tm] = toMonth.split('-').map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

function sameName(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

// The pay cycle `today` is in: [start, payroll). `offset` steps whole
// cycles back (negative) or ahead (positive) from it.
function payCycle(today, offset = 0) {
  const y = today.getUTCFullYear();
  const m0 = today.getUTCMonth() + (Number(offset) || 0);
  const start = today.getUTCDate() >= PAYROLL_DAY ? utcDay(y, m0, PAYROLL_DAY) : utcDay(y, m0 - 1, PAYROLL_DAY);
  const payroll = utcDay(start.getUTCFullYear(), start.getUTCMonth() + 1, PAYROLL_DAY);
  return { start, payroll };
}

// The one occurrence of `day` (clamped to month length) in [start, payroll).
function dueDateInCycle(day, cycle) {
  const d = Math.max(1, Math.min(Number(day) || 1, 31));
  const a = clampedDay(cycle.start.getUTCFullYear(), cycle.start.getUTCMonth(), d);
  if (a >= cycle.start && a < cycle.payroll) return a;
  const b = clampedDay(cycle.payroll.getUTCFullYear(), cycle.payroll.getUTCMonth(), d);
  return b >= cycle.start && b < cycle.payroll ? b : null;
}

// The occurrence of `day` (of the month) closest to `date`.
function nearestCharge(date, day) {
  const d = Math.max(1, Math.min(Number(day) || 1, 31));
  return [-1, 0, 1].map((k) => clampedDay(date.getUTCFullYear(), date.getUTCMonth() + k, d))
    .reduce((best, x) => (Math.abs(x - date) < Math.abs(best - date) ? x : best));
}

// How many months after its charge a card row lands on a statement (0 or
// 1, rarely 2). Read from the bill's own transactions: the newest one that
// has both a date and a billing Month gives Month − month of the charge date
// it's nearest to (not of its own date: a day-1 bill posted on 30 Dec is
// January's charge). With no
// such transaction, falls back to the closing-day rule (day 13+ → next
// month). Outlook counts card rows in the statement month, the month the
// money actually leaves (a cicilan charged on the 16th of its last month is
// still paid with next month's statement).
function statementLag(r, txnsByBill) {
  const list = r.id ? txnsByBill.get(String(r.id).trim().toUpperCase()) || [] : [];
  const known = list.filter((t) => t.date && /^\d{4}-\d{2}$/.test(String(t.month || '')))
    .sort((a, b) => b.date - a.date);
  if (known.length) {
    const lag = monthsBetween(monthOf(nearestCharge(known[0].date, r.dayOfMonth)), known[0].month);
    if (lag >= 0 && lag <= 2) return lag;
  }
  return (Number(r.dayOfMonth) || 1) <= STATEMENT_CLOSE_DAY ? 0 : 1;
}

function dueStatus(dueDate, today, paid) {
  if (paid) return STATUS_PAID_ITEM;
  if (today > dueDate) return STATUS_LATE;
  if ((dueDate - today) / MS_PER_DAY <= DUE_SOON_DAYS) return STATUS_DUE_SOON;
  return STATUS_UPCOMING;
}

function indexTxnsByBill(txns) {
  const byBill = new Map();
  txns.forEach((t) => {
    if (!t.billId || !t.date) return;
    const key = String(t.billId).trim().toUpperCase();
    if (!byBill.has(key)) byBill.set(key, []);
    byBill.get(key).push(t);
  });
  return byBill;
}

// Confirmed payments for one occurrence of a row. A payment can sit inside
// two occurrences' windows (after the previous one and before the next):
// paying on 30 Nov for a bill due 1 Dec is also within 1 Nov's window. So
// payments are handed out in date order, each to the nearest occurrence
// whose window holds it and that isn't covered yet (a tie goes to the
// earlier one); only when every candidate is covered does it go to the
// nearest anyway. That way each payment counts once, an early or a late
// payment still lands on the due date it was for, and a bill paid in parts
// collects all of them.
const ASSIGN_SPAN = 3; // occurrences either side of `date` taken into account
function assignedPayments(list, r, date) {
  const y = date.getUTCFullYear();
  const m0 = date.getUTCMonth();
  const occ = [];
  for (let k = -ASSIGN_SPAN; k <= ASSIGN_SPAN; k += 1) occ.push(clampedDay(y, m0 + k, r.dayOfMonth));
  const paid = occ.map(() => 0);
  const got = occ.map(() => []);
  const lo = occ[1];
  const hi = occ[occ.length - 2];
  list
    .filter((t) => !t.isPending && t.date > lo && t.date < hi)
    .sort((a, b) => a.date - b.date)
    .forEach((t) => {
      const cands = [];
      for (let i = 1; i < occ.length - 1; i += 1) {
        if (t.date > occ[i - 1] && t.date < occ[i + 1]) cands.push(i);
      }
      if (!cands.length) return;
      cands.sort((a, b) => Math.abs(t.date - occ[a]) - Math.abs(t.date - occ[b]) || a - b);
      const open = cands.find((i) => !isCovered(paid[i], r.amount));
      const i = open !== undefined ? open : cands[0];
      paid[i] += Number(t.amount) || 0;
      got[i].push(t);
    });
  return got[ASSIGN_SPAN];
}

// A row's transactions around one due (or charge) date. { done: confirmed
// payments assigned to this occurrence (see assignedPayments), pending:
// whether a still-Pending row sits after the previous occurrence and before
// the next, pendingRows: those rows, newest first, scheduled: confirmed
// payments dated after `today`, newest first }.
//
// `today` is given only for cash bills: a confirmed payment dated ahead
// (an auto-insert moved to the day you mean to pay) hasn't happened yet,
// so it's `scheduled`, not `done`, and the bill isn't Paid until that day.
// Card items leave it out: a row on the card counts as charged whatever
// its date, because it's already in the statement's amount.
function matchAround(txnsByBill, r, date, today = null) {
  if (!r.id) return { done: [], pending: false, scheduled: [] };
  const list = txnsByBill.get(String(r.id).trim().toUpperCase()) || [];
  const prev = clampedDay(date.getUTCFullYear(), date.getUTCMonth() - 1, r.dayOfMonth);
  const next = clampedDay(date.getUTCFullYear(), date.getUTCMonth() + 1, r.dayOfMonth);
  const pendingRows = list.filter((t) => t.isPending && t.date > prev && t.date < next).sort((a, b) => b.date - a.date);
  const assigned = assignedPayments(list, r, date);
  const done = today ? assigned.filter((t) => t.date <= today) : assigned;
  const scheduled = today ? assigned.filter((t) => t.date > today).sort((a, b) => b.date - a.date) : [];
  return { done, pending: pendingRows.length > 0, pendingRows, scheduled };
}

// A row InstallmentsBills.gs put in ahead of the due date and nobody has
// confirmed, split or matched yet: only a forecast, so a new amount may
// rewrite it. Anything else (a Pending bank email linked to the bill, a
// split row) is a real charge and is never touched.
function isAutoInsert(t) {
  return !!t.isPending && t.type === 'Expense' && !t.isTransfer && !t.paymentId && !t.inboxId && !t.isReconciled
    && /^auto-insert/i.test(String(t.notes || '').trim());
}

// The month ('YYYY-MM') of the occurrence a transaction is nearest to.
const occurrenceMonth = (r, t) => monthOf(nearestCharge(t.date, r.dayOfMonth));

// A bill's auto-insert rows for occurrences from `from` on (all: no `from`).
// `list`: the bill's own transactions.
function autoInsertsFrom(r, list, from = null) {
  return list.filter((t) => t.date && isAutoInsert(t) && (!from || occurrenceMonth(r, t) >= from));
}

// The first `count` months a new amount can still apply to: from `from` on,
// inside the row's Starts..Ends, with no real payment for that occurrence.
// An auto-insert row doesn't count as paid: the auto-copy adds it up to a
// month early, and counting it pushed every new amount a month too far.
const OPEN_MONTHS_SCAN = 36;
function openMonths(r, list, from, count = 1) {
  const row = { ...r, dayOfMonth: r.dayOfMonth || 1 };
  const real = list.filter((t) => t.date).map((t) => ({ ...t, isPending: isAutoInsert(t) }));
  const starts = r.startDate ? monthOf(r.startDate) : null;
  const ends = isOpenEndDate(r.endDate) ? null : monthOf(r.endDate);
  const out = [];
  let m = starts && starts > from ? starts : from;
  for (let i = 0; i < OPEN_MONTHS_SCAN && out.length < count; i += 1, m = addMonths(m, 1)) {
    if (ends && m > ends) break;
    const [y, mm] = m.split('-').map(Number);
    if (!assignedPayments(real, row, clampedDay(y, mm - 1, row.dayOfMonth)).length) out.push(m);
  }
  return out;
}

// The row that carries `r` on with a new amount: same name and account,
// starting the month after `r` ends (what updateBill() writes).
function continuationOf(r, rows) {
  if (isOpenEndDate(r.endDate)) return null;
  const next = addMonths(monthOf(r.endDate), 1);
  return rows.find((x) => x !== r && x.isActive && x.startDate && monthOf(x.startDate) === next
    && sameName(x.name, r.name) && sameName(x.sof, r.sof)
    && (x.kind === KIND_INSTALLMENT) === (r.kind === KIND_INSTALLMENT)) || null;
}

// A Pending row in the shape /api/transactions-list returns, so the page can
// hand it straight to TransactionForm.open() as an edit.
function editableTxn(t) {
  return {
    rowNumber: t.rowNumber,
    payee: t.payee,
    type: t.type,
    sof: t.sof,
    date: t.date ? iso(t.date) : null,
    month: t.month,
    cleared: t.isCleared ? 'Cleared' : 'Uncleared',
    amount: t.amount,
    notes: t.notes,
    pending: true,
    transfer: t.isTransfer,
    paymentId: t.paymentId,
    kind: t.storedKind,
    kindRule: t.storedKindRule,
    billId: t.billId,
  };
}

// What every view says about a registry row, whatever the date.
function baseItem(r, thisMonth) {
  const item = {
    id: r.id,
    name: r.name,
    kind: r.kind,
    sof: r.sof,
    amount: r.amount,
    dayOfMonth: r.dayOfMonth,
    endsMonth: isOpenEndDate(r.endDate) ? null : monthOf(r.endDate),
  };
  // For the edit sheet on Commitments.
  item.start = r.startDate ? monthOf(r.startDate) : null;
  item.category = r.category || null;
  item.remarks = r.remarks || '';
  // Not started yet: payments left count from Starts, not from now.
  const startsMonth = item.start;
  if (startsMonth && startsMonth > thisMonth) item.startsMonth = startsMonth;
  if (r.kind === KIND_INSTALLMENT) {
    item.installment = installmentNumber(r, thisMonth);
    item.totalMonths = totalMonths(r);
    const from = item.startsMonth || thisMonth;
    const left = item.endsMonth ? Math.max(0, monthsBetween(from, item.endsMonth) + 1) : null;
    item.paymentsLeft = left;
    item.remainingTotal = left !== null ? left * r.amount : null;
  }
  return item;
}

function withPayment(item, r, match, due) {
  if (match.done.length) {
    const paid = match.done.reduce((s, t) => s + (Number(t.amount) || 0), 0);
    item.paidAmount = paid;
    item.paidDate = iso(match.done.map((t) => t.date).sort((a, b) => b - a)[0]);
    // Short by a few rupiah is just paid (isCovered); overpaid still shows.
    item.mismatch = !isCovered(paid, r.amount) || paid - r.amount >= MISMATCH_TOLERANCE;
  } else {
    item.awaitingConfirm = match.pending;
    if (match.pendingRows && match.pendingRows.length) item.payTxn = editableTxn(match.pendingRows[0]);
    // A one-off amount for this payment sits on its auto-insert row.
    const auto = (match.pendingRows || []).find((t) => isAutoInsert(t) && +nearestCharge(t.date, r.dayOfMonth) === +due);
    if (auto && auto.amount > 0 && Math.abs(auto.amount - r.amount) >= MISMATCH_TOLERANCE) {
      item.usualAmount = r.amount;
      item.amount = auto.amount;
    }
    if (match.scheduled && match.scheduled.length) {
      // Dated ahead: Pay opens that row (dated today) rather than adding a
      // second payment; a still-Pending row, if any, takes precedence.
      const s = match.scheduled[0];
      item.scheduledDate = iso(s.date);
      item.scheduledAmount = match.scheduled.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
      if (!item.payTxn) item.payTxn = { ...editableTxn(s), pending: false };
    }
  }
  return item;
}

// Does registry row `r` count in `month`? An active row: when the month is
// inside its Starts..Ends. A switched-off row (is_active FALSE) is usually
// one switched off after its last payment was charged, so it still counts
// in a month inside its Starts..Ends when either
//   - it's the Ends month and that month's charge date has passed (the
//     final payment), or
//   - a transaction with its Bill ID is dated around that month's charge.
// A row switched off early (paid off, cancelled) has neither, so it drops
// out of every month it no longer charges, past and future.
function countsInMonth(r, month, ctx) {
  if (r.isActive) return activeInMonth(r, month);
  if (!inDateRange(r, month)) return false;
  const [y, m] = month.split('-').map(Number);
  const charge = clampedDay(y, m - 1, r.dayOfMonth || 1);
  if (!isOpenEndDate(r.endDate) && monthOf(r.endDate) === month && charge <= ctx.today) return true;
  if (!r.dayOfMonth) return false;
  const match = matchAround(ctx.txnsByBill, r, charge);
  return match.done.length > 0 || match.pending;
}

// Rows from fetchTransactionRows(), shaped the way statementFor() reads
// them (amount signed like Total: Income negative).
function statementRows(txns) {
  return txns.map((t) => ({
    sof: t.sof,
    month: t.month,
    type: t.type,
    isTransfer: t.isTransfer,
    amount: t.type === 'Income' ? -(Number(t.amount) || 0) : (Number(t.amount) || 0),
  }));
}

// The card items that land on `card`'s statement for `month`.
//
// This must agree with the statement's own amount, which sums rows by SOF
// and Month (statements.js). So an item is on the statement when
//   - rows with its Bill ID are filed there (same SOF and Month): charged,
//     or inserted while they're all still Pending. `onStatement` is what
//     they add up to; they're already in the statement's amount; or
//   - nothing is filed yet and its charge for this statement (statementLag
//     months earlier) counts in the registry: expected. An open statement
//     always lists it, so a bill never goes missing from an estimate
//     because one of its rows was filed on another month or card. A closed
//     one skips a charge that's filed on another statement.
// Matching by charge date alone let last month's row stand in for this
// month's, so the item looked charged but was in no amount.
//
// `cardRows` includes switched-off rows; countsInMonth() keeps the ones
// still charged to this statement (e.g. an installment's last payment).
const SAME_CHARGE_DAYS = 10; // a row this close to a charge date is that charge
function statementContents(cardRows, card, month, ctx, isOpen) {
  const items = [];
  const [y, m] = month.split('-').map(Number);
  const onThis = (t) => sameName(t.sof, card) && t.month === month;
  cardRows.forEach((r) => {
    if (!r.dayOfMonth) return;
    const rows = (r.id ? ctx.txnsByBill.get(String(r.id).trim().toUpperCase()) || [] : [])
      .filter((t) => !(t.isTransfer && t.type === 'Income')); // payments aren't charges
    const filed = rows.filter(onThis);
    const signed = (t) => (t.type === 'Income' ? -1 : 1) * (Number(t.amount) || 0);
    const onStatement = Math.round(filed.reduce((sum, t) => sum + signed(t), 0) * 100) / 100;
    const charge = clampedDay(y, m - 1 - statementLag(r, ctx.txnsByBill), r.dayOfMonth);
    const chargeMonth = monthOf(charge);
    let item;
    if (onStatement > 0) {
      const confirmed = filed.filter((t) => !t.isPending);
      item = baseItem(r, chargeMonth);
      item.onStatement = onStatement;
      item.chargeDate = iso(filed.reduce((d, t) => (t.date > d ? t.date : d), filed[0].date));
      item.mismatch = Math.abs(onStatement - r.amount) >= MISMATCH_TOLERANCE;
      item.status = confirmed.length ? STATUS_CHARGED : STATUS_INSERTED;
      if (confirmed.length) item.paidAmount = onStatement;
      else item.awaitingConfirm = true;
    } else {
      if (!countsInMonth(r, chargeMonth, ctx)) return;
      const elsewhere = !isOpen && rows.some((t) => t.sof && t.month && !onThis(t)
        && Math.abs(t.date - charge) <= SAME_CHARGE_DAYS * MS_PER_DAY);
      if (elsewhere) return;
      item = baseItem(r, chargeMonth);
      item.chargeDate = iso(charge);
      item.status = STATUS_EXPECTED;
    }
    items.push(item);
  });
  return items.sort((a, b) => a.chargeDate.localeCompare(b.chargeDate));
}

// Active registry rows the page can't place, with why. A row with no Day
// of Month never shows up in a pay cycle; an Installment (set, or the
// fallback for a blank Kind with no 2099 Ends) without both Starts and
// Ends never counts in any month.
function needsAttention(active) {
  const out = [];
  active.forEach((r) => {
    const reasons = [];
    if (!r.dayOfMonth) reasons.push('no Day of Month, so it never shows in a pay cycle');
    if (!r.isBill && (!r.startDate || !r.endDate)) {
      reasons.push(r.kindSet
        ? 'an Installment needs both Starts and Ends'
        : 'no Kind and no Starts/Ends, so it reads as an Installment that never runs; set Kind to Cash bill or Card bill');
    } else if (!r.kindSet) {
      reasons.push('no Kind set');
    }
    if (reasons.length) out.push({ id: r.id, name: r.name, reasons });
  });
  return out;
}

// One pay cycle's checklist. offset 0 is the cycle `today` is in; -1 the one
// before, +1 the one after, and so on. The same rules apply to every cycle,
// so a past cycle reads as what was paid (or missed) and a future one as
// what's coming:
//   - cash bills due in the cycle, from every registry row that counts in
//     that month (countsInMonth: switched-off rows stay in the months they
//     were still charged);
//   - card statements due in the cycle (or closing in it, with no Statement
//     Due Day). A statement still open (before its 12th close) is shown as
//     an estimate: what's charged to it so far plus the registry items
//     expected on it that haven't been charged yet, and never less than
//     the items listed on it -- day-to-day card spending still to come
//     isn't in it;
//   - only the current cycle also carries an earlier statement that is
//     still unpaid, so a past cycle doesn't keep relisting it.
// `paidTotal` is what was actually paid against the cycle's items.
function buildCycle({ registry, txns, accounts, today, offset = 0, ctx = null }) {
  const off = Math.max(-MAX_CYCLE_OFFSET, Math.min(MAX_CYCLE_OFFSET, Math.trunc(Number(offset) || 0)));
  const cycle = payCycle(today, off);
  const c = ctx || { txnsByBill: indexTxnsByBill(txns), today };
  const cards = accounts.filter((a) => isCreditCardType(a.type));
  const cardOf = (sof) => cards.find((k) => sameName(k.name, sof)) || null;
  const cashRows = registry.filter((r) => !cardOf(r.sof));

  // Statements due (or closing) in this cycle come from the payroll month
  // or the one before; the current cycle also looks back two more for
  // anything overdue.
  const statements = statementsFor(statementRows(txns), accounts, { toMonth: monthOf(cycle.payroll), months: 4, today });

  const pay = [];
  cashRows.forEach((r) => {
    const due = r.dayOfMonth ? dueDateInCycle(r.dayOfMonth, cycle) : null;
    if (!due || !countsInMonth(r, monthOf(due), c)) return;
    const item = withPayment(baseItem(r, monthOf(due)), r, matchAround(c.txnsByBill, r, due, c.today), due);
    item.type = 'bill';
    item.dueDate = iso(due);
    item.status = dueStatus(due, today, item.paidAmount !== undefined);
    if (off !== 0) delete item.payTxn; // Pay only from the current cycle
    pay.push(item);
  });
  cards.forEach((card) => {
    const cardRows = registry.filter((r) => sameName(r.sof, card.name));
    statements.filter((s) => sameName(s.card, card.name)).forEach((s) => {
      const isOpen = s.status === STATUS_OPEN;
      if (!isOpen && s.status !== STATUS_BILLED && s.status !== STATUS_PAID) return;
      // In the list when it's due in this cycle, or (current cycle only)
      // overdue and unpaid. With no Statement Due Day: when it closes in
      // this cycle, or (current cycle only) is still unpaid.
      const due = parseIsoDay(s.dueDate);
      const close = parseIsoDay(s.closeDate);
      const closesInCycle = close >= cycle.start && close < cycle.payroll;
      const inCycle = due
        ? due >= cycle.start && due < cycle.payroll
        : closesInCycle || (off === 0 && s.status === STATUS_BILLED);
      const overdueUnpaid = off === 0 && !!due && due < cycle.start && s.status === STATUS_BILLED;
      if (!inCycle && !overdueUnpaid) return;
      // All rows on the card, switched-off ones included: statementContents
      // decides which of those were still charged to this statement.
      const contents = statementContents(cardRows, s.card, s.month, c, isOpen);
      let amount = s.amount;
      let estimated = false;
      let expectedAmount = 0;
      if (isOpen) {
        // Only items with no row on the card yet: charged and inserted ones
        // are already in s.amount.
        expectedAmount = contents.filter((i) => i.status === STATUS_EXPECTED).reduce((sum, i) => sum + i.amount, 0);
        // Never below the bills listed on it: a refund or credit can pull
        // the charges so far under them, but the bills are still coming.
        const listed = contents.reduce((sum, i) => sum + (i.onStatement !== undefined ? i.onStatement : i.amount), 0);
        amount = Math.round(Math.max(Math.max(0, s.amount) + expectedAmount, listed) * 100) / 100;
        estimated = true;
      }
      if (isOpen && amount <= 0.5 && !s.paid) return; // nothing on it yet, nothing expected
      pay.push({
        type: 'statement',
        name: `${s.card} statement`,
        sof: s.card,
        statementMonth: s.month,
        amount,
        chargedSoFar: isOpen ? s.amount : undefined,
        expectedAmount: isOpen ? expectedAmount : undefined,
        estimated,
        paidAmount: s.paid,
        remaining: s.status === STATUS_PAID ? 0 : Math.max(0, Math.round((amount - s.paid) * 100) / 100),
        dueDate: s.dueDate,
        closeDate: s.closeDate,
        status: s.status === STATUS_PAID ? STATUS_PAID_ITEM
          : isOpen ? STATUS_OPEN_STATEMENT
            : (due ? dueStatus(due, today, false) : STATUS_UPCOMING),
        contents,
      });
    });
  });
  // Unpaid first (late, due soon, upcoming, still-open statements; then by
  // due date), paid last.
  const order = { [STATUS_LATE]: 0, [STATUS_DUE_SOON]: 1, [STATUS_UPCOMING]: 2, [STATUS_OPEN_STATEMENT]: 3, [STATUS_PAID_ITEM]: 4 };
  pay.sort((a, b) => order[a.status] - order[b.status] || String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999')));
  const unpaid = pay.filter((i) => i.status !== STATUS_PAID_ITEM);
  const leftToPay = unpaid.reduce((s, i) => s + (i.type === 'statement' ? i.remaining : i.amount), 0);
  const paidTotal = pay.reduce((s, i) => s + (Number(i.paidAmount) || 0), 0);
  const when = cycle.payroll <= today ? 'past' : cycle.start > today ? 'future' : 'current';

  return {
    offset: off,
    minOffset: -MAX_CYCLE_OFFSET,
    maxOffset: MAX_CYCLE_OFFSET,
    when,
    start: iso(cycle.start),
    payroll: iso(cycle.payroll),
    leftToPay,
    paidTotal,
    estimatedCount: pay.filter((i) => i.estimated && i.status !== STATUS_PAID_ITEM).length,
    unpaidCount: unpaid.length,
    lateCount: pay.filter((i) => i.status === STATUS_LATE).length,
    paidCount: pay.length - unpaid.length,
    items: pay,
  };
}

// Installments whose last payment has happened, newest first, back
// PAID_OFF_MONTHS. Card rows are done once the final charge date has passed
// (it's on the statement whatever its date); cash rows once the final
// payment is recorded, or the month after it. A row that only ended because
// its amount changed (a new row with the same name and SOF starts the next
// month) isn't paid off: its months and total roll into the row that
// carries on. { id, name, sof, onCard, amount, totalMonths, totalPaid,
// finishedOn 'YYYY-MM-DD' (final charge or payment), lastPaidMonth,
// freedFrom }.
function paidOffInstallments({ registry, today, ctx, counts, onCard, lastPaidMonth }) {
  const cutoff = utcDay(today.getUTCFullYear(), today.getUTCMonth() - PAID_OFF_MONTHS, today.getUTCDate());
  const thisMonth = monthOf(today);
  const isInstallment = (r) => r.kind === KIND_INSTALLMENT && r.startDate && !isOpenEndDate(r.endDate);
  const continuesAs = (r) => registry.find((x) => x !== r && isInstallment(x) && sameName(x.name, r.name)
    && sameName(x.sof, r.sof) && monthOf(x.startDate) === addMonths(monthOf(r.endDate), 1));
  const predecessor = (r) => registry.find((x) => x !== r && isInstallment(x) && continuesAs(x) === r);
  const out = [];
  registry.forEach((r) => {
    if (!isInstallment(r) || continuesAs(r)) return;
    const ends = monthOf(r.endDate);
    if (!counts(r, ends)) return;
    const [y, m] = ends.split('-').map(Number);
    const finalCharge = clampedDay(y, m - 1, r.dayOfMonth || 1);
    let finishedOn = finalCharge;
    if (onCard(r)) {
      if (finalCharge > today) return;
    } else {
      const match = matchAround(ctx.txnsByBill, r, finalCharge, today);
      if (match.done.length) finishedOn = match.done.reduce((d, t) => (t.date > d ? t.date : d), match.done[0].date);
      else if (ends >= thisMonth) return;
    }
    if (finishedOn < cutoff) return;
    let months = totalMonths(r) || 0;
    let paid = months * r.amount;
    for (let p = predecessor(r), guard = 0; p && guard < 24; p = predecessor(p), guard += 1) {
      const n = totalMonths(p) || 0;
      months += n;
      paid += n * p.amount;
    }
    const last = lastPaidMonth(r);
    out.push({
      id: r.id,
      name: r.name,
      sof: r.sof,
      onCard: onCard(r),
      amount: r.amount,
      totalMonths: months || null,
      totalPaid: months ? paid : null,
      finishedOn: iso(finishedOn),
      lastPaidMonth: last,
      freedFrom: addMonths(last, 1),
    });
  });
  return out.sort((a, b) => b.finishedOn.localeCompare(a.finishedOn));
}

// paidOffInstallments() without the rest of the page: for Home's banner
// (installments-summary ?action=paid-off) and the paid-off push. Same
// timing as Outlook (statementLag, countsInMonth).
function paidOffFor({ registry, txns, accounts, today }) {
  const ctx = { txnsByBill: indexTxnsByBill(txns), today };
  const cards = accounts.filter((a) => isCreditCardType(a.type));
  const onCard = (r) => cards.some((c) => sameName(c.name, r.sof));
  const counts = (r, month) => countsInMonth(r, month, ctx);
  const lastPaidMonth = (r) => addMonths(monthOf(r.endDate), onCard(r) ? statementLag(r, ctx.txnsByBill) : 0);
  return paidOffInstallments({ registry, today, ctx, counts, onCard, lastPaidMonth });
}

// The key a finished installment is celebrated, pushed and linked by.
function paidOffKey(i) {
  return `${i.id || i.name}|${i.finishedOn}`;
}

function buildBillsPage({ registry, txns, accounts, salary, today, cycleOffset = 0 }) {
  const thisMonth = monthOf(today);
  const ctx = { txnsByBill: indexTxnsByBill(txns), today };
  const cards = accounts.filter((a) => isCreditCardType(a.type));
  const cardOf = (sof) => cards.find((c) => sameName(c.name, sof)) || null;
  const active = registry.filter((r) => r.isActive);
  const cashRows = active.filter((r) => !cardOf(r.sof));
  const rowsOnCard = (card) => active.filter((r) => sameName(r.sof, card.name));

  // ---- statements per card: the open one and the two before it ----
  // (for Commitments). The open statement is this month's until the 12th
  // closes it, then next month's.
  const openMonth = today.getUTCDate() <= STATEMENT_CLOSE_DAY ? thisMonth : addMonths(thisMonth, 1);
  const statements = statementsFor(statementRows(txns), accounts, { toMonth: openMonth, months: STATEMENT_HISTORY, today });

  // ---- cycle: cash bills due before payroll + card statements ----
  const cycleView = buildCycle({ registry, txns, accounts, today, offset: cycleOffset, ctx });

  // ---- commitments: from cash, and on each card ----
  // Rows that start later (just added, or a new amount from next month) are
  // listed too, marked startsMonth, but the /mo totals count this month's
  // rows only, so an amount change isn't counted twice.
  const runningNow = (r) => activeInMonth(r, thisMonth) || activeInMonth(r, addMonths(thisMonth, 1));
  const startsLater = (r) => !!r.startDate && monthOf(r.startDate) > thisMonth && activeInMonth(r, monthOf(r.startDate));
  const listed = (r) => runningNow(r) || startsLater(r);
  const monthlyOf = (items) => items.reduce((s, i) => s + (i.startsMonth ? 0 : i.amount), 0);
  const byDay = (a, b) => (a.startsMonth || '').localeCompare(b.startsMonth || '') || (a.dayOfMonth || 99) - (b.dayOfMonth || 99);
  // lastCharged: the latest month with a transaction for the bill, so End
  // can suggest "this month" once it's been charged, else last month.
  const commitmentItem = (r) => {
    const item = baseItem(r, thisMonth);
    const list = r.id ? ctx.txnsByBill.get(String(r.id).trim().toUpperCase()) || [] : [];
    item.lastCharged = list.reduce((m, t) => { const x = monthOf(t.date); return !m || x > m ? x : m; }, null);
    // For the amount choices: the next two months without a payment, and
    // whether the first one's auto-insert row is there to hold a one-off.
    item.openMonths = openMonths(r, list, thisMonth, 2);
    item.canOnce = !!item.openMonths.length && autoInsertsFrom(r, list).some((t) => occurrenceMonth(r, t) === item.openMonths[0]);
    return item;
  };
  // A changed amount is two registry rows but one bill: the later row hangs
  // off the current one as `next`. The figures shown (last month, payments,
  // what's left) cover both; rowEndsMonth / rowTotalMonths keep the row's
  // own, which edits need.
  const asBills = (rows) => {
    const list = rows.filter(listed);
    const items = new Map(list.map((r) => [r, commitmentItem(r)]));
    const later = new Set();
    list.slice().sort((a, b) => (a.startDate || 0) - (b.startDate || 0)).reverse().forEach((r) => {
      const cont = continuationOf(r, list);
      if (!cont || later.has(cont)) return;
      later.add(cont);
      const item = items.get(r);
      const n = items.get(cont);
      item.next = n;
      item.rowEndsMonth = item.endsMonth;
      item.endsMonth = n.endsMonth;
      if (r.kind === KIND_INSTALLMENT) {
        item.rowTotalMonths = item.totalMonths;
        item.totalMonths = (item.totalMonths || 0) + (n.totalMonths || 0);
        item.paymentsLeft = (item.paymentsLeft || 0) + (n.paymentsLeft || 0);
        item.remainingTotal = (item.remainingTotal || 0) + (n.remainingTotal || 0);
      }
    });
    return list.filter((r) => !later.has(r)).map((r) => items.get(r)).sort(byDay);
  };
  const fromCash = asBills(cashRows);
  const onCards = cards.map((card) => {
    const items = asBills(rowsOnCard(card));
    return {
      card: card.name,
      statementDueDay: card.statementDueDay,
      monthly: monthlyOf(items),
      items,
      statements: statements.filter((s) => sameName(s.card, card.name) && (s.chargeCount || s.paymentCount)),
    };
  }).filter((c) => c.items.length || c.statements.length);

  // ---- outlook: committed as % of salary + what ends when ----
  // Switched-off rows count in the months they were still charged, the
  // same rule as statement contents (countsInMonth). A card row counts in
  // the month of the statement its charge lands on, a cash row in its own.
  const counts = (r, month) => countsInMonth(r, month, ctx);
  const onCard = (r) => !!cardOf(r.sof);
  const lags = new Map();
  const lagOf = (r) => {
    if (!onCard(r)) return 0;
    if (!lags.has(r)) lags.set(r, statementLag(r, ctx.txnsByBill));
    return lags.get(r);
  };
  const paidIn = (r, month) => counts(r, addMonths(month, -lagOf(r)));
  const lastPaidMonth = (r) => {
    const ends = monthOf(r.endDate);
    return addMonths(ends, lagOf(r));
  };
  const committed = [];
  for (let i = -COMMITTED_BACK; i <= COMMITTED_AHEAD; i += 1) {
    const c = committedInMonth(registry, addMonths(thisMonth, i), paidIn);
    committed.push({
      month: c.month,
      offset: i, // months from this one: <0 past, 0 this month
      total: c.total,
      pctOfSalary: salary ? Math.round((c.total / salary) * 1000) / 10 : null,
    });
  }
  const horizon = addMonths(thisMonth, DROP_OFF_MONTHS);
  const groups = new Map();
  registry.forEach((r) => {
    if (isOpenEndDate(r.endDate)) return;
    if (!counts(r, monthOf(r.endDate))) return; // e.g. an installment missing Starts, or switched off early
    const ends = lastPaidMonth(r);
    if (ends < thisMonth || ends > horizon) return;
    // Carried on at a new amount: only a decrease frees anything, and only
    // the difference (no id: the bill itself doesn't end).
    const cont = continuationOf(r, registry);
    const amount = cont ? r.amount - cont.amount : r.amount;
    if (cont && amount <= 0) return;
    if (!groups.has(ends)) groups.set(ends, { endsMonth: ends, freedFrom: addMonths(ends, 1), amount: 0, items: [] });
    const g = groups.get(ends);
    g.amount += amount;
    g.items.push({ id: cont ? null : r.id, name: r.name, kind: r.kind, sof: r.sof, amount, lower: !!cont });
  });
  let freed = 0;
  const dropOff = Array.from(groups.values())
    .sort((a, b) => a.endsMonth.localeCompare(b.endsMonth))
    .map((g) => {
      freed += g.amount;
      const pct = salary ? Math.round((g.amount / salary) * 1000) / 10 : null;
      return { ...g, freedTotal: freed, pctOfSalary: pct };
    });

  const paidOff = paidOffInstallments({ registry, today, ctx, counts, onCard, lastPaidMonth });

  return {
    today: iso(today),
    cycle: cycleView,
    commitments: {
      fromCash,
      fromCashMonthly: monthlyOf(fromCash),
      onCards,
    },
    outlook: { committed, dropOff, paidOff },
    salarySet: !!salary,
    unsetKinds: active.filter((r) => !r.kindSet).length,
    needsAttention: needsAttention(active),
  };
}

module.exports = {
  PAYROLL_DAY,
  MAX_CYCLE_OFFSET,
  payCycle,
  buildCycle,
  dueDateInCycle,
  statementLag,
  openMonths,
  autoInsertsFrom,
  occurrenceMonth,
  continuationOf,
  paidOffFor,
  paidOffKey,
  buildBillsPage,
};
