// Payee rules from the dashboard (the Rules tab on /payees): list, create,
// edit, reorder, delete, and "Apply to existing rows". Endpoint:
// api/payees-list.js (GET ?action=rules, POST rule-*), for the 12-function
// cap.
//
// The rules live on the `PayeeRules` tab, the one apps-script/PayeeRules.gs
// reads as emails import. The matching itself is in
// public/shared/payee-rule-match.js, shared with the page's live preview and
// mirrored with PayeeRules.gs (change both together).
//
// Only email imports and "Apply" run rules. Import Inbox rows and rows
// added in the dashboard never get them (decided Dec 2026).
//
// Rules are addressed by sheet row. Every write sends the Pattern it last
// saw on that row (`expect`), and is refused with 409 when the row now holds
// something else (edited in the sheet meanwhile), so a stale page can't
// overwrite the wrong rule.
//
// Order: the dashboard keeps it as 10, 20, 30… in list order. Creating a
// rule or dragging one renumbers every rule, inactive ones included.

const M = require('../../public/shared/payee-rule-match.js');
const { getTabs, readTab, ensureRows, columnLetter, ManageError } = require('./manage');
const { fetchCategoryRows, ensureTransactionsColumns } = require('./sheets');
const { UNCATEGORISED } = require('./categories');

const TAB = 'PayeeRules';
const HEADERS = ['Order', 'Active', 'Source', 'SOF', 'Match On', 'Match Type',
  'Pattern', 'Set Payee', 'Set Notes', 'Transfer', 'Comment', 'Set Category'];
const FIELD = {
  order: 'Order', active: 'Active', source: 'Source', sof: 'SOF', matchOn: 'Match On',
  matchType: 'Match Type', pattern: 'Pattern', setPayee: 'Set Payee', setNotes: 'Set Notes',
  transfer: 'Transfer', comment: 'Comment', setCategory: 'Set Category',
};
const ORDER_STEP = 10;

// Mirrors EmailImport.gs MANDIRI_SOF_MAP / OCBC_SOF_MAP / JAGO_SOF, for
// PayeeRules.gs sourceForSof_ (old rows with no Raw Import yet). Change
// both together.
const MANDIRI_SOFS = ['mandiri platinum', 'mandiri 2892', 'mandiri golf', 'mandiri'];
const OCBC_SOFS = ['ocbc 90.n', 'ocbc platinum'];
const JAGO_SOF = 'jago';

function sourceForSof(sof) {
  const s = String(sof || '').trim().toLowerCase();
  if (!s) return '';
  if (MANDIRI_SOFS.includes(s)) return 'mnab/mandiri';
  if (OCBC_SOFS.includes(s) || s === 'ocbc') return 'mnab/ocbc';
  if (s === JAGO_SOF) return 'mnab/jago';
  return '';
}

const key = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const quote = (title) => `'${String(title).replace(/'/g, "''")}'`;

function headerIndex(values) {
  const out = {};
  ((values && values[0]) || []).forEach((h, i) => {
    const k = key(h);
    if (k && out[k] === undefined) out[k] = i;
  });
  return out;
}

// Tab values -> [{ row, order, active, …, comment }] for every row that
// holds a rule (a Pattern or a Set Payee), in sheet order.
function rowsFromTab(values) {
  const idx = headerIndex(values);
  const out = [];
  (values || []).slice(1).forEach((r, i) => {
    const get = (name) => {
      const c = idx[key(name)];
      return c === undefined ? '' : (r[c] === undefined || r[c] === null ? '' : r[c]);
    };
    const pattern = String(get('Pattern'));
    const setPayee = String(get('Set Payee'));
    if (!pattern.trim() && !setPayee.trim()) return;
    const order = get('Order');
    out.push({
      row: i + 2,
      order: order === '' || isNaN(Number(order)) ? null : Number(order),
      active: M.isTruthy(get('Active')),
      source: M.normalizeSource(get('Source')) || 'any',
      sof: String(get('SOF')).trim(),
      matchOn: String(get('Match On')).trim().toLowerCase() || 'payee',
      matchType: M.normalizeMatchType(get('Match Type')),
      pattern,
      setPayee,
      setNotes: String(get('Set Notes')),
      transfer: M.parseTransfer(get('Transfer')),
      comment: String(get('Comment')),
      setCategory: String(get('Set Category')).trim(),
    });
  });
  return out;
}

