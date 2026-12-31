// @googleapis/sheets, not the whole googleapis package: requiring googleapis
// costs ~0.5s of CPU on every cold start (it loads every Google API), which
// was most of the dashboard's Vercel Fluid Active CPU. The Sheets-only
// package loads in ~0.06s and has the same sheets() / auth.GoogleAuth API.
const { sheets: sheetsApi, auth: googleAuth } = require('@googleapis/sheets');
const { wrapClient } = require('./read-batcher');
const { SETTINGS_TAB, SETTINGS_RANGE, SETTINGS_SCHEMA, parseSettings, settingCellValue, normalizeKey: normalizeSettingKey } = require('./settings');
const {
  KIND_COLUMN,
  KIND_RULE_COLUMN,
  BILL_ID_COLUMN,
  classifyKind,
  markInvestLegs,
  payeeKindMap,
  normalizeSpendingKind,
} = require('./kinds');
const { BILL_YEAR_THRESHOLD, resolveKind, totalMonths, isCardRowFn } = require('./bills');
const { planBillsFn } = require('./debt');
const {
  CATEGORY_COLUMN,
  CATEGORY_RULE_COLUMN,
  CATEGORIES_RANGE,
  DEFAULT_CATEGORIES,
  parseCategoryRows,
  buildCategoryContext,
  classifyCategory,
  normalizeCategoryName,
} = require('./categories');
const { parseSpreadWeeks } = require('./week');
const {
  ENVELOPES_TAB,
  OVERRIDES_TAB,
  MOVES_TAB,
  applyEnvelopes,
} = require('./envelopes');
const {
  SPLITS_RANGE,
  INBOX_ID_COLUMN,
  parseSplitRows,
  attachSplits,
  expandSplitRows,
} = require('./splits');
const {
  STEAL_COLUMN,
  isTruthy,
  isStealRow,
  stealRowsFromTransactions,
} = require('./txn-steals');

// Spread income / spread expense (api/_lib/week.js): an Income or Variable
// Expense row's `Spread Weeks` = N spreads its amount over N budget weeks.
// Self-provisioned on first save.
const SPREAD_WEEKS_COLUMN = 'Spread Weeks';

// BILL_YEAR_THRESHOLD (from ./bills): a far-future Ends (e.g. Dec 2099)
// means "recurring, doesn't really end". Since WS2 a row's Kind column says
// whether it's a bill or an installment; the year is only the fallback for
// rows with no Kind set. See api/_lib/bills.js.

// Google Sheets serial-date epoch is Dec 30, 1899.
function serialToDate(serial) {
  const epoch = Date.UTC(1899, 11, 30);
  return new Date(epoch + serial * 24 * 60 * 60 * 1000);
}

function dateToSerial(date) {
  const epoch = Date.UTC(1899, 11, 30);
  return Math.round((date.getTime() - epoch) / (24 * 60 * 60 * 1000));
}

// A Month cell from "YYYY-MM": the serial, or blank. Only credit-card rows
// carry a month (see billingMonthForDate in api/_lib/reconcile.js).
function monthToSerial(ym) {
  return /^\d{4}-\d{2}$/.test(String(ym || '')) ? dateToSerial(new Date(`${ym}-01T00:00:00Z`)) : '';
}

// Finds the numeric grid sheetId for a tab by name -- needed for row-delete
// batchUpdate requests, which address sheets by id rather than name.
async function getSheetGridId(sheets, spreadsheetId, sheetName) {
  const meta = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties',
  });
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === sheetName);
  if (!sheet) throw new Error(`Sheet "${sheetName}" not found`);
  return sheet.properties.sheetId;
}

function monthKey(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function monthLabel(key) {
  const [y, m] = key.split('-');
  return `${MONTH_NAMES[parseInt(m, 10) - 1]} ${y}`;
}

// Both clients are built once per warm function instance and shared, so
// every helper that calls getSheetsClient() on its own still goes through the
// same read batcher (./read-batcher.js): concurrent values.get calls become
// one values.batchGet, i.e. one read against the 60/min/user Sheets quota.
let readClient = null;
let writeClient = null;

function getSheetsClient() {
  if (readClient) return readClient;
  const auth = new googleAuth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    },
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  readClient = wrapClient(sheetsApi({ version: 'v4', auth }));
  return readClient;
}

// Separate write-capable client (Editor access, full spreadsheets scope) --
// only ever used by the transaction-write endpoints. Every other endpoint in
// this app uses getSheetsClient() above and can never write.
function getWriteSheetsClient() {
  if (writeClient) return writeClient;
  const auth = new googleAuth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_WRITE_SERVICE_ACCOUNT_EMAIL,
      private_key: (process.env.GOOGLE_WRITE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    },
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  writeClient = wrapClient(sheetsApi({ version: 'v4', auth }));
  return writeClient;
}

async function fetchAccountRows() {
  const sheets = getSheetsClient();

  // Columns: Name, Type
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEET_ID,
    range: 'Accounts!A2:B',
    valueRenderOption: 'UNFORMATTED_VALUE',
  });

  const rows = response.data.values || [];

  return rows
    .filter((row) => row[0])
    .map((row) => ({ name: row[0], type: row[1] || '' }));
}

// One installmentsbills row (UNFORMATTED_VALUE cells) as fetchInstallmentRows()
// returns it. Shared with bills-write.js, which checks a row against what the
// page showed: both sides must read the cells the same way.
// A Starts / Ends cell: a serial date, or 'YYYY-MM-DD' text (a date written
// into a plain-text column by the first Add bill build), else null.
function installmentDateCell(v) {
  if (typeof v === 'number') return serialToDate(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v == null ? '' : v).trim());
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
}

