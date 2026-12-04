// Adding a bill or installment to the `installmentsbills` registry from the
// dashboard (Bills page › Commitments › + Add bill).
//
// Layout (same as fetchInstallmentRows() in ./sheets.js and
// apps-script/InstallmentsBills.gs): A Name | B SOF | C Amount | D is_active
// | E Ends | F Starts | G Months | H Remarks | I Day of Month, by position.
// ID, Kind and Category are self-provisioned further right and found by
// header name; a missing one is added after the last header.
//
// Where the row goes: right after the last row with a Name. The tab has no
// spare blank rows at the bottom (they were deleted, so rows = bills), so
// the row is always INSERTED there, inheriting the row above: its format
// (date and rupiah formats), its data validation (the is_active checkbox,
// the Kind / Category dropdowns) and any per-row formula, e.g. in Months.
// A formula column is left to its copied formula and not written.
//
// ID: the next IB-n after the highest in use -- the same scheme as
// backfillSourceIds_() in InstallmentsBills.gs, which skips rows that
// already have one. IDs are never reused or renumbered.
//
// Starts / Ends are written as the 1st of the month: everything reads them
// by month (bills.js monthOf(), the Apps Script's startOfMonth/endOfMonth).
// An installment's Ends is Starts + payments − 1. A bill's Ends is optional
// (blank = no end). Writes are USER_ENTERED so 'YYYY-MM-DD' becomes a date.
//
// The daily auto-copy (InstallmentsBills.gs) picks the new row up like any
// other: it inserts this cycle's pending transaction at ~6am.

const { ManageError, getTabs, readTab, columnLetter } = require('./manage');
const { fetchCategoryRows } = require('./sheets');
const { KIND_CASH_BILL, KIND_CARD_BILL, KIND_INSTALLMENT, BILL_KINDS, normalizeBillKind, parseMonth, addMonths } = require('./bills');

const TAB = 'installmentsbills';
const COL = { name: 0, sof: 1, amount: 2, active: 3, ends: 4, starts: 5, months: 6, remarks: 7, day: 8 };
const ID_PREFIX = 'IB-';
const MAX_PAYMENTS = 120;

const key = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const tidy = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const quote = (t) => `'${String(t).replace(/'/g, "''")}'`;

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
function cleanBill(input, { accounts, categories }) {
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

  const starts = parseMonth(i.starts);
  if (!starts) throw new ManageError('Starts should be a month.');

  let ends = null;
  let payments = null;
  if (kind === KIND_INSTALLMENT) {
    payments = parseWhole(i.payments, 'Payments', 1, MAX_PAYMENTS);
    ends = addMonths(starts, payments - 1);
  } else if (tidy(i.ends)) {
    ends = parseMonth(i.ends);
    if (!ends) throw new ManageError('Ends should be a month.');
    if (ends < starts) throw new ManageError('Ends can\'t be before Starts.');
  }

  let category = null;
  if (tidy(i.category)) {
    const c = categories.find((x) => key(x.name) === key(i.category));
    if (!c) throw new ManageError(`There's no category called "${tidy(i.category)}".`);
    category = c.name;
  }

  return { kind, name, sof: account.name, amount, dayOfMonth, starts, ends, payments, category, remarks: tidy(i.remarks).slice(0, 300) };
}

// 'YYYY-MM' from a Starts cell (serial date, or text), or null.
function cellMonth(v) {
  if (typeof v === 'number' && v > 0) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  const m = /^(\d{4})-(\d{2})/.exec(String(v || '').trim());
  return m ? `${m[1]}-${m[2]}` : null;
}

// The 1-based row the new bill goes in: after the last row with a Name.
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

