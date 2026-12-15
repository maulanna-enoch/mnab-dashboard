// Fast path for the Add / Edit form's saves (transactions-add.js and the
// full-row save in transactions-update.js).
//
// Why: each save used to make 7–8 Sheets calls one after another (write the
// row, read the header, write Category, read Payees, write Kind, read Payees
// again…), and every call to Google takes 0.3–1s, so a save took several
// seconds. Now a save is one read round and one write round:
//
//   1. readSaveContext(): the transactions header, the row being edited,
//      Categories, Payees and installmentsbills, all fired together so the
//      read batcher (./read-batcher.js) sends them as one batchGet.
//   2. planCategory() / planKind(): the same categoryForSave() /
//      kindForSave() decisions as before, worked out in memory.
//   3. cellWrites(): every extra cell (Category, Kind, Source ID, Spread
//      Weeks, Steal) as ranges for ONE values.batchUpdate, after
//      ensureTransactionsColumns() for any column the sheet doesn't have yet
//      (rare: one-time provisioning).
//   4. payeeUpsert(): the Payees registry write, decided from the Payees rows
//      already read, sent alongside the main write (different tab).

const {
  fetchCategoryRows,
  fetchPayeeRows,
  fetchInstallmentRows,
  billCategoryMap,
  findPayeeRow,
  upsertPayee,
  ensureTransactionsColumns,
  columnLetter,
  SPREAD_WEEKS_COLUMN,
  STEAL_COLUMN,
} = require('./sheets');
const { buildCategoryContext, categoryForSave, categoryCells, CATEGORY_COLUMN, CATEGORY_RULE_COLUMN } = require('./categories');
const { kindForSave, payeeKindMap, normalizeBillId, KIND_COLUMN, KIND_RULE_COLUMN, BILL_ID_COLUMN } = require('./kinds');

function headerMapFromRow(headers) {
  const map = {};
  (headers || []).forEach((h, i) => {
    if (h !== undefined && h !== null && h !== '') map[String(h).trim()] = i;
  });
  return map;
}

const FAILED = Symbol('readFailed');
function soft(p) {
  return p.catch((err) => {
    console.error('Save context read failed (non-fatal):', err);
    return FAILED;
  });
}

// One read round. rowNumber (edit) also reads that row's A:AZ.
async function readSaveContext(sheets, { rowNumber } = {}) {
  const spreadsheetId = process.env.SHEET_ID;
  const [headerResp, rowResp, cats, payees, bills] = await Promise.all([
    sheets.spreadsheets.values.get({ spreadsheetId, range: 'transactions!1:1', valueRenderOption: 'UNFORMATTED_VALUE' }),
    rowNumber
      ? sheets.spreadsheets.values.get({ spreadsheetId, range: `transactions!A${rowNumber}:AZ${rowNumber}`, valueRenderOption: 'UNFORMATTED_VALUE' })
      : Promise.resolve(null),
    soft(fetchCategoryRows(sheets)),
    soft(fetchPayeeRows(sheets)),
    soft(fetchInstallmentRows()),
  ]);
  const headerMap = headerMapFromRow(headerResp.data.values && headerResp.data.values[0]);
  const current = rowResp ? ((rowResp.data.values && rowResp.data.values[0]) || []) : [];
  // Category / Kind are best-effort (readers recompute both), so a failed
  // Categories / Payees / bills read only skips them: ctx and payees null.
  const ok = cats !== FAILED && payees !== FAILED && bills !== FAILED;
  const ctx = ok ? buildCategoryContext(cats.categories, payees, billCategoryMap(bills)) : null;
  return { headerMap, current, payees: payees === FAILED ? null : payees, ctx };
}

function cellReader(headerMap, current) {
  return (name) => {
    const idx = headerMap[name];
    const v = idx === undefined ? '' : current[idx];
    return v === undefined || v === null ? '' : v;
  };
}

const truthy = (v) => v === true || v === 'TRUE' || v === 'true';

// Edit: same decision as transactions-update.js's rewriteCategory(). Returns
// { result, cells, changed }. `changed` false = the stored cells already say
// this, so nothing is written (as before).
function planCategoryForEdit({ headerMap, current, ctx }, row, body) {
  if (!ctx) throw new Error('Categories / Payees / bills could not be read');
  const cell = cellReader(headerMap, current);
  const isTransfer = truthy(cell('Transfer'));
  const billId = Object.prototype.hasOwnProperty.call(body, 'billId')
    ? (normalizeBillId(body.billId) || '')
    : String(cell(BILL_ID_COLUMN)).trim();
  const stored = { storedCategory: String(cell(CATEGORY_COLUMN)).trim(), storedCategoryRule: String(cell(CATEGORY_RULE_COLUMN)).trim() };
  const result = categoryForSave(
    { type: row[1], isTransfer, billId, notes: row[10], payee: row[0] },
    { category: body.category, categoryManual: body.categoryManual },
    stored,
    ctx,
  );
  const cells = categoryCells(result);
  const unchanged = headerMap[CATEGORY_COLUMN] !== undefined && headerMap[CATEGORY_RULE_COLUMN] !== undefined &&
    stored.storedCategory === cells.category && stored.storedCategoryRule === cells.rule;
  return { result, cells, changed: !unchanged };
}