// The list order the dashboard shows: the order rules run in.
function sortRows(rows) {
  return rows.slice().sort((a, b) => {
    const ao = a.order == null ? Infinity : a.order;
    const bo = b.order == null ? Infinity : b.order;
    if (ao !== bo) return ao < bo ? -1 : 1;
    return a.row - b.row;
  });
}

function knownCategoryMap(categories) {
  const out = {};
  (categories || []).forEach((c) => { out[c.name.toLowerCase()] = c.name; });
  return out;
}

// ── transactions ─────────────────────────────────────────────────────────

async function readTransactions(sheets) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEET_ID,
    range: 'transactions!A1:AZ',
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const all = res.data.values || [];
  const headerMap = {};
  (all[0] || []).forEach((h, i) => {
    if (h !== undefined && h !== null && h !== '') headerMap[String(h).trim()] = i;
  });
  const col = (name, fallback) => (headerMap[name] !== undefined ? headerMap[name] : fallback);
  const c = {
    payee: col('Payee', 0), sof: col('SOF', 2), date: col('Date', 3), amount: col('Amount', 6), notes: col('Notes', 10),
    pending: col('Pending'), messageId: col('Email Message ID'), receiptId: col('Receipt ID'),
    raw: col('Raw Import'), payeeRule: col('Payee Rule'), transfer: col('Transfer'),
    category: col('Category'), categoryRule: col('Category Rule'),
  };
  const cell = (row, i) => (i === undefined || row[i] === undefined || row[i] === null ? '' : row[i]);
  const rows = [];
  all.slice(1).forEach((r, i) => {
    if (!r[c.payee]) return;
    rows.push({
      rowNum: i + 2,
      payee: String(cell(r, c.payee)), notes: String(cell(r, c.notes)), sof: String(cell(r, c.sof)),
      amount: cell(r, c.amount), date: cell(r, c.date),
      pending: cell(r, c.pending), messageId: cell(r, c.messageId), receiptId: cell(r, c.receiptId),
      raw: cell(r, c.raw), payeeRule: cell(r, c.payeeRule), transfer: cell(r, c.transfer),
      category: String(cell(r, c.category)), categoryRule: String(cell(r, c.categoryRule)),
    });
  });
  return { rows, headerMap };
}

// Every distinct original text in transactions (what rules test), with how
// many rows carry it: what the page's live preview matches against.
function originalsFrom(txRows) {
  const byKey = new Map();
  txRows.forEach((r) => {
    const o = M.originalOf(r, sourceForSof);
    if (!o) return;
    const k = [o.raw.source, key(r.sof), M.tidy(o.raw.payee), M.tidy(o.raw.notes)].join('\u0001');
    const date = typeof r.date === 'number' ? r.date : 0;
    const e = byKey.get(k);
    if (e) {
      e.count += 1;
      if (date > e.date) { e.date = date; e.amount = Number(r.amount) || 0; e.current = r.payee; }
    } else {
      byKey.set(k, {
        source: o.raw.source, sof: r.sof, payee: o.raw.payee, notes: o.raw.notes,
        amount: Number(r.amount) || 0, count: 1, date, current: r.payee,
      });
    }
  });
  return [...byKey.values()]
    .sort((a, b) => b.date - a.date)
    .map(({ date, ...rest }) => rest);
}

// ── GET ?action=rules ───────────────────────────────────────────────────

