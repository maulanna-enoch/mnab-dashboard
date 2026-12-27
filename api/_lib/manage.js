// Managing categories and envelopes from the dashboard (the /manage page),
// instead of typing into the sheet.
//
// Categories (endpoint: api/payees-list.js, POST actions category-*):
//   create   appends a row to the `Categories` tab.
//   update   edits a row. A RENAME also moves every place the old name is
//            stored, so existing transactions follow it:
//              transactions  Category column        (by header name)
//              Payees        column F (payee default category)
//              installmentsbills  Category column   (bill categories)
//              PayeeRules    Set Category column    (email-import rules)
//              Shortcuts     Category column        (quick-add chips)
//              Splits        Category column        (split lines; not transfer
//                            lines, whose Category cell is only a label)
//            The `Envelope` column is on the category's own row, so its
//            envelope comes along by itself. Renaming onto another
//            existing category is a MERGE: only with merge: true, and the
//            old row is then deleted.
//   delete   moves those same references to another category (moveTo), or
//            clears them (the rows go back to automatic categorising:
//            payee default, bank label, else Uncategorised), then deletes
//            the row. Refused without moveTo while split lines use it: a
//            split line must have a category, or its whole split is ignored.
//   Names match case-insensitively with spaces tidied, like everywhere
//   else (api/_lib/categories.js). "Uncategorised" is reserved.
//   With no Categories tab yet, the first write creates it from the
//   built-in starter list (DEFAULT_CATEGORIES), the same list
//   Categories.gs seeds.
//
// Envelopes (endpoint: api/cashflow-summary.js, POST actions envelope-*,
// override-*), on the tabs described in api/_lib/envelopes.js:
//   envelope-save    create or edit one `Envelopes` row, by name. A rename
//                    also renames it in the Categories `Envelope` column and
//                    on `Envelope overrides`. With `categories` (a list of
//                    category names) it also sets which categories the
//                    envelope pays for: those point at it (moving from any
//                    other envelope), the rest that did are cleared. With
//                    `newCategories` ([{ name, group }]) it first adds
//                    those categories, already pointing at it.
//   envelope-reorder moves the `Envelopes` rows into the order given
//                    (names), with moveDimension, so formatting and any
//                    extra columns travel with each row. That row order is
//                    the order envelopes show everywhere.
//   envelope-delete  deletes the row and its overrides, and clears the
//                    categories that pointed to it (they go back to the
//                    weekly budget).
//   override-save    creates or edits one override, keyed by envelope +
//                    payday month (one per pair, as envelopes.js reads).
//   override-delete  deletes one.
//   saveMove         moves money between two pockets (envelopes or the
//                    weekly budget): one row on `Envelope moves`, dated
//                    today, the tab created on the first one. Refused when
//                    the source holds less.
//   deleteMove       undoes one (deletes its row).
//   Renaming an envelope renames it in the moves; deleting one hands its
//   side of them to the weekly budget, where its money and spending go.
//   These need the Envelopes and Envelope overrides tabs; without them
//   they refuse with a message saying so.
//
// Everything is read by header name (Payees column F by position, as
// sheets.js reads it). Each call reads what it needs fresh, then writes in
// one values.batchUpdate, then deletes rows (bottom-up, one batchUpdate).
// Writes are RAW: names stay text, months are written as "Dec 2026" text,
// amounts as numbers. The sheet client is passed in, so the whole thing
// runs against a mock in tests.

const {
  UNCATEGORISED,
  CATEGORIES_HEADERS,
  GROUP_COLOURS,
  DEFAULT_CATEGORIES,
  normalizeCategoryName,
  splitBankLabels,
} = require('./categories');
const { SPLITS_TAB } = require('./splits');
const {
  ENVELOPES_TAB,
  OVERRIDES_TAB,
  ENVELOPE_COLUMN,
  ENVELOPE_HEADERS,
  OVERRIDE_HEADERS,
  MOVES_TAB,
  MOVE_HEADERS,
  WEEKLY_POCKET,
  KIND_MONTHLY,
  KIND_SINKING,
  parseMonth,
  parseMoveRows,
  monthLabel,
} = require('./envelopes');
const { jakartaToday, isoFromDay } = require('./week');
const { formatRupiah } = require('./push');
const { parseRupiah } = require('./settings');

const CATEGORIES_TAB = 'Categories';
// api/_lib/shortcuts.js's tab (named here, not required: shortcuts.js needs
// this module's helpers).
const SHORTCUTS_TAB = 'Shortcuts';

class ManageError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

const key = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const tidy = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const quote = (title) => `'${String(title).replace(/'/g, "''")}'`;

function columnLetter(index0) {
  let n = index0 + 1;
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

async function getTabs(sheets) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: process.env.SHEET_ID, fields: 'sheets.properties' });
  return new Map((meta.data.sheets || []).map((t) => [t.properties.title, t.properties]));
}

// A whole tab, header row first ([] when empty), or null when it doesn't exist.
async function readTab(sheets, tabs, title, cols = 'AZ') {
  if (!tabs.has(title)) return null;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEET_ID,
    range: `${quote(title)}!A1:${cols}`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  return res.data.values || [];
}

function headerCol(values, name) {
  const want = key(name);
  return ((values && values[0]) || []).findIndex((h) => key(h) === want);
}