function installmentRowFromCells(row, { idIdx = -1, kindIdx = -1, categoryIdx = -1 } = {}) {
  const name = row[0] || '(unnamed)';
  const amount = parseFloat(row[2]) || 0;
  const isActiveRaw = row[3];
  const isActive = isActiveRaw === true || isActiveRaw === 'TRUE' || isActiveRaw === 'true';
  const endDate = installmentDateCell(row[4]);
  const hasEndDate = !!endDate;
  const { kind, kindSet, isBill } = resolveKind(kindIdx >= 0 ? row[kindIdx] : '', endDate);
  const sof = String(row[1] || '').trim();
  const startDate = installmentDateCell(row[5]);
  const dayOfMonth = Number(row[8]) || null;
  const id = idIdx >= 0 && row[idIdx] ? String(row[idIdx]).trim() : null;
  const category = categoryIdx >= 0 && row[categoryIdx] ? String(row[categoryIdx]).trim().replace(/\s+/g, ' ') : null;

  const remarks = String(row[7] == null ? '' : row[7]).trim();
  const out = { id, name, sof, amount, isActive, hasEndDate, endDate, startDate, dayOfMonth, isBill, kind, kindSet, category, remarks };
  out.totalMonths = totalMonths(out);
  return out;
}

async function fetchInstallmentRows() {
  const sheets = getSheetsClient();

  // Columns: Name, SOF, Amount, is_active, Ends, Starts, Months, Remarks,
  // day of month -- by position. Plus `ID` (the permanent IB-n code), which
  // InstallmentsBills.gs self-provisions at the end, so it's found by header
  // name: the read starts at row 1 for that and is widened past column I.
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEET_ID,
    range: 'installmentsbills!A1:Z',
    // Without this, Sheets returns the *displayed* text (e.g. "Rp 5.000.000"),
    // which parseFloat can't read. This returns the underlying raw number/boolean.
    valueRenderOption: 'UNFORMATTED_VALUE',
  });

  const all = response.data.values || [];
  const headers = (all[0] || []).map((h) => String(h || '').trim());
  const idIdx = headers.indexOf('ID');
  // WS2: Cash bill / Card bill / Installment, self-provisioned by
  // InstallmentsBills.gs (Finances > Setup > Bill Kinds…). Blank -> fallback.
  const kindIdx = headers.indexOf('Kind');
  // Category system (C2): the bill's category, added by Categories.gs
  // (Finances > Setup > Categories…). Blank -> none.
  const categoryIdx = headers.indexOf('Category');
  const rows = all.slice(1);

  return rows.map((row) => installmentRowFromCells(row, { idIdx, kindIdx, categoryIdx }));
}

