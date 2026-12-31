// Adding, editing and ending bills / installments in the `installmentsbills`
// registry from the dashboard (Bills page › Commitments).
//
// Layout (same as fetchInstallmentRows() in ./sheets.js and
// apps-script/InstallmentsBills.gs): A Name | B SOF | C Amount | D is_active
// | E Ends | F Starts | G Months | H Remarks | I Day of Month, by position.
// ID, Kind and Category are self-provisioned further right and found by
// header name; a missing one is added after the last header.
//
// ADD. The row goes right after the last row with a Name. The tab has no
// spare blank rows (rows = bills), so the grid grows by one row there:
// appendDimension when that's the grid's end, insertDimension otherwise.
// The row then gets the format and data validation of the row above (the
// is_active checkbox, Kind / Category dropdowns, date and rupiah formats),
// read with spreadsheets.get and written with updateCells, and any per-row
// formula (e.g. in Months) with its row references moved down. NOT
// copyPaste: the tab can have a filter on, and Sheets refuses copyPaste on a
// range that holds a filtered-out row ("This operation is not supported on
// a range with a filtered out row"), which the row above often is.
//
// EDIT finds the row by its IB ID, never by row number, and refuses (409)
// when the row no longer holds what the page showed. A new amount has a scope:
//   from  (default) from month `from` on: the old row ends the month before,
//         a new row (new ID) carries the new amount, so past cycles keep
//         what was owed. `from` defaults to the first month without a real
//         payment (openMonths() in ./bills-page.js) and can't be earlier.
//   once  the next payment only: just its auto-insert row changes.
//   all   overwrites the amount in place (a typo fix).
// InstallmentsBills.gs copies the next payment into transactions up to a
// month early (Pending, "Auto-insert"). Those rows follow the change: they
// get the new amount and, on a split, the new row's ID, which is also what
// stops the next auto-copy from inserting the payment again. Confirmed,
// split or bank-imported rows are never touched. Registry and transactions
// cells go in one values.batchUpdate.
//
// END sets Ends to the last month that's charged. Ending before Starts (a
// bill that never ran) unticks is_active instead, since an Ends before
// Starts reads as nonsense everywhere else. There is no delete: removing a
// row would leave its transactions pointing at a bill that's gone.
//
// Formulas: a new row copies the per-row formulas of the row above, but
// only into Months and columns the form doesn't write; everything the form
// sets is a value (see rowData()).
//
// The 409 check reads the row exactly as the page does (UNFORMATTED_VALUE
// through installmentRowFromCells()), so a cell the two would read
// differently -- a date stored as text, say -- can't look like a change.
// Starts / Ends are written as serial-number dates, never as date text: a
// Starts column formatted as plain text would keep "2026-12-01" as text,
// which the page reads as no date at all. A new row's Starts / Ends get a
// date format when the row above has none (or plain text).
//
// ID: the next IB-n after the highest in use -- the same scheme as
// backfillSourceIds_() in InstallmentsBills.gs. IDs are never reused.
// Starts / Ends are written as the 1st of the month (everything reads them
// by month). Kind is always written, so a legacy row with no Kind keeps its
// kind when it gets a real Ends (the fallback reads Ends' year).

const { ManageError, getTabs, readTab, columnLetter } = require('./manage');
const { extendLoanBill, dropLoanBills } = require('./steals');
const { openMonths, autoInsertsFrom, occurrenceMonth, continuationOf } = require('./bills-page');
const { fetchCategoryRows, fetchTransactionRows, installmentRowFromCells } = require('./sheets');
const {
  KIND_CASH_BILL, KIND_CARD_BILL, KIND_INSTALLMENT, BILL_KINDS,
  normalizeBillKind, parseMonth, addMonths, monthOf, currentJakartaMonth, isOpenEndDate,
} = require('./bills');

const TAB = 'installmentsbills';
const COL = { name: 0, sof: 1, amount: 2, active: 3, ends: 4, starts: 5, months: 6, remarks: 7, day: 8 };
const ID_PREFIX = 'IB-';
const MAX_PAYMENTS = 120;
const OPEN_END_YEAR = 2099; // bills.js BILL_YEAR_THRESHOLD: legacy "no end" Ends