// Collects single-cell writes, then sends them in one request.
class Writes {
  constructor() { this.data = []; }
  set(title, col, rowNumber, value) {
    this.data.push({ range: `${quote(title)}!${columnLetter(col)}${rowNumber}`, values: [[value]] });
  }
  row(title, rowNumber, values) {
    this.data.push({ range: `${quote(title)}!A${rowNumber}:${columnLetter(values.length - 1)}${rowNumber}`, values: [values] });
  }
  async send(sheets) {
    if (!this.data.length) return;
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { valueInputOption: 'RAW', data: this.data },
    });
  }
}

// Deletes whole rows (1-based), bottom-up so earlier deletions don't shift
// later ones, in one request.
async function deleteRows(sheets, sheetId, rowNumbers) {
  const rows = [...new Set(rowNumbers)].sort((a, b) => b - a);
  if (!rows.length) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: {
      requests: rows.map((r) => ({ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: r - 1, endIndex: r } } })),
    },
  });
}

// The row a new entry goes in: right after the last row with something in
// the name column. Only that column counts -- a tab can have checkboxes
// (FALSE) or dropdowns filled down every row of the grid, which would
// otherwise push a new row past the grid's last row.
function nextRow(values, nameCol = 0) {
  let last = 1; // the header row
  for (let i = 1; i < (values || []).length; i += 1) if (tidy(values[i][nameCol])) last = i + 1;
  return last + 1;
}

// Grows a tab's grid so row `rowNumber` (1-based) exists.
async function ensureRows(sheets, props, rowNumber) {
  const have = (props.gridProperties && props.gridProperties.rowCount) || 0;
  if (have >= rowNumber) return;
  const add = rowNumber - have + 50; // some headroom for the next ones
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { requests: [{ appendDimension: { sheetId: props.sheetId, dimension: 'ROWS', length: add } }] },
  });
  props.gridProperties = { ...(props.gridProperties || {}), rowCount: have + add };
}

// Grows a tab's grid so `col` (0-based) exists.
async function ensureColumns(sheets, props, col) {
  const have = (props.gridProperties && props.gridProperties.columnCount) || 0;
  if (have >= col + 1) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { requests: [{ appendDimension: { sheetId: props.sheetId, dimension: 'COLUMNS', length: col + 1 - have } }] },
  });
  props.gridProperties = { ...(props.gridProperties || {}), columnCount: col + 1 };
}

// ---- Categories -----------------------------------------------------------

// The Categories tab (header first). Created from the starter list when it
// doesn't exist or has no categories yet, so the first edit made here keeps
// every category the pages were already showing.
async function loadCategories(sheets, tabs) {
  let values = await readTab(sheets, tabs, CATEGORIES_TAB, 'Z');
  const hasRows = values && values.slice(1).some((r) => tidy(r[0]));
  if (hasRows) return values;
  if (!tabs.has(CATEGORIES_TAB)) {
    const res = await sheets.spreadsheets.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: CATEGORIES_TAB, gridProperties: { frozenRowCount: 1 } } } }] },
    });
    const props = res.data.replies[0].addSheet.properties;
    tabs.set(CATEGORIES_TAB, props);
  }
  values = [CATEGORIES_HEADERS].concat(DEFAULT_CATEGORIES.map((c) => [c.name, c.group, '', c.order, true, c.bankLabels.join('; ')]));
  await sheets.spreadsheets.values.update({
    spreadsheetId: process.env.SHEET_ID,
    range: `${quote(CATEGORIES_TAB)}!A1:F${values.length}`,
    valueInputOption: 'RAW',
    requestBody: { values },
  });
  return values;
}

function findCategoryRow(values, name) {
  const k = key(name);
  for (let i = 1; i < values.length; i += 1) {
    if (key(values[i][0]) === k) return i + 1; // row number
  }
  return -1;
}

async function envelopeNames(sheets, tabs) {
  const values = await readTab(sheets, tabs, ENVELOPES_TAB, 'Z');
  if (!values) return null;
  const c = headerCol(values, 'Envelope');
  if (c < 0) return [];
  return values.slice(1).map((r) => tidy(r[c])).filter(Boolean);
}

