// Reconciliation backend logic -- a faithful Node/Sheets-API port of the
// Apps Script macro `Reconcile.gs`. Every function here mirrors a
// same-named (or clearly-corresponding) function there; see that file's
// comments for the "why" behind each rule. Kept in its own module rather
// than folded into sheets.js since it's a distinct, self-contained slice of
// logic (reconciliation only) that reads/writes three tabs by *header name*
// (not fixed A:K letters like the rest of this app) -- this tab already has
// extra columns (Reconciled, Reconciled Date, Last Reconciled Through/
// Statement) that the macro self-provisioned, in whatever order they ended
// up in, so column-letter assumptions would be fragile here specifically.

const { getSheetsClient, getWriteSheetsClient, getSheetGridId, serialToDate, dateToSerial, monthKey } = require('./sheets');
const { statementFor } = require('./statements');
const { parseSpreadWeeks } = require('./week');
const { INBOX_ID_COLUMN } = require('./splits');
const { STEAL_COLUMN, isTruthy } = require('./txn-steals');

const RECONCILE_SHEETS = {
  transactions: 'transactions',
  accounts: 'Accounts',
  log: 'Reconciliations',
};

const RECONCILIATION_LOG_COLUMNS = [
  'Timestamp',
  'Account',
  'Period Start',
  'Period End',
  'System Total',
  'Statement Amount',
  'Variance',
  'Matched Count',
  'Adjustment Type',
  'Adjustment Amount',
  'Status',
];

function round2(n) {
  return Math.round(n * 100) / 100;
}

function columnLetter(index0) {
  let n = index0 + 1;
  let letter = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

// asOfDate / plain "YYYY-MM-DD" strings are parsed as UTC midnight, matching
// how the rest of this app already parses dates (see transactions-add.js) --
// consistent with serialToDate's UTC-epoch math.
function parseISODate(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatISODate(date) {
  return date.toISOString().slice(0, 10);
}

// "Today" in the user's timezone (WIB / Asia/Jakarta, UTC+7, no DST) as a
// UTC-midnight Date -- directly comparable with the UTC-midnight Date
// objects this module already uses for transaction dates (see
// parseISODate/serialToDate above). Vercel's serverless functions run in
// UTC, so naively reading `new Date()`'s own getUTCFullYear/etc. would read
// the wrong calendar day for the ~7 hours of every WIB day between 00:00 and
// 06:59 WIB (still "yesterday" in UTC) -- the same toISOString/timezone
// footgun called out elsewhere in this app (see transaction-form.js's
// todayISO), just server-side instead of client-side.
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
function todayWIBDate() {
  const wibNow = new Date(Date.now() + WIB_OFFSET_MS);
  return new Date(Date.UTC(wibNow.getUTCFullYear(), wibNow.getUTCMonth(), wibNow.getUTCDate()));
}

// Rough default for which billing month a transaction belongs to. Two
// heuristics, mirroring public/shared/transaction-form.js's
// guessBillingMonth():
//   - Credit cards (isCash falsy, the default -- see callers below): dates
//     early in the month (day <= 12) stay in that calendar month; later
//     dates roll into the next one. Fixed version of a bug that also existed
//     here and client-side: snap to day 1 *before* incrementing the month,
//     otherwise a date like Aug 31 overflows into October (September only
//     has 30 days) instead of landing on September.
//   - Cash/bank accounts (isCash truthy): the statement cycle runs the 25th
//     of a month through the 24th of the next one, and the whole cycle is
//     named after the month it *starts* in -- day 1-24 belongs to the
//     previous month, day 25+ belongs to this one.
function billingMonthForDate(date, isCash) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  if (isCash) {
    if (d.getUTCDate() < 25) {
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() - 1);
    } else {
      d.setUTCDate(1);
    }
  } else if (d.getUTCDate() > 12) {
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + 1);
  } else {
    d.setUTCDate(1);
  }
  return d;
}

// Same "is this a credit card?" check used throughout the client-side pages
// (isCredit / getCashAccounts() / TransactionForm.isCashAccountType()) --
// blank/unknown type reads as cash, matching that convention.
function isCashAccountType(type) {
  return !(type || '').toLowerCase().includes('credit');
}

function parseISOMonth(text) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
  return Number.isNaN(d.getTime()) ? null : d;
}

async function getHeaderMap(sheets, spreadsheetId, sheetName) {
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${sheetName}!1:1`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const headers = (response.data.values && response.data.values[0]) || [];
  const map = {};
  headers.forEach((h, i) => {
    if (h !== undefined && h !== null && h !== '') map[String(h).trim()] = i;
  });
  return map;
}

// Header row and data rows from ONE read (row 1 onwards), instead of a
// getHeaderMap() read followed by a data read: one fewer request against the
// 60/min/user Sheets quota, and both halves come from the same snapshot.
// `lastCol` matches the data range each caller used to read (Z / AZ).
// With `missingOk`, a tab that doesn't exist returns null instead of
// throwing (replaces a separate spreadsheets.get existence check).
async function readTabWithHeader(sheets, spreadsheetId, sheetName, lastCol, { missingOk = false } = {}) {
  let response;
  try {
    response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A1:${lastCol}`,
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
  } catch (err) {
    if (missingOk && /unable to parse range/i.test(String((err && err.message) || ''))) return null;
    throw err;
  }
  const all = response.data.values || [];
  const map = {};
  (all[0] || []).forEach((h, i) => {
    if (h !== undefined && h !== null && h !== '') map[String(h).trim()] = i;
  });
  return { map, values: all.slice(1) };
}

function requireColumns(map, sheetLabel, headers) {
  headers.forEach((h) => {
    if (!(h in map)) throw new Error(`${sheetLabel} tab is missing a "${h}" column.`);
  });
}

async function fetchAccountsForReconcile(sheets) {
  const spreadsheetId = process.env.SHEET_ID;
  const { map, values: rows } = await readTabWithHeader(sheets, spreadsheetId, RECONCILE_SHEETS.accounts, 'Z');
  requireColumns(map, 'Accounts', ['Name']);

  // Optional, typed by hand: the day of month a card's statement is due
  // (see api/_lib/statements.js). Header matched case-insensitively.
  const dueDayHeader = Object.keys(map).find((h) => h.toLowerCase() === 'statement due day');

  const accounts = rows
    .map((row, i) => {
      const name = row[map['Name']];
      if (!name) return null;
      const dueDayRaw = dueDayHeader ? Number(row[map[dueDayHeader]]) : NaN;
      const lastThroughSerial = map['Last Reconciled Through'] !== undefined ? row[map['Last Reconciled Through']] : undefined;
      const lastStmt = map['Last Reconciled Statement'] !== undefined ? row[map['Last Reconciled Statement']] : undefined;
      return {
        name: String(name).trim(),
        type: map['Type'] !== undefined ? (row[map['Type']] || '') : '',
        lastReconciledThrough: typeof lastThroughSerial === 'number' ? serialToDate(lastThroughSerial) : null,
        lastReconciledStatement: typeof lastStmt === 'number' ? lastStmt : null,
        statementDueDay: Number.isInteger(dueDayRaw) && dueDayRaw >= 1 && dueDayRaw <= 31 ? dueDayRaw : null,
        rowNumber: i + 2,
      };
    })
    .filter(Boolean);

  return { map, accounts };
}

