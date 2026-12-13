// Writes for split transactions (api/_lib/splits.js has the rules).
//
//   saveSplit(sheets, { rowNumber, expect, lines })
//     Replaces a transactions row's split lines. lines [] removes them (the
//     row counts whole again). The row is identified by rowNumber and
//     checked against `expect` ({ payee, amount }) so a row that moved
//     since the page loaded is refused (409) instead of splitting the
//     wrong one. A row with no Inbox ID gets an SPL- ID first.
//   deleteSplitLines(sheets, id)
//     Removes every line for one ID (used when its transaction is
//     deleted).
//   ensureSplitsTab(sheets)
//     Adds the Splits tab with its header row if it isn't there. Called on
//     the first save; there is no separate setup step.
//
// `sheets` is a write-capable client (getWriteSheetsClient()); everything
// it needs is read through it, fresh, so tests can run it on a mock.

const {
  SPLITS_TAB,
  SPLIT_HEADERS,
  INBOX_ID_COLUMN,
  resolveSplit,
  newSplitId,
} = require('./splits');

class SplitError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 400;
  }
}

const key = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const idKey = (s) => String(s == null ? '' : s).trim().toUpperCase();

function sheetsLib() {
  // Required lazily: sheets.js requires splits.js, and this file is
  // required by endpoints that also load sheets.js.
  return require('./sheets');
}

async function tabProps(sheets, title) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: process.env.SHEET_ID, fields: 'sheets.properties' });
  const t = (meta.data.sheets || []).find((s) => s.properties.title === title);
  return t ? t.properties : null;
}

// The Splits tab's properties, creating it (frozen, bold header row) when
// missing. Two first saves at once: the second addSheet fails with "already
// exists", and the tab the first one made is used.
async function ensureSplitsTab(sheets) {
  const spreadsheetId = process.env.SHEET_ID;
  let props = await tabProps(sheets, SPLITS_TAB);
  if (props) return props;
  try {
    const res = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: SPLITS_TAB, gridProperties: { frozenRowCount: 1 } } } }] },
    });
    props = res.data.replies[0].addSheet.properties;
  } catch (err) {
    if (!/already exists/i.test(String(err && err.message))) throw err;
    return tabProps(sheets, SPLITS_TAB);
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${SPLITS_TAB}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [SPLIT_HEADERS] },
  });
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: { requests: [{ repeatCell: { range: { sheetId: props.sheetId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true } } }, fields: 'userEnteredFormat.textFormat.bold' } }] },
  }).catch(() => {}); // cosmetic
  return props;
}

async function readSplitsTab(sheets) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEET_ID,
    range: `${SPLITS_TAB}!A1:Z`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  return res.data.values || [];
}

// Deletes the sheet rows of every line for `id` (bottom-up, one request).
// Returns how many went. No tab -> 0.
async function deleteSplitLines(sheets, id, props) {
  const want = idKey(id);
  if (!want) return 0;
  const tab = props || await tabProps(sheets, SPLITS_TAB);
  if (!tab) return 0;
  const values = await readSplitsTab(sheets);
  const header = (values[0] || []).map(key);
  const c = header.indexOf(key(INBOX_ID_COLUMN));
  if (c < 0) return 0;
  const rows = [];
  for (let i = 1; i < values.length; i += 1) {
    if (idKey((values[i] || [])[c]) === want) rows.push(i); // 0-based sheet row index
  }
  if (!rows.length) return 0;
  const requests = rows.sort((a, b) => b - a).map((i) => ({
    deleteDimension: { range: { sheetId: tab.sheetId, dimension: 'ROWS', startIndex: i, endIndex: i + 1 } },
  }));
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: process.env.SHEET_ID, requestBody: { requests } });
  return rows.length;
}