// Validates and tidies a category form. Returns { name, group, colour,
// active, bankLabels, envelope } (envelope undefined = leave as is).
function cleanCategory(input, { requireName = true } = {}) {
  const out = {};
  const name = normalizeCategoryName(input.name);
  if (requireName || input.name !== undefined) {
    if (!name) throw new ManageError('A category needs a name.');
    if (key(name) === key(UNCATEGORISED)) throw new ManageError(`"${UNCATEGORISED}" is reserved: it means "no category".`);
    if (name.length > 60) throw new ManageError('Keep the name under 60 characters.');
    out.name = name;
  }
  if (input.group !== undefined) out.group = tidy(input.group) || 'Other';
  if (input.colour !== undefined) {
    const c = tidy(input.colour);
    if (c && !/^#[0-9a-f]{6}$/i.test(c)) throw new ManageError('Colour must look like #22c55e, or be blank to use the group colour.');
    out.colour = c;
  }
  if (input.active !== undefined) out.active = input.active !== false && input.active !== 'false';
  if (input.bankLabels !== undefined) {
    out.bankLabels = Array.isArray(input.bankLabels) ? input.bankLabels.map(tidy).filter(Boolean) : splitBankLabels(input.bankLabels);
  }
  if (input.envelope !== undefined) out.envelope = tidy(input.envelope);
  return out;
}

async function checkEnvelope(sheets, tabs, envelope) {
  if (!envelope) return '';
  const names = await envelopeNames(sheets, tabs);
  const hit = (names || []).find((n) => key(n) === key(envelope));
  if (!hit) throw new ManageError(`There's no envelope called "${envelope}".`);
  return hit;
}

// Splits tab rows that hold a real category: not transfer lines (Transfer
// Account set), whose Category cell is a fixed label.
function splitCategoryRow(values) {
  const acct = headerCol(values, 'Transfer Account');
  return (r) => acct < 0 || !tidy(r[acct]);
}

// Where else a category name is stored: [{ title, col, rows: [rowNumber], ruleCol }].
async function findCategoryRefs(sheets, tabs, name) {
  const k = key(name);
  const out = [];
  const scan = (title, values, col, extra = {}, keep = null) => {
    if (!values || col < 0) return;
    const rows = [];
    for (let i = 1; i < values.length; i += 1) if (key(values[i][col]) === k && (!keep || keep(values[i]))) rows.push(i + 1);
    out.push({ title, col, rows, ...extra });
  };
  const [tx, payees, bills, rules, shortcuts, splits] = await Promise.all([
    readTab(sheets, tabs, 'transactions', 'AZ'),
    readTab(sheets, tabs, 'Payees', 'F'),
    readTab(sheets, tabs, 'installmentsbills', 'Z'),
    readTab(sheets, tabs, 'PayeeRules', 'Z'),
    readTab(sheets, tabs, SHORTCUTS_TAB, 'Z'),
    readTab(sheets, tabs, SPLITS_TAB, 'Z'),
  ]);
  scan('transactions', tx, headerCol(tx, 'Category'), { ruleCol: headerCol(tx, 'Category Rule') });
  scan('Payees', payees, payees ? 5 : -1);
  scan('installmentsbills', bills, headerCol(bills, 'Category'));
  scan('PayeeRules', rules, headerCol(rules, 'Set Category'));
  scan(SHORTCUTS_TAB, shortcuts, headerCol(shortcuts, 'Category'));
  if (splits) scan(SPLITS_TAB, splits, headerCol(splits, 'Category'), {}, splitCategoryRow(splits));
  return out;
}

const REF_LABELS = { transactions: 'transactions', Payees: 'payee defaults', installmentsbills: 'bills', PayeeRules: 'payee rules', Shortcuts: 'shortcuts', Splits: 'split lines' };

// Points every reference at `to`, or clears it (to = ''). Clearing a
// transaction's category also clears its Category Rule, so the row is
// categorised automatically again on the next read.
function planRefMove(refs, to, writes) {
  const counts = {};
  refs.forEach((r) => {
    counts[REF_LABELS[r.title]] = r.rows.length;
    r.rows.forEach((row) => {
      writes.set(r.title, r.col, row, to);
      if (!to && r.title === 'transactions' && r.ruleCol >= 0) writes.set(r.title, r.ruleCol, row, '');
    });
  });
  return counts;
}

// Ensures the Categories tab has an Envelope column; returns its index.
async function categoryEnvelopeCol(sheets, tabs, values) {
  let col = headerCol(values, ENVELOPE_COLUMN);
  if (col >= 0) return col;
  col = (values[0] || []).reduce((last, h, i) => (tidy(h) ? i : last), -1) + 1;
  await ensureColumns(sheets, tabs.get(CATEGORIES_TAB), col);
  await sheets.spreadsheets.values.update({
    spreadsheetId: process.env.SHEET_ID,
    range: `${quote(CATEGORIES_TAB)}!${columnLetter(col)}1`,
    valueInputOption: 'RAW',
    requestBody: { values: [[ENVELOPE_COLUMN]] },
  });
  values[0][col] = ENVELOPE_COLUMN;
  return col;
}

async function createCategory(sheets, input) {
  const c = cleanCategory(input);
  const tabs = await getTabs(sheets);
  const values = await loadCategories(sheets, tabs);
  if (findCategoryRow(values, c.name) > 0) throw new ManageError(`There's already a category called "${c.name}".`);
  const envelope = await checkEnvelope(sheets, tabs, c.envelope);
  const orders = values.slice(1).map((r) => Number(r[3])).filter(Number.isFinite);
  const row = [c.name, c.group || 'Other', c.colour || '', (orders.length ? Math.max(...orders) : 0) + 10,
    c.active === undefined ? true : c.active, (c.bankLabels || []).join('; ')];
  const rowNumber = nextRow(values, 0);
  await ensureRows(sheets, tabs.get(CATEGORIES_TAB), rowNumber);
  const writes = new Writes();
  writes.row(CATEGORIES_TAB, rowNumber, row);
  if (envelope) writes.set(CATEGORIES_TAB, await categoryEnvelopeCol(sheets, tabs, values), rowNumber, envelope);
  await writes.send(sheets);
  return { ok: true, category: c.name, row: rowNumber };
}

// changes: any of name, group, colour, active, bankLabels, envelope.
// options.merge: allow renaming onto another existing category.
async function updateCategory(sheets, originalName, changes, options = {}) {
  const from = normalizeCategoryName(originalName);
  if (!from) throw new ManageError('Say which category to change (name).');
  const c = cleanCategory(changes || {}, { requireName: false });
  const tabs = await getTabs(sheets);
  const values = await loadCategories(sheets, tabs);
  const rowNumber = findCategoryRow(values, from);
  if (rowNumber < 0) throw new ManageError(`There's no category called "${from}".`, 404);
  const current = values[rowNumber - 1];
  const oldName = tidy(current[0]);
  const renaming = c.name !== undefined && c.name !== oldName;
  const caseOnly = renaming && key(c.name) === key(oldName);
  const target = renaming && !caseOnly ? findCategoryRow(values, c.name) : -1;
  if (target > 0 && !options.merge) {
    throw new ManageError(`There's already a category called "${tidy(values[target - 1][0])}". Merge "${oldName}" into it?`, 409, { mergeInto: tidy(values[target - 1][0]) });
  }
  const envelope = c.envelope === undefined ? undefined : await checkEnvelope(sheets, tabs, c.envelope);
  const writes = new Writes();
  let moved = {};
  let finalName = oldName;
  if (renaming) {
    finalName = target > 0 ? tidy(values[target - 1][0]) : c.name;
    const refs = await findCategoryRefs(sheets, tabs, oldName);
    moved = planRefMove(refs, finalName, writes);
  }
  if (target > 0) {
    // Merge: the target row stays as it is; this row goes.
    await writes.send(sheets);
    await deleteRows(sheets, tabs.get(CATEGORIES_TAB).sheetId, [rowNumber]);
    return { ok: true, category: finalName, merged: oldName, moved };
  }
  if (renaming) writes.set(CATEGORIES_TAB, 0, rowNumber, finalName);
  if (c.group !== undefined) writes.set(CATEGORIES_TAB, 1, rowNumber, c.group);
  if (c.colour !== undefined) writes.set(CATEGORIES_TAB, 2, rowNumber, c.colour);
  if (c.active !== undefined) writes.set(CATEGORIES_TAB, 4, rowNumber, c.active);
  if (c.bankLabels !== undefined) writes.set(CATEGORIES_TAB, 5, rowNumber, c.bankLabels.join('; '));
  if (envelope !== undefined) writes.set(CATEGORIES_TAB, await categoryEnvelopeCol(sheets, tabs, values), rowNumber, envelope);
  await writes.send(sheets);
  return { ok: true, category: finalName, renamedFrom: renaming ? oldName : null, moved };
}

// moveTo: another category's name, or '' / null to clear (automatic again).
async function deleteCategory(sheets, name, moveTo) {
  const from = normalizeCategoryName(name);
  const tabs = await getTabs(sheets);
  const values = await loadCategories(sheets, tabs);
  const rowNumber = findCategoryRow(values, from);
  if (rowNumber < 0) throw new ManageError(`There's no category called "${from}".`, 404);
  const oldName = tidy(values[rowNumber - 1][0]);
  let to = '';
  if (moveTo) {
    const t = findCategoryRow(values, moveTo);
    if (t < 0) throw new ManageError(`There's no category called "${tidy(moveTo)}" to move to.`);
    if (t === rowNumber) throw new ManageError('Pick a different category to move its transactions to.');
    to = tidy(values[t - 1][0]);
  }
  const refs = await findCategoryRefs(sheets, tabs, oldName);
  const inSplits = (refs.find((r) => r.title === SPLITS_TAB) || { rows: [] }).rows.length;
  if (!to && inSplits) {
    throw new ManageError(`${inSplits} split line${inSplits === 1 ? ' uses' : 's use'} "${oldName}". Pick a category to move to.`, 409);
  }
  const writes = new Writes();
  const moved = planRefMove(refs, to, writes);
  await writes.send(sheets);
  await deleteRows(sheets, tabs.get(CATEGORIES_TAB).sheetId, [rowNumber]);
  return { ok: true, deleted: oldName, movedTo: to || null, moved };
}

// For the manage page: each category's envelope (Categories `Envelope`
// column) and how many references a rename or delete would move.
async function categoryDetails(sheets) {
  const tabs = await getTabs(sheets);
  const values = await readTab(sheets, tabs, CATEGORIES_TAB, 'Z');
  // customColour: the Colour cell as typed (blank = the group's colour).
  const envCol = values ? headerCol(values, ENVELOPE_COLUMN) : -1;
  const out = {};
  (values || []).slice(1).forEach((r) => {
    const name = tidy(r[0]);
    if (name) out[key(name)] = { envelope: envCol >= 0 ? tidy(r[envCol]) || null : null, customColour: tidy(r[2]) || null, used: 0 };
  });
  const [tx, payees, bills, rules, shortcuts, splits] = await Promise.all([
    readTab(sheets, tabs, 'transactions', 'AZ'),
    readTab(sheets, tabs, 'Payees', 'F'),
    readTab(sheets, tabs, 'installmentsbills', 'Z'),
    readTab(sheets, tabs, 'PayeeRules', 'Z'),
    readTab(sheets, tabs, SHORTCUTS_TAB, 'Z'),
    readTab(sheets, tabs, SPLITS_TAB, 'Z'),
  ]);
  const count = (vals, col, keep) => {
    if (!vals || col < 0) return;
    vals.slice(1).forEach((r) => {
      if (keep && !keep(r)) return;
      const k = key(r[col]);
      if (out[k]) out[k].used += 1;
    });
  };
  count(tx, headerCol(tx, 'Category'));
  count(payees, payees ? 5 : -1);
  count(bills, headerCol(bills, 'Category'));
  count(rules, headerCol(rules, 'Set Category'));
  count(shortcuts, headerCol(shortcuts, 'Category'));
  if (splits) count(splits, headerCol(splits, 'Category'), splitCategoryRow(splits));
  return { fromTab: !!(values && values.length > 1), envelopeColumn: envCol >= 0, byCategory: out };
}

// ---- Envelopes ------------------------------------------------------------

async function loadEnvelopeTabs(sheets) {
  const tabs = await getTabs(sheets);
  if (!tabs.has(ENVELOPES_TAB) || !tabs.has(OVERRIDES_TAB)) {
    throw new ManageError('This sheet has no Envelopes and Envelope overrides tabs.', 409, { setupNeeded: true });
  }
  const [env, ov, cats, mv] = await Promise.all([
    readTab(sheets, tabs, ENVELOPES_TAB, 'Z'),
    readTab(sheets, tabs, OVERRIDES_TAB, 'Z'),
    readTab(sheets, tabs, CATEGORIES_TAB, 'Z'),
    readTab(sheets, tabs, MOVES_TAB, 'Z'),
  ]);
  return { mv, tabs, env: env.length ? env : [ENVELOPE_HEADERS], ov: ov.length ? ov : [OVERRIDE_HEADERS], cats };
}

function cleanEnvelope(input) {
  const name = tidy(input.name);
  if (!name) throw new ManageError('An envelope needs a name.');
  if (name.length > 40) throw new ManageError('Keep the name under 40 characters.');
  if (key(name) === key(WEEKLY_POCKET)) throw new ManageError(`"${WEEKLY_POCKET}" is taken: moves use it for the weekly allowance.`);
  const kindIn = key(input.kind || KIND_MONTHLY);
  const kind = kindIn.startsWith('sink') ? KIND_SINKING : (kindIn === 'monthly' ? KIND_MONTHLY : null);
  if (!kind) throw new ManageError('Kind must be Monthly or Sinking.');
  const rp = (v, label) => {
    if (v === '' || v === null || v === undefined) return '';
    const n = typeof v === 'number' ? v : parseRupiah(v);
    if (n === undefined || !(n >= 0)) throw new ManageError(`${label} must be an amount in rupiah.`);
    return Math.round(n);
  };
  const month = (v, label) => {
    if (v === '' || v === null || v === undefined) return '';
    const m = parseMonth(v);
    if (!m) throw new ManageError(`${label} must be a month, like Jul 2027.`);
    return monthLabel(m);
  };
  const out = {
    name,
    kind,
    monthlyRp: rp(input.monthlyRp, 'Monthly Rp'),
    amountNeeded: rp(input.amountNeeded, 'Amount needed'),
    neededBy: month(input.neededBy, 'Needed by'),
    startMonth: month(input.startMonth, 'Start month'),
    active: input.active !== false && input.active !== 'false',
    notes: tidy(input.notes),
  };
  if (!out.startMonth) throw new ManageError('Start month is needed: the payday month funding starts.');
  if (kind === KIND_MONTHLY && !(out.monthlyRp > 0)) throw new ManageError('A Monthly envelope needs Monthly Rp.');
  if (kind === KIND_SINKING && (!(out.amountNeeded > 0) || !out.neededBy)) throw new ManageError('A Sinking fund needs Amount needed and Needed by.');
  return out;
}

function findByName(values, col, name) {
  const k = key(name);
  for (let i = 1; i < values.length; i += 1) if (key(values[i][col]) === k) return i + 1;
  return -1;
}

// original: the envelope's current name when editing, null when creating.
async function saveEnvelope(sheets, original, input) {
  const e = cleanEnvelope(input || {});
  const { tabs, env, ov, cats, mv } = await loadEnvelopeTabs(sheets);
  const col = {};
  ENVELOPE_HEADERS.forEach((h) => { col[h] = headerCol(env, h); });
  if (col.Envelope < 0) throw new ManageError(`The ${ENVELOPES_TAB} tab has no "Envelope" column.`);
  const writes = new Writes();
  let rowNumber;
  let renamedFrom = null;
  if (original) {
    rowNumber = findByName(env, col.Envelope, original);
    if (rowNumber < 0) throw new ManageError(`There's no envelope called "${tidy(original)}".`, 404);
    const other = findByName(env, col.Envelope, e.name);
    if (other > 0 && other !== rowNumber) throw new ManageError(`There's already an envelope called "${e.name}".`);
    const oldName = tidy(env[rowNumber - 1][col.Envelope]);
    if (oldName !== e.name) {
      renamedFrom = oldName;
      const oEnv = headerCol(ov, 'Envelope');
      if (oEnv >= 0) ov.slice(1).forEach((r, i) => { if (key(r[oEnv]) === key(oldName)) writes.set(OVERRIDES_TAB, oEnv, i + 2, e.name); });
      renameInMoves(mv, oldName, e.name, writes);
    }
  } else {
    if (findByName(env, col.Envelope, e.name) > 0) throw new ManageError(`There's already an envelope called "${e.name}".`);
    rowNumber = nextRow(env, col.Envelope);
    await ensureRows(sheets, tabs.get(ENVELOPES_TAB), rowNumber);
  }
  const mapping = input && (Array.isArray(input.categories) || Array.isArray(input.newCategories));
  let categoriesSet = null;
  if (mapping) {
    categoriesSet = await planEnvelopeCategories(sheets, tabs, e.name, renamedFrom || (original ? e.name : null), input, writes);
  } else if (renamedFrom) {
    const cEnv = cats ? headerCol(cats, ENVELOPE_COLUMN) : -1;
    if (cEnv >= 0) cats.slice(1).forEach((r, i) => { if (key(r[cEnv]) === key(renamedFrom)) writes.set(CATEGORIES_TAB, cEnv, i + 2, e.name); });
  }
  const put = (h, v) => { if (col[h] >= 0) writes.set(ENVELOPES_TAB, col[h], rowNumber, v); };
  put('Envelope', e.name);
  put('Kind', e.kind);
  put('Monthly Rp', e.monthlyRp);
  put('Amount needed', e.amountNeeded);
  put('Needed by', e.neededBy);
  put('Start month', e.startMonth);
  put('Active', e.active);
  put('Notes', e.notes);
  await writes.send(sheets);
  return { ok: true, envelope: e.name, renamedFrom, created: !original, categories: categoriesSet };
}

// Which categories an envelope pays for, from the envelope form. Plans the
// Categories-tab writes into `writes` (new rows first, so they exist before
// the batch lands) and returns the final list of category names.
//   name      the envelope's name after this save
//   previous  its name before (null when creating)
//   input     { categories: [names], newCategories: [{ name, group }] }
async function planEnvelopeCategories(sheets, tabs, name, previous, input, writes) {
  const values = await loadCategories(sheets, tabs);
  const envCol = await categoryEnvelopeCol(sheets, tabs, values);
  const want = new Map(); // key -> display name
  (Array.isArray(input.categories) ? input.categories : []).forEach((n) => {
    const row = findCategoryRow(values, n);
    if (row < 0) throw new ManageError(`There's no category called "${tidy(n)}".`);
    const shown = tidy(values[row - 1][0]);
    want.set(key(shown), shown);
  });
  // New categories: appended under the last one, pointing at the envelope.
  // A name that already exists is just picked.
  const fresh = [];
  (Array.isArray(input.newCategories) ? input.newCategories : []).forEach((nc) => {
    const c = cleanCategory({ name: nc && nc.name, group: (nc && nc.group) || '' });
    if (findCategoryRow(values, c.name) > 0) { want.set(key(c.name), tidy(values[findCategoryRow(values, c.name) - 1][0])); return; }
    if (fresh.some((f) => key(f.name) === key(c.name))) return;
    fresh.push(c);
  });
  if (fresh.length) {
    const orders = values.slice(1).map((r) => Number(r[3])).filter(Number.isFinite);
    let order = orders.length ? Math.max(...orders) : 0;
    let rowNumber = nextRow(values, 0);
    await ensureRows(sheets, tabs.get(CATEGORIES_TAB), rowNumber + fresh.length - 1);
    fresh.forEach((c) => {
      order += 10;
      writes.row(CATEGORIES_TAB, rowNumber, [c.name, c.group || 'Other', '', order, true, '']);
      writes.set(CATEGORIES_TAB, envCol, rowNumber, name);
      want.set(key(c.name), c.name);
      rowNumber += 1;
    });
  }
  const mine = new Set([key(name), previous ? key(previous) : null].filter(Boolean));
  values.slice(1).forEach((r, i) => {
    const k = key(r[0]);
    if (!k) return;
    const current = tidy(r[envCol]);
    if (want.has(k)) {
      if (current !== name) writes.set(CATEGORIES_TAB, envCol, i + 2, name);
    } else if (current && mine.has(key(current))) {
      writes.set(CATEGORIES_TAB, envCol, i + 2, '');
    }
  });
  return Array.from(want.values());
}

// names: every envelope's name, in the order wanted. Names missing from the
// list keep their relative order after the listed ones.
async function reorderEnvelopes(sheets, names) {
  if (!Array.isArray(names) || !names.length) throw new ManageError('Send the envelope names in the order you want (names).');
  const tabs = await getTabs(sheets);
  if (!tabs.has(ENVELOPES_TAB)) throw new ManageError('This sheet has no Envelopes tab.', 409, { setupNeeded: true });
  const env = await readTab(sheets, tabs, ENVELOPES_TAB, 'Z');
  const c = headerCol(env, 'Envelope');
  if (c < 0) throw new ManageError(`The ${ENVELOPES_TAB} tab has no "Envelope" column.`);
  // rows[i] = the key of the envelope at 0-based grid row i + 1 ('' = blank).
  const rows = env.slice(1).map((r) => key(r[c]));
  const present = rows.filter(Boolean);
  const order = [];
  names.forEach((n) => {
    const k = key(n);
    if (!present.includes(k)) throw new ManageError(`There's no envelope called "${tidy(n)}".`);
    if (!order.includes(k)) order.push(k);
  });
  present.forEach((k) => { if (!order.includes(k)) order.push(k); });
  // Move each envelope, in order, to the next slot from row 2 down. The
  // wanted row is always at or below its slot, since the slots above are
  // already filled, so every move is upwards. Blank rows sink to the end.
  const requests = [];
  const sheetId = tabs.get(ENVELOPES_TAB).sheetId;
  order.forEach((k, slot) => {
    const at = rows.indexOf(k, slot);
    if (at === slot) return;
    requests.push({ moveDimension: { source: { sheetId, dimension: 'ROWS', startIndex: at + 1, endIndex: at + 2 }, destinationIndex: slot + 1 } });
    rows.splice(slot, 0, rows.splice(at, 1)[0]);
  });
  if (requests.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: process.env.SHEET_ID, requestBody: { requests } });
  }
  return { ok: true, order: order.map((k) => tidy(env.slice(1).find((r) => key(r[c]) === k)[c])), moved: requests.length };
}