function findAccount(accounts, name) {
  return accounts.find((a) => a.name.toLowerCase() === String(name || '').toLowerCase());
}

// Trimmed text of a header-mapped cell, or null when the column or value is missing.
function cellText(row, idx) {
  if (idx === undefined) return null;
  const v = row[idx];
  if (v === undefined || v === null) return null;
  const t = String(v).trim();
  return t || null;
}

async function fetchTransactionsForReconcile(sheets) {
  const spreadsheetId = process.env.SHEET_ID;
  const { map, values } = await readTabWithHeader(sheets, spreadsheetId, RECONCILE_SHEETS.transactions, 'AZ');
  requireColumns(map, 'transactions', ['SOF', 'Date', 'Cleared', 'Reconciled', 'Reconciled Date']);
  const amountHeader = 'Total' in map ? 'Total' : 'Amount';
  if (!(amountHeader in map)) throw new Error('transactions tab needs a "Total" or "Amount" column.');
  const payeeHeader = 'Payee' in map ? 'Payee' : ('Name' in map ? 'Name' : null);

  const rows = values.map((row, i) => {
    const sofRaw = row[map['SOF']];
    const dateSerial = row[map['Date']];
    const monthSerial = map['Month'] !== undefined ? row[map['Month']] : undefined;
    const clearedRaw = String(row[map['Cleared']] || '').trim();
    const reconciledRaw = row[map['Reconciled']];
    const reconciledDateSerial = row[map['Reconciled Date']];
    const type = 'Income/Expense' in map && row[map['Income/Expense']] === 'Income' ? 'Income' : 'Expense';
    // amount = Total (signed: Income negative) when a Total column exists --
    // required for the reconciliation sum math (sumClearedTransactions etc)
    // to match Reconcile.gs exactly. displayAmount is always the positive,
    // human-facing figure (falls back to abs(Total) if there's no separate
    // Amount column) for rendering individual transaction rows.
    const displayAmount = 'Amount' in map ? Number(row[map['Amount']]) || 0 : Math.abs(Number(row[map[amountHeader]]) || 0);
    // Transfer / Payment ID: self-provisioned columns (see
    // getOrCreateTransactionsColumn below), same pattern as Reconciled /
    // Reconciled Date -- may not exist yet on a sheet that's never had a
    // mobile-logged card payment, so both reads are defensive (map[...] is
    // undefined -> row[undefined] is undefined -> falls through cleanly).
    const transferRaw = map['Transfer'] !== undefined ? row[map['Transfer']] : undefined;
    const paymentIdRaw = map['Payment ID'] !== undefined ? row[map['Payment ID']] : undefined;
    // Pending: self-provisioned by EmailImport.gs (issue #38), same
    // defensive read as Transfer/Payment ID above -- may not exist yet on a
    // sheet that's never run that script, in which case every row just
    // reads as not-pending.
    const pendingRaw = map['Pending'] !== undefined ? row[map['Pending']] : undefined;
    // Match ID / Match Status: self-provisioned by EmailImport.gs (issue
    // #51) -- same defensive read as Transfer/Payment ID/Pending above, may
    // not exist yet on a sheet that's never had an import propose a match.
    const matchIdRaw = map['Match ID'] !== undefined ? row[map['Match ID']] : undefined;
    const matchStatusRaw = map['Match Status'] !== undefined ? row[map['Match Status']] : undefined;
    return {
      rowNumber: i + 2,
      sof: sofRaw ? String(sofRaw).trim() : '',
      date: typeof dateSerial === 'number' ? serialToDate(dateSerial) : null,
      month: typeof monthSerial === 'number' ? monthKey(serialToDate(monthSerial)) : null,
      cleared: clearedRaw,
      isCleared: clearedRaw.toLowerCase() === 'cleared',
      type,
      amount: Number(row[map[amountHeader]]) || 0,
      displayAmount,
      isReconciled: reconciledRaw === true,
      reconciledDate: typeof reconciledDateSerial === 'number' ? serialToDate(reconciledDateSerial) : null,
      payee: payeeHeader ? row[map[payeeHeader]] : '',
      notes: map['Notes'] !== undefined ? (row[map['Notes']] || '') : '',
      isTransfer: transferRaw === true || transferRaw === 'TRUE' || transferRaw === 'true',
      paymentId: paymentIdRaw ? String(paymentIdRaw).trim() : null,
      isPending: pendingRaw === true || pendingRaw === 'TRUE' || pendingRaw === 'true',
      matchId: matchIdRaw ? String(matchIdRaw).trim() : null,
      matchStatus: matchStatusRaw ? String(matchStatusRaw).trim() : null,
      // WS1 Kind inputs (same columns fetchTransactionRows in sheets.js
      // reads) -- the Account detail endpoint classifies from these so its
      // rows carry the same effective Kind the Transactions page shows.
      storedKind: cellText(row, map['Kind']),
      storedKindRule: cellText(row, map['Kind Rule']),
      billId: cellText(row, map['Source ID']),
      // Category system inputs, same columns fetchTransactionRows reads --
      // lets the Account detail endpoint return each row's effective
      // category (its list filters to Uncategorised).
      storedCategory: cellText(row, map['Category']),
      storedCategoryRule: cellText(row, map['Category Rule']),
      // Spread income (api/_lib/week.js), so an edit from Account detail
      // shows -- and keeps -- the row's Spread Weeks.
      spreadWeeks: parseSpreadWeeks(map['Spread Weeks'] !== undefined ? row[map['Spread Weeks']] : null),
      // Split lines (Splits tab, keyed by Inbox ID) and the From-the-hole
      // flag, so Account detail shows and keeps them like Transactions.
      inboxId: cellText(row, map[INBOX_ID_COLUMN]),
      steal: map[STEAL_COLUMN] !== undefined ? isTruthy(row[map[STEAL_COLUMN]]) : false,
    };
  });

  return { map, amountHeader, payeeHeader, rows };
}

// Every Cleared, not-yet-reconciled transaction on this account through
// asOfDate -- the set that actually gets marked Reconciled=true on confirm.
//
// Deliberately has NO lower date bound. It used to skip anything dated on or
// before the account's "Last Reconciled Through" date, on the assumption that
// such a row must already have been covered by the previous reconciliation.
// That assumption is wrong in a very ordinary case: a transaction that was
// still *uncleared* when the account was last reconciled (so it was never
// matched then) and only cleared afterwards -- including every row the
// reconcile screen's own "Clear existing transactions" option offers, which
// has no lower bound either. sumCumulativeClearedTransactions below (the book
// balance the user actually compares against their statement) counts those
// rows in full, so the totals would match, the user would hit "Confirm &
// Reconcile", and the row would silently never get Reconciled=true -- and
// never could, since the bound only moves forward. The marked set must be the
// same set the compared balance was built from; the only difference between
// the two is that this one skips rows already flagged Reconciled.
function sumClearedTransactions(txnRows, accountName, asOfDate) {
  let sum = 0;
  const matchedRows = [];
  txnRows.forEach((r) => {
    if (!r.sof || r.sof.toLowerCase() !== accountName.toLowerCase()) return;
    if (!r.isCleared) return;
    if (r.isReconciled) return;
    if (!r.date) return;
    if (r.date > asOfDate) return;
    sum += r.amount;
    matchedRows.push(r.rowNumber);
  });
  return { matchedRows, sum: round2(sum) };
}

