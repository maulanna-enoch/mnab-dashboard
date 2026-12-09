// Transaction shortcuts: predefined transactions that Home's quick-add
// chips add in one tap (or open the Add form pre-filled). Endpoint:
// api/payees-list.js (GET ?action=shortcuts, POST shortcut-*), for the
// 12-function cap. Edited on /shortcuts.
//
// They live on the `Shortcuts` tab, one row each, in the order the chips
// show (row order, like Envelopes: shortcut-reorder moves the rows). Read by
// header name; the tab and any missing header are created on the first save.
//
//   Label        the chip's text. Unique (case-insensitive): shortcuts are
//                addressed by it.
//   Type         Expense (default) or Income.
//   Payee, Account, Amount
//                blank = asked each time. With all three set the chip saves
//                in one tap; otherwise it opens the Add form pre-filled.
//   Category     blank = automatic (payee default, rules), as in the form.
//   Kind         Fixed / Variable for an expense; blank = automatic.
//   Spread Weeks 2..52 spreads the amount over that many budget weeks.
//   Notes        copied onto the transaction.
//
// The save itself goes through api/transactions-add.js like any other add
// (shared/transaction-form.js's quickAdd), so Kind / Category / Spread
// follow the usual rules. A category rename on /manage also renames it here
// (api/_lib/manage.js findCategoryRefs).

const { getTabs, readTab, ensureRows, columnLetter, ManageError } = require('./manage');
const { fetchCategoryRows } = require('./sheets');
const { parseRupiah } = require('./settings');
const { parseSpreadWeeks } = require('./week');

const TAB = 'Shortcuts';
const HEADERS = ['Label', 'Type', 'Payee', 'Account', 'Amount', 'Category', 'Kind', 'Spread Weeks', 'Notes'];
const FIELD = {
  label: 'Label', type: 'Type', payee: 'Payee', account: 'Account', amount: 'Amount',
  category: 'Category', kind: 'Kind', spreadWeeks: 'Spread Weeks', notes: 'Notes',
};
const MAX_LABEL = 30;

const key = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const tidy = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const quote = (title) => `'${String(title).replace(/'/g, "''")}'`;

function headerIndex(values) {
  const out = {};
  ((values && values[0]) || []).forEach((h, i) => {
    const k = key(h);
    if (k && out[k] === undefined) out[k] = i;
  });
  const idx = {};
  Object.keys(FIELD).forEach((f) => { idx[f] = out[key(FIELD[f])]; });
  return idx;
}

function amountOf(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = typeof v === 'number' ? Math.round(v) : parseRupiah(v);
  return n > 0 ? n : null;
}

// One sheet row -> a shortcut, or null for a row with no label.
function fromRow(r, idx, rowNumber) {
  const cell = (f) => (idx[f] === undefined ? '' : r[idx[f]]);
  const label = tidy(cell('label'));
  if (!label) return null;
  const type = key(cell('type')) === 'income' ? 'Income' : 'Expense';
  const kindKey = key(cell('kind'));
  const kind = type === 'Expense' && (kindKey === 'fixed' || kindKey === 'variable') ? (kindKey === 'fixed' ? 'Fixed' : 'Variable') : null;
  const s = {
    row: rowNumber,
    label,
    type,
    payee: tidy(cell('payee')) || null,
    account: tidy(cell('account')) || null,
    amount: amountOf(cell('amount')),
    category: tidy(cell('category')) || null,
    kind,
    spreadWeeks: parseSpreadWeeks(cell('spreadWeeks')) > 1 ? parseSpreadWeeks(cell('spreadWeeks')) : null,
    notes: tidy(cell('notes')) || null,
  };
  s.oneTap = !!(s.payee && s.account && s.amount);
  return s;
}

function shortcutsFromValues(values) {
  const idx = headerIndex(values);
  if (idx.label === undefined) return [];
  const out = [];
  (values || []).slice(1).forEach((r, i) => {
    const s = fromRow(r || [], idx, i + 2);
    if (s) out.push(s);
  });
  return out;
}