// 0-based column index -> letter(s).
function columnLetterOf(i) {
  let n = i + 1;
  let out = '';
  while (n > 0) { const m = (n - 1) % 26; out = String.fromCharCode(65 + m) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

function isoOf(date) {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function jakartaIso() {
  return isoOf(new Date(Date.now() + 7 * 3600 * 1000));
}

async function saveSplit(sheets, input) {
  const { rowNumber, expect } = input || {};
  const lines = Array.isArray(input && input.lines) ? input.lines : null;
  const n = Number(rowNumber);
  if (!Number.isInteger(n) || n < 2) throw new SplitError('Missing or bad rowNumber.');
  if (!lines) throw new SplitError('Missing lines (send [] to stop splitting).');

  const S = sheetsLib();
  const { rows, ctx } = await S.fetchClassifiedTransactionRowsWithSplits();
  const parent = rows.find((r) => r.rowNumber === n);
  if (!parent) throw new SplitError(`There's no transaction on row ${n}.`, 404);
  if (expect) {
    const samePayee = expect.payee === undefined || key(expect.payee) === key(parent.payee);
    const sameAmount = expect.amount === undefined || Math.round(Number(expect.amount)) === Math.round(Number(parent.amount) || 0);
    if (!samePayee || !sameAmount) {
      throw new SplitError('This transaction changed since the page loaded. Refresh and try again.', 409);
    }
  }

  let resolved = [];
  if (lines.length) {
    const res = resolveSplit(parent, lines, ctx);
    if (res.error) throw new SplitError(res.error);
    resolved = res.lines;
  }

  let id = parent.inboxId ? idKey(parent.inboxId) : '';
  let newId = false;
  if (!id) {
    if (!resolved.length) return { ok: true, id: null, lines: [], removed: 0 };
    const taken = new Set(rows.map((r) => idKey(r.inboxId)).filter(Boolean));
    id = newSplitId(isoOf(parent.date) || jakartaIso(), taken);
    const spreadsheetId = process.env.SHEET_ID;
    const headerMap = await S.getHeaderMap(sheets, spreadsheetId, 'transactions');
    const map = await S.ensureTransactionsColumns(sheets, headerMap, [INBOX_ID_COLUMN]);
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `transactions!${S.columnLetter(map[INBOX_ID_COLUMN])}${n}`,
      valueInputOption: 'RAW',
      requestBody: { values: [[id]] },
    });
    newId = true;
  }

  const props = resolved.length ? await ensureSplitsTab(sheets) : await tabProps(sheets, SPLITS_TAB);
  const removed = newId ? 0 : await deleteSplitLines(sheets, id, props);
  if (resolved.length) {
    // Write by the tab's own header order (someone may have moved columns).
    const header = ((await readSplitsTab(sheets))[0] || SPLIT_HEADERS).map(key);
    // Tabs made before the Steal column: add it after the last header the
    // first time a line is flagged.
    if (header.indexOf(key('Steal')) < 0 && resolved.some((l) => l.steal)) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: process.env.SHEET_ID,
        range: `${SPLITS_TAB}!${columnLetterOf(header.length)}1`,
        valueInputOption: 'RAW',
        requestBody: { values: [['Steal']] },
      });
      header.push(key('Steal'));
    }
    const width = Math.max(header.length, 1);
    const at = (name) => header.indexOf(key(name));
    const date = isoOf(parent.date);
    const values = resolved.map((l) => {
      const row = new Array(width).fill('');
      const put = (name, v) => { const i = at(name); if (i >= 0) row[i] = v; };
      put('Inbox ID', id);
      put('Category', l.category);
      put('Amount', l.amount);
      put('Spread Weeks', l.spreadWeeks || '');
      put('Memo', l.memo || '');
      put('Payee', parent.payee || '');
      put('Date', date);
      put('Steal', l.steal ? true : '');
      return row;
    });
    await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.SHEET_ID,
      range: `${SPLITS_TAB}!A1`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values },
    });
  }
  return { ok: true, id, lines: resolved, removed };
}

module.exports = { SplitError, saveSplit, deleteSplitLines, ensureSplitsTab };