async function deleteEnvelope(sheets, name) {
  const { tabs, env, ov, cats, mv } = await loadEnvelopeTabs(sheets);
  const c = headerCol(env, 'Envelope');
  const rowNumber = c >= 0 ? findByName(env, c, name) : -1;
  if (rowNumber < 0) throw new ManageError(`There's no envelope called "${tidy(name)}".`, 404);
  const oldName = tidy(env[rowNumber - 1][c]);
  const writes = new Writes();
  let categoriesCleared = 0;
  const cEnv = cats ? headerCol(cats, ENVELOPE_COLUMN) : -1;
  if (cEnv >= 0) {
    cats.slice(1).forEach((r, i) => {
      if (key(r[cEnv]) === key(oldName)) { writes.set(CATEGORIES_TAB, cEnv, i + 2, ''); categoriesCleared += 1; }
    });
  }
  const oEnv = headerCol(ov, 'Envelope');
  const overrideRows = [];
  if (oEnv >= 0) ov.slice(1).forEach((r, i) => { if (key(r[oEnv]) === key(oldName)) overrideRows.push(i + 2); });
  // Its moves: the other side keeps the money, now from the weekly budget.
  // A move with the weekly budget itself has nothing left to say.
  const moveRows = renameInMoves(mv, oldName, WEEKLY_POCKET, writes);
  await writes.send(sheets);
  if (moveRows.length) await deleteRows(sheets, tabs.get(MOVES_TAB).sheetId, moveRows);
  await deleteRows(sheets, tabs.get(OVERRIDES_TAB).sheetId, overrideRows);
  await deleteRows(sheets, tabs.get(ENVELOPES_TAB).sheetId, [rowNumber]);
  return { ok: true, deleted: oldName, categoriesCleared, overridesDeleted: overrideRows.length };
}