// Reads the header row (row 1) of a tab and returns a { headerName: index0 }
// map -- same pattern api/_lib/reconcile.js already uses for its own
// self-provisioned columns (Reconciled, Reconciled Date, Transfer, Payment
// ID), kept as its own copy here rather than shared to avoid touching that
// already-working, self-contained module. Used for columns like `Pending`
// (see EmailImport.gs / issue #38) that land at an unpredictable position
// after the fixed A:K columns other functions in this file assume.
async function getHeaderMap(sheets, spreadsheetId, sheetName) {
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${sheetName}!1:1`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  return headerMapFromRow(response.data.values && response.data.values[0]);
}

function headerMapFromRow(headers) {
  const map = {};
  (headers || []).forEach((h, i) => {
    if (h !== undefined && h !== null && h !== '') map[String(h).trim()] = i;
  });
  return map;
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

async function fetchTransactionRows() {
  const sheets = getSheetsClient();
  const spreadsheetId = process.env.SHEET_ID;

  // `Pending` (see EmailImport.gs / issue #38) is a self-provisioned column
  // that may not exist at all yet (a sheet that's never had EmailImport.gs
  // run on it) and, once it does, lands somewhere after the fixed A:K
  // columns below -- read by header name and defaulted to "not pending"
  // when missing, same graceful-fallback convention as Reconciled/Transfer
  // elsewhere in this app.
  //
  // Header and data come from one read (row 1 onwards) rather than a header
  // read followed by a data read: one fewer request against the Sheets
  // quota, and nothing is awaited before the read, so it batches with
  // whatever the caller fires alongside it (see ./read-batcher.js).
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: 'transactions!A1:AZ',
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const all = response.data.values || [];
  const headerMap = headerMapFromRow(all[0]);
  const pendingIdx = headerMap['Pending'];
  const hasPendingColumn = pendingIdx !== undefined;
  // Transfer / Payment ID: self-provisioned by a card payment (Add Payment,
  // or "Convert to card payment" on the edit sheet) -- same graceful
  // fallback, defaults to "not a payment leg".
  const transferIdx = headerMap['Transfer'];
  const paymentIdIdx = headerMap['Payment ID'];
  // WS1: Kind / Kind Rule (see api/_lib/kinds.js) and Source ID, the Bill
  // ID InstallmentsBills.gs stamps on rows it inserts. Same fallback: a
  // missing column reads as blank.
  const kindIdx = headerMap[KIND_COLUMN];
  const kindRuleIdx = headerMap[KIND_RULE_COLUMN];
  const billIdIdx = headerMap[BILL_ID_COLUMN];
  // Category system (C1): Category / Category Rule, see
  // api/_lib/categories.js. Same fallback.
  const categoryIdx = headerMap[CATEGORY_COLUMN];
  const categoryRuleIdx = headerMap[CATEGORY_RULE_COLUMN];
  const spreadWeeksIdx = headerMap[SPREAD_WEEKS_COLUMN];
  // Inbox ID: the Import Inbox's ID, also the key split lines hang off
  // (api/_lib/splits.js).
  const inboxIdIdx = headerMap[INBOX_ID_COLUMN];
  // Steal: paid by the hole, not the weekly budget (api/_lib/txn-steals.js).
  const stealIdx = headerMap[STEAL_COLUMN];
  const reconciledIdx = headerMap['Reconciled'];

  // Columns: Payee, Income/Expense, SOF, Date, Month, Cleared, Amount,
  // Expense, Income, Total, Notes. rowNumber (1-based sheet row, accounting
  // for the header row) is included so edit/delete endpoints know which row
  // to target. Widened from A2:K to A2:Z so self-provisioned trailing
  // columns like Pending are actually within the fetched range, then to
  // A:AZ once WS1's Kind columns pushed the header row past column W. The
  // read itself is at the top of this function, from row 1.
  const rows = all.slice(1);
  const result = [];

  rows.forEach((row, i) => {
    if (!row[0]) return; // skip blank rows

    const payee = row[0];
    const type = row[1] === 'Income' ? 'Income' : 'Expense';
    const sof = row[2] || '';
    const dateSerial = row[3];
    const hasDate = typeof dateSerial === 'number';
    const date = hasDate ? serialToDate(dateSerial) : null;
    const monthSerial = row[4];
    const hasMonth = typeof monthSerial === 'number';
    const monthDate = hasMonth ? serialToDate(monthSerial) : null;
    const clearedRaw = (row[5] || '').toString().trim();
    const isCleared = clearedRaw.toLowerCase() === 'cleared';
    const amount = parseFloat(row[6]) || 0;
    const notes = row[10] || '';
    const pendingRaw = hasPendingColumn ? row[pendingIdx] : undefined;
    const isPending = pendingRaw === true || pendingRaw === 'TRUE' || pendingRaw === 'true';
    const transferRaw = transferIdx !== undefined ? row[transferIdx] : undefined;
    const paymentIdRaw = paymentIdIdx !== undefined ? row[paymentIdIdx] : undefined;
    const cell = (idx) => (idx !== undefined && row[idx] !== undefined && row[idx] !== null ? String(row[idx]).trim() : '');

    result.push({
      rowNumber: i + 2,
      payee,
      type,
      sof,
      date,
      hasDate,
      month: hasMonth ? monthKey(monthDate) : null,
      cleared: clearedRaw,
      isCleared,
      amount,
      notes,
      isPending,
      isTransfer: transferRaw === true || transferRaw === 'TRUE' || transferRaw === 'true',
      paymentId: paymentIdRaw ? String(paymentIdRaw).trim() : null,
      storedKind: cell(kindIdx) || null,
      storedKindRule: cell(kindRuleIdx) || null,
      billId: cell(billIdIdx) || null,
      storedCategory: cell(categoryIdx) || null,
      storedCategoryRule: cell(categoryRuleIdx) || null,
      spreadWeeks: parseSpreadWeeks(spreadWeeksIdx !== undefined ? row[spreadWeeksIdx] : null),
      inboxId: cell(inboxIdIdx) || null,
      steal: stealIdx !== undefined ? isTruthy(row[stealIdx]) : false,
      isReconciled: reconciledIdx !== undefined ? isTruthy(row[reconciledIdx]) : false,
    });
  });

  return result;
}

// Adds the effective `kind` / `kindRule` to rows from fetchTransactionRows()
// (see api/_lib/kinds.js). `payeeKinds` comes from payeeKindMap(). `offset`:
// the row's category result had offset: true (an Income row with a
// spending category -> Variable); pass it whenever the category is known.
function classifyTransactionRow(r, payeeKinds, offset) {
  return classifyKind({
    offset: !!offset,
    type: r.type,
    isTransfer: r.isTransfer,
    investOut: r.investOut,
    billId: r.billId,
    notes: r.notes,
    payee: r.payee,
    storedKind: r.storedKind,
    storedRule: r.storedKindRule,
  }, payeeKinds);
}

// Adds the effective `category` / `categoryGroup` / `categoryRule` to a row
// from fetchTransactionRows() (see api/_lib/categories.js). `ctx` comes from
// buildCategoryContext().
function classifyTransactionCategory(r, ctx) {
  return classifyCategory({
    type: r.type,
    isTransfer: r.isTransfer,
    billId: r.billId,
    notes: r.notes,
    payee: r.payee,
    storedCategory: r.storedCategory,
    storedCategoryRule: r.storedCategoryRule,
  }, ctx);
}

// { 'IB-3': 'Utilities', … } from fetchInstallmentRows() rows: each bill's
// category, for category rule 3 (a row copied from a bill gets its
// category).
function billCategoryMap(billRows) {
  const out = {};
  (billRows || []).forEach((b) => {
    if (b.id && b.category) out[String(b.id).trim().toUpperCase()] = b.category;
  });
  return out;
}

// fetchTransactionRows() plus each row's effective Kind and Category --
// what every fixed/variable consumer (the weekly budget, WS4 onwards) and
// every category consumer (Where it went, WS8) should read. Three extra
// small reads, in parallel: the Payees tab (Kind and Category defaults),
// the Categories tab and installmentsbills (bill categories).
async function fetchClassifiedTransactionRows() {
  const [rows, payees, cats, bills, accounts] = await Promise.all([
    fetchTransactionRows(),
    fetchPayeeRows(),
    fetchCategoryRows(),
    fetchInstallmentRows(),
    fetchAccountRows(),
  ]);
  return classifyRows(rows, payees, cats, bills, accounts).rows;
}

// Adds Kind and Category to every row (in place). Returns { rows, ctx }.
// accounts (optional): marks the paying legs of transfers into investment
// accounts, which count as Variable (markInvestLegs in kinds.js).
const INVEST_CATEGORY = 'Investing';
function classifyRows(rows, payees, cats, bills, accounts) {
  if (accounts) markInvestLegs(rows, accounts);
  const payeeKinds = payeeKindMap(payees);
  const ctx = buildCategoryContext(cats.categories, payees, billCategoryMap(bills));
  rows.forEach((r) => {
    // Category first: a spending category on an Income row makes it
    // Variable (an offset).
    const cat = classifyTransactionCategory(r, ctx);
    r.category = cat.category;
    r.categoryGroup = cat.group;
    r.categoryRule = cat.rule;
    r.offset = !!cat.offset;
    const { kind, rule } = classifyTransactionRow(r, payeeKinds, cat.offset);
    r.kind = kind;
    r.kindRule = rule;
    // A transfer into an investment account counted as spending has no
    // category of its own (transfers get none): give it one, so Where it
    // went doesn't list it as Uncategorised.
    if (r.isTransfer && r.investOut && kind !== 'Transfer' && !r.category) {
      r.category = INVEST_CATEGORY;
      r.categoryGroup = 'Savings';
      r.categoryRule = 'invest';
    }
  });
  return { rows, ctx };
}

// The Splits tab (api/_lib/splits.js) as { byId, warnings }. No tab yet
// means no splits.
async function fetchSplitRows(sheetsClient) {
  const sheets = sheetsClient || getSheetsClient();
  let values = [];
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEET_ID,
      range: SPLITS_RANGE,
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
    values = response.data.values || [];
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (!/unable to parse range/i.test(msg)) throw err;
  }
  return parseSplitRows(values);
}

// fetchClassifiedTransactionRows() plus each split row's lines on
// r.split (api/_lib/splits.js). Returns { rows, ctx, splitWarnings }:
// rows are the ledger view (one per transactions row); pass them through
// expandSplitRows() for the budget view.
async function fetchClassifiedTransactionRowsWithSplits() {
  const [rows, payees, cats, bills, splits, accounts] = await Promise.all([
    fetchTransactionRows(),
    fetchPayeeRows(),
    fetchCategoryRows(),
    fetchInstallmentRows(),
    fetchSplitRows(),
    fetchAccountRows(),
  ]);
  const { ctx } = classifyRows(rows, payees, cats, bills, accounts);
  ctx.accounts = accounts; // transfer lines: which accounts are investment ones
  const { orphans } = attachSplits(rows, splits.byId, ctx);
  const splitWarnings = splits.warnings.slice();
  if (orphans.length) splitWarnings.push(`Split lines on the Splits tab point at an Inbox ID no transaction has: ${orphans.slice(0, 5).join(', ')}${orphans.length > 5 ? '…' : ''}.`);
  rows.filter((r) => r.split && r.split.error).forEach((r) => {
    splitWarnings.push(`${r.payee} (row ${r.rowNumber}) counts whole: ${r.split.error}`);
  });
  return { rows, ctx, splitWarnings };
}

// The Categories tab (apps-script/Categories.gs), A:F by position like
// Payees. Missing or empty tab -> the built-in DEFAULT_CATEGORIES, with
// fromTab false so a page can say so.
async function fetchCategoryRows(sheetsClient) {
  const sheets = sheetsClient || getSheetsClient();
  let values = null;
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEET_ID,
      range: CATEGORIES_RANGE,
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
    values = response.data.values || [];
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (!/unable to parse range/i.test(msg)) throw err;
  }
  const parsed = values ? parseCategoryRows(values) : [];
  if (!parsed.length) return { categories: DEFAULT_CATEGORIES, fromTab: false };
  return { categories: parsed, fromTab: true };
}

// Makes sure every header in `names` exists on the transactions tab,
// appending missing ones at the end (adding grid columns if the tab is
// full). Same self-provisioning pattern as getOrCreateTransactionsColumn in
// api/_lib/reconcile.js. Returns the updated header map.
async function ensureTransactionsColumns(sheets, headerMap, names) {
  const missing = names.filter((n) => headerMap[n] === undefined);
  if (!missing.length) return headerMap;
  const spreadsheetId = process.env.SHEET_ID;
  const map = { ...headerMap };
  let next = Object.keys(map).length ? Math.max(...Object.values(map)) + 1 : 0;
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const tab = (meta.data.sheets || []).find((t) => t.properties.title === 'transactions');
  if (!tab) throw new Error('Sheet "transactions" not found');
  const have = (tab.properties.gridProperties && tab.properties.gridProperties.columnCount) || 0;
  const need = next + missing.length;
  if (have < need) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ appendDimension: { sheetId: tab.properties.sheetId, dimension: 'COLUMNS', length: need - have } }] },
    });
  }
  const data = missing.map((name) => {
    map[name] = next;
    return { range: `transactions!${columnLetter(next++)}1`, values: [[name]] };
  });
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: 'RAW', data } });
  return map;
}

// Everything classifyCategory() needs, read fresh for a write: the
// Categories tab, payee defaults and bill categories, in parallel.
async function fetchCategoryContext(sheetsClient) {
  const sheets = sheetsClient || getSheetsClient();
  const [cats, payees, bills] = await Promise.all([
    fetchCategoryRows(sheets),
    fetchPayeeRows(sheets),
    fetchInstallmentRows(),
  ]);
  return buildCategoryContext(cats.categories, payees, billCategoryMap(bills));
}

// Writes one row's Category / Category Rule (categoryCells() output),
// adding the two columns if this sheet doesn't have them yet.
async function writeTransactionCategory(sheets, headerMap, rowNumber, { category, rule }) {
  const map = await ensureTransactionsColumns(sheets, headerMap, [CATEGORY_COLUMN, CATEGORY_RULE_COLUMN]);
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: {
      valueInputOption: 'RAW',
      data: [
        { range: `transactions!${columnLetter(map[CATEGORY_COLUMN])}${rowNumber}`, values: [[category || '']] },
        { range: `transactions!${columnLetter(map[CATEGORY_RULE_COLUMN])}${rowNumber}`, values: [[rule || '']] },
      ],
    },
  });
  return map;
}

// Writes Kind / Kind Rule (and, when `billId` is not undefined, Source ID
// -- '' clears it) onto one transactions row. Provisions the columns first.
async function writeTransactionKind(sheets, headerMap, rowNumber, { kind, rule, billId }) {
  const names = [KIND_COLUMN, KIND_RULE_COLUMN];
  if (billId !== undefined) names.push(BILL_ID_COLUMN);
  const map = await ensureTransactionsColumns(sheets, headerMap, names);
  const data = [
    { range: `transactions!${columnLetter(map[KIND_COLUMN])}${rowNumber}`, values: [[kind]] },
    { range: `transactions!${columnLetter(map[KIND_RULE_COLUMN])}${rowNumber}`, values: [[rule]] },
  ];
  if (billId !== undefined) {
    data.push({ range: `transactions!${columnLetter(map[BILL_ID_COLUMN])}${rowNumber}`, values: [[billId || '']] });
  }
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
  return map;
}

// Writes one row's Spread Weeks (1..52, or null / 0 to clear). Re-reads the
// header row first: an earlier write in the same request may have appended
// columns (Kind, Category) the caller's header map doesn't know about, and
// ensureTransactionsColumns() appends after the last header it knows.
async function writeTransactionSpread(sheets, rowNumber, weeks) {
  const spreadsheetId = process.env.SHEET_ID;
  const n = parseSpreadWeeks(weeks);
  const fresh = await getHeaderMap(sheets, spreadsheetId, 'transactions');
  if (!n && fresh[SPREAD_WEEKS_COLUMN] === undefined) return fresh; // nothing to clear
  const map = await ensureTransactionsColumns(sheets, fresh, [SPREAD_WEEKS_COLUMN]);
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `transactions!${columnLetter(map[SPREAD_WEEKS_COLUMN])}${rowNumber}`,
    valueInputOption: 'RAW',
    requestBody: { values: [[n || '']] },
  });
  return map;
}

// Writes the Steal flag (api/_lib/txn-steals.js) on one transactions row:
// TRUE, or blank to clear. Adds the column the first time a row is flagged.
async function writeTransactionSteal(sheets, rowNumber, on) {
  const spreadsheetId = process.env.SHEET_ID;
  const fresh = await getHeaderMap(sheets, spreadsheetId, 'transactions');
  if (!on && fresh[STEAL_COLUMN] === undefined) return fresh; // nothing to clear
  const map = await ensureTransactionsColumns(sheets, fresh, [STEAL_COLUMN]);
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `transactions!${columnLetter(map[STEAL_COLUMN])}${rowNumber}`,
    valueInputOption: 'RAW',
    requestBody: { values: [[on ? true : '']] },
  });
  return map;
}

// Builds a full A:K row array for the `transactions` tab. Expense/Income/
// Total mirror the sheet's own formula logic (confirmed with the user):
// Expense = Amount if type is Expense else 0, Income = Amount if type is
// Income else 0, Total = Expense - Income. Written explicitly rather than
// left blank, since API-appended rows aren't guaranteed to inherit a Table's
// auto-fill formulas.
function buildTransactionRow({ payee, type, sof, dateSerial, monthSerial, cleared, amount, notes }) {
  const expense = type === 'Expense' ? amount : 0;
  const income = type === 'Income' ? amount : 0;
  const total = expense - income;
  return [payee, type, sof, dateSerial, monthSerial, cleared, amount, expense, income, total, notes || ''];
}

// See issue #52. `Payees` is a brand-new tab (not one auto-provisioned by
// legacy Apps Script), so -- like Accounts/transactions/etc. -- it uses a
// plain fixed A:D range rather than header-name lookup; header-name lookup
// in this codebase is reserved for columns Reconcile.gs bolted on after the
// fact in an unpredictable order (see MNAB-project-state.md).
//
// Columns: Payee, Lat, Lon, Updated At (Updated At is an audit trail for
// coordinate edits only -- it's never read back for logic), Kind (WS1):
// an optional Fixed / Variable override for every transaction with this
// payee -- see api/_lib/kinds.js. Blank = no override -- and Category (F,
// Category system C1): the payee's default category, see
// api/_lib/categories.js. Blank = none.
const PAYEES_RANGE = 'Payees!A2:F';
const PAYEES_KIND_HEADER_CELL = 'Payees!E1';
const PAYEES_CATEGORY_HEADER_CELL = 'Payees!F1';

function normalizePayeeName(name) {
  return String(name || '').trim().toLowerCase();
}

// `sheetsClient` is optional -- pass the write client when a caller already
// has one open (e.g. mid-upsert) so the read-then-write stays on one
// authenticated client; falls back to the read-only client otherwise.
async function fetchPayeeRows(sheetsClient) {
  const sheets = sheetsClient || getSheetsClient();
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEET_ID,
    range: PAYEES_RANGE,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });

  const rows = response.data.values || [];
  const result = [];
  rows.forEach((row, i) => {
    const name = (row[0] || '').toString().trim();
    if (!name) return;
    const lat = row[1] === '' || row[1] === undefined ? null : Number(row[1]);
    const lon = row[2] === '' || row[2] === undefined ? null : Number(row[2]);
    result.push({
      rowNumber: i + 2,
      name,
      lat: Number.isFinite(lat) ? lat : null,
      lon: Number.isFinite(lon) ? lon : null,
      updatedAt: row[3] || '',
      kind: normalizeSpendingKind(row[4]),
      category: row[5] === undefined || row[5] === null ? '' : String(row[5]).trim().replace(/\s+/g, ' '),
    });
  });
  return result;
}

function findPayeeRow(rows, name) {
  const key = normalizePayeeName(name);
  return rows.find((r) => normalizePayeeName(r.name) === key) || null;
}

// Ensures a `Payees` row exists for `name` -- appends one (existence-only,
// blank coordinates) if it's not there yet. If `lat`/`lon` are both finite
// numbers, also (over)writes that row's coordinates, stamping `Updated At`.
// This one function backs both call sites: transactions-add.js's automatic
// per-save upsert (existence always; coords only when captured AND the
// location-pin toggle was left on) and the Payees page's manual-override
// "Save" action (coords always; existence as a side effect for a
// never-transacted payee being pre-seeded).
async function upsertPayee(writeSheetsClient, { name, lat, lon }) {
  const trimmedName = String(name || '').trim();
  if (!trimmedName) return;

  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);
  const rows = await fetchPayeeRows(writeSheetsClient);
  const existing = findPayeeRow(rows, trimmedName);

  if (existing) {
    if (!hasCoords) return; // row already exists, no coordinate to write -- nothing to do
    await writeSheetsClient.spreadsheets.values.update({
      spreadsheetId: process.env.SHEET_ID,
      range: `Payees!B${existing.rowNumber}:D${existing.rowNumber}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[lat, lon, new Date().toISOString()]] },
    });
    return;
  }

  const row = hasCoords
    ? [trimmedName, lat, lon, new Date().toISOString()]
    : [trimmedName, '', '', ''];
  await writeSheetsClient.spreadsheets.values.append({
    spreadsheetId: process.env.SHEET_ID,
    range: 'Payees!A:D',
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
}

// Payees page "Kind" picker (WS1): sets or clears (kind = null) one payee's
// Fixed / Variable override, adding the payee row if it isn't there yet and
// the `Kind` header in E1 the first time.
async function setPayeeKind(writeSheetsClient, name, kind) {
  const trimmedName = String(name || '').trim();
  if (!trimmedName) return;
  const value = normalizeSpendingKind(kind) || '';
  const spreadsheetId = process.env.SHEET_ID;
  const header = await writeSheetsClient.spreadsheets.values.get({ spreadsheetId, range: PAYEES_KIND_HEADER_CELL });
  if (!((header.data.values || [])[0] || [])[0]) {
    await writeSheetsClient.spreadsheets.values.update({
      spreadsheetId,
      range: PAYEES_KIND_HEADER_CELL,
      valueInputOption: 'RAW',
      requestBody: { values: [['Kind']] },
    });
  }
  let existing = findPayeeRow(await fetchPayeeRows(writeSheetsClient), trimmedName);
  if (!existing) {
    if (!value) return; // nothing to clear on a payee that doesn't exist
    await upsertPayee(writeSheetsClient, { name: trimmedName });
    existing = findPayeeRow(await fetchPayeeRows(writeSheetsClient), trimmedName);
    if (!existing) throw new Error(`Couldn't add payee "${trimmedName}"`);
  }
  await writeSheetsClient.spreadsheets.values.update({
    spreadsheetId,
    range: `Payees!E${existing.rowNumber}`,
    valueInputOption: 'RAW',
    requestBody: { values: [[value]] },
  });
}

// A payee's default category (Category system C3), Payees column F. A
// blank / null category clears it. Adds the payee row if it's missing and a
// category is being set; puts the F1 header in if it isn't there yet.
async function setPayeeCategory(writeSheetsClient, name, category) {
  const trimmedName = String(name || '').trim();
  if (!trimmedName) return;
  const value = normalizeCategoryName(category);
  const spreadsheetId = process.env.SHEET_ID;
  const header = await writeSheetsClient.spreadsheets.values.get({ spreadsheetId, range: PAYEES_CATEGORY_HEADER_CELL });
  if (!((header.data.values || [])[0] || [])[0]) {
    await writeSheetsClient.spreadsheets.values.update({
      spreadsheetId,
      range: PAYEES_CATEGORY_HEADER_CELL,
      valueInputOption: 'RAW',
      requestBody: { values: [['Category']] },
    });
  }
  let existing = findPayeeRow(await fetchPayeeRows(writeSheetsClient), trimmedName);
  if (!existing) {
    if (!value) return;
    await upsertPayee(writeSheetsClient, { name: trimmedName });
    existing = findPayeeRow(await fetchPayeeRows(writeSheetsClient), trimmedName);
    if (!existing) throw new Error(`Couldn't add payee "${trimmedName}"`);
  }
  await writeSheetsClient.spreadsheets.values.update({
    spreadsheetId,
    range: `Payees!F${existing.rowNumber}`,
    valueInputOption: 'RAW',
    requestBody: { values: [[value]] },
  });
}

// Manual "Clear location" action on the Payees page. No-op if the payee
// has no row at all (nothing to clear).
async function clearPayeeCoords(writeSheetsClient, name) {
  const rows = await fetchPayeeRows(writeSheetsClient);
  const existing = findPayeeRow(rows, name);
  if (!existing) return;
  await writeSheetsClient.spreadsheets.values.update({
    spreadsheetId: process.env.SHEET_ID,
    range: `Payees!B${existing.rowNumber}:D${existing.rowNumber}`,
    valueInputOption: 'RAW',
    requestBody: { values: [['', '', '']] },
  });
}

// Settings tab (WS0) -- key/value list read by key; parsing lives in
// ./settings.js. A missing tab is not an error: every setting falls back to
// its default and a warning says so.
async function fetchSettings(sheetsClient) {
  const sheets = sheetsClient || getSheetsClient();
  let rows;
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEET_ID,
      range: SETTINGS_RANGE,
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
    rows = response.data.values || [];
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/unable to parse range/i.test(msg)) rows = null;
    else throw err;
  }
  return parseSettings(rows);
}