// "Book balance": every Cleared transaction through asOfDate, reconciled or
// not -- the primary figure compared against the real statement.
function sumCumulativeClearedTransactions(txnRows, accountName, asOfDate) {
  let sum = 0;
  let count = 0;
  txnRows.forEach((r) => {
    if (!r.sof || r.sof.toLowerCase() !== accountName.toLowerCase()) return;
    if (!r.isCleared) return;
    if (!r.date) return;
    if (r.date > asOfDate) return;
    sum += r.amount;
    count++;
  });
  return { sum: round2(sum), count };
}

async function markRowsReconciled(sheets, map, rowNumbers, asOfDate) {
  if (!rowNumbers.length) return;
  const reconciledCol = columnLetter(map['Reconciled']);
  const reconciledDateCol = columnLetter(map['Reconciled Date']);
  const asOfSerial = dateToSerial(asOfDate);
  const data = [];
  rowNumbers.forEach((r) => {
    data.push({ range: `${RECONCILE_SHEETS.transactions}!${reconciledCol}${r}`, values: [[true]] });
    data.push({ range: `${RECONCILE_SHEETS.transactions}!${reconciledDateCol}${r}`, values: [[asOfSerial]] });
  });
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
}

// Marks a set of transactions-tab rows Cleared (only the Cleared column --
// leaves Reconciled/Reconciled Date untouched). Used by the reconcile
// mismatch flow's "clear existing transactions" option: instead of adding a
// brand-new transaction or a plug adjustment row, the user can pick
// something already logged but not yet cleared and clear it in place, then
// let the client re-run `calculate` to see the updated book balance. Mirrors
// markRowsReconciled's batchUpdate-of-single-cells shape.
async function markRowsCleared(sheets, map, rowNumbers) {
  if (!rowNumbers.length) return;
  const clearedCol = columnLetter(map['Cleared']);
  const data = rowNumbers.map((r) => ({
    range: `${RECONCILE_SHEETS.transactions}!${clearedCol}${r}`,
    values: [['Cleared']],
  }));
  // Issue #89: marking a transaction Cleared here (the reconcile flow's
  // "Clear existing transactions" option) is another save path that sets
  // CLEARED == TRUE outside of api/transactions-update.js's own row
  // rewrite, so it needs the same Pending == FALSE enforcement -- clearing
  // implicitly means the user has reviewed/confirmed the transaction.
  // Pending is a self-provisioned column (see EmailImport.gs / issue #38)
  // that may not exist on this sheet yet, in which case there's nothing to
  // clear.
  if (map['Pending'] !== undefined) {
    const pendingCol = columnLetter(map['Pending']);
    rowNumbers.forEach((r) => {
      data.push({ range: `${RECONCILE_SHEETS.transactions}!${pendingCol}${r}`, values: [[false]] });
    });
  }
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
}

async function unmarkRowsReconciled(sheets, map, rowNumbers) {
  if (!rowNumbers.length) return;
  const reconciledCol = columnLetter(map['Reconciled']);
  const reconciledDateCol = columnLetter(map['Reconciled Date']);
  const data = [];
  rowNumbers.forEach((r) => {
    data.push({ range: `${RECONCILE_SHEETS.transactions}!${reconciledCol}${r}`, values: [[false]] });
    data.push({ range: `${RECONCILE_SHEETS.transactions}!${reconciledDateCol}${r}`, values: [['']] });
  });
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
}

// Appends a synthetic "Reconciliation" plug transaction for the delta
// between book balance and statement amount.
async function appendAdjustmentRow(sheets, map, amountHeader, payeeHeader, { account, type, amount, date, isCash }) {
  const spreadsheetId = process.env.SHEET_ID;
  const width = Math.max(...Object.values(map)) + 1;
  const row = new Array(width).fill('');

  if (payeeHeader) row[map[payeeHeader]] = 'Reconciliation';
  if ('Income/Expense' in map) row[map['Income/Expense']] = type;
  if ('SOF' in map) row[map['SOF']] = account;
  if ('Date' in map) row[map['Date']] = dateToSerial(date);
  if ('Month' in map) row[map['Month']] = dateToSerial(billingMonthForDate(date, isCash));
  if ('Cleared' in map) row[map['Cleared']] = 'Cleared';
  const expense = type === 'Expense' ? amount : 0;
  const income = type === 'Income' ? amount : 0;
  if ('Amount' in map) row[map['Amount']] = amount;
  if ('Expense' in map) row[map['Expense']] = expense;
  if ('Income' in map) row[map['Income']] = income;
  if (amountHeader === 'Total' && 'Total' in map) row[map['Total']] = expense - income;
  if ('Notes' in map) row[map['Notes']] = 'Auto-inserted to reconcile against statement';

  const response = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${RECONCILE_SHEETS.transactions}!A:${columnLetter(width - 1)}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
  const updatedRange = response.data.updates.updatedRange; // e.g. "transactions!A57:K57"
  const rowNumber = parseInt(updatedRange.match(/(\d+)(?::|$)/)[1], 10);
  return rowNumber;
}

// Appends a real, un-reconciled Cleared transaction -- something forgotten
// from the sheet. Reconciled/Reconciled Date deliberately left blank so it
// flows through the normal matching logic on the next recalculation.
async function appendPlainTransactionRow(sheets, map, amountHeader, payeeHeader, { name, sof, type, amount, date, month, isCash }) {
  const spreadsheetId = process.env.SHEET_ID;
  const width = Math.max(...Object.values(map)) + 1;
  const row = new Array(width).fill('');

  if (payeeHeader) row[map[payeeHeader]] = name;
  if ('Income/Expense' in map) row[map['Income/Expense']] = type;
  if ('SOF' in map) row[map['SOF']] = sof;
  if ('Date' in map) row[map['Date']] = dateToSerial(date);
  if ('Month' in map) row[map['Month']] = dateToSerial(month || billingMonthForDate(date, isCash));
  if ('Cleared' in map) row[map['Cleared']] = 'Cleared';
  const expense = type === 'Expense' ? amount : 0;
  const income = type === 'Income' ? amount : 0;
  if ('Amount' in map) row[map['Amount']] = amount;
  if ('Expense' in map) row[map['Expense']] = expense;
  if ('Income' in map) row[map['Income']] = income;
  if (amountHeader === 'Total' && 'Total' in map) row[map['Total']] = expense - income;
  if ('Notes' in map) row[map['Notes']] = 'Added during reconciliation';

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${RECONCILE_SHEETS.transactions}!A:${columnLetter(width - 1)}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
}

// Growing a sheet's *data* (values.update/append) does NOT grow its
// underlying grid -- the grid has its own fixed rowCount/columnCount, and
// writing to a cell outside that grid fails outright ("Range ... exceeds
// grid limits"), it doesn't auto-expand. Self-provisioning a brand new
// column can walk right off the edge of a grid that happens to be sized to
// exactly fit the existing headers (as this transactions tab's was: 16
// columns, A:P, with no spare column for this PR's new "Payment ID").
// Widen the grid first via an appendDimension batchUpdate -- the same
// spreadsheets.batchUpdate surface getOrCreateLogSheet already uses to add
// a whole new tab -- so the header write below always lands inside it.
async function ensureSheetColumnCount(sheets, spreadsheetId, sheetName, requiredColumnCount) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === sheetName);
  if (!sheet) throw new Error(`Sheet "${sheetName}" not found`);
  const currentColumnCount = (sheet.properties.gridProperties && sheet.properties.gridProperties.columnCount) || 0;
  if (currentColumnCount >= requiredColumnCount) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{
        appendDimension: {
          sheetId: sheet.properties.sheetId,
          dimension: 'COLUMNS',
          length: requiredColumnCount - currentColumnCount,
        },
      }],
    },
  });
}

