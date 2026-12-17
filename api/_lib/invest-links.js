// The cash side of an investment Buy / Sell (api/_lib/investments.js): the
// Transfer pair in `transactions` that moved the money, so one save on
// /investments (or one Transfer in Add transaction) records both.
//
//   Buy   cash/bank or card account -> investment account
//         (an Expense leg on the paying account, an Income leg on the
//         investment account)
//   Sell  investment account -> cash/bank account
//
// The pair is the usual Transfer=TRUE, shared-Payment ID shape
// (reconcile.js appendTransferRows / convertRowToTransfer), so it never
// counts as spending or income, undo-payment still works on it, and a card
// leg counts as a charge on that card's statement (statements.js). The
// activity row on the Investments tab keeps the same Payment ID in its own
// `Payment ID` column: that is the whole link.
//
// An imported row (an OCBC / Mandiri email that logged the top-up as a plain
// Expense) can be the cash leg instead of a fresh one: `linkRowNumber`
// converts it in place (convertRowToTransfer), so nothing is doubled.

const R = require('./reconcile');
const { getHeaderMap, columnLetter, dateToSerial } = require('./sheets');

// Imported rows within this many days of the activity's date are offered as
// its cash leg.
const CANDIDATE_DAYS = 3;
const DAY_MS = 86400000;

const isInvestmentType = (type) => /invest/i.test(String(type || ''));
const key = (s) => String(s == null ? '' : s).trim().toLowerCase();

class LinkError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 400;
  }
}

// The cash leg's type for an activity type.
const cashLegType = (activityType) => (activityType === 'Sell' ? 'Income' : 'Expense');

// Rows that could be the cash leg already imported: on a cash/bank or card
// account (not an investment one), the cash leg's type, not part of a
// transfer yet, the same amount (within Rp0.5), dated within
// CANDIDATE_DAYS. Closest date first, then the chosen account's.
function cashCandidates(rows, accounts, { type, amount, date, account }) {
  const want = cashLegType(type);
  const investNames = new Set(accounts.filter((a) => isInvestmentType(a.type)).map((a) => key(a.name)));
  const known = new Set(accounts.map((a) => key(a.name)));
  const win = CANDIDATE_DAYS * DAY_MS;
  return rows
    .filter((r) => {
      const sof = key(r.sof);
      if (!sof || !known.has(sof) || investNames.has(sof)) return false;
      if (r.type !== want || r.isTransfer || r.paymentId) return false;
      if (Math.abs((r.displayAmount || 0) - amount) >= 0.5) return false;
      return !!r.date && Math.abs(r.date - date) <= win;
    })
    .map((r) => ({ r, d: Math.abs(r.date - date), mine: key(r.sof) === key(account) ? 0 : 1 }))
    .sort((a, b) => a.d - b.d || a.mine - b.mine || b.r.rowNumber - a.r.rowNumber)
    .map(({ r }) => ({
      rowNumber: r.rowNumber,
      payee: r.payee,
      sof: r.sof,
      type: r.type,
      date: R.formatISODate(r.date),
      amount: r.displayAmount,
      cleared: r.cleared,
      notes: r.notes,
    }));
}

// A leg's Month: the statement guess on a card, none on a cash, bank or
// investment account (reconcile.js legMonth).
const legMonth = (date, acct, monthStr) => R.legMonth(acct, date, monthStr) || null;