async function listRules(sheets, { from } = {}) {
  const tabs = await getTabs(sheets);
  const [values, cats, tx] = await Promise.all([
    readTab(sheets, tabs, TAB, 'Z'),
    fetchCategoryRows(sheets),
    readTransactions(sheets),
  ]);
  const rows = sortRows(rowsFromTab(values || []));
  const known = knownCategoryMap(cats.categories);
  const problems = {};
  rows.forEach((r) => {
    const out = M.parseOne(r, known);
    if (out.error || out.warning) problems[r.row] = (out.error || out.warning).replace(/^Row \d+: /, '');
  });

  let seed = null;
  const fromRow = Number(from);
  if (Number.isInteger(fromRow) && fromRow >= 2) {
    const r = tx.rows.find((x) => x.rowNum === fromRow);
    const o = r && M.originalOf(r, sourceForSof);
    if (o) seed = { source: o.raw.source, sof: r.sof, payee: o.raw.payee, notes: o.raw.notes, amount: Number(r.amount) || 0, current: r.payee, category: r.category || '' };
    else if (r) seed = { skipped: true, payee: r.payee };
  }

  // Rows "Apply" would change right now (the list's banner).
  const parsed = M.parseRules(rows, known);
  const pending = M.plan(parsed.rules, tx.rows, sourceForSof).filter((c) => !c.labelOnly).length;

  return {
    tabExists: !!values,
    pending,
    rules: rows.map((r) => ({ ...r, problem: problems[r.row] || null })),
    originals: originalsFrom(tx.rows),
    seed,
  };
}

// ── Writes ───────────────────────────────────────────────────────────────

// Validates and tidies a rule from the page. Throws ManageError (400).
async function cleanRule(sheets, input) {
  const r = input || {};
  const pattern = String(r.pattern == null ? '' : r.pattern);
  if (!pattern.trim()) throw new ManageError('A rule needs something to look for.');
  const matchType = M.normalizeMatchType(r.matchType);
  if (!M.MATCH_TYPES.includes(matchType)) throw new ManageError(`Unknown match type "${r.matchType}".`);
  const matchOn = String(r.matchOn || 'payee').trim().toLowerCase();
  if (!M.MATCH_ON.includes(matchOn)) throw new ManageError(`Unknown "match on" "${r.matchOn}".`);
  if (matchType === 'regex') {
    try { new RegExp(pattern.trim(), 'i'); } catch (err) { throw new ManageError(`That regex doesn't work: ${err.message}`); }
  }
  const source = M.normalizeSource(r.source) || 'any';
  if (!M.SOURCES.includes(source)) throw new ManageError(`Unknown bank "${r.source}".`);
  const setPayee = String(r.setPayee == null ? '' : r.setPayee);
  const setNotes = String(r.setNotes == null ? '' : r.setNotes);
  let setCategory = M.tidy(r.setCategory);
  if (setCategory) {
    const { categories } = await fetchCategoryRows(sheets);
    const hit = categories.find((c) => c.name.toLowerCase() === setCategory.toLowerCase());
    if (!hit || setCategory.toLowerCase() === UNCATEGORISED.toLowerCase()) {
      throw new ManageError(`"${setCategory}" is not a category on the Categories tab.`);
    }
    setCategory = hit.name;
  }
  if (!M.tidy(setPayee) && !setNotes.trim() && r.transfer == null && !setCategory) {
    throw new ManageError('A rule needs to change something: a payee, notes, transfer or category.');
  }
  return {
    active: r.active !== false,
    source,
    sof: M.tidy(r.sof),
    matchOn,
    matchType,
    pattern: matchType === 'regex' ? pattern.trim() : M.tidy(pattern),
    setPayee: setPayee.trim(),
    setNotes: setNotes.trim(),
    transfer: r.transfer === true ? true : r.transfer === false ? false : null,
    comment: M.tidy(r.comment),
    setCategory,
  };
}

const cellValue = (field, v) => {
  if (field === 'transfer') return v === true ? 'TRUE' : v === false ? 'FALSE' : '';
  if (field === 'active') return v === true;
  if (field === 'source') return v || 'any';
  return v == null ? '' : v;
};

// Reads the tab (creating it, or any missing header, first). Returns
// { props, values, idx } with idx: { field: 0-based column }.
async function openTab(sheets) {
  let tabs = await getTabs(sheets);
  if (!tabs.has(TAB)) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { requests: [{ addSheet: { properties: { title: TAB, gridProperties: { rowCount: 100, columnCount: HEADERS.length } } } }] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.SHEET_ID,
      range: `${quote(TAB)}!A1:${columnLetter(HEADERS.length - 1)}1`,
      valueInputOption: 'RAW',
      requestBody: { values: [HEADERS] },
    });
    tabs = await getTabs(sheets);
  }
  const props = tabs.get(TAB);
  let values = (await readTab(sheets, tabs, TAB, 'Z')) || [];
  const hIdx = headerIndex(values);
  const missing = HEADERS.filter((h) => hIdx[key(h)] === undefined);
  if (missing.length) {
    let next = ((values[0] || []).length);
    const have = (props.gridProperties && props.gridProperties.columnCount) || 0;
    if (have < next + missing.length) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: process.env.SHEET_ID,
        requestBody: { requests: [{ appendDimension: { sheetId: props.sheetId, dimension: 'COLUMNS', length: next + missing.length - have } }] },
      });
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
  const idx2 = headerIndex(values);
  const idx = {};
  Object.keys(FIELD).forEach((f) => { idx[f] = idx2[key(FIELD[f])]; });
  return { props, values, idx };
}

