// Transactions taken from the hole ("Steal" flag).
//
// A spending transaction, or one line of a split, can be marked as paid by
// the hole: a `Steal` checkbox on the transactions row, or a `Steal` column
// on the Splits tab for one line. A flagged item:
//   - leaves the weekly budget (and everything built on it: Home, Where it
//     went, envelopes, allowance, pushes, payday's bank day-to-day). It's
//     taken out in fetchBudgetContext(), after split lines are expanded.
//   - goes into the hole as a Steal, whole (Spread Weeks is ignored), dated
//     on the transaction's date, for the transaction's current amount: edit
//     the amount or date and the steal follows; delete the row and it goes.
//
// There's no source: a flagged item is a steal from savings as a whole. It
// counts under the general reserve type (RESERVE_TYPES[0] in debt.js, the
// same type Steals.gs files withdrawals under), so the hole, the fee and
// the Steals summary pick it up with no special case. Steals.gs reads the
// same flags for the Steals Summary tab: keep the two in step.
//
// Only money-out spending can be flagged: Kind Variable, an Expense (not a
// refund / offset), not a transfer. A flag anywhere else is ignored.
//
// Flags: an unsplit row carries its own. A split row's own flag is ignored
// and each spending line of an expense carries its own instead.

const { RESERVE_TYPES } = require('./debt');

const STEAL_COLUMN = 'Steal';
const STEAL_TYPE = RESERVE_TYPES[0];

const pad2 = (n) => String(n).padStart(2, '0');

function isTruthy(v) {
  if (v === true) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === 'y' || s === '1' || s === 'x';
}

// Can this budget row (split lines already expanded) be a steal?
function canSteal(r) {
  return !!r && r.kind === 'Variable' && r.type === 'Expense' && !r.offset && !r.isTransfer;
}

function isStealRow(r) {
  return !!(r && r.steal) && canSteal(r);
}

function isoOf(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

// Budget rows (expandSplitRows output) -> Steals-log-shaped rows, as
// fetchStealsLog() returns them, plus where each came from. rowNumber is
// null (they aren't on the Steals tab); txRow is the transactions row.
function stealRowsFromTransactions(rows) {
  const out = [];
  (rows || []).forEach((r) => {
    if (!isStealRow(r)) return;
    const amount = Math.round(Math.abs(Number(r.amount) || 0));
    if (!amount) return;
    out.push({
      rowNumber: null,
      fromTransaction: true,
      txRow: r.rowNumber,
      splitLine: r.splitLine || null,
      splitCount: r.splitCount || null,
      date: r.hasDate === false ? null : isoOf(r.date),
      direction: 'Steal',
      type: STEAL_TYPE,
      source: '',
      amount,
      fee: 0,
      reason: String(r.payee || ''),
      notes: String(r.splitMemo || r.notes || ''),
      dueDate: null,
      payee: String(r.payee || ''),
      sof: String(r.sof || ''),
      month: r.month || null,
      category: r.category || null,
    });
  });
  out.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || (b.txRow - a.txRow));
  return out;
}

// The Steals log with flagged transactions added. `log` may be null (no
// Steals tab): flagged transactions alone are still a hole.
function withTransactionSteals(logRows, txSteals) {
  const extra = txSteals || [];
  if (!logRows && !extra.length) return logRows;
  return (logRows || []).concat(extra);
}

// Flagged items on one card statement: sum of steal rows on `card` whose
// statement month is `month` (the payday screen adds these back as
// "From the hole", so the statement stays its real amount).
function stealsOnStatement(txSteals, card, month) {
  const c = String(card || '').trim().toLowerCase();
  return (txSteals || [])
    .filter((s) => s.month === month && String(s.sof || '').trim().toLowerCase() === c)
    .reduce((a, s) => a + s.amount, 0);
}

module.exports = {
  STEAL_COLUMN,
  STEAL_TYPE,
  isTruthy,
  canSteal,
  isStealRow,
  stealRowsFromTransactions,
  withTransactionSteals,
  stealsOnStatement,
};