const key = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const tidy = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const quote = (t) => `'${String(t).replace(/'/g, "''")}'`;
const monthsBetween = (a, b) => {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
};

// 'YYYY-MM' -> the serial number of its 1st (a Sheets date).
const monthSerial = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return (Date.UTC(y, m - 1, 1) - Date.UTC(1899, 11, 30)) / 86400000;
};
const DATE_FORMAT = { type: 'DATE', pattern: 'd mmm yyyy' };

// Text Sheets would read as a formula / number / date keeps its text.
const textCell = (s) => (/^[=+\-@'0-9.,(]/.test(s) ? `'${s}` : s);

function parseAmount(v) {
  const n = typeof v === 'number' ? v : Number(String(v == null ? '' : v).replace(/[^\d]/g, ''));
  if (!Number.isFinite(n) || n <= 0) throw new ManageError('Amount should be more than 0.');
  return Math.round(n);
}

function parseWhole(v, label, min, max) {
  const n = Number(String(v == null ? '' : v).trim());
  if (!Number.isInteger(n) || n < min || n > max) throw new ManageError(`${label} should be a whole number from ${min} to ${max}.`);
  return n;
}

// Accounts tab rows -> [{ name, credit }]. Read by header name like
// reconcile.js does, falling back to A/B.
function accountList(values) {
  const header = (values[0] || []).map(key);
  const nameIdx = header.indexOf('name') >= 0 ? header.indexOf('name') : 0;
  const typeIdx = header.indexOf('type') >= 0 ? header.indexOf('type') : 1;
  return values.slice(1)
    .filter((r) => tidy(r[nameIdx]))
    .map((r) => ({ name: tidy(r[nameIdx]), credit: key(r[typeIdx]).includes('credit') }));
}

// Page input -> clean bill. Throws ManageError.
function cleanBill(input, { accounts, categories }, { blankStarts = false } = {}) {
  const i = input || {};
  const kind = normalizeBillKind(i.kind);
  if (!kind) throw new ManageError(`Kind should be one of: ${BILL_KINDS.join(', ')}.`);

  const name = tidy(i.name).slice(0, 120);
  if (!name) throw new ManageError('Name is needed.');

  const account = accounts.find((a) => key(a.name) === key(i.sof));
  if (!account) throw new ManageError(tidy(i.sof) ? `There's no account called "${tidy(i.sof)}".` : 'Pick the account it\'s paid from.');
  if (kind === KIND_CARD_BILL && !account.credit) throw new ManageError('A card bill is charged to a credit card. Pick a card, or make it a cash bill.');
  if (kind === KIND_CASH_BILL && account.credit) throw new ManageError(`${account.name} is a credit card. Make it a card bill.`);

  const amount = parseAmount(i.amount);
  const dayOfMonth = parseWhole(i.dayOfMonth, 'Day of month', 1, 31);

  // A bill that never had a Starts ("since forever") can stay that way.
  const starts = parseMonth(i.starts);
  if (!starts && !(blankStarts && !tidy(i.starts) && kind !== KIND_INSTALLMENT)) throw new ManageError('Starts should be a month.');

  let ends = null;
  let payments = null;
  if (kind === KIND_INSTALLMENT) {
    payments = parseWhole(i.payments, 'Payments', 1, MAX_PAYMENTS);
    ends = addMonths(starts, payments - 1);
  } else if (tidy(i.ends)) {
    ends = parseMonth(i.ends);
    if (!ends) throw new ManageError('Ends should be a month.');
    if (starts && ends < starts) throw new ManageError('Ends can\'t be before Starts.');
  }

  let category = null;
  if (tidy(i.category)) {
    const c = categories.find((x) => key(x.name) === key(i.category));
    if (!c) throw new ManageError(`There's no category called "${tidy(i.category)}".`);
    category = c.name;
  }

  return { kind, name, sof: account.name, amount, dayOfMonth, starts, ends, payments, category, remarks: tidy(i.remarks).slice(0, 300) };
}

// 'YYYY-MM' from a date cell (serial date, or text), or null.
function cellMonth(v) {
  if (typeof v === 'number' && v > 0) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  const m = /^(\d{4})-(\d{2})/.exec(String(v || '').trim());
  return m ? `${m[1]}-${m[2]}` : null;
}
// Ends as the page shows it: null for blank or the legacy 2099 "no end".
const endsMonthOf = (v) => {
  const m = cellMonth(v);
  return m && Number(m.slice(0, 4)) < OPEN_END_YEAR ? m : null;
};