function cellAt(values, idx, field, row) {
  const r = values[row - 1] || [];
  const v = r[idx[field]];
  return v === undefined || v === null ? '' : v;
}

// Refuses (409) when `row` no longer holds the rule the page saw.
function checkExpect(values, idx, row, expect) {
  const now = String(cellAt(values, idx, 'pattern', row));
  const nowPayee = String(cellAt(values, idx, 'setPayee', row));
  const want = expect || {};
  if (M.tidy(now) !== M.tidy(want.pattern) || (want.setPayee !== undefined && M.tidy(nowPayee) !== M.tidy(want.setPayee))) {
    throw new ManageError('This rule was changed in the sheet since the page loaded. Reload and try again.', 409);
  }
}

function orderWrites(idx, rowsInOrder) {
  return rowsInOrder.map((row, i) => ({
    range: `${quote(TAB)}!${columnLetter(idx.order)}${row}`,
    values: [[(i + 1) * ORDER_STEP]],
  }));
}

async function sendWrites(sheets, data) {
  if (!data.length) return;
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
}

// POST rule-save { row?, expect?, rule, position? }. With row: edits that
// rule in place (its Order kept). Without: appends a new rule at list
// position `position` (0 = runs first; default 0) and renumbers.
async function saveRule(sheets, { row, expect, rule, position }) {
  const clean = await cleanRule(sheets, rule);
  const { props, values, idx } = await openTab(sheets);
  const data = [];
  let target = Number(row);

  if (row != null && row !== '') {
    if (!Number.isInteger(target) || target < 2) throw new ManageError('Bad rule row.');
    checkExpect(values, idx, target, expect);
  } else {
    const existing = sortRows(rowsFromTab(values));
    let last = 1;
    for (let i = 1; i < values.length; i += 1) {
      if (String(cellAt(values, idx, 'pattern', i + 1)).trim() || String(cellAt(values, idx, 'setPayee', i + 1)).trim()) last = i + 1;
    }
    target = last + 1;
    await ensureRows(sheets, props, target);
    const order = existing.map((r) => r.row);
    const pos = Math.max(0, Math.min(order.length, Number.isInteger(position) ? position : 0));
    order.splice(pos, 0, target);
    data.push(...orderWrites(idx, order));
  }

  Object.keys(clean).forEach((f) => {
    if (idx[f] === undefined) return;
    data.push({ range: `${quote(TAB)}!${columnLetter(idx[f])}${target}`, values: [[cellValue(f, clean[f])]] });
  });
  await sendWrites(sheets, data);
  return { ok: true, row: target };
}

// POST rule-reorder { rows: [row, …] in the new order, expect: { row:
// { pattern, setPayee } } }. Must list every rule.
async function reorderRules(sheets, { rows, expect }) {
  const { values, idx } = await openTab(sheets);
  const want = (rows || []).map(Number);
  const have = rowsFromTab(values).map((r) => r.row);
  const same = want.length === have.length && have.every((r) => want.includes(r)) && new Set(want).size === want.length;
  if (!same) throw new ManageError('The rules were changed in the sheet since the page loaded. Reload and try again.', 409);
  want.forEach((r) => checkExpect(values, idx, r, (expect || {})[r]));
  await sendWrites(sheets, orderWrites(idx, want));
  return { ok: true };
}

