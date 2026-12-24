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
//   Transfer lines (Transfer Account set): each has a leg row on the other
//   account, tied by the line's 'spl_' Payment ID. saveSplit() writes, updates
//   and deletes legs with the lines; the Splits tab is written first, so a
//   failure in between leaves a line whose leg is missing (saving the split
//   again adds it) and never a second leg.
//   splitLegRows(id)       a split's legs, for deleting them with the parent
//   splitOwner(paymentId)  the split a leg belongs to, or null
//   syncLegsToParent()     after a parent's own date, account or type changed
//
// `sheets` is a write-capable client (getWriteSheetsClient()); everything
// it needs is read through it, fresh, so tests can run it on a mock.

const {
  SPLITS_TAB,
  SPLIT_HEADERS,
  INBOX_ID_COLUMN,
  SPLIT_LEG_PREFIX,
  TRANSFER_LABEL,
  INVEST_LABEL,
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

const reconcileLib = () => require('./reconcile'); // lazily, same reason
const isCardAccount = (a) => /credit/i.test(String((a && a.type) || ''));

// What a transfer line's leg should say, given its parent row.
// A leg on a card paid from a bank account reads as a payment, like
// Convert to card payment's.
function legFor(parent, line, accounts) {
  const other = accounts.find((a) => key(a.name) === key(line.transferAccount));
  const mine = accounts.find((a) => key(a.name) === key(parent.sof));
  const type = line.direction === 'out' ? 'Income' : 'Expense';
  const word = type === 'Income' && isCardAccount(other) && !isCardAccount(mine) ? 'Payment' : 'Transfer';
  return {
    account: other,
    sof: other ? other.name : line.transferAccount,
    type,
    amount: Math.abs(line.amount),
    payee: `${word} ${type === 'Income' ? 'from' : 'to'} ${parent.sof}`,
  };
}

const legLocked = (leg) => new SplitError(`The ${leg.sof} entry for this split is reconciled, so it can't change. Undo that reconciliation first.`, 409);

// Cell writes that turn `leg` (a fetchTransactionRows() row) into `want`.
function legWrites(S, map, leg, want) {
  const data = [];
  const set = (header, value) => {
    if (map[header] === undefined) return;
    data.push({ range: `transactions!${S.columnLetter(map[header])}${leg.rowNumber}`, values: [[value]] });
  };
  // A payee renamed by hand stays.
  if (want.payee !== undefined && want.payee !== leg.payee && /^(transfer|payment) (to|from) /i.test(String(leg.payee || ''))) set('Payee', want.payee);
  if (want.sof !== undefined && key(want.sof) !== key(leg.sof)) set('SOF', want.sof);
  if (want.dateSerial !== undefined) set('Date', want.dateSerial);
  if (want.monthSerial !== undefined) set('Month', want.monthSerial);
  if (want.cleared !== undefined) set('Cleared', want.cleared);
  const moneyChanged = Math.round(want.amount) !== Math.round(leg.amount) || want.type !== leg.type;
  if (moneyChanged) {
    const expense = want.type === 'Expense' ? want.amount : 0;
    const income = want.type === 'Income' ? want.amount : 0;
    set('Income/Expense', want.type);
    set('Amount', want.amount);
    set('Expense', expense);
    set('Income', income);
    set('Total', expense - income);
  }
  return data;
}

// Works out what each transfer line needs, before anything is written.
// Puts a Payment ID on every line. A line keeps its leg by Payment ID, else
// (a caller that didn't send one) by account. Returns { patch: [{ leg, want }],
// add: [{ line, want }], drop: [leg] }.
function planLegs(parent, resolved, rows, accounts) {
  const R = reconcileLib();
  const free = new Map(); // Payment ID -> old line
  ((parent.split && parent.split.raw) || []).forEach((l) => { if (l.transferAccount && l.paymentId) free.set(l.paymentId, l); });
  const wanted = resolved.filter((l) => l.role === 'transfer');
  wanted.forEach((l) => {
    if (l.paymentId && free.has(l.paymentId)) free.delete(l.paymentId);
    else l.paymentId = '';
  });
  wanted.filter((l) => !l.paymentId).forEach((l) => {
    const same = [...free.values()].find((o) => key(o.transferAccount) === key(l.transferAccount));
    if (same) { l.paymentId = same.paymentId; free.delete(same.paymentId); }
  });
  const legOf = (pid) => rows.find((r) => r.paymentId === pid);
  const out = { patch: [], add: [], drop: [] };
  wanted.forEach((l) => {
    const want = legFor(parent, l, accounts);
    if (!want.account) throw new SplitError(`There's no account called "${l.transferAccount}".`);
    if (key(want.sof) === key(parent.sof)) throw new SplitError(`Pick a different account: this transaction is already on ${parent.sof}.`);
    l.transferAccount = want.sof;
    const date = parent.date || new Date(`${jakartaIso()}T00:00:00Z`);
    const month = R.legMonth(want.account, date, l.wantMonth);
    if (month === undefined) throw new SplitError(`Pick a statement month for ${want.sof}.`);
    want.month = month;
    const leg = l.paymentId ? legOf(l.paymentId) : null;
    if (!leg) {
      if (!l.paymentId) l.paymentId = R.generatePaymentId(SPLIT_LEG_PREFIX);
      out.add.push({ line: l, want });
      return;
    }
    const moved = key(want.sof) !== key(leg.sof);
    if (leg.isReconciled && (moved || want.type !== leg.type || Math.round(want.amount) !== Math.round(leg.amount))) throw legLocked(leg);
    out.patch.push({
      leg,
      want: {
        sof: want.sof,
        payee: want.payee,
        type: want.type,
        amount: want.amount,
        // The leg keeps its own month unless one was picked or it moved.
        monthSerial: moved || l.wantMonth ? R.monthCell(month) : undefined,
        cleared: moved ? (parent.isCleared ? 'Cleared' : 'Uncleared') : undefined,
      },
    });
  });
  [...free.keys()].forEach((pid) => {
    const leg = legOf(pid);
    if (!leg) return;
    if (leg.isReconciled) throw legLocked(leg);
    out.drop.push(leg);
  });
  return out;
}

async function writeLegs(sheets, parent, plan) {
  if (!plan.patch.length && !plan.add.length && !plan.drop.length) return;
  const S = sheetsLib();
  const R = reconcileLib();
  const spreadsheetId = process.env.SHEET_ID;
  let map = await S.getHeaderMap(sheets, spreadsheetId, 'transactions');
  const data = plan.patch.flatMap(({ leg, want }) => legWrites(S, map, leg, want));
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: 'RAW', data } });
  }
  if (plan.add.length) {
    map = await S.ensureTransactionsColumns(sheets, map, ['Transfer', 'Payment ID']);
    const width = Math.max(...Object.values(map)) + 1;
    const dateSerial = S.dateToSerial(parent.date || new Date(`${jakartaIso()}T00:00:00Z`));
    const values = plan.add.map(({ line, want }) => {
      const row = S.buildTransactionRow({
        payee: want.payee,
        type: want.type,
        sof: want.sof,
        dateSerial,
        monthSerial: R.monthCell(want.month),
        cleared: parent.isCleared ? 'Cleared' : 'Uncleared',
        amount: want.amount,
        notes: line.memo || `Split of ${parent.payee}`,
      });
      while (row.length < width) row.push('');
      row[map.Transfer] = true;
      row[map['Payment ID']] = line.paymentId;
      return row;
    });
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `transactions!A:${S.columnLetter(width - 1)}`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values },
    });
  }
  // Last: deleting moves the rows below up.
  if (plan.drop.length) {
    const sheetId = await S.getSheetGridId(sheets, spreadsheetId, 'transactions');
    const requests = plan.drop.map((l) => l.rowNumber).sort((a, b) => b - a).map((n) => ({
      deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: n - 1, endIndex: n } },
    }));
    await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
  }
}