// Checks the cash side before anything is written. Returns the resolved
// accounts and amount. `cash` = { account, amount?, linkRowNumber? }.
function planCash(accounts, activity, cash) {
  const c = cash || {};
  if (activity.type !== 'Buy' && activity.type !== 'Sell') throw new LinkError('Only a buy or a sell moves cash.');
  const inv = R.findAccount(accounts, activity.account);
  if (!inv) throw new LinkError(`Account "${activity.account}" not found.`, 404);
  const acct = R.findAccount(accounts, c.account);
  if (!acct) throw new LinkError(`Account "${c.account}" not found.`, 404);
  if (isInvestmentType(acct.type)) throw new LinkError('Pick a cash, bank or card account to pay from.');
  if (activity.type === 'Sell' && !R.isCashAccountType(acct.type)) throw new LinkError('A sell pays into a cash or bank account, not a card.');
  let amount = c.amount === undefined || c.amount === null || c.amount === '' ? activity.amount : Number(c.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new LinkError('The amount from the account should be more than 0.');
  amount = Math.round(amount);
  const date = R.parseISODate(activity.date);
  if (!date) throw new LinkError('Date should be a date.');
  let linkRowNumber = null;
  if (c.linkRowNumber !== undefined && c.linkRowNumber !== null && c.linkRowNumber !== '') {
    linkRowNumber = parseInt(c.linkRowNumber, 10);
    if (!(linkRowNumber >= 2)) throw new LinkError('Unknown transaction to link.');
  }
  return { inv, acct, amount, date, linkRowNumber };
}

// Writes (or links) the cash leg pair. Returns { paymentId, linked,
// cashAccount, cashRowNumber, investRowNumber }.
async function writeCash(sheets, accounts, activity, cash) {
  const plan = planCash(accounts, activity, cash);
  const { inv, acct, amount, date, linkRowNumber } = plan;
  const legType = cashLegType(activity.type);
  const notes = activity.notes || (activity.type === 'Buy' ? 'Investment buy' : 'Investment sell');

  if (linkRowNumber) {
    const { rows } = await R.fetchTransactionsForReconcile(sheets);
    const row = rows.find((r) => r.rowNumber === linkRowNumber);
    if (!row || key(row.sof) !== key(acct.name)) throw new LinkError(`That ${acct.name} entry has changed or moved. Reload and try again.`, 409);
    if (row.type !== legType) throw new LinkError(`The ${acct.name} entry should be an ${legType.toLowerCase()}.`);
    if (row.isTransfer || row.paymentId) throw new LinkError(`That ${acct.name} entry is already part of a transfer.`, 409);
    if (Math.abs(row.displayAmount - amount) >= 0.5) throw new LinkError(`That ${acct.name} entry is for a different amount.`);
    const rowDate = row.date || date;
    let result;
    try {
      // The imported row keeps its own date, cleared status and notes: it's
      // what the bank said.
      result = await R.convertRowToTransfer(sheets, {
        rowNumber: linkRowNumber,
        account: acct.name,
        type: legType,
        otherAccount: inv.name,
        amount: row.displayAmount,
        date: rowDate,
        month: legMonth(rowDate, acct, row.month || undefined),
        otherMonth: legMonth(rowDate, inv),
        cleared: row.cleared,
        notes: row.notes || notes,
        linkRowNumber: null,
        cardPayment: false,
      });
    } catch (err) {
      throw new LinkError(err.message, 409);
    }
    return { paymentId: result.paymentId, linked: true, cashAccount: acct.name, cashRowNumber: linkRowNumber, investRowNumber: result.otherRowNumber };
  }

  const buy = activity.type === 'Buy';
  const from = buy ? acct : inv;
  const to = buy ? inv : acct;
  const result = await R.appendTransferRows(sheets, {
    fromAccount: from.name,
    toAccount: to.name,
    amount,
    date,
    fromMonth: legMonth(date, from),
    toMonth: legMonth(date, to),
    cleared: 'Uncleared',
    notes,
  });
  return {
    paymentId: result.paymentId,
    linked: false,
    cashAccount: acct.name,
    cashRowNumber: buy ? result.fromRowNumber : result.toRowNumber,
    investRowNumber: buy ? result.toRowNumber : result.fromRowNumber,
  };
}

// Both legs of a pair, from a transactions read.
function legsOf(rows, paymentId) {
  const id = String(paymentId || '').trim();
  return id ? rows.filter((r) => r.paymentId === id) : [];
}

// For the edit sheet: the pair's legs as the page shows them.
async function readLegs(sheets, paymentId) {
  const { rows } = await R.fetchTransactionsForReconcile(sheets);
  return legsOf(rows, paymentId).map((r) => ({
    rowNumber: r.rowNumber,
    sof: r.sof,
    type: r.type,
    date: r.date ? R.formatISODate(r.date) : null,
    amount: r.displayAmount,
    cleared: r.cleared,
    reconciled: r.isReconciled,
  }));
}

// Moves the pair to a new amount and/or date (cell by cell, nothing else on
// the rows changes). A new date re-guesses each leg's billing month from its
// own account's rule. `exceptRow`: a leg already saved by the caller (an edit
// in the transaction form). Returns the number of legs written.
async function updateLegs(sheets, paymentId, { amount, date, exceptRow }) {
  if ((amount === null || amount === undefined) && !date) return 0;
  const [{ rows }, { accounts }] = await Promise.all([
    R.fetchTransactionsForReconcile(sheets),
    R.fetchAccountsForReconcile(sheets),
  ]);
  const legs = legsOf(rows, paymentId).filter((r) => r.rowNumber !== exceptRow);
  if (!legs.length) return 0;
  const locked = legs.find((r) => r.isReconciled);
  if (locked) throw new LinkError(`The ${locked.sof} entry is reconciled, so its amount and date can't change. Undo that reconciliation first.`, 409);
  const spreadsheetId = process.env.SHEET_ID;
  const map = await getHeaderMap(sheets, spreadsheetId, R.RECONCILE_SHEETS.transactions);
  const tab = R.RECONCILE_SHEETS.transactions;
  const data = [];
  const set = (rn, header, value) => {
    if (map[header] === undefined) return;
    data.push({ range: `${tab}!${columnLetter(map[header])}${rn}`, values: [[value]] });
  };
  const d = date ? R.parseISODate(date) : null;
  legs.forEach((leg) => {
    if (amount !== null && amount !== undefined) {
      const expense = leg.type === 'Expense' ? amount : 0;
      const income = leg.type === 'Income' ? amount : 0;
      set(leg.rowNumber, 'Amount', amount);
      set(leg.rowNumber, 'Expense', expense);
      set(leg.rowNumber, 'Income', income);
      set(leg.rowNumber, 'Total', expense - income);
    }
    if (d) {
      set(leg.rowNumber, 'Date', dateToSerial(d));
      const acct = R.findAccount(accounts, leg.sof);
      if (acct) {
        const m = legMonth(d, acct);
        set(leg.rowNumber, 'Month', m ? dateToSerial(m) : '');
      }
    }
  });
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: 'RAW', data } });
  }
  return legs.length;
}

// Undo: deletes a fresh pair, or puts a linked imported row back as a plain
// transaction (deletePaymentRows / paymentIdKind decide which).
function removeCash(sheets, paymentId) {
  return R.deletePaymentRows(sheets, paymentId);
}

module.exports = {
  CANDIDATE_DAYS,
  LinkError,
  cashLegType,
  cashCandidates,
  planCash,
  writeCash,
  legsOf,
  readLegs,
  updateLegs,
  removeCash,
};