// GET ?action=shortcuts -> { shortcuts: [...], fromTab }
async function listShortcuts(sheets) {
  const tabs = await getTabs(sheets);
  const values = await readTab(sheets, tabs, TAB, 'Z');
  return { shortcuts: values ? shortcutsFromValues(values) : [], fromTab: !!values };
}

// Reads the tab, creating it (or any missing header) first.
async function openTab(sheets) {
  let tabs = await getTabs(sheets);
  if (!tabs.has(TAB)) {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: process.env.SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: TAB, gridProperties: { rowCount: 50, columnCount: HEADERS.length, frozenRowCount: 1 } } } }] },
      });
    } catch (err) {
      // Two first saves at once: the second addSheet fails with "already exists".
      if (!/already exists/i.test(String(err && err.message))) throw err;
    }
    tabs = await getTabs(sheets);
  }
  const props = tabs.get(TAB);
  let values = (await readTab(sheets, tabs, TAB, 'Z')) || [];
  const have = headerIndex(values);
  const missing = HEADERS.filter((h, i) => have[Object.keys(FIELD)[i]] === undefined);
  if (missing.length) {
    let next = ((values[0] || []).reduce((last, h, i) => (tidy(h) ? i : last), -1)) + 1;
    const cols = (props.gridProperties && props.gridProperties.columnCount) || 0;
    if (cols < next + missing.length) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: process.env.SHEET_ID,
        requestBody: { requests: [{ appendDimension: { sheetId: props.sheetId, dimension: 'COLUMNS', length: next + missing.length - cols } }] },
      });
      props.gridProperties = { ...(props.gridProperties || {}), columnCount: next + missing.length };
    }
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: {
        valueInputOption: 'RAW',
        data: missing.map((h) => ({ range: `${quote(TAB)}!${columnLetter(next++)}1`, values: [[h]] })),
      },
    });
    values = (await readTab(sheets, tabs, TAB, 'Z')) || [];
  }
  return { props, values, idx: headerIndex(values) };
}

function findRow(values, idx, label) {
  const k = key(label);
  for (let i = 1; i < values.length; i += 1) if (key((values[i] || [])[idx.label]) === k) return i + 1;
  return -1;
}

async function cleanShortcut(sheets, input) {
  const s = input || {};
  const label = tidy(s.label);
  if (!label) throw new ManageError('A shortcut needs a label.');
  if (label.length > MAX_LABEL) throw new ManageError(`Keep the label under ${MAX_LABEL} characters.`);
  const type = key(s.type) === 'income' ? 'Income' : 'Expense';
  let amount = '';
  if (s.amount !== '' && s.amount !== null && s.amount !== undefined) {
    const n = amountOf(s.amount);
    if (!n) throw new ManageError('Amount must be an amount in rupiah, or blank to type it each time.');
    amount = n;
  }
  let category = '';
  if (tidy(s.category)) {
    const { categories } = await fetchCategoryRows(sheets);
    const hit = categories.find((c) => key(c.name) === key(s.category));
    if (!hit) throw new ManageError(`There's no category called "${tidy(s.category)}".`);
    if (type === 'Expense' && hit.group === 'Income') throw new ManageError(`${hit.name} is an income category. Pick a spending one, or make this an Income shortcut.`);
    category = hit.name;
  }
  let kind = '';
  if (type === 'Expense' && tidy(s.kind)) {
    const k = key(s.kind);
    if (k !== 'fixed' && k !== 'variable') throw new ManageError('Kind must be Fixed, Variable, or blank for automatic.');
    kind = k === 'fixed' ? 'Fixed' : 'Variable';
  }
  let spreadWeeks = '';
  if (s.spreadWeeks !== '' && s.spreadWeeks !== null && s.spreadWeeks !== undefined && Number(s.spreadWeeks) !== 0 && Number(s.spreadWeeks) !== 1) {
    const n = parseSpreadWeeks(s.spreadWeeks);
    if (!n) throw new ManageError('Spread must be 2 to 52 weeks, or off.');
    spreadWeeks = n;
  }
  return {
    label,
    type,
    payee: tidy(s.payee),
    account: tidy(s.account),
    amount,
    category,
    kind,
    spreadWeeks,
    notes: tidy(s.notes),
  };
}