// The leg rows of split `id`: fetchTransactionRows() rows. Reads transactions
// only when the split has a transfer line.
async function splitLegRows(sheets, id) {
  const S = sheetsLib();
  const { byId } = await S.fetchSplitRows(sheets);
  const pids = new Set((byId.get(idKey(id)) || []).filter((l) => l.transferAccount && l.paymentId).map((l) => l.paymentId));
  if (!pids.size) return [];
  return (await S.fetchTransactionRows()).filter((r) => pids.has(r.paymentId));
}

// The split a leg belongs to ({ id, payee }), or null (its line is gone).
async function splitOwner(sheets, paymentId) {
  const { byId } = await sheetsLib().fetchSplitRows(sheets);
  for (const [id, lines] of byId) {
    if (lines.some((l) => l.transferAccount && l.paymentId === paymentId)) return { id, payee: lines[0].payee };
  }
  return null;
}

const legRefusal = (owner) => `This is part of the split on "${owner.payee || owner.id}". Change it there.`;

// A split parent's own date, account or type changed: its legs follow. A leg
// whose date was changed by hand (it no longer matches the parent's old
// date) keeps it. `parent`: { sof, type, date (Date) } as saved, `oldDate`
// 'YYYY-MM-DD'.
async function syncLegsToParent(sheets, id, parent, oldDate) {
  const S = sheetsLib();
  const [{ byId }, rows, accounts] = await Promise.all([S.fetchSplitRows(sheets), S.fetchTransactionRows(), S.fetchAccountRows()]);
  const data = [];
  let locked = null;
  const map = await S.getHeaderMap(sheets, process.env.SHEET_ID, 'transactions');
  (byId.get(idKey(id)) || []).forEach((l) => {
    const leg = l.transferAccount && l.paymentId ? rows.find((r) => r.paymentId === l.paymentId) : null;
    if (!leg || !l.amount) return;
    const out = (parent.type !== 'Income') === (l.amount > 0);
    const want = legFor(parent, { ...l, direction: out ? 'out' : 'in' }, accounts);
    const dateMoves = isoOf(leg.date) === oldDate && isoOf(parent.date) !== oldDate;
    if (leg.isReconciled && (want.type !== leg.type || dateMoves)) { locked = leg; return; }
    data.push(...legWrites(S, map, leg, {
      payee: want.payee,
      type: want.type,
      amount: want.amount,
      dateSerial: dateMoves ? S.dateToSerial(parent.date) : undefined,
    }));
  });
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: process.env.SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  }
  if (locked) throw legLocked(locked);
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
    resolved.forEach((l, i) => { if (l.role === 'transfer') l.wantMonth = String(lines[i].month || '').trim(); });
  }
  const legPlan = planLegs(parent, resolved, rows, ctx.accounts || []);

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
    // Tabs made before the Steal / transfer columns: add the ones this
    // split needs after the last header (Steals Tx's formulas name columns by
    // letter, so nothing may move).
    const needs = [
      ...(resolved.some((l) => l.steal) ? ['Steal'] : []),
      ...(resolved.some((l) => l.role === 'transfer') ? ['Transfer Account', 'Payment ID'] : []),
    ].filter((h) => header.indexOf(key(h)) < 0);
    if (needs.length) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: process.env.SHEET_ID,
        range: `${SPLITS_TAB}!${columnLetterOf(header.length)}1`,
        valueInputOption: 'RAW',
        requestBody: { values: [needs] },
      });
      needs.forEach((h) => header.push(key(h)));
    }
    const width = Math.max(header.length, 1);
    const at = (name) => header.indexOf(key(name));
    const date = isoOf(parent.date);
    const values = resolved.map((l) => {
      const row = new Array(width).fill('');
      const put = (name, v) => { const i = at(name); if (i >= 0) row[i] = v; };
      put('Inbox ID', id);
      put('Category', l.role === 'transfer' ? (l.inBudget ? INVEST_LABEL : TRANSFER_LABEL) : l.category);
      put('Amount', l.amount);
      put('Spread Weeks', l.spreadWeeks || '');
      put('Memo', l.memo || '');
      put('Payee', parent.payee || '');
      put('Date', date);
      put('Steal', l.steal ? true : '');
      put('Transfer Account', l.transferAccount || '');
      put('Payment ID', l.paymentId || '');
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
  await writeLegs(sheets, parent, legPlan);
  return { ok: true, id, lines: resolved, removed };
}

module.exports = { SplitError, saveSplit, deleteSplitLines, ensureSplitsTab, splitLegRows, splitOwner, legRefusal, syncLegsToParent };