// Points every move of `oldName` at `newName` (planned into `writes`).
// Returns the rows that would then go from a pocket to itself: they're left
// alone here, for the caller to delete.
function renameInMoves(mv, oldName, newName, writes) {
  const same = [];
  if (!mv || !mv.length) return same;
  const cFrom = headerCol(mv, 'From');
  const cTo = headerCol(mv, 'To');
  if (cFrom < 0 || cTo < 0) return same;
  mv.slice(1).forEach((r, i) => {
    const hit = [cFrom, cTo].filter((c) => key(r[c]) === key(oldName));
    if (!hit.length) return;
    if (hit.length === 1 && key(r[hit[0] === cFrom ? cTo : cFrom]) === key(newName)) { same.push(i + 2); return; }
    hit.forEach((c) => writes.set(MOVES_TAB, c, i + 2, newName));
  });
  return same;
}

// The moves tab with its columns, created on the first move.
async function openMovesTab(sheets) {
  let tabs = await getTabs(sheets);
  if (!tabs.has(MOVES_TAB)) {
    try {
      const res = await sheets.spreadsheets.batchUpdate({
        spreadsheetId: process.env.SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: MOVES_TAB, gridProperties: { rowCount: 200, columnCount: MOVE_HEADERS.length, frozenRowCount: 1 } } } }] },
      });
      const { sheetId } = res.data.replies[0].addSheet.properties;
      const format = (col, numberFormat) => ({ repeatCell: { range: { sheetId, startRowIndex: 1, startColumnIndex: col, endColumnIndex: col + 1 }, cell: { userEnteredFormat: { numberFormat } }, fields: 'userEnteredFormat.numberFormat' } });
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: process.env.SHEET_ID,
        requestBody: { requests: [format(0, { type: 'DATE', pattern: 'dd/mm/yyyy' }), format(3, { type: 'NUMBER', pattern: '#,##0' })] },
      });
    } catch (err) {
      // Two first moves at once: the second addSheet fails.
      if (!/already exists/i.test(String(err && err.message))) throw err;
    }
    tabs = await getTabs(sheets);
  }
  let values = (await readTab(sheets, tabs, MOVES_TAB, 'Z')) || [];
  if (!values.length || !values[0].some((h) => tidy(h))) {
    const writes = new Writes();
    writes.row(MOVES_TAB, 1, MOVE_HEADERS);
    await writes.send(sheets);
    values = [MOVE_HEADERS].concat(values.slice(1));
  }
  const missing = MOVE_HEADERS.filter((h) => h !== 'Notes' && headerCol(values, h) < 0);
  if (missing.length) throw new ManageError(`The ${MOVES_TAB} tab has no ${missing.join(', ')} column.`);
  return { props: tabs.get(MOVES_TAB), values };
}