// The 1-based row after which a new bill goes: the last row with a Name.
// Only the Name column counts: is_active checkboxes read as FALSE on rows
// that are otherwise empty.
function lastNamedRow(values) {
  let last = 1;
  for (let r = 1; r < values.length; r += 1) if (tidy((values[r] || [])[COL.name])) last = r + 1;
  return last;
}

function nextId(values, idCol) {
  if (idCol < 0) return `${ID_PREFIX}1`;
  const re = new RegExp(`^${ID_PREFIX}(\\d+)$`, 'i');
  let max = 0;
  values.slice(1).forEach((r) => {
    const m = re.exec(tidy((r || [])[idCol]));
    if (m) max = Math.max(max, Number(m[1]));
  });
  return `${ID_PREFIX}${max + 1}`;
}

// A formula copied `delta` rows down: relative row numbers move, $-anchored
// ones and anything inside "quotes" stay.
function shiftFormula(f, delta) {
  return String(f).split(/("(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part
    : part.replace(/(?<![A-Za-z_.])(\$?[A-Z]{1,3})(\$?)(\d+)(?![\d(])/g, (m, col, abs, row) => (abs ? m : `${col}${Number(row) + delta}`)))).join('');
}

// Everything the writes need, read once.
async function loadRegistry(sheets) {
  const spreadsheetId = process.env.SHEET_ID;
  const tabs = await getTabs(sheets);
  const props = tabs.get(TAB);
  if (!props) throw new ManageError(`There's no ${TAB} tab in the sheet.`);
  // FORMULA rendering: plain cells come back as their raw values (serial
  // dates, numbers, booleans), formula cells as their formula text.
  // UNFORMATTED_VALUE (`raw`): the page's reading, for the 409 check.
  const [values, raw, accountsValues, cats] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId, range: `${quote(TAB)}!A1:AZ`, valueRenderOption: 'FORMULA' }).then((r) => r.data.values || []),
    sheets.spreadsheets.values.get({ spreadsheetId, range: `${quote(TAB)}!A1:AZ`, valueRenderOption: 'UNFORMATTED_VALUE' }).then((r) => r.data.values || []),
    readTab(sheets, tabs, 'Accounts', 'Z').then((v) => v || []),
    fetchCategoryRows(sheets),
  ]);
  const header = (values[0] || []).map(tidy);
  if (key(header[COL.name]) !== 'name') throw new ManageError(`The ${TAB} tab doesn't start with a Name column; not writing to it.`);
  const ctx = {
    spreadsheetId, props, values, raw, header,
    width: header.length,
    headerWrites: [],
    accounts: accountList(accountsValues),
    categories: cats.categories || [],
  };
  // Self-provisioned columns by header name; missing ones go after the last header.
  ctx.colFor = (name, needed) => {
    const idx = header.findIndex((h) => key(h) === key(name));
    if (idx >= 0 || !needed) return idx;
    const col = ctx.width;
    ctx.width += 1;
    header[col] = name;
    ctx.headerWrites.push({ range: `${quote(TAB)}!${columnLetter(col)}1`, values: [[name]] });
    return col;
  };
  return ctx;
}

// 1-based row number of the bill with this ID, or throws 404.
function findRow(ctx, id) {
  const idCol = ctx.header.findIndex((h) => key(h) === 'id');
  const want = key(id);
  if (!want || idCol < 0) throw new ManageError(`There's no bill ${tidy(id) || 'without an ID'}.`, 404);
  for (let r = 1; r < ctx.values.length; r += 1) {
    if (key((ctx.values[r] || [])[idCol]) === want) return r + 1;
  }
  throw new ManageError(`There's no bill ${tidy(id)} in the sheet any more. Reload the page.`, 404);
}