// Ensures `headerName` exists on the transactions tab's header row,
// appending it as a new self-provisioned column (same pattern as the
// Reconciled / Reconciled Date columns Reconcile.gs auto-added on its own
// first run -- see "Self-provisioned columns" in the project's onboarding
// doc) if it isn't there yet. Returns a possibly-updated header map;
// callers must use the returned map, not the one they passed in.
// Self-provisioned: the payee a row had before Convert to transfer renamed
// it "Transfer to X" / "Payment to X". Undo restores it. Read by header name.
const ORIGINAL_PAYEE_COLUMN = 'Original Payee';

async function getOrCreateTransactionsColumn(sheets, map, headerName) {
  if (headerName in map) return map;
  const spreadsheetId = process.env.SHEET_ID;
  const nextIndex = Object.keys(map).length ? Math.max(...Object.values(map)) + 1 : 0;
  await ensureSheetColumnCount(sheets, spreadsheetId, RECONCILE_SHEETS.transactions, nextIndex + 1);
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${RECONCILE_SHEETS.transactions}!${columnLetter(nextIndex)}1`,
    valueInputOption: 'RAW',
    requestBody: { values: [[headerName]] },
  });
  return { ...map, [headerName]: nextIndex };
}

// `prefix` distinguishes HOW a payment's two legs came to exist, which
// matters only for undo (see deletePaymentRows / actionUndoPayment):
//   'pay'  = both legs written fresh as a card payment (Add Payment,
//            EmailImport.gs's Mandiri pair) -- undo deletes both.
//   'trf'  = both legs written fresh as a plain account-to-account transfer
//            (Add transaction's Transfer mode) -- undo deletes both.
//   'cnv'  = legacy "Convert to card payment": the cash Expense leg is a
//            pre-existing row re-tagged in place, so undo reverts it instead
//            of deleting it; the appended card leg is deleted.
//   'cv' + kind + keep  = "Convert to transfer" (convertRowToTransfer):
//            kind 'p' = card payment (cash -> credit card),
//                 't' = plain transfer;
//            keep 'e' = the pre-existing row was the Expense (outgoing) leg,
//                 'i' = it was the Income (incoming) leg,
//                 'b' = both legs were pre-existing rows linked together.
//            Undo reverts every kept leg to a plain transaction and deletes
//            whatever the conversion appended.
// Pre-existing rows are usually real, bank-confirmed imports, so undo must
// never delete them.
function paymentIdKind(paymentId) {
  const prefix = String(paymentId || '').trim().split('_')[0];
  if (prefix === 'trf') return { cardPayment: false, keepTypes: [] };
  if (prefix === 'cnv') return { cardPayment: true, keepTypes: ['Expense'] };
  const m = /^cv([pt])([eib])$/.exec(prefix);
  if (m) {
    const keepTypes = m[2] === 'e' ? ['Expense'] : m[2] === 'i' ? ['Income'] : ['Expense', 'Income'];
    return { cardPayment: m[1] === 'p', keepTypes };
  }
  // 'pay' and anything unrecognised (e.g. a desktop Payments.gs ID): treat
  // as a fresh card payment, which is what undo always assumed before.
  return { cardPayment: true, keepTypes: [] };
}

function convertedPaymentPrefix({ cardPayment, keep }) {
  return 'cv' + (cardPayment ? 'p' : 't') + keep;
}

function generatePaymentId(prefix) {
  return `${prefix || 'pay'}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// True when undo keeps at least one leg (i.e. the payment was converted
// from an existing row rather than written fresh).
function isConvertedPaymentId(paymentId) {
  return paymentIdKind(paymentId).keepTypes.length > 0;
}

// True for a plain account-to-account transfer ('trf' or a 'cvt*'
// conversion) -- NOT a card statement payment, so undo-payment reports no
// statement for it (actionUndoPayment).
function isTransferPaymentId(paymentId) {
  return !paymentIdKind(paymentId).cardPayment;
}

function shiftMonth(date, deltaMonths) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + deltaMonths, 1));
}

// Mirrors Payments.gs's "Log Credit Card Payment" macro (see
// claude/MNAB-project-state.md): writes TWO Transfer-tagged legs for one
// card payment -- an Expense on the paying (cash) account and an Income on
// the card -- so both accounts' balances reflect the payment while the
// reconciliation math and every spend/income total still exclude it via
// the "<>TRUE" Transfer criteria,
// same as a desktop-logged payment. A shared, self-provisioned "Payment ID"
// column links the two rows so undo-payment can find and delete both later
// -- transactions have no other reliable shared key once dates/amounts/
// payees can be edited independently after the fact. The card leg's Month
// is the statement being paid, which is what makes the payment count
// towards that statement (api/_lib/statements.js).
async function appendCardPaymentRows(sheets, { cardAccount, cashAccount, amount, date, month }) {
  const spreadsheetId = process.env.SHEET_ID;
  let map = await getHeaderMap(sheets, spreadsheetId, RECONCILE_SHEETS.transactions);
  requireColumns(map, 'transactions', ['SOF', 'Date', 'Cleared']);
  const amountHeader = 'Total' in map ? 'Total' : 'Amount';
  if (!(amountHeader in map)) throw new Error('transactions tab needs a "Total" or "Amount" column.');
  const payeeHeader = 'Payee' in map ? 'Payee' : ('Name' in map ? 'Name' : null);

  map = await getOrCreateTransactionsColumn(sheets, map, 'Transfer');
  map = await getOrCreateTransactionsColumn(sheets, map, 'Payment ID');

  const paymentId = generatePaymentId();
  const dateSerial = dateToSerial(date);
  const monthSerial = dateToSerial(month);

  function buildLeg(sof, type, payeeText) {
    const width = Math.max(...Object.values(map)) + 1;
    const row = new Array(width).fill('');
    if (payeeHeader) row[map[payeeHeader]] = payeeText;
    if ('Income/Expense' in map) row[map['Income/Expense']] = type;
    row[map['SOF']] = sof;
    row[map['Date']] = dateSerial;
    if ('Month' in map) row[map['Month']] = monthSerial;
    row[map['Cleared']] = 'Cleared';
    const expense = type === 'Expense' ? amount : 0;
    const income = type === 'Income' ? amount : 0;
    if ('Amount' in map) row[map['Amount']] = amount;
    if ('Expense' in map) row[map['Expense']] = expense;
    if ('Income' in map) row[map['Income']] = income;
    if (amountHeader === 'Total' && 'Total' in map) row[map['Total']] = expense - income;
    if ('Notes' in map) row[map['Notes']] = 'Card payment';
    row[map['Transfer']] = true;
    row[map['Payment ID']] = paymentId;
    return row;
  }

  const cashLeg = buildLeg(cashAccount, 'Expense', `Payment to ${cardAccount}`);
  const cardLeg = buildLeg(cardAccount, 'Income', `Payment from ${cashAccount}`);
  const width = Math.max(...Object.values(map)) + 1;
  const range = `${RECONCILE_SHEETS.transactions}!A:${columnLetter(width - 1)}`;

  // Two sequential appends (rather than one two-row append) so each
  // response's updatedRange cleanly yields that leg's own row number --
  // mirrors appendAdjustmentRow's single-row-append-then-parse pattern.
  const cashResp = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [cashLeg] },
  });
  const cashRowNumber = parseInt(cashResp.data.updates.updatedRange.match(/(\d+)(?::|$)/)[1], 10);

  const cardResp = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [cardLeg] },
  });
  const cardRowNumber = parseInt(cardResp.data.updates.updatedRange.match(/(\d+)(?::|$)/)[1], 10);

  return { paymentId, cashRowNumber, cardRowNumber };
}