// Writes one Settings value (the /settings page, POST ?action=settings-save).
// The row is found by key in column A, like parseSettings() reads it (the
// first row for a key wins); a key with no row yet is appended with its
// description as the note. settingCellValue() checks the value and says
// what to write. Returns { key, value, created }.
async function saveSetting(writeSheetsClient, key, input) {
  const sheets = writeSheetsClient || getWriteSheetsClient();
  const spreadsheetId = process.env.SHEET_ID;
  const k = normalizeSettingKey(key);
  const { cell, value } = settingCellValue(k, input);
  let rows;
  try {
    rows = (await sheets.spreadsheets.values.get({ spreadsheetId, range: `${SETTINGS_TAB}!A1:A`, valueRenderOption: 'UNFORMATTED_VALUE' })).data.values || [];
  } catch (err) {
    if (/unable to parse range/i.test(String((err && err.message) || ''))) {
      const e = new Error('There is no Settings tab in the sheet yet.');
      e.status = 400;
      throw e;
    }
    throw err;
  }
  const i = rows.findIndex((r, n) => n > 0 && normalizeSettingKey(r && r[0]) === k);
  if (i > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId, range: `${SETTINGS_TAB}!B${i + 1}`, valueInputOption: 'RAW', requestBody: { values: [[cell]] },
    });
    return { key: k, value, created: false, rowNumber: i + 1 };
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${SETTINGS_TAB}!A:C`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[k, cell, SETTINGS_SCHEMA[k].description]] },
  });
  return { key: k, value, created: true };
}

// Steals log (apps-script/Steals.gs) -- the actual hole (WS6). Columns are
// found by header name (Date, Direction, Type, Source, Amount, plus the
// optional Fee, Reason, Notes and Due Date), so the tab's column order
// doesn't matter. Returns null when the tab doesn't exist yet.
// Dates come back as 'YYYY-MM-DD' built from the serial's calendar parts.
async function fetchStealsRows(sheetsClient) {
  const log = await fetchStealsLog(sheetsClient);
  return log ? log.rows : null;
}

// Flagged transactions as Steals rows (api/_lib/txn-steals.js), for
// readers that don't need the whole budget context (the /steals page).
async function fetchTransactionSteals() {
  const classified = await fetchClassifiedTransactionRowsWithSplits();
  return stealRowsFromTransactions(expandSplitRows(classified.rows));
}

// The same, plus which optional columns the tab has:
// { rows, columns: { source, fee, reason, notes, dueDate } (booleans) }.
async function fetchStealsLog(sheetsClient) {
  const sheets = sheetsClient || getSheetsClient();
  let all;
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEET_ID,
      range: 'Steals!A1:Z',
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
    all = response.data.values || [];
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/unable to parse range/i.test(msg)) return null;
    throw err;
  }
  const headers = (all[0] || []).map((h) => String(h || '').trim().toLowerCase());
  const idx = (name) => headers.indexOf(name);
  // Due Date is optional (WS8 push reminders); older tabs don't have it.
  const col = {
    date: idx('date'), direction: idx('direction'), type: idx('type'), source: idx('source'), amount: idx('amount'),
    fee: idx('fee'), reason: idx('reason'), notes: idx('notes'), dueDate: idx('due date'), billId: idx('bill id'),
  };
  if (col.date < 0 || col.direction < 0 || col.type < 0 || col.amount < 0) {
    throw new Error('The "Steals" tab is missing a Date, Direction, Type or Amount column.');
  }
  const pad = (n) => String(n).padStart(2, '0');
  const isoFromSerial = (raw) => {
    if (typeof raw !== 'number' || !(raw > 0)) return null;
    const d = serialToDate(Math.floor(raw));
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  };
  const num = (raw) => {
    const n = typeof raw === 'number' ? raw : parseFloat(raw);
    return Number.isFinite(n) ? n : 0;
  };
  const text = (c, row) => (c >= 0 ? String(row[c] == null ? '' : row[c]).trim() : '');
  const rows = all.slice(1).map((row, i) => ({
    rowNumber: i + 2,
    date: isoFromSerial(row[col.date]),
    direction: text(col.direction, row),
    type: text(col.type, row),
    source: text(col.source, row),
    amount: num(row[col.amount]),
    fee: col.fee >= 0 ? num(row[col.fee]) : 0,
    reason: text(col.reason, row),
    notes: text(col.notes, row),
    dueDate: col.dueDate >= 0 ? isoFromSerial(row[col.dueDate]) : null,
    billId: text(col.billId, row), // a loan's installment (api/_lib/loans.js)
  })).filter((r) => r.direction || r.amount);
  return {
    rows,
    columns: { source: col.source >= 0, fee: col.fee >= 0, reason: col.reason >= 0, notes: col.notes >= 0, dueDate: col.dueDate >= 0 },
  };
}

// ---- Envelopes (api/_lib/envelopes.js) ----------------------------------

// A whole tab with its header row, or null when the tab doesn't exist.
async function fetchTabWithHeader(sheets, range) {
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEET_ID,
      range,
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
    return response.data.values || [];
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/unable to parse range/i.test(msg)) return null;
    throw err;
  }
}

// The moves tab only exists after the first move, and a missing tab turns a
// batched read into one read per range (read-batcher.js). So until this
// instance has seen it, it's read on its own, just after the batch.
let movesTabSeen = false;
async function fetchMoveValues(sheets) {
  if (!movesTabSeen) await new Promise((resolve) => { setImmediate(resolve); });
  const values = await fetchTabWithHeader(sheets, `'${MOVES_TAB}'!A1:Z`);
  movesTabSeen = values !== null;
  return values;
}

// The places envelopes are configured. Each is null when missing.
async function fetchEnvelopeTabs(sheetsClient) {
  const sheets = sheetsClient || getSheetsClient();
  const [envelopeValues, overrideValues, categoryValues, moveValues] = await Promise.all([
    fetchTabWithHeader(sheets, `${ENVELOPES_TAB}!A1:Z`),
    fetchTabWithHeader(sheets, `'${OVERRIDES_TAB}'!A1:Z`),
    fetchTabWithHeader(sheets, 'Categories!A1:Z'),
    fetchMoveValues(sheets),
  ]);
  return { envelopeValues, overrideValues, categoryValues, moveValues };
}

// Settings + classified transactions + envelopes + the bill registry, read
// together (one batched read) and combined: what every weekly-budget
// consumer should use, so Home, the debt card and the push alerts all agree
// on the weekly allowance, on which spending comes out of envelopes and on
// how much ended bills add to day-to-day (freed bills, envelopes.js).
// Returns { settings, settingsWarnings, rows (budget view: split rows
//           become one row per line), ledgerRows (one per transactions
//           row), stealRows (flagged items as Steals rows,
//           txn-steals.js), holeRows (the same items as budget rows,
//           for Where it went's month), splitWarnings, envelopes (summary),
//           weekOptions (pass to computeWeek), dayToDayFor(month),
//           billRows, isCardRow(row), billsFor(month),
//           envelopesAsOf(asOf) -> applyEnvelopes() as of that date }.
async function fetchBudgetContext(options = {}) {
  const [{ values, warnings: settingsWarnings }, classified, tabs, billRows, accounts] = await Promise.all([
    fetchSettings(),
    fetchClassifiedTransactionRowsWithSplits(),
    fetchEnvelopeTabs(),
    fetchInstallmentRows(),
    fetchAccountRows(),
  ]);
  const isCardRow = isCardRowFn(accounts);
  const billsFor = planBillsFn(billRows, isCardRow);
  // Budget view: split rows become one row per line (api/_lib/splits.js).
  // ledgerRows keeps one row per transactions row, for anything that
  // reads the ledger (card statements, bills paid).
  const ledgerRows = classified.rows;
  const expanded = expandSplitRows(ledgerRows);
  // Items flagged Steal are paid by the hole: out of the budget view, into
  // stealRows (api/_lib/txn-steals.js).
  const stealRows = stealRowsFromTransactions(expanded);
  const rows = expanded.filter((r) => !isStealRow(r));
  const envelopeInputs = { settings: values, rows, billsFor, ...tabs };
  const applied = applyEnvelopes(envelopeInputs, { asOf: options.asOf });
  return {
    settings: applied.settings,
    settingsWarnings,
    rows,
    ledgerRows,
    stealRows,
    holeRows: expanded.filter(isStealRow),
    splitWarnings: classified.splitWarnings,
    envelopes: applied.summary,
    weekOptions: applied.weekOptions,
    dayToDayFor: applied.dayToDayFor,
    billRows,
    isCardRow,
    billsFor,
    // The same envelope rules as of another date, without reading the
    // sheet again (the payday screen looks at the coming pay cycle when
    // salary lands before the 25th).
    envelopesAsOf: (asOf) => applyEnvelopes(envelopeInputs, { asOf }),
  };
}

module.exports = {
  fetchTabWithHeader,
  fetchEnvelopeTabs,
  fetchBudgetContext,
  fetchStealsRows,
  fetchStealsLog,
  fetchTransactionSteals,
  saveSetting,
  fetchSettings,
  fetchInstallmentRows,
  installmentRowFromCells,
  fetchAccountRows,
  fetchTransactionRows,
  fetchClassifiedTransactionRows,
  fetchClassifiedTransactionRowsWithSplits,
  fetchSplitRows,
  classifyTransactionRow,
  classifyTransactionCategory,
  billCategoryMap,
  fetchCategoryRows,
  fetchCategoryContext,
  writeTransactionCategory,
  setPayeeCategory,
  ensureTransactionsColumns,
  writeTransactionKind,
  writeTransactionSpread,
  writeTransactionSteal,
  SPREAD_WEEKS_COLUMN,
  STEAL_COLUMN,
  buildTransactionRow,
  fetchPayeeRows,
  findPayeeRow,
  upsertPayee,
  clearPayeeCoords,
  setPayeeKind,
  normalizePayeeName,
  getSheetsClient,
  getWriteSheetsClient,
  getSheetGridId,
  getHeaderMap,
  columnLetter,
  serialToDate,
  dateToSerial,
  monthKey,
  monthToSerial,
  monthLabel,
  BILL_YEAR_THRESHOLD,
};