// What the page showed vs what the row holds now, read the page's way.
const FIELD_LABELS = { name: 'Name', sof: 'Paid from', amount: 'Amount', starts: 'Starts', ends: 'Ends', dayOfMonth: 'Day of month' };
function checkUnchanged(ctx, rowNumber, expected) {
  if (!expected) return;
  const r = installmentRowFromCells(ctx.raw[rowNumber - 1] || []);
  const now = {
    name: tidy(r.name),
    sof: key(r.sof),
    amount: Math.round(r.amount),
    starts: r.startDate ? monthOf(r.startDate) : null,
    ends: isOpenEndDate(r.endDate) ? null : monthOf(r.endDate),
    dayOfMonth: r.dayOfMonth,
  };
  const was = {
    name: tidy(expected.name),
    sof: key(expected.sof),
    amount: Math.round(Number(expected.amount) || 0),
    starts: expected.starts || null,
    ends: expected.ends || null,
    dayOfMonth: Number(expected.dayOfMonth) || null,
  };
  const changed = Object.keys(now).filter((k) => now[k] !== was[k]);
  if (changed.length) {
    throw new ManageError(`This bill was changed in the sheet since the page loaded (${changed.map((k) => FIELD_LABELS[k]).join(', ')}). Reload and try again.`, 409);
  }
}

const isFormulaCell = (v) => typeof v === 'string' && v.trim().startsWith('=');

// Values a bill writes, by column. '' clears a cell.
function billCells(ctx, bill, { id, starts, ends, active = true }) {
  const payments = bill.kind === KIND_INSTALLMENT && ends ? monthsBetween(starts, ends) + 1 : '';
  const cells = new Map([
    [COL.name, textCell(bill.name)],
    [COL.sof, bill.sof],
    [COL.amount, bill.amount],
    [COL.active, active],
    [COL.ends, ends ? monthSerial(ends) : ''],
    [COL.starts, starts ? monthSerial(starts) : ''],
    [COL.months, payments],
    [COL.remarks, bill.remarks ? textCell(bill.remarks) : ''],
    [COL.day, bill.dayOfMonth],
    [ctx.colFor('Kind', true), bill.kind],
  ]);
  if (id) cells.set(ctx.colFor('ID', true), id);
  const categoryCol = ctx.colFor('Category', !!bill.category);
  if (categoryCol >= 0) cells.set(categoryCol, bill.category || '');
  return cells;
}

// Value ranges for one row. A formula only survives in a derived column:
// Months, or a column the form doesn't write. Anything the form sets (Name,
// Starts, Ends, Amount…) is written as a value even over a formula --
// skipping it would silently drop the change (a Starts worked out by a
// per-row formula kept its old month after an edit). `keep`: the row's
// formula columns; `formulas`: a new row's formulas copied from above.
function rowData(rowNumber, cells, { skipBlank, keep = new Set(), formulas = {} }) {
  const derived = (col) => col === COL.months || !cells.has(col);
  const data = [];
  cells.forEach((value, col) => {
    if ((keep.has(col) || formulas[col] !== undefined) && derived(col)) return;
    if (skipBlank && value === '') return;
    data.push({ range: `${quote(TAB)}!${columnLetter(col)}${rowNumber}`, values: [[value]] });
  });
  Object.entries(formulas).forEach(([col, f]) => {
    if (!derived(Number(col))) return;
    data.push({ range: `${quote(TAB)}!${columnLetter(Number(col))}${rowNumber}`, values: [[f]] });
  });
  return data;
}