// body: { bill: { kind, name, sof, amount, dayOfMonth, starts, ends |
// payments, category, remarks } }. Returns { id, rowNumber, bill }.
async function addBill(sheets, body) {
  const spreadsheetId = process.env.SHEET_ID;
  const tabs = await getTabs(sheets);
  const props = tabs.get(TAB);
  if (!props) throw new ManageError(`There's no ${TAB} tab in the sheet.`);

  // FORMULA rendering: plain cells come back as their raw values (serial
  // dates, numbers, booleans), formula cells as their formula text.
  const [values, accountsValues, cats] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId, range: `${quote(TAB)}!A1:AZ`, valueRenderOption: 'FORMULA' }).then((r) => r.data.values || []),
    readTab(sheets, tabs, 'Accounts', 'Z').then((v) => v || []),
    fetchCategoryRows(sheets),
  ]);
  const header = (values[0] || []).map(tidy);
  if (key(header[COL.name]) !== 'name') throw new ManageError(`The ${TAB} tab doesn't start with a Name column; not writing to it.`);

  const bill = cleanBill(body && body.bill, { accounts: accountList(accountsValues), categories: cats.categories || [] });

  const dup = values.slice(1).find((r) => r && key(r[COL.name]) === key(bill.name)
    && key(r[COL.sof]) === key(bill.sof) && cellMonth(r[COL.starts]) === bill.starts);
  if (dup) throw new ManageError(`${bill.name} on ${bill.sof} starting that month is already in the registry.`, 409);

  // Self-provisioned columns by header name; missing ones go after the last header.
  let width = header.length;
  const headerWrites = [];
  const colFor = (name, needed) => {
    const idx = header.findIndex((h) => key(h) === key(name));
    if (idx >= 0 || !needed) return idx;
    const col = width;
    width += 1;
    headerWrites.push({ range: `${quote(TAB)}!${columnLetter(col)}1`, values: [[name]] });
    return col;
  };
  const idColBefore = header.findIndex((h) => key(h) === 'id');
  const id = nextId(values, idColBefore);
  const idCol = colFor('ID', true);
  const kindCol = colFor('Kind', true);
  const categoryCol = colFor('Category', !!bill.category);

  const last = lastNamedRow(values); // 1 = header only
  const rowNumber = last + 1;
  const prev = last >= 2 ? values[last - 1] || [] : null;
  const isFormula = (c) => !!prev && typeof prev[c] === 'string' && prev[c].trim().startsWith('=');

  // 1. Grid: make room for new header columns, insert the row, carry the
  //    row above's format, validation and per-row formulas into it.
  const have = (props.gridProperties && props.gridProperties.columnCount) || 0;
  const requests = [];
  if (width > have) requests.push({ appendDimension: { sheetId: props.sheetId, dimension: 'COLUMNS', length: width - have } });
  requests.push({
    insertDimension: {
      range: { sheetId: props.sheetId, dimension: 'ROWS', startIndex: rowNumber - 1, endIndex: rowNumber },
      inheritFromBefore: !!prev,
    },
  });
  if (prev) {
    const cols = Math.max(width, have);
    const src = { sheetId: props.sheetId, startRowIndex: last - 1, endRowIndex: last, startColumnIndex: 0, endColumnIndex: cols };
    const dst = { ...src, startRowIndex: rowNumber - 1, endRowIndex: rowNumber };
    requests.push({ copyPaste: { source: src, destination: dst, pasteType: 'PASTE_FORMAT' } });
    requests.push({ copyPaste: { source: src, destination: dst, pasteType: 'PASTE_DATA_VALIDATION' } });
    prev.forEach((v, c) => {
      if (!isFormula(c)) return;
      requests.push({
        copyPaste: {
          source: { ...src, startColumnIndex: c, endColumnIndex: c + 1 },
          destination: { ...dst, startColumnIndex: c, endColumnIndex: c + 1 },
          pasteType: 'PASTE_FORMULA',
        },
      });
    });
  }
  await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });

  // 2. Values. Formula columns keep the formula copied above.
  const cells = new Map([
    [COL.name, textCell(bill.name)],
    [COL.sof, bill.sof],
    [COL.amount, bill.amount],
    [COL.active, true],
    [COL.ends, bill.ends ? `${bill.ends}-01` : ''],
    [COL.starts, `${bill.starts}-01`],
    [COL.months, bill.payments || ''],
    [COL.remarks, bill.remarks ? textCell(bill.remarks) : ''],
    [COL.day, bill.dayOfMonth],
    [idCol, id],
    [kindCol, bill.kind],
  ]);
  if (categoryCol >= 0) cells.set(categoryCol, bill.category || '');
  const data = [...headerWrites];
  cells.forEach((value, col) => {
    if (isFormula(col) || value === '') return;
    data.push({ range: `${quote(TAB)}!${columnLetter(col)}${rowNumber}`, values: [[value]] });
  });
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: 'USER_ENTERED', data } });

  return { id, rowNumber, bill };
}

module.exports = { addBill, cleanBill, accountList, lastNamedRow, nextId, cellMonth };