// Account-to-account transfer: same two-leg, Transfer=TRUE, shared Payment
// ID shape as appendCardPaymentRows above, but for ANY pair of the user's
// accounts (cash->cash, cash->card, card->cash, ...), and with the form's
// own Cleared status, notes and a per-leg billing month (the two accounts
// may follow different billing-month heuristics). Expense on the "from"
// account, Income on the "to" account -- with the sheet's Total = Expense -
// Income convention that moves both balances the right way for every
// account type.
//
// `fromPayee` / `toPayee` override each leg's payee text (Move balance
// names its legs "Balance moved to X" / "Balance from Y").
async function appendTransferRows(sheets, { fromAccount, toAccount, amount, date, fromMonth, toMonth, cleared, notes, fromPayee, toPayee }) {
  const spreadsheetId = process.env.SHEET_ID;
  let map = await getHeaderMap(sheets, spreadsheetId, RECONCILE_SHEETS.transactions);
  requireColumns(map, 'transactions', ['SOF', 'Date', 'Cleared']);
  const amountHeader = 'Total' in map ? 'Total' : 'Amount';
  if (!(amountHeader in map)) throw new Error('transactions tab needs a "Total" or "Amount" column.');
  const payeeHeader = 'Payee' in map ? 'Payee' : ('Name' in map ? 'Name' : null);

  map = await getOrCreateTransactionsColumn(sheets, map, 'Transfer');
  map = await getOrCreateTransactionsColumn(sheets, map, 'Payment ID');

  const paymentId = generatePaymentId('trf');
  const dateSerial = dateToSerial(date);
  const clearedValue = cleared === 'Cleared' ? 'Cleared' : 'Uncleared';
  const notesValue = notes ? String(notes).trim() : 'Transfer';
  const width = Math.max(...Object.values(map)) + 1;

  function buildLeg(sof, type, payeeText, month) {
    const row = new Array(width).fill('');
    if (payeeHeader) row[map[payeeHeader]] = payeeText;
    if ('Income/Expense' in map) row[map['Income/Expense']] = type;
    row[map['SOF']] = sof;
    row[map['Date']] = dateSerial;
    if ('Month' in map) row[map['Month']] = dateToSerial(month);
    row[map['Cleared']] = clearedValue;
    const expense = type === 'Expense' ? amount : 0;
    const income = type === 'Income' ? amount : 0;
    if ('Amount' in map) row[map['Amount']] = amount;
    if ('Expense' in map) row[map['Expense']] = expense;
    if ('Income' in map) row[map['Income']] = income;
    if (amountHeader === 'Total' && 'Total' in map) row[map['Total']] = expense - income;
    if ('Notes' in map) row[map['Notes']] = notesValue;
    row[map['Transfer']] = true;
    row[map['Payment ID']] = paymentId;
    return row;
  }

  const fromLeg = buildLeg(fromAccount, 'Expense', fromPayee || `Transfer to ${toAccount}`, fromMonth);
  const toLeg = buildLeg(toAccount, 'Income', toPayee || `Transfer from ${fromAccount}`, toMonth);
  const range = `${RECONCILE_SHEETS.transactions}!A:${columnLetter(width - 1)}`;

  // Sequential single-row appends, same as appendCardPaymentRows, so each
  // response's updatedRange yields that leg's own row number.
  const fromResp = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [fromLeg] },
  });
  const fromRowNumber = parseInt(fromResp.data.updates.updatedRange.match(/(\d+)(?::|$)/)[1], 10);

  const toResp = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [toLeg] },
  });
  const toRowNumber = parseInt(toResp.data.updates.updatedRange.match(/(\d+)(?::|$)/)[1], 10);

  return { paymentId, fromRowNumber, toRowNumber };
}

function isTruthyCell(v) {
  return v === true || v === 'TRUE' || v === 'true';
}