// Grows the grid by one row after the last named row and gives it the row
// above's format, validation and formulas. Returns { rowNumber, formulas }.
async function makeRow(sheets, ctx) {
  const { spreadsheetId, props, values } = ctx;
  const last = lastNamedRow(values); // 1 = header only
  const rowNumber = last + 1;
  const prev = last >= 2 ? values[last - 1] || [] : null;
  const gridRows = (props.gridProperties && props.gridProperties.rowCount) || values.length;
  const gridCols = (props.gridProperties && props.gridProperties.columnCount) || 0;
  const cols = Math.max(ctx.width, gridCols);

  // The row above's format + validation (not copyPaste: see the top).
  let cellsAbove = [];
  if (prev) {
    const g = await sheets.spreadsheets.get({
      spreadsheetId,
      ranges: [`${quote(TAB)}!A${last}:${columnLetter(cols - 1)}${last}`],
      fields: 'sheets(data(rowData(values(userEnteredFormat,dataValidation))))',
    });
    const sheet = (g.data.sheets || [])[0] || {};
    const rd = (((sheet.data || [])[0] || {}).rowData || [])[0] || {};
    cellsAbove = rd.values || [];
  }

  const requests = [];
  if (ctx.width > gridCols) requests.push({ appendDimension: { sheetId: props.sheetId, dimension: 'COLUMNS', length: ctx.width - gridCols } });
  if (rowNumber > gridRows) {
    requests.push({ appendDimension: { sheetId: props.sheetId, dimension: 'ROWS', length: rowNumber - gridRows } });
  } else {
    // Rows below the last bill (blank or not): insert, don't overwrite.
    // inheritFromBefore false: the row above may be hidden by a filter.
    requests.push({ insertDimension: { range: { sheetId: props.sheetId, dimension: 'ROWS', startIndex: rowNumber - 1, endIndex: rowNumber }, inheritFromBefore: false } });
  }
  const newCells = Array.from({ length: Math.max(cellsAbove.length, COL.day + 1) }, (_, c) => {
    const above = cellsAbove[c] || {};
    let format = above.userEnteredFormat || null;
    if (c === COL.starts || c === COL.ends) {
      const nf = format && format.numberFormat;
      if (!nf || nf.type === 'TEXT' || !/DATE/.test(nf.type || '')) format = { ...(format || {}), numberFormat: DATE_FORMAT };
    }
    return { userEnteredFormat: format, dataValidation: above.dataValidation || null };
  });
  requests.push({
    updateCells: {
      start: { sheetId: props.sheetId, rowIndex: rowNumber - 1, columnIndex: 0 },
      rows: [{ values: newCells }],
      fields: 'userEnteredFormat,dataValidation',
    },
  });
  await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });

  const formulas = {};
  if (prev) prev.forEach((v, c) => { if (isFormulaCell(v)) formulas[c] = shiftFormula(v, rowNumber - last); });
  // The grid changed: later writes in this request see the new row.
  values.splice(rowNumber - 1, 0, []);
  ctx.raw.splice(rowNumber - 1, 0, []);
  props.gridProperties = { ...(props.gridProperties || {}), rowCount: Math.max(gridRows, rowNumber), columnCount: cols };
  return { rowNumber, formulas };
}

async function writeValues(sheets, ctx, data) {
  const all = [...ctx.headerWrites, ...data];
  ctx.headerWrites = [];
  if (!all.length) return;
  // A new header column (e.g. Kind on an old tab) past the grid's edge.
  const gridCols = (ctx.props.gridProperties && ctx.props.gridProperties.columnCount) || 0;
  if (ctx.width > gridCols) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: ctx.spreadsheetId, requestBody: { requests: [{ appendDimension: { sheetId: ctx.props.sheetId, dimension: 'COLUMNS', length: ctx.width - gridCols } }] } });
    ctx.props.gridProperties = { ...(ctx.props.gridProperties || {}), columnCount: ctx.width };
  }
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: ctx.spreadsheetId, requestBody: { valueInputOption: 'USER_ENTERED', data: all } });
}

// ── add ─────────────────────────────────────────────────────────────────────
// body: { bill: { kind, name, sof, amount, dayOfMonth, starts, ends |
// payments, category, remarks } }. Returns { id, rowNumber, bill }.
async function addBill(sheets, body) {
  const ctx = await loadRegistry(sheets);
  const bill = cleanBill(body && body.bill, ctx);
  const dup = ctx.values.slice(1).find((r) => r && key(r[COL.name]) === key(bill.name)
    && key(r[COL.sof]) === key(bill.sof) && cellMonth(r[COL.starts]) === bill.starts);
  if (dup) throw new ManageError(`${bill.name} on ${bill.sof} starting that month is already in the registry.`, 409);

  const id = nextId(ctx.values, ctx.header.findIndex((h) => key(h) === 'id'));
  const cells = billCells(ctx, bill, { id, starts: bill.starts, ends: bill.ends });
  const { rowNumber, formulas } = await makeRow(sheets, ctx);
  await writeValues(sheets, ctx, rowData(rowNumber, cells, { skipBlank: true, formulas }));
  return { id, rowNumber, bill };
}

const formulaCols = (row) => new Set(row.map((v, c) => (isFormulaCell(v) ? c : -1)).filter((c) => c >= 0));