// POST rule-delete { row, expect }: deletes the whole sheet row.
async function deleteRule(sheets, { row, expect }) {
  const target = Number(row);
  if (!Number.isInteger(target) || target < 2) throw new ManageError('Bad rule row.');
  const { props, values, idx } = await openTab(sheets);
  checkExpect(values, idx, target, expect);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId: props.sheetId, dimension: 'ROWS', startIndex: target - 1, endIndex: target } } }] },
  });
  return { ok: true };
}

// ── Apply to existing rows ──────────────────────────────────────────────

async function loadPlan(sheets) {
  const tabs = await getTabs(sheets);
  const [values, cats, tx] = await Promise.all([
    readTab(sheets, tabs, TAB, 'Z'),
    fetchCategoryRows(sheets),
    readTransactions(sheets),
  ]);
  const parsed = M.parseRules(rowsFromTab(values || []), knownCategoryMap(cats.categories));
  const changes = M.plan(parsed.rules, tx.rows, sourceForSof);
  return { changes, tx, errors: parsed.errors.map((e) => e.message) };
}

const summarise = (c) => ({
  row: c.rowNum,
  before: { payee: c.before.payee, notes: c.before.notes, transfer: c.before.transfer, category: c.before.category },
  after: { payee: c.after.payee, notes: c.after.notes, transfer: c.after.transfer, category: c.after.category },
  rule: c.after.payeeRule ? M.parsePayeeRuleCell(c.after.payeeRule).label : null,
});

// POST rule-apply-plan: what "Apply" would change (visible changes only).
async function applyPlan(sheets) {
  const { changes, errors } = await loadPlan(sheets);
  const shown = changes.filter((c) => !c.labelOnly);
  return { count: shown.length, changes: shown.map(summarise), errors };
}

// POST rule-apply { rows: [{ row, payee }] } from the plan the user saw.
// Re-plans from fresh data and writes only those rows, and only when the
// row's Payee is still what the plan showed. Old "#n" labels are brought
// up to "#n → Payee" along the way, as the sheet menu does.
async function applyRules(sheets, { rows }) {
  const approved = new Map((rows || []).map((r) => [Number(r.row), String(r.payee == null ? '' : r.payee)]));
  const { changes, tx } = await loadPlan(sheets);
  const toWrite = changes.filter((c) => c.labelOnly || (approved.has(c.rowNum) && approved.get(c.rowNum) === c.before.payee));
  const skipped = [...approved.keys()].filter((r) => !toWrite.some((c) => c.rowNum === r)).length;
  if (!toWrite.length) return { ok: true, applied: 0, skipped };

  const names = ['Raw Import', 'Payee Rule'];
  if (toWrite.some((c) => c.after.transfer !== c.before.transfer)) names.push('Transfer');
  if (toWrite.some((c) => c.before.category !== c.after.category || c.before.categoryRule !== c.after.categoryRule)) names.push('Category', 'Category Rule');
  const map = await ensureTransactionsColumns(sheets, tx.headerMap, names);
  const col = (name, fallback) => (map[name] !== undefined ? map[name] : fallback);
  const data = [];
  const put = (name, fallback, row, value) => data.push({ range: `transactions!${columnLetter(col(name, fallback))}${row}`, values: [[value]] });

  let applied = 0;
  toWrite.forEach((c) => {
    const row = c.rowNum;
    if (c.rawToSave !== null) put('Raw Import', undefined, row, c.rawToSave);
    if (c.before.payee !== c.after.payee && !c.labelOnly) put('Payee', 0, row, c.after.payee);
    if (c.before.notes !== c.after.notes) put('Notes', 10, row, c.after.notes);
    if (c.before.transfer !== c.after.transfer) put('Transfer', undefined, row, c.after.transfer);
    put('Payee Rule', undefined, row, c.after.payeeRule);
    if (c.before.category !== c.after.category || c.before.categoryRule !== c.after.categoryRule) {
      put('Category', undefined, row, c.after.category);
      put('Category Rule', undefined, row, c.after.categoryRule);
    }
    if (!c.labelOnly) applied += 1;
  });
  await sendWrites(sheets, data);
  return { ok: true, applied, skipped };
}

module.exports = {
  TAB,
  HEADERS,
  sourceForSof,
  rowsFromTab,
  sortRows,
  originalsFrom,
  listRules,
  saveRule,
  reorderRules,
  deleteRule,
  applyPlan,
  applyRules,
};