// "Convert to transfer" (the Edit sheet's Transfer toggle): turns an
// EXISTING transactions row -- normally an auto-imported bank notification,
// which EmailImport.gs can only ever log as a plain Expense or Income -- into
// one leg of a two-leg, Transfer=TRUE pair, without writing a duplicate of
// it. Same end state as appendTransferRows / appendCardPaymentRows (two
// Transfer=TRUE rows sharing a Payment ID):
//   - the row itself is rewritten in place from the edit form's current
//     values (so edits made before converting aren't lost), keeps its own
//     Expense/Income type, and gets Transfer=TRUE + Payment ID; Pending is
//     cleared like any other save (issue #89). Its payee is replaced with
//     the generated "Transfer to/from X" ("Payment to/from X" for a card
//     payment), the same wording a freshly written leg gets; the payee it
//     had is kept in the self-provisioned "Original Payee" column so undo
//     can put it back;
//   - the other leg is EITHER appended fresh on `otherAccount`, OR -- when
//     `linkRowNumber` is given -- an existing row on `otherAccount` (the
//     other half, imported separately) is tagged into the pair instead.
//     A linked row keeps its own date/amount/notes/cleared status; only
//     Payee (generated, old one saved the same way), Transfer, Payment ID,
//     Pending and Month are written.
// An Expense row is the "from" leg, an Income row the "to" leg.
//
// `cardPayment` (cash/bank -> credit card) follows the Add Payment
// convention: both legs get `month` (the card statement being paid) and
// payee wording "Payment to/from X". Otherwise each leg keeps its own
// billing month and both legs are worded "Transfer to/from X".
//
// rowNumbers are only positions -- they shift whenever anything above them
// is inserted/deleted -- so both live rows are re-read and checked (SOF,
// type, amount for the linked row, not already a payment leg) before
// anything is written. Throws a user-facing Error otherwise.
async function convertRowToTransfer(sheets, {
  rowNumber, account, type, otherAccount, amount, date, month, otherMonth,
  cleared, notes, linkRowNumber, cardPayment,
}) {
  const spreadsheetId = process.env.SHEET_ID;
  let map = await getHeaderMap(sheets, spreadsheetId, RECONCILE_SHEETS.transactions);
  requireColumns(map, 'transactions', ['SOF', 'Date', 'Cleared']);
  const amountHeader = 'Total' in map ? 'Total' : 'Amount';
  if (!(amountHeader in map)) throw new Error('transactions tab needs a "Total" or "Amount" column.');
  const payeeHeader = 'Payee' in map ? 'Payee' : ('Name' in map ? 'Name' : null);

  map = await getOrCreateTransactionsColumn(sheets, map, 'Transfer');
  map = await getOrCreateTransactionsColumn(sheets, map, 'Payment ID');
  if (payeeHeader) map = await getOrCreateTransactionsColumn(sheets, map, ORIGINAL_PAYEE_COLUMN);
  const width = Math.max(...Object.values(map)) + 1;
  const lastCol = columnLetter(width - 1);
  const otherType = type === 'Income' ? 'Expense' : 'Income';

  async function readRow(rn) {
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${RECONCILE_SHEETS.transactions}!A${rn}:${lastCol}${rn}`,
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
    return (resp.data.values && resp.data.values[0]) || [];
  }
  function rowType(row) {
    return 'Income/Expense' in map && row[map['Income/Expense']] === 'Income' ? 'Income' : 'Expense';
  }
  function rowAmount(row) {
    if ('Amount' in map) return Number(row[map['Amount']]) || 0;
    return Math.abs(Number(row[map[amountHeader]]) || 0);
  }
  function isPaymentLeg(row) {
    return isTruthyCell(row[map['Transfer']]) || !!String(row[map['Payment ID']] || '').trim();
  }

  const liveRow = await readRow(rowNumber);
  const liveSof = String(liveRow[map['SOF']] || '').trim();
  if (!liveSof) throw new Error('That transaction no longer exists -- refresh and try again.');
  if (liveSof.toLowerCase() !== String(account).trim().toLowerCase()) {
    throw new Error('That transaction has changed or moved since it was opened -- refresh and try again.');
  }
  if (isPaymentLeg(liveRow)) throw new Error('This transaction is already part of a transfer or card payment.');

  let linkRow = null;
  if (linkRowNumber) {
    if (linkRowNumber === rowNumber) throw new Error('A transaction can’t be linked with itself.');
    linkRow = await readRow(linkRowNumber);
    const linkSof = String(linkRow[map['SOF']] || '').trim();
    if (!linkSof || linkSof.toLowerCase() !== String(otherAccount).trim().toLowerCase()) {
      throw new Error(`The ${otherAccount} entry to link has changed or moved -- refresh and try again.`);
    }
    if (rowType(linkRow) !== otherType) {
      throw new Error(`The ${otherAccount} entry to link must be an ${otherType.toLowerCase()}.`);
    }
    if (Math.abs(rowAmount(linkRow) - amount) >= 0.5) {
      throw new Error(`The ${otherAccount} entry to link is for a different amount.`);
    }
    if (isPaymentLeg(linkRow)) throw new Error(`The ${otherAccount} entry is already part of a transfer or card payment.`);
  }

  const keep = linkRow ? 'b' : (type === 'Income' ? 'i' : 'e');
  const paymentId = generatePaymentId(convertedPaymentPrefix({ cardPayment: !!cardPayment, keep }));
  const dateSerial = dateToSerial(date);
  const thisMonthSerial = dateToSerial(month);
  const otherMonthSerial = dateToSerial(cardPayment ? month : otherMonth);
  const clearedValue = cleared === 'Cleared' ? 'Cleared' : 'Uncleared';
  const expense = type === 'Expense' ? amount : 0;
  const income = type === 'Income' ? amount : 0;

  // Cell-by-cell writes keyed on header name, so whatever else lives on a
  // row (Reconciled, Match ID/Status, any future self-provisioned column) is
  // left exactly as it was.
  const cellWrites = [];
  function setCell(rn, header, value) {
    if (!(header in map)) return;
    cellWrites.push({
      range: `${RECONCILE_SHEETS.transactions}!${columnLetter(map[header])}${rn}`,
      values: [[value]],
    });
  }
  // Both legs read as each other's counterparty, e.g. an OCBC expense
  // converted to a transfer to BCA becomes "Transfer to BCA" while the BCA
  // leg is "Transfer from OCBC". `payee` from the form is no longer used.
  const word = cardPayment ? 'Payment' : 'Transfer';
  const legPayee = (legType, counterparty) => `${word} ${legType === 'Income' ? 'from' : 'to'} ${counterparty}`;
  function renameLeg(rn, row, newPayee) {
    if (!payeeHeader) return;
    const old = String(row[map[payeeHeader]] == null ? '' : row[map[payeeHeader]]).trim();
    // Never overwrite a saved original (a row converted, undone and converted again).
    const saved = String(row[map[ORIGINAL_PAYEE_COLUMN]] == null ? '' : row[map[ORIGINAL_PAYEE_COLUMN]]).trim();
    if (!saved && old && old !== newPayee) setCell(rn, ORIGINAL_PAYEE_COLUMN, old);
    setCell(rn, payeeHeader, newPayee);
  }
  renameLeg(rowNumber, liveRow, legPayee(type, otherAccount));
  setCell(rowNumber, 'Income/Expense', type);
  setCell(rowNumber, 'Date', dateSerial);
  setCell(rowNumber, 'Month', thisMonthSerial);
  setCell(rowNumber, 'Cleared', clearedValue);
  setCell(rowNumber, 'Amount', amount);
  setCell(rowNumber, 'Expense', expense);
  setCell(rowNumber, 'Income', income);
  if (amountHeader === 'Total') setCell(rowNumber, 'Total', expense - income);
  setCell(rowNumber, 'Notes', notes || '');
  setCell(rowNumber, 'Transfer', true);
  setCell(rowNumber, 'Payment ID', paymentId);
  setCell(rowNumber, 'Pending', false);

  if (linkRow) {
    renameLeg(linkRowNumber, linkRow, legPayee(otherType, account));
    setCell(linkRowNumber, 'Month', otherMonthSerial);
    setCell(linkRowNumber, 'Transfer', true);
    setCell(linkRowNumber, 'Payment ID', paymentId);
    setCell(linkRowNumber, 'Pending', false);
  }
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: 'RAW', data: cellWrites },
  });

  if (linkRow) {
    return { paymentId, rowNumber, otherRowNumber: linkRowNumber, linked: true };
  }

  const otherPayee = legPayee(otherType, account);
  const oExpense = otherType === 'Expense' ? amount : 0;
  const oIncome = otherType === 'Income' ? amount : 0;
  const leg = new Array(width).fill('');
  if (payeeHeader) leg[map[payeeHeader]] = otherPayee;
  if ('Income/Expense' in map) leg[map['Income/Expense']] = otherType;
  leg[map['SOF']] = otherAccount;
  leg[map['Date']] = dateSerial;
  if ('Month' in map) leg[map['Month']] = otherMonthSerial;
  leg[map['Cleared']] = clearedValue;
  if ('Amount' in map) leg[map['Amount']] = amount;
  if ('Expense' in map) leg[map['Expense']] = oExpense;
  if ('Income' in map) leg[map['Income']] = oIncome;
  if (amountHeader === 'Total' && 'Total' in map) leg[map['Total']] = oExpense - oIncome;
  if ('Notes' in map) leg[map['Notes']] = cardPayment ? 'Card payment' : 'Transfer';
  leg[map['Transfer']] = true;
  leg[map['Payment ID']] = paymentId;

  const resp = await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${RECONCILE_SHEETS.transactions}!A:${lastCol}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [leg] },
  });
  const otherRowNumber = parseInt(resp.data.updates.updatedRange.match(/(\d+)(?::|$)/)[1], 10);
  return { paymentId, rowNumber, otherRowNumber, linked: false };
}

// Read-only: rows that could be the OTHER half of a transfer the user is
// converting -- i.e. the counterpart that was imported separately (say the
// card's own "payment received" email next to the bank's "transfer out"
// one). A candidate is on a different account than `account` (or exactly
// `otherAccount` when given), has the opposite type, the same amount
// (within Rp0.5), isn't already a payment leg, and is dated within
// `windowDays` of `date`. Closest date first.
function findTransferCandidates(txnRows, { rowNumber, account, otherAccount, type, amount, date, windowDays }) {
  const wantType = type === 'Income' ? 'Expense' : 'Income';
  const acct = String(account || '').trim().toLowerCase();
  const other = otherAccount ? String(otherAccount).trim().toLowerCase() : null;
  const dayMs = 24 * 60 * 60 * 1000;
  const win = (windowDays || 7) * dayMs;
  return txnRows
    .filter((r) => {
      if (r.rowNumber === rowNumber) return false;
      const sof = (r.sof || '').toLowerCase();
      if (!sof || sof === acct) return false;
      if (other && sof !== other) return false;
      if (r.type !== wantType) return false;
      if (r.isTransfer || r.paymentId) return false;
      if (Math.abs((r.displayAmount || 0) - amount) >= 0.5) return false;
      if (!r.date || !date) return false;
      return Math.abs(r.date - date) <= win;
    })
    .map((r) => ({ row: r, distance: Math.abs(r.date - date) }))
    .sort((a, b) => a.distance - b.distance || b.row.rowNumber - a.row.rowNumber)
    .map(({ row }) => row);
}

// A card's statement for one month, worked out from `transactions` (see
// api/_lib/statements.js) -- replaces the Diary "Billed" lookup. Read-only.
// `month` is a UTC first-of-month Date (parseISOMonth). Returns null when
// the card isn't in Accounts.
async function getCardStatement(sheets, { cardAccount, month }) {
  const [{ accounts }, { rows }] = await Promise.all([
    fetchAccountsForReconcile(sheets),
    fetchTransactionsForReconcile(sheets),
  ]);
  const card = findAccount(accounts, cardAccount);
  if (!card) return null;
  return statementFor(rows, { card: card.name, month: monthKey(month), today: todayWIBDate(), dueDay: card.statementDueDay });
}

// Finds every transactions-tab row tagged with `paymentId` and deletes them
// (highest row number first, so deleting one doesn't shift the row number of
// another still pending deletion in the same batch). Works even if only one
// leg is still findable (e.g. the other was already removed by hand) --
// callers surface `deletedCount` so the UI can say so.
//
// Also surfaces `cardAccount`/`month` (read off the Income leg -- see
// appendCardPaymentRows's buildLeg calls, the card side is always the
// 'Income' type) before anything is deleted, so the caller can report that
// card statement again (GitHub issue #37) without the client having to
// know or resend them. Both come back null if the Income leg isn't found or
// the sheet is missing the columns needed to read it.
async function deletePaymentRows(sheets, paymentId) {
  const spreadsheetId = process.env.SHEET_ID;
  const { map, values } = await readTabWithHeader(sheets, spreadsheetId, RECONCILE_SHEETS.transactions, 'AZ');
  if (!('Payment ID' in map)) return { deletedCount: 0, cardAccount: null, month: null };

  const paymentIdCol = map['Payment ID'];
  const keepTypes = paymentIdKind(paymentId).keepTypes;
  const rowNumbers = [];
  const revertRowNumbers = [];
  let cardAccount = null;
  let month = null;
  values.forEach((row, i) => {
    if (String(row[paymentIdCol] || '').trim() !== String(paymentId).trim()) return;
    const isCardLeg = 'Income/Expense' in map && row[map['Income/Expense']] === 'Income';
    // A converted payment's pre-existing leg(s) are the user's original
    // (usually bank-email-imported) rows -- put them back to plain
    // transactions instead of deleting them. See convertRowToTransfer.
    const legType = isCardLeg ? 'Income' : 'Expense';
    if (keepTypes.includes(legType)) revertRowNumbers.push(i + 2);
    else rowNumbers.push(i + 2);
    if (isCardLeg && !cardAccount) {
      if ('SOF' in map && row[map['SOF']]) cardAccount = String(row[map['SOF']]);
      if ('Month' in map && typeof row[map['Month']] === 'number') month = serialToDate(row[map['Month']]);
    }
  });

  // Revert BEFORE deleting -- deletes shift row numbers below them.
  if (revertRowNumbers.length) {
    const data = [];
    const payeeHeader = 'Payee' in map ? 'Payee' : ('Name' in map ? 'Name' : null);
    const origCol = map[ORIGINAL_PAYEE_COLUMN];
    revertRowNumbers.forEach((rn) => {
      if ('Transfer' in map) data.push({ range: `${RECONCILE_SHEETS.transactions}!${columnLetter(map['Transfer'])}${rn}`, values: [[false]] });
      data.push({ range: `${RECONCILE_SHEETS.transactions}!${columnLetter(paymentIdCol)}${rn}`, values: [['']] });
      // Put back the payee convertRowToTransfer replaced with "Transfer to X".
      const original = origCol === undefined ? '' : String(values[rn - 2][origCol] == null ? '' : values[rn - 2][origCol]).trim();
      if (original && payeeHeader) {
        data.push({ range: `${RECONCILE_SHEETS.transactions}!${columnLetter(map[payeeHeader])}${rn}`, values: [[original]] });
        data.push({ range: `${RECONCILE_SHEETS.transactions}!${columnLetter(origCol)}${rn}`, values: [['']] });
      }
    });
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: 'RAW', data },
    });
  }

  rowNumbers.sort((a, b) => b - a);
  for (const rowNumber of rowNumbers) {
    await deleteSheetRow(sheets, RECONCILE_SHEETS.transactions, rowNumber);
  }

  return { deletedCount: rowNumbers.length, revertedCount: revertRowNumbers.length, cardAccount, month };
}

async function updateAccountLastReconciled(sheets, accountsMap, rowNumber, asOfDate, statementAmount, isCash) {
  requireColumns(accountsMap, 'Accounts', ['Last Reconciled Through', 'Last Reconciled Statement']);
  const throughColIndex = accountsMap['Last Reconciled Through'];
  const throughCol = columnLetter(throughColIndex);
  const stmtCol = columnLetter(accountsMap['Last Reconciled Statement']);
  const spreadsheetId = process.env.SHEET_ID;
  // `statementAmount` is the raw value the user typed / that's logged in the
  // Reconciliations tab: positive = "have money" for cash accounts (see
  // actionCalculate's comment), positive = "amount owed" for credit cards.
  // The Accounts tab's "Last Reconciled Statement" cell, though, is meant to
  // read as a plain balance regardless of account type -- positive = you
  // have that much, negative = you owe it. Cash accounts already match that
  // convention as typed; credit cards don't, so flip the sign for this cell
  // only. Nothing else (the Reconciliations log, the API response, the
  // reconcile-screen math) is affected -- only what lands in this one cell.
  const accountsTabAmount = isCash ? statementAmount : -statementAmount;
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: 'RAW',
      data: [
        { range: `${RECONCILE_SHEETS.accounts}!${throughCol}${rowNumber}`, values: [[dateToSerial(asOfDate)]] },
        { range: `${RECONCILE_SHEETS.accounts}!${stmtCol}${rowNumber}`, values: [[accountsTabAmount]] },
      ],
    },
  });
  // "Last Reconciled Through" is a self-provisioned column (Reconcile.gs
  // created it on first run, in whatever order it landed -- see this file's
  // header comment) and may never have had Date number-formatting applied.
  // A RAW numeric write only sets the value, not the display format, so an
  // unformatted cell shows the bare serial number (e.g. "46270") instead of
  // a date. Stamp the format on every write so it always renders as a date
  // regardless of the column's prior formatting state.
  const sheetId = await getSheetGridId(sheets, spreadsheetId, RECONCILE_SHEETS.accounts);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        {
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: rowNumber - 1,
              endRowIndex: rowNumber,
              startColumnIndex: throughColIndex,
              endColumnIndex: throughColIndex + 1,
            },
            cell: { userEnteredFormat: { numberFormat: { type: 'DATE', pattern: 'dd/mm/yyyy' } } },
            fields: 'userEnteredFormat.numberFormat',
          },
        },
      ],
    },
  });
}

async function clearAccountLastReconciled(sheets, accountsMap, rowNumber) {
  const throughCol = columnLetter(accountsMap['Last Reconciled Through']);
  const stmtCol = columnLetter(accountsMap['Last Reconciled Statement']);
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: {
      valueInputOption: 'RAW',
      data: [
        { range: `${RECONCILE_SHEETS.accounts}!${throughCol}${rowNumber}`, values: [['']] },
        { range: `${RECONCILE_SHEETS.accounts}!${stmtCol}${rowNumber}`, values: [['']] },
      ],
    },
  });
}

async function getOrCreateLogSheet(sheets) {
  const spreadsheetId = process.env.SHEET_ID;
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  let sheet = (meta.data.sheets || []).find((s) => s.properties.title === RECONCILE_SHEETS.log);
  if (!sheet) {
    const addResponse = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: RECONCILE_SHEETS.log } } }] },
    });
    sheet = addResponse.data.replies[0].addSheet;
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${RECONCILE_SHEETS.log}!A1:${columnLetter(RECONCILIATION_LOG_COLUMNS.length - 1)}1`,
      valueInputOption: 'RAW',
      requestBody: { values: [RECONCILIATION_LOG_COLUMNS] },
    });
  }
  const map = await getHeaderMap(sheets, spreadsheetId, RECONCILE_SHEETS.log);
  requireColumns(map, 'Reconciliations', RECONCILIATION_LOG_COLUMNS);
  return map;
}