// POST shortcut-save { original?, shortcut }. With original (its current
// label): edits that row. Without: adds a new one at the end.
async function saveShortcut(sheets, { original, shortcut } = {}) {
  const clean = await cleanShortcut(sheets, shortcut);
  const { props, values, idx } = await openTab(sheets);
  let row;
  if (tidy(original)) {
    row = findRow(values, idx, original);
    if (row < 0) throw new ManageError(`There's no shortcut called "${tidy(original)}". Reload and try again.`, 404);
    const other = findRow(values, idx, clean.label);
    if (other > 0 && other !== row) throw new ManageError(`There's already a shortcut called "${clean.label}".`);
  } else {
    if (findRow(values, idx, clean.label) > 0) throw new ManageError(`There's already a shortcut called "${clean.label}".`);
    // Next row after the last one with a label: only that column counts.
    let last = 1;
    for (let i = 1; i < values.length; i += 1) if (tidy((values[i] || [])[idx.label])) last = i + 1;
    row = last + 1;
    await ensureRows(sheets, props, row);
  }
  const data = Object.keys(FIELD).map((f) => ({
    range: `${quote(TAB)}!${columnLetter(idx[f])}${row}`,
    values: [[clean[f]]],
  }));
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
  return { ok: true, row, label: clean.label, created: !tidy(original) };
}

// POST shortcut-delete { label }: deletes the whole row.
async function deleteShortcut(sheets, { label } = {}) {
  const tabs = await getTabs(sheets);
  const values = await readTab(sheets, tabs, TAB, 'Z');
  const idx = headerIndex(values);
  const row = values && idx.label !== undefined ? findRow(values, idx, label) : -1;
  if (row < 0) throw new ManageError(`There's no shortcut called "${tidy(label)}".`, 404);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId: tabs.get(TAB).sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row } } }] },
  });
  return { ok: true, deleted: tidy(values[row - 1][idx.label]) };
}

// POST shortcut-reorder { labels }: moves the rows into that order with
// moveDimension (one block per request; later requests see earlier moves),
// so the sheet's row order stays the chips' order. Labels not listed keep
// their relative order after the listed ones.
async function reorderShortcuts(sheets, { labels } = {}) {
  if (!Array.isArray(labels) || !labels.length) throw new ManageError('Send the shortcut labels in the order you want (labels).');
  const tabs = await getTabs(sheets);
  const values = await readTab(sheets, tabs, TAB, 'Z');
  const idx = headerIndex(values);
  if (!values || idx.label === undefined) throw new ManageError('There are no shortcuts yet.', 404);
  const rows = values.slice(1).map((r) => key((r || [])[idx.label]));
  const present = rows.filter(Boolean);
  const order = [];
  labels.forEach((l) => {
    const k = key(l);
    if (!present.includes(k)) throw new ManageError(`There's no shortcut called "${tidy(l)}". Reload and try again.`, 409);
    if (!order.includes(k)) order.push(k);
  });
  present.forEach((k) => { if (!order.includes(k)) order.push(k); });
  const sheetId = tabs.get(TAB).sheetId;
  const requests = [];
  order.forEach((k, slot) => {
    const at = rows.indexOf(k, slot);
    if (at === slot) return;
    requests.push({ moveDimension: { source: { sheetId, dimension: 'ROWS', startIndex: at + 1, endIndex: at + 2 }, destinationIndex: slot + 1 } });
    rows.splice(slot, 0, rows.splice(at, 1)[0]);
  });
  if (requests.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: process.env.SHEET_ID, requestBody: { requests } });
  }
  return { ok: true, moved: requests.length };
}

module.exports = {
  SHORTCUTS_TAB: TAB,
  SHORTCUT_HEADERS: HEADERS,
  shortcutsFromValues,
  listShortcuts,
  saveShortcut,
  deleteShortcut,
  reorderShortcuts,
};