// Edit: same decision as rewriteKind(). categoryResult may be null (its
// planning threw): the offset is then re-derived from the stored category.
function planKindForEdit({ headerMap, current, payees, ctx }, row, body, categoryResult) {
  if (!payees) throw new Error('Payees could not be read');
  const cell = cellReader(headerMap, current);
  const isTransfer = truthy(cell('Transfer'));
  const linkRequested = Object.prototype.hasOwnProperty.call(body, 'billId');
  const billId = linkRequested ? (normalizeBillId(body.billId) || '') : String(cell(BILL_ID_COLUMN)).trim();
  let offset = false;
  if (row[1] === 'Income' && !isTransfer) {
    if (!categoryResult && !ctx) throw new Error('Categories could not be read');
    if (categoryResult) {
      offset = !!categoryResult.offset;
    } else {
      offset = !!categoryForSave(
        { type: row[1], isTransfer, billId, notes: row[10], payee: row[0] },
        {},
        { storedCategory: String(cell(CATEGORY_COLUMN)).trim(), storedCategoryRule: String(cell(CATEGORY_RULE_COLUMN)).trim() },
        ctx,
      ).offset;
    }
  }
  const result = kindForSave(
    { type: row[1], isTransfer, billId, notes: row[10], payee: row[0], offset },
    { kind: body.kind, kindManual: body.kindManual },
    { storedKind: String(cell(KIND_COLUMN)).trim(), storedRule: String(cell(KIND_RULE_COLUMN)).trim() },
    payeeKindMap(payees),
  );
  return { result, billId: linkRequested ? billId : undefined };
}

// Add: same decisions transactions-add.js made after its append.
function planForAdd({ payees, ctx }, row, { payee, category, categoryManual, kind, kindManual, billId }) {
  const link = normalizeBillId(billId);
  let categoryResult = null;
  if (!payees) return { categoryResult: null, kindResult: null, link };
  // No ctx (Categories / bills read failed): Kind is still decided, without
  // the category's offset -- as before, when the category step failed.
  if (ctx) {
    try {
      categoryResult = categoryForSave(
        { type: row[1], isTransfer: false, billId: link, notes: row[10], payee },
        { category, categoryManual },
        null,
        ctx,
      );
    } catch (err) {
      console.error('Category plan failed (non-fatal):', err);
    }
  }
  let kindResult = null;
  try {
    kindResult = kindForSave(
      { type: row[1], isTransfer: false, billId: link, notes: row[10], payee, offset: !!(categoryResult && categoryResult.offset) },
      { kind, kindManual },
      null,
      payeeKindMap(payees),
    );
  } catch (err) {
    console.error('Kind plan failed (non-fatal):', err);
  }
  return { categoryResult, kindResult, link };
}

// cells: [{ column: header name, value }]. Provisions any missing column (one
// spreadsheets.get, only when one is missing) and returns the ranges for a
// values.batchUpdate.
async function cellRanges(sheets, headerMap, rowNumber, cells) {
  if (!cells.length) return [];
  const names = [...new Set(cells.map((c) => c.column))];
  const map = await ensureTransactionsColumns(sheets, headerMap, names);
  return cells.map((c) => ({ range: `transactions!${columnLetter(map[c.column])}${rowNumber}`, values: [[c.value]] }));
}

// The Payees registry write upsertPayee() would make, decided from rows
// already read (payees null = that read failed: upsertPayee() reads itself).
// Returns a promise (or null when nothing needs writing).
function payeeUpsert(sheets, payees, { name, lat, lon }) {
  const trimmedName = String(name || '').trim();
  if (!trimmedName) return null;
  if (!payees) return upsertPayee(sheets, { name: trimmedName, lat, lon });
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);
  const existing = findPayeeRow(payees, trimmedName);
  const spreadsheetId = process.env.SHEET_ID;
  if (existing) {
    if (!hasCoords) return null;
    return sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Payees!B${existing.rowNumber}:D${existing.rowNumber}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[lat, lon, new Date().toISOString()]] },
    });
  }
  const row = hasCoords ? [trimmedName, lat, lon, new Date().toISOString()] : [trimmedName, '', '', ''];
  return sheets.spreadsheets.values.append({
    spreadsheetId,
    range: 'Payees!A:D',
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
}

function payeeCoords({ lat, lon, updatePayeeLocation }) {
  const numLat = Number(lat);
  const numLon = Number(lon);
  const hasCoords = updatePayeeLocation === true && Number.isFinite(numLat) && Number.isFinite(numLon);
  return { lat: hasCoords ? numLat : undefined, lon: hasCoords ? numLon : undefined };
}

module.exports = {
  readSaveContext,
  planCategoryForEdit,
  planKindForEdit,
  planForAdd,
  cellRanges,
  payeeUpsert,
  payeeCoords,
  headerMapFromRow,
  CATEGORY_COLUMN,
  CATEGORY_RULE_COLUMN,
  KIND_COLUMN,
  KIND_RULE_COLUMN,
  BILL_ID_COLUMN,
  SPREAD_WEEKS_COLUMN,
  STEAL_COLUMN,
};