// input: { from, to, rp, notes }. pockets: movePockets() as of now.
async function saveMove(sheets, input, pockets) {
  const b = input || {};
  const find = (name, side) => {
    const p = (pockets || []).find((x) => key(x.name) === key(name));
    if (!p) throw new ManageError(tidy(name) ? `"${tidy(name)}" isn't a running envelope.` : `Pick where the money goes ${side}.`);
    return p;
  };
  const from = find(b.from, 'from');
  const to = find(b.to, 'to');
  if (from === to) throw new ManageError('Pick two different places.');
  const raw = typeof b.rp === 'number' ? b.rp : parseRupiah(b.rp);
  const rp = Math.round(raw);
  if (!(rp > 0)) throw new ManageError('Type an amount to move.');
  if (rp > from.balance) throw new ManageError(`${from.name} only has ${formatRupiah(Math.max(0, from.balance))} left.`, 409);
  const notes = tidy(b.notes).slice(0, 200);
  const date = isoFromDay(jakartaToday());

  const { props, values } = await openMovesTab(sheets);
  const filled = ['From', 'To', 'Rp'].map((h) => headerCol(values, h));
  let last = 1;
  for (let i = 1; i < values.length; i += 1) if (filled.some((c) => tidy(values[i][c]))) last = i + 1;
  const rowNumber = last + 1;
  await ensureRows(sheets, props, rowNumber);
  // USER_ENTERED, so the date lands as a date. Text that Sheets could read
  // as a formula, number or date keeps its text through an apostrophe.
  const text = (s) => (/^[=+\-@'0-9.,(]/.test(s) ? `'${s}` : s);
  const cells = { Date: date, From: text(from.name), To: text(to.name), Rp: rp, Notes: text(notes) };
  const data = MOVE_HEADERS.filter((h) => headerCol(values, h) >= 0)
    .map((h) => ({ range: `${quote(MOVES_TAB)}!${columnLetter(headerCol(values, h))}${rowNumber}`, values: [[cells[h]]] }));
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'USER_ENTERED', data },
  });
  return { ok: true, move: { rowNumber, date, from: from.name, to: to.name, rp, notes } };
}

// input: { rowNumber, original: { date, from, to, rp } }, as the page showed
// it; a row that no longer matches is refused.
async function deleteMove(sheets, input) {
  const b = input || {};
  const o = b.original || {};
  const { tabs, env, mv } = await loadEnvelopeTabs(sheets);
  const cName = headerCol(env, 'Envelope');
  const names = cName < 0 ? [] : env.slice(1).map((r) => tidy(r[cName])).filter(Boolean);
  const move = parseMoveRows(mv, names).moves.find((m) => m.rowNumber === Number(b.rowNumber));
  const same = move && move.date === o.date && key(move.from) === key(o.from) && key(move.to) === key(o.to) && move.rp === Number(o.rp);
  if (!same) throw new ManageError('That move changed in the sheet since this page loaded. Reload and try again.', 409);
  await deleteRows(sheets, tabs.get(MOVES_TAB).sheetId, [move.rowNumber]);
  const { day, ...deleted } = move;
  return { ok: true, deleted };
}

function findOverride(ov, envelope, month) {
  const cE = headerCol(ov, 'Envelope');
  const cM = headerCol(ov, 'Payday month');
  for (let i = 1; i < ov.length; i += 1) {
    if (key(ov[i][cE]) === key(envelope) && parseMonth(ov[i][cM]) === month) return i + 1;
  }
  return -1;
}

// input: { envelope, month, rp, notes, originalMonth (when moving one) }.
async function saveOverride(sheets, input) {
  const { tabs, env, ov } = await loadEnvelopeTabs(sheets);
  const cName = headerCol(env, 'Envelope');
  const envRow = cName >= 0 ? findByName(env, cName, input.envelope) : -1;
  if (envRow < 0) throw new ManageError(`There's no envelope called "${tidy(input.envelope)}".`);
  const envelope = tidy(env[envRow - 1][cName]);
  const month = parseMonth(input.month);
  if (!month) throw new ManageError('Payday month must be a month, like Mar 2027.');
  const rp = typeof input.rp === 'number' ? input.rp : parseRupiah(input.rp);
  if (rp === undefined || !(rp >= 0)) throw new ManageError('Rp must be an amount in rupiah (0 skips that payday).');
  const col = {};
  OVERRIDE_HEADERS.forEach((h) => { col[h] = headerCol(ov, h); });
  if (col.Envelope < 0 || col['Payday month'] < 0 || col.Rp < 0) throw new ManageError(`The ${OVERRIDES_TAB} tab needs Envelope, Payday month and Rp columns.`);
  const fromMonth = input.originalMonth ? parseMonth(input.originalMonth) : month;
  let rowNumber = findOverride(ov, envelope, fromMonth);
  if (input.originalMonth && rowNumber < 0) throw new ManageError(`There's no ${envelope} override for ${monthLabel(fromMonth || month)}.`, 404);
  const clash = findOverride(ov, envelope, month);
  if (clash > 0 && clash !== rowNumber) throw new ManageError(`${envelope} already has an override for ${monthLabel(month)}.`);
  const created = rowNumber < 0;
  if (created) {
    rowNumber = nextRow(ov, col.Envelope);
    await ensureRows(sheets, tabs.get(OVERRIDES_TAB), rowNumber);
  }
  const writes = new Writes();
  writes.set(OVERRIDES_TAB, col.Envelope, rowNumber, envelope);
  writes.set(OVERRIDES_TAB, col['Payday month'], rowNumber, monthLabel(month));
  writes.set(OVERRIDES_TAB, col.Rp, rowNumber, Math.round(rp));
  if (col.Notes >= 0) writes.set(OVERRIDES_TAB, col.Notes, rowNumber, tidy(input.notes));
  await writes.send(sheets);
  return { ok: true, envelope, month: monthLabel(month), rp: Math.round(rp), created };
}

async function deleteOverride(sheets, input) {
  const { tabs, ov } = await loadEnvelopeTabs(sheets);
  const month = parseMonth(input.month);
  const rowNumber = month ? findOverride(ov, input.envelope, month) : -1;
  if (rowNumber < 0) throw new ManageError(`There's no ${tidy(input.envelope)} override for ${input.month}.`, 404);
  await deleteRows(sheets, tabs.get(OVERRIDES_TAB).sheetId, [rowNumber]);
  return { ok: true, deleted: { envelope: tidy(input.envelope), month: monthLabel(month) } };
}

module.exports = {
  ManageError,
  // Shared with api/_lib/steals.js (the Steals registry writes).
  getTabs,
  readTab,
  ensureRows,
  ensureColumns,
  columnLetter,
  createCategory,
  updateCategory,
  deleteCategory,
  categoryDetails,
  saveEnvelope,
  reorderEnvelopes,
  deleteEnvelope,
  saveOverride,
  deleteOverride,
  saveMove,
  deleteMove,
  GROUP_COLOURS,
};