// The Kind a row has, or for a blank one what it reads as (2099 = bill).
function kindOfRow(ctx, row) {
  const kindCol = ctx.colFor('Kind', true);
  const onCard = (ctx.accounts.find((a) => key(a.name) === key(row[COL.sof])) || {}).credit;
  return normalizeBillKind(row[kindCol])
    || (cellMonth(row[COL.ends]) && !endsMonthOf(row[COL.ends]) ? (onCard ? KIND_CARD_BILL : KIND_CASH_BILL) : KIND_INSTALLMENT);
}

// The bill as the sheet holds it, with another amount (a save that only
// changes the amount sends no other field).
function billFromRow(ctx, rowNumber, amount) {
  const row = ctx.raw[rowNumber - 1] || [];
  const r = installmentRowFromCells(row);
  const kind = kindOfRow(ctx, row);
  const starts = r.startDate ? monthOf(r.startDate) : null;
  const ends = isOpenEndDate(r.endDate) ? null : monthOf(r.endDate);
  if (kind === KIND_INSTALLMENT && (!starts || !ends)) throw new ManageError('This installment has no Starts or Ends. Open Edit bill and set them first.');
  if (!r.dayOfMonth) throw new ManageError('This bill has no day of month. Open Edit bill and set it first.');
  const categoryCol = ctx.colFor('Category', false);
  return {
    kind,
    name: tidy(r.name),
    sof: tidy(r.sof),
    amount: parseAmount(amount),
    dayOfMonth: r.dayOfMonth,
    starts,
    ends,
    category: categoryCol >= 0 ? tidy(row[categoryCol]) || null : null,
    remarks: r.remarks,
  };
}

// Rows that carry this one on at a new amount, in order ({ rowNumber,
// starts }): same name and account, each starting the month after the one
// before ends. The page shows them as one bill, so they're kept in step: a
// rename or a new account goes to all of them, this row can't be stretched
// over the next one (both would count), and ending the bill switches them off.
function laterRows(ctx, rowNumber) {
  const kindIdx = ctx.header.findIndex((h) => key(h) === 'kind');
  const rows = ctx.raw.slice(1).map((r) => installmentRowFromCells(r || [], { kindIdx }));
  const out = [];
  let r = rows[rowNumber - 2];
  while (r && out.length < rows.length) {
    r = continuationOf(r, rows);
    if (r) out.push({ rowNumber: rows.indexOf(r) + 2, starts: monthOf(r.startDate) });
  }
  return out;
}

// This bill's transactions, and where its Bill ID column is.
async function billTransactions(sheets, ctx, id) {
  const [txns, head] = await Promise.all([
    fetchTransactionRows(),
    sheets.spreadsheets.values.get({ spreadsheetId: ctx.spreadsheetId, range: 'transactions!1:1', valueRenderOption: 'UNFORMATTED_VALUE' }),
  ]);
  const header = ((head.data.values || [])[0] || []).map(tidy);
  return { list: txns.filter((t) => t.billId && key(t.billId) === key(id)), idCol: header.indexOf('Source ID') };
}

// Amount | Expense | Income | Total (G:J) of an auto-insert row, plus its
// Bill ID when the new amount lives on another registry row.
function autoInsertData(rows, amount, idCol, newId) {
  const data = [];
  rows.forEach((t) => {
    data.push({ range: `transactions!G${t.rowNumber}:J${t.rowNumber}`, values: [[amount, amount, 0, amount]] });
    if (newId && idCol >= 0) data.push({ range: `transactions!${columnLetter(idCol)}${t.rowNumber}`, values: [[newId]] });
  });
  return data;
}