async function logReconciliation(sheets, entry) {
  const spreadsheetId = process.env.SHEET_ID;
  const map = await getOrCreateLogSheet(sheets);
  const width = Math.max(...Object.values(map)) + 1;
  const row = new Array(width).fill('');

  row[map['Timestamp']] = dateToSerial(new Date());
  row[map['Account']] = entry.account;
  row[map['Period Start']] = dateToSerial(entry.periodStart);
  row[map['Period End']] = dateToSerial(entry.periodEnd);
  row[map['System Total']] = entry.systemTotal;
  row[map['Statement Amount']] = entry.statementAmount;
  row[map['Variance']] = entry.variance;
  row[map['Matched Count']] = entry.matchedCount;
  row[map['Adjustment Type']] = entry.adjustmentType || '';
  row[map['Adjustment Amount']] = entry.adjustmentAmount || '';
  row[map['Status']] = entry.status;

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${RECONCILE_SHEETS.log}!A:${columnLetter(width - 1)}`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
}

async function getReconciliationLogRows(sheets, accountName) {
  const spreadsheetId = process.env.SHEET_ID;
  const log = await readTabWithHeader(sheets, spreadsheetId, RECONCILE_SHEETS.log, 'Z', { missingOk: true });
  if (!log) return { map: null, rows: [] };
  const { map, values } = log;

  const rows = [];
  values.forEach((row, i) => {
    const account = row[map['Account']];
    if (!account || String(account).trim().toLowerCase() !== accountName.toLowerCase()) return;
    const periodStartSerial = row[map['Period Start']];
    const periodEndSerial = row[map['Period End']];
    rows.push({
      rowNumber: i + 2,
      timestampSerial: row[map['Timestamp']],
      account: String(account).trim(),
      periodStart: typeof periodStartSerial === 'number' ? serialToDate(periodStartSerial) : null,
      periodStartSerial,
      periodEnd: typeof periodEndSerial === 'number' ? serialToDate(periodEndSerial) : null,
      systemTotal: row[map['System Total']],
      statementAmount: row[map['Statement Amount']],
      variance: row[map['Variance']],
      matchedCount: row[map['Matched Count']],
      adjustmentType: row[map['Adjustment Type']] || '',
      adjustmentAmount: row[map['Adjustment Amount']] || 0,
      status: row[map['Status']],
    });
  });

  return { map, rows };
}

// Batched read of the Reconciliations tab returning, per account, the
// timestamp of its most recent reconciliation *action* (when it was
// actually performed/logged) -- distinct from Accounts' "Last Reconciled
// Through" (a user-chosen statement as-of date). One sheet read for every
// account, rather than getReconciliationLogRows()'s one-read-per-account
// (that function still exists for the single-account detail/undo flows).
// actionUndo deletes the corresponding log row on undo, so the max
// Timestamp per account here always reflects current state, no extra
// bookkeeping needed.
async function getLastReconciledTimestamps(sheets) {
  const spreadsheetId = process.env.SHEET_ID;
  const log = await readTabWithHeader(sheets, spreadsheetId, RECONCILE_SHEETS.log, 'Z', { missingOk: true });
  if (!log) return {};
  const { map, values } = log;
  if (!('Account' in map) || !('Timestamp' in map)) return {};

  const latestSerial = {};
  values.forEach((row) => {
    const account = row[map['Account']];
    const timestampSerial = row[map['Timestamp']];
    if (!account || typeof timestampSerial !== 'number') return;
    const key = String(account).trim().toLowerCase();
    if (!(key in latestSerial) || timestampSerial > latestSerial[key]) latestSerial[key] = timestampSerial;
  });

  const result = {};
  Object.keys(latestSerial).forEach((key) => {
    result[key] = serialToDate(latestSerial[key]).toISOString();
  });
  return result;
}

async function deleteSheetRow(sheets, sheetName, rowNumber) {
  const spreadsheetId = process.env.SHEET_ID;
  const gridId = await getSheetGridId(sheets, spreadsheetId, sheetName);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        {
          deleteDimension: {
            range: { sheetId: gridId, dimension: 'ROWS', startIndex: rowNumber - 1, endIndex: rowNumber },
          },
        },
      ],
    },
  });
}

module.exports = {
  RECONCILE_SHEETS,
  RECONCILIATION_LOG_COLUMNS,
  round2,
  parseISODate,
  formatISODate,
  todayWIBDate,
  parseISOMonth,
  billingMonthForDate,
  isCashAccountType,
  fetchAccountsForReconcile,
  findAccount,
  fetchTransactionsForReconcile,
  sumClearedTransactions,
  sumCumulativeClearedTransactions,
  markRowsReconciled,
  markRowsCleared,
  unmarkRowsReconciled,
  appendAdjustmentRow,
  appendPlainTransactionRow,
  appendCardPaymentRows,
  appendTransferRows,
  convertRowToTransfer,
  findTransferCandidates,
  paymentIdKind,
  isConvertedPaymentId,
  isTransferPaymentId,
  getCardStatement,
  deletePaymentRows,
  shiftMonth,
  updateAccountLastReconciled,
  clearAccountLastReconciled,
  logReconciliation,
  getReconciliationLogRows,
  getLastReconciledTimestamps,
  deleteSheetRow,
  getSheetsClient,
  getWriteSheetsClient,
};