// ── edit ────────────────────────────────────────────────────────────────────
// body: { id, expected: { name, sof, amount, starts, ends, dayOfMonth },
// bill: { …as add… } | amount (only the amount changes),
// scope?: 'from' | 'once' | 'all', from?: 'YYYY-MM' }. history: 'all' is the
// old name for scope 'all'. Returns { id, rowNumber, bill, scope, from,
// split: null | { id, rowNumber, from }, pendingUpdated, loanLinkFailed? }. scope is null
// when the amount didn't change.
async function updateBill(sheets, body, { today = currentJakartaMonth() } = {}) {
  const b = body || {};
  const scope = b.scope || (b.history === 'all' ? 'all' : 'from');
  if (!['from', 'once', 'all'].includes(scope)) throw new ManageError('Pick when the new amount applies.');
  const ctx = await loadRegistry(sheets);
  const rowNumber = findRow(ctx, b.id);
  const row = ctx.values[rowNumber - 1] || [];
  checkUnchanged(ctx, rowNumber, b.expected);
  const id = tidy(row[ctx.header.findIndex((h) => key(h) === 'id')]);
  const old = installmentRowFromCells(ctx.raw[rowNumber - 1] || []);
  const bill = b.bill
    ? cleanBill(b.bill, ctx, { blankStarts: !old.startDate })
    : billFromRow(ctx, rowNumber, b.amount);

  const dup = bill.starts && ctx.values.slice(1).find((r, i) => i + 2 !== rowNumber && r && key(r[COL.name]) === key(bill.name)
    && key(r[COL.sof]) === key(bill.sof) && cellMonth(r[COL.starts]) === bill.starts);
  if (dup) throw new ManageError(`${bill.name} on ${bill.sof} starting that month is already in the registry.`, 409);

  const keep = formulaCols(row);
  const oldAmount = Math.round(old.amount);
  const active = old.isActive;
  const later = laterRows(ctx, rowNumber);
  if (later.length && (!bill.ends || bill.ends >= later[0].starts)) {
    throw new ManageError(`A new amount already starts in ${later[0].starts}. Change the end on that one.`);
  }
  const laterData = [];
  if (tidy(old.name) !== bill.name || key(old.sof) !== key(bill.sof)) {
    later.forEach((l) => laterData.push(...rowData(l.rowNumber, new Map([[COL.name, textCell(bill.name)], [COL.sof, bill.sof]]), { skipBlank: false })));
  }
  const inPlace = (amount) => [...laterData, ...rowData(rowNumber, billCells(ctx, { ...bill, amount }, { starts: bill.starts, ends: bill.ends, active }), { skipBlank: false, keep })];

  // An amount-only save at the usual amount still goes on: it undoes a one-off.
  if (bill.amount === oldAmount && b.bill) {
    await writeValues(sheets, ctx, inPlace(bill.amount));
    return { id, rowNumber, bill, scope: null, from: null, split: null, pendingUpdated: 0 };
  }

  const { list, idCol } = await billTransactions(sheets, ctx, id);
  // Which months are open is about the row as it was, within its new dates.
  const span = { ...old, startDate: bill.starts ? new Date(`${bill.starts}-01T00:00:00Z`) : null, endDate: bill.ends ? new Date(`${bill.ends}-01T00:00:00Z`) : null };
  const first = openMonths(span, list, today)[0] || null;

  if (scope === 'all') {
    const pending = autoInsertsFrom(old, list);
    await writeValues(sheets, ctx, [...inPlace(bill.amount), ...autoInsertData(pending, bill.amount)]);
    return { id, rowNumber, bill, scope, from: null, split: null, pendingUpdated: pending.length };
  }

  if (!first) throw new ManageError('Every payment of this bill is already made. Pick All months to correct the amount.');
  const from = b.from === undefined || b.from === null || b.from === '' ? first : parseMonth(b.from);
  if (!from) throw new ManageError('Pick when the new amount applies.');
  if (from < first) throw new ManageError(`${from} has been paid or has passed since the page loaded. Reload and try again.`, 409);
  if (bill.ends && from > bill.ends) throw new ManageError(`This bill ends in ${bill.ends}.`);

  if (scope === 'once') {
    const pending = autoInsertsFrom(old, list).filter((t) => occurrenceMonth(old, t) === from);
    if (!pending.length) throw new ManageError(`The ${from} payment isn't in transactions yet, so there's nothing to change once.`, 409);
    // A full edit still saves its other fields; the usual amount stays.
    await writeValues(sheets, ctx, [...(b.bill ? inPlace(oldAmount) : []), ...autoInsertData(pending, bill.amount)]);
    return { id, rowNumber, bill: { ...bill, amount: oldAmount }, once: bill.amount, scope, from, split: null, pendingUpdated: pending.length };
  }

  const pending = autoInsertsFrom(old, list, from);
  if (bill.amount === oldAmount || (bill.starts && from <= bill.starts)) { // no earlier month to keep
    await writeValues(sheets, ctx, [...inPlace(bill.amount), ...autoInsertData(pending, bill.amount)]);
    return { id, rowNumber, bill, scope, from, split: null, pendingUpdated: pending.length };
  }

  // Old row: everything new except the amount, ending the month before.
  const oldCells = billCells(ctx, { ...bill, amount: oldAmount }, { starts: bill.starts, ends: addMonths(from, -1), active });
  const newId = nextId(ctx.values, ctx.header.findIndex((h) => key(h) === 'id'));
  const newCells = billCells(ctx, bill, { id: newId, starts: from, ends: bill.ends, active: true });
  const made = await makeRow(sheets, ctx);
  await writeValues(sheets, ctx, [
    ...laterData,
    ...rowData(rowNumber, oldCells, { skipBlank: false, keep }),
    ...rowData(made.rowNumber, newCells, { skipBlank: true, formulas: made.formulas }),
    ...autoInsertData(pending, bill.amount, idCol, newId),
  ]);
  // A loan repaid by this bill keeps its payments (api/_lib/loans.js). The
  // bill is already saved, so a failure here is only reported.
  let loanLinkFailed = false;
  try {
    await extendLoanBill(sheets, id, newId);
  } catch (err) {
    loanLinkFailed = !err.setupNeeded; // no Steals tab: nothing to link
  }
  return { id, rowNumber, bill, scope, from, split: { id: newId, rowNumber: made.rowNumber, from }, pendingUpdated: pending.length, loanLinkFailed };
}

// ── end ─────────────────────────────────────────────────────────────────────
// body: { id, expected, lastMonth: 'YYYY-MM' }. Returns { id, rowNumber,
// endsMonth | null, active }.
async function endBill(sheets, body) {
  const b = body || {};
  const ctx = await loadRegistry(sheets);
  const rowNumber = findRow(ctx, b.id);
  const row = ctx.values[rowNumber - 1] || [];
  checkUnchanged(ctx, rowNumber, b.expected);
  const id = tidy(row[ctx.header.findIndex((h) => key(h) === 'id')]);
  const last = parseMonth(b.lastMonth);
  if (!last) throw new ManageError('Pick the last month it\'s charged.');
  const starts = cellMonth(row[COL.starts]);
  const ends = endsMonthOf(row[COL.ends]);
  if (ends && last > ends) throw new ManageError(`It already ends in ${ends}.`);

  // Write Kind too: a row with none is read by Ends' year (2099 = bill), so
  // a real Ends would turn an old bill into an installment.
  const kindCol = ctx.colFor('Kind', true);
  const kindValue = kindOfRow(ctx, row);
  const cells = new Map([[kindCol, kindValue]]);
  const neverRan = starts && last < starts;
  if (neverRan) {
    cells.set(COL.active, false);
  } else {
    cells.set(COL.ends, monthSerial(last));
    if (kindValue === KIND_INSTALLMENT && starts) cells.set(COL.months, monthsBetween(starts, last) + 1);
  }
  const later = laterRows(ctx, rowNumber);
  const off = later.flatMap((l) => rowData(l.rowNumber, new Map([[COL.active, false]]), { skipBlank: false }));
  await writeValues(sheets, ctx, [...rowData(rowNumber, cells, { skipBlank: false, keep: formulaCols(row) }), ...off]);
  // Rows switched off before they ran repay nothing: off the loan, or its
  // schedule would go on counting them (api/_lib/loans.js).
  let loanLinkFailed = false;
  if (later.length) {
    const idCol = ctx.header.findIndex((h) => key(h) === 'id');
    try {
      await dropLoanBills(sheets, later.map((l) => tidy((ctx.values[l.rowNumber - 1] || [])[idCol])));
    } catch (err) {
      loanLinkFailed = !err.setupNeeded;
    }
  }
  return { id, rowNumber, endsMonth: neverRan ? null : last, active: !neverRan, loanLinkFailed };
}

module.exports = {
  addBill, updateBill, endBill,
  cleanBill, accountList, lastNamedRow, nextId, cellMonth, shiftFormula,
};
