const {
  getWriteSheetsClient,
  buildTransactionRow,
  dateToSerial,
  monthToSerial,
  getHeaderMap,
  columnLetter,
  getSheetGridId,
  fetchPayeeRows,
  writeTransactionKind,
  fetchTransactionRows,
  fetchAccountRows,
  ensureTransactionsColumns,
  fetchCategoryContext,
  fetchSplitRows,
  serialToDate,
} = require('./_lib/sheets');
const investments = require('./_lib/investments');
const { isSplitLegId, INBOX_ID_COLUMN } = require('./_lib/splits');
const { saveSplit, SplitError, splitOwner, legRefusal, syncLegsToParent } = require('./_lib/split-store');
const { readSaveContext, planCategoryForEdit, planKindForEdit, cellRanges, payeeUpsert, payeeCoords, SPREAD_WEEKS_COLUMN, STEAL_COLUMN } = require('./_lib/txn-save');
const { setCleared } = require('./_lib/cleared');
const { parseSpreadWeeks } = require('./_lib/week');
const { categoryForSave, planBulkCategory, CATEGORY_COLUMN, CATEGORY_RULE_COLUMN } = require('./_lib/categories');
const { kindForSave, planBulkKind, payeeKindMap, markInvestLegs, normalizeBillId, KIND_COLUMN, KIND_RULE_COLUMN, BILL_ID_COLUMN } = require('./_lib/kinds');
// Shared with the browser bulk bar so the confirm text and the server agree.
const { canMatch, pickKeeper, resultingBillId } = require('../public/shared/txn-match.js');

// Bulk "Set kind" (shared/kind-ui.js): { action: 'setKind', rowNumbers,
// kind: 'Variable' | 'Fixed' | 'auto' }. Touches only Kind / Kind Rule --
// no other cell, no Pending flip (unlike a full save, setting a Kind isn't
// reviewing the row). One read of the tab, one batch write. Income and
// Transfer rows are skipped and counted, see planBulkKind().
async function setKindBulk(body) {
  const rowNumbers = Array.isArray(body.rowNumbers) ? body.rowNumbers : [];
  if (!rowNumbers.length) {
    const err = new Error('Missing required field: rowNumbers');
    err.status = 400;
    throw err;
  }
  const sheets = getWriteSheetsClient();
  const spreadsheetId = process.env.SHEET_ID;
  const [rows, payees, headerMap, accounts] = await Promise.all([
    fetchTransactionRows(),
    fetchPayeeRows(sheets),
    getHeaderMap(sheets, spreadsheetId, 'transactions'),
    fetchAccountRows(),
  ]);
  markInvestLegs(rows, accounts);
  let plan;
  try {
    plan = planBulkKind(rows, rowNumbers, body.kind, payeeKindMap(payees));
  } catch (e) {
    e.status = 400;
    throw e;
  }
  if (plan.writes.length) {
    const map = await ensureTransactionsColumns(sheets, headerMap, [KIND_COLUMN, KIND_RULE_COLUMN]);
    const kindCol = columnLetter(map[KIND_COLUMN]);
    const ruleCol = columnLetter(map[KIND_RULE_COLUMN]);
    const data = [];
    plan.writes.forEach((w) => {
      data.push({ range: `transactions!${kindCol}${w.rowNumber}`, values: [[w.kind]] });
      data.push({ range: `transactions!${ruleCol}${w.rowNumber}`, values: [[w.rule]] });
    });
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: 'RAW', data },
    });
  }
  return {
    ok: true,
    updated: plan.writes.length,
    skipped: plan.skipped.length,
    missing: plan.missing.length,
    rows: plan.writes,
    updatedAt: new Date().toISOString(),
  };
}

// Bulk "Set category" (shared/category-ui.js): { action: 'setCategory',
// rowNumbers, category: '<name>' | 'auto' }. Touches only Category /
// Category Rule (plus Kind / Kind Rule on Income rows, whose Kind follows
// the category) -- no other cell, no Pending flip. Transfers and Expense
// rows given an Income category are skipped and counted, see
// planBulkCategory().
async function setCategoryBulk(body) {
  const rowNumbers = Array.isArray(body.rowNumbers) ? body.rowNumbers : [];
  if (!rowNumbers.length) {
    const err = new Error('Missing required field: rowNumbers');
    err.status = 400;
    throw err;
  }
  const sheets = getWriteSheetsClient();
  const spreadsheetId = process.env.SHEET_ID;
  const [rows, ctx, headerMap, splits] = await Promise.all([
    fetchTransactionRows(),
    fetchCategoryContext(sheets),
    getHeaderMap(sheets, spreadsheetId, 'transactions'),
    fetchSplitRows(sheets),
  ]);
  // Split rows keep their lines: a category for the whole row would be
  // ignored anyway (api/_lib/splits.js), so they're skipped and counted.
  const splitRows = new Set(rows
    .filter((r) => r.inboxId && splits.byId.has(String(r.inboxId).trim().toUpperCase()))
    .map((r) => r.rowNumber));
  const wanted = rowNumbers.filter((n) => !splitRows.has(Number(n)));
  const splitSkipped = rowNumbers.length - wanted.length;
  let plan;
  try {
    plan = planBulkCategory(rows, wanted, body.category, ctx);
  } catch (e) {
    e.status = 400;
    throw e;
  }
  if (plan.writes.length) {
    // Income rows' Kind follows their category (a spending one = Variable
    // offset), so their Kind cells are rewritten in the same batch.
    const incomeWrites = plan.writes.filter((w) => w.type === 'Income');
    const cols = [CATEGORY_COLUMN, CATEGORY_RULE_COLUMN].concat(incomeWrites.length ? [KIND_COLUMN, KIND_RULE_COLUMN] : []);
    const map = await ensureTransactionsColumns(sheets, headerMap, cols);
    const catCol = columnLetter(map[CATEGORY_COLUMN]);
    const ruleCol = columnLetter(map[CATEGORY_RULE_COLUMN]);
    const data = [];
    plan.writes.forEach((w) => {
      data.push({ range: `transactions!${catCol}${w.rowNumber}`, values: [[w.category]] });
      data.push({ range: `transactions!${ruleCol}${w.rowNumber}`, values: [[w.rule]] });
    });
    incomeWrites.forEach((w) => {
      const k = w.offset ? { kind: 'Variable', rule: 'offset' } : { kind: 'Income', rule: 'income' };
      data.push({ range: `transactions!${columnLetter(map[KIND_COLUMN])}${w.rowNumber}`, values: [[k.kind]] });
      data.push({ range: `transactions!${columnLetter(map[KIND_RULE_COLUMN])}${w.rowNumber}`, values: [[k.rule]] });
    });
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: 'RAW', data },
    });
  }
  return {
    ok: true,
    updated: plan.writes.length,
    skipped: plan.skipped.length + splitSkipped,
    splitSkipped,
    missing: plan.missing.length,
    rows: plan.writes,
    updatedAt: new Date().toISOString(),
  };
}

// Split transactions (api/_lib/splits.js): { action: 'split', rowNumber,
// expect: { payee, amount }, lines: [{ category, amount, spreadWeeks,
// memo }] }. lines [] stops splitting. Touches only the Splits tab (and the
// row's Inbox ID when it has none yet).
async function saveSplitAction(body) {
  try {
    return { ...(await saveSplit(getWriteSheetsClient(), body)), updatedAt: new Date().toISOString() };
  } catch (e) {
    if (!(e instanceof SplitError)) e.status = 500;
    throw e;
  }
}

// WS1: re-derives and writes Kind / Kind Rule (and Source ID, when the
// request links or unlinks a bill) for a row that was just saved. Reads the
// row's current Transfer / Kind / Source ID first, so a hand-set Kind or a
// bill link survives the many edit paths that never mention them (inline
// cell edits, swipe-to-clear, bulk actions).
// categoryResult: the category decision for the same save, if one was made
// -- its offset flag makes an Income row Variable. Without it (it failed,
// or the path never touches category) the row's category is re-derived
// here, so the stored Kind still matches what readers compute.
async function rewriteKind(sheets, spreadsheetId, headerMap, rowNumber, row, body, categoryResult) {
  const resp = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `transactions!A${rowNumber}:AZ${rowNumber}`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const current = (resp.data.values && resp.data.values[0]) || [];
  const cell = (name) => {
    const idx = headerMap[name];
    const v = idx === undefined ? '' : current[idx];
    return v === undefined || v === null ? '' : v;
  };
  const transferRaw = cell('Transfer');
  const isTransfer = transferRaw === true || transferRaw === 'TRUE' || transferRaw === 'true';
  const linkRequested = Object.prototype.hasOwnProperty.call(body, 'billId');
  const billId = linkRequested ? (normalizeBillId(body.billId) || '') : String(cell(BILL_ID_COLUMN)).trim();
  const payeeKinds = payeeKindMap(await fetchPayeeRows(sheets));
  let offset = false;
  if (row[1] === 'Income' && !isTransfer) {
    if (categoryResult) {
      offset = !!categoryResult.offset;
    } else {
      const ctx = await fetchCategoryContext(sheets);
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
    payeeKinds,
  );
  await writeTransactionKind(sheets, headerMap, rowNumber, { ...result, billId: linkRequested ? billId : undefined });
  return result;
}

const truthy = (v) => v === true || v === 'TRUE' || v === 'true';

// See the `matchRows` action below. Returns { status, body }.
async function matchRows(body) {
  const nums = Array.isArray(body.rowNumbers) ? body.rowNumbers.map((n) => parseInt(n, 10)) : [];
  if (nums.length !== 2 || nums.some((n) => !Number.isInteger(n) || n < 2)) {
    return { status: 400, body: { error: 'rowNumbers must be exactly 2 sheet row numbers.' } };
  }

  const sheets = getWriteSheetsClient();
  const spreadsheetId = process.env.SHEET_ID;
  const headerMap = await getHeaderMap(sheets, spreadsheetId, 'transactions');
  const resp = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: 'transactions!A2:AZ',
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const values = resp.data.values || [];
  const cellOf = (row, name) => {
    const idx = headerMap[name];
    const v = idx === undefined ? undefined : row[idx];
    return v === undefined || v === null ? '' : v;
  };
  const toTxn = (rowNumber) => {
    const row = values[rowNumber - 2];
    if (!row || !row[0]) return null;
    return {
      rowNumber,
      raw: row,
      payee: row[0],
      type: row[1] === 'Income' ? 'Income' : 'Expense',
      amount: parseFloat(row[6]) || 0,
      cleared: String(row[5] || '').trim(),
      notes: row[10] || '',
      pending: truthy(cellOf(row, 'Pending')),
      reconciled: truthy(cellOf(row, 'Reconciled')),
      billId: String(cellOf(row, BILL_ID_COLUMN)).trim() || null,
      paymentId: String(cellOf(row, 'Payment ID')).trim() || null,
    };
  };

  const a = toTxn(nums[0]);
  const b = toTxn(nums[1]);
  if (!a || !b) return { status: 404, body: { error: 'One of those rows no longer exists. Refresh and try again.' } };
  const check = canMatch(a, b);
  if (!check.ok) return { status: 400, body: { error: `Can't match: ${check.reason}` } };

  const { keep, drop } = pickKeeper(a, b);
  if (drop.reconciled) {
    return { status: 400, body: { error: `Can't match: "${drop.payee}" is already reconciled, so it can't be deleted. Undo that reconciliation first.` } };
  }
  if (drop.paymentId) {
    return { status: 400, body: { error: `Can't match: "${drop.payee}" is one leg of a card payment. Undo the payment first.` } };
  }
  // A split row with a transfer line: its lines and other-account leg would
  // be left behind.
  const dropId = String(cellOf(drop.raw, INBOX_ID_COLUMN)).trim().toUpperCase();
  if (dropId && ((await fetchSplitRows(sheets)).byId.get(dropId) || []).some((l) => l.transferAccount)) {
    return { status: 400, body: { error: `Can't match: "${drop.payee}" is split with a transfer. Stop splitting it first.` } };
  }
  const billId = resultingBillId(a, b);

  // 1. The surviving row: reviewed (Pending FALSE), Cleared if either was.
  const data = [];
  if (headerMap['Pending'] !== undefined) {
    data.push({ range: `transactions!${columnLetter(headerMap['Pending'])}${keep.rowNumber}`, values: [[false]] });
  }
  if (keep.cleared.toLowerCase() !== 'cleared' && drop.cleared.toLowerCase() === 'cleared') {
    data.push({ range: `transactions!F${keep.rowNumber}`, values: [['Cleared']] });
  }
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: 'RAW', data } });
  }
  // 2. Bill link + Kind: a Source ID makes the row Fixed (see kinds.js).
  const kindResult = await rewriteKind(
    sheets, spreadsheetId, headerMap, keep.rowNumber, keep.raw,
    billId ? { billId } : {},
  );

  // 3. Delete the other row last, so the writes above hit the right rows.
  const gridId = await getSheetGridId(sheets, spreadsheetId, 'transactions');
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{
        deleteDimension: {
          range: { sheetId: gridId, dimension: 'ROWS', startIndex: drop.rowNumber - 1, endIndex: drop.rowNumber },
        },
      }],
    },
  });

  return {
    status: 200,
    body: {
      ok: true,
      keptRowNumber: drop.rowNumber < keep.rowNumber ? keep.rowNumber - 1 : keep.rowNumber,
      deletedRowNumber: drop.rowNumber,
      billId: billId || null,
      kind: kindResult.kind,
      updatedAt: new Date().toISOString(),
    },
  };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST' });
    return;
  }

  try {
    const { rowNumber, payee, type, sof, date, month, cleared, amount, notes, action, lat, lon, updatePayeeLocation } = req.body || {};

    // Instant C toggle and bulk Clear / Unclear: Cleared + Pending only,
    // many rows in one write. See api/_lib/cleared.js.
    if (action === 'set-cleared') {
      try {
        const result = await setCleared({
          sheets: getWriteSheetsClient(),
          spreadsheetId: process.env.SHEET_ID,
          getHeaderMap,
          columnLetter,
        }, req.body || {});
        res.status(200).json(result);
      } catch (e) {
        if (!e.status) console.error(e);
        res.status(e.status || 500).json({ error: e.message });
      }
      return;
    }

    if (action === 'setKind') {
      try {
        res.status(200).json(await setKindBulk(req.body || {}));
      } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
      }
      return;
    }

    if (action === 'split') {
      try {
        res.status(200).json(await saveSplitAction(req.body || {}));
      } catch (e) {
        if (e.status === 500) console.error(e);
        res.status(e.status || 500).json({ error: e.message });
      }
      return;
    }

    if (action === 'setCategory') {
      try {
        res.status(200).json(await setCategoryBulk(req.body || {}));
      } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
      }
      return;
    }

    // Manual match: the user picked two rows in the bulk bar that are the
    // same real transaction (typically a bank-email import and the bill
    // row InstallmentsBills.gs auto-inserted for it). Keeps one row, moves
    // the bill link (Source ID) onto it, marks it reviewed (Pending FALSE),
    // and deletes the other -- so the Bills page sees the bill as paid.
    // Which row stays is decided by public/shared/txn-match.js, the same
    // rule the confirmation dialog used.
    if (action === 'matchRows') {
      const result = await matchRows(req.body || {});
      res.status(result.status).json(result.body);
      return;
    }

    // Lightweight "confirm pending" action (issue #49) -- flips just the
    // Pending column to FALSE for one row (the "Pending -> Uncleared" step
    // in #38's four-stage lifecycle), without the caller having to resend
    // every other field the full update below requires. Pending is a
    // self-provisioned column (see EmailImport.gs / issue #38) that may not
    // exist yet on a sheet that's never run that script -- treated as a
    // graceful no-op (still 200 OK) rather than an error, since "no Pending
    // column" already means "nothing on this sheet is pending".
    if (action === 'confirmPending') {
      if (!rowNumber) {
        res.status(400).json({ error: 'Missing required field: rowNumber' });
        return;
      }
      const sheets = getWriteSheetsClient();
      const spreadsheetId = process.env.SHEET_ID;
      const headerMap = await getHeaderMap(sheets, spreadsheetId, 'transactions');
      if (headerMap['Pending'] === undefined) {
        res.status(200).json({ ok: true, updatedAt: new Date().toISOString(), note: 'No Pending column on this sheet yet.' });
        return;
      }
      const col = columnLetter(headerMap['Pending']);
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `transactions!${col}${rowNumber}`,
        valueInputOption: 'RAW',
        requestBody: { values: [[false]] },
      });
      res.status(200).json({ ok: true, updatedAt: new Date().toISOString() });
      return;
    }

    if (!rowNumber || !payee || !type || !sof || !date || !cleared || amount === undefined || amount === null) {
      res.status(400).json({ error: 'Missing required field: rowNumber, payee, type, sof, date, cleared, amount are all required' });
      return;
    }

    const parsedAmount = parseFloat(amount);
    if (Number.isNaN(parsedAmount)) {
      res.status(400).json({ error: 'amount must be a number' });
      return;
    }

    const dateSerial = dateToSerial(new Date(`${date}T00:00:00Z`));
    const monthSerial = monthToSerial(month); // blank off cards

    const row = buildTransactionRow({
      payee,
      type: type === 'Income' ? 'Income' : 'Expense',
      sof,
      dateSerial,
      monthSerial,
      cleared,
      amount: parsedAmount,
      notes,
    });

    const sheets = getWriteSheetsClient();
    const spreadsheetId = process.env.SHEET_ID;
    const body = req.body || {};

    // One read round, then one write round (api/_lib/txn-save.js): the
    // header, this row, Categories, Payees and bills come back in one
    // batchGet; the row, Pending, Category, Kind, Spread Weeks and Steal go
    // out in one values.batchUpdate, with the Payees registry write beside
    // it. Before, this was 8–12 Sheets calls one after another.
    const saveCtx = await readSaveContext(sheets, { rowNumber });
    const { headerMap } = saveCtx;

    // The other-account leg of a split's transfer line (api/_lib/splits.js):
    // its amount, type and account come from the split.
    const before = saveCtx.current;
    const same = (a, b) => String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase();
    const beforeCell = (name) => (headerMap[name] === undefined ? '' : String(before[headerMap[name]] || '').trim());
    if (isSplitLegId(beforeCell('Payment ID'))
      && (Math.round(Number(before[6]) || 0) !== Math.round(parsedAmount) || !same(before[1], row[1]) || !same(before[2], row[2]))) {
      const owner = await splitOwner(sheets, beforeCell('Payment ID'));
      if (owner) {
        res.status(409).json({ error: legRefusal(owner) });
        return;
      }
    }

    // Issue #89: *saving* a transaction through ANY path here (full-sheet
    // edit, inline cell edit, keyboard row edit -- every one of them funnels
    // through this one endpoint) implicitly means the user has reviewed and
    // confirmed it, regardless of what Cleared ends up being saved as, so
    // Pending must never be left TRUE on a row that's just been saved.
    // Pending is a self-provisioned column (see EmailImport.gs / issue #38)
    // that may not exist on this sheet yet: nothing to clear then.
    const data = [{ range: `transactions!A${rowNumber}:K${rowNumber}`, values: [row] }];
    if (headerMap['Pending'] !== undefined) {
      data.push({ range: `transactions!${columnLetter(headerMap['Pending'])}${rowNumber}`, values: [[false]] });
    }

    // WS1 Kind and C3 Category -- planned from the row as it was (the
    // columns they read sit past K, so the A:K write doesn't change them).
    // Category first: a spending category on an Income row makes its Kind
    // Variable (an offset). Best-effort: a planning error skips that part.
    const cells = [];
    let kindResult = null;
    let categoryResult = null;
    let billIdResult; // only when the request links / unlinks a bill
    try {
      const cat = planCategoryForEdit(saveCtx, row, body);
      categoryResult = cat.result;
      if (cat.changed) {
        cells.push({ column: CATEGORY_COLUMN, value: cat.cells.category || '' }, { column: CATEGORY_RULE_COLUMN, value: cat.cells.rule || '' });
      }
    } catch (catErr) {
      console.error('Category plan failed (non-fatal):', catErr);
    }
    try {
      const k = planKindForEdit(saveCtx, row, body, categoryResult);
      kindResult = k.result;
      cells.push({ column: KIND_COLUMN, value: kindResult.kind }, { column: KIND_RULE_COLUMN, value: kindResult.rule });
      if (k.billId !== undefined) cells.push({ column: BILL_ID_COLUMN, value: k.billId || '' });
      billIdResult = k.billId;
    } catch (kindErr) {
      console.error('Kind plan failed (non-fatal):', kindErr);
    }

    // Spread income / spread expense (api/_lib/week.js) and Steal
    // (api/_lib/txn-steals.js): only touched when the request says so --
    // inline cell edits, swipe-to-clear and bulk actions never send them.
    // Clearing a column the sheet doesn't have yet is a no-op.
    let spreadResult;
    if (Object.prototype.hasOwnProperty.call(body, 'spreadWeeks')) {
      const n = row[1] === 'Income' || row[1] === 'Expense' ? parseSpreadWeeks(body.spreadWeeks) : null;
      if (n || headerMap[SPREAD_WEEKS_COLUMN] !== undefined) cells.push({ column: SPREAD_WEEKS_COLUMN, value: n || '' });
      spreadResult = n;
    }
    let stealResult;
    if (Object.prototype.hasOwnProperty.call(body, 'steal')) {
      const on = body.steal === true && row[1] === 'Expense';
      if (on || headerMap[STEAL_COLUMN] !== undefined) cells.push({ column: STEAL_COLUMN, value: on ? true : '' });
      stealResult = on;
    }

    // Any column this sheet doesn't have yet is added first (rare). If that
    // fails, the row itself still saves, without the extra cells.
    try {
      data.push(...await cellRanges(sheets, headerMap, rowNumber, cells));
    } catch (colErr) {
      console.error('Column provisioning failed (non-fatal):', colErr);
      kindResult = null; categoryResult = null; billIdResult = undefined; spreadResult = undefined; stealResult = undefined;
    }

    // Payee registry upsert (see issue #52): only overwrites the payee's
    // stored Lat/Lon when the form captured a position AND the toggle was
    // left on; adds the payee if it's new. Best-effort.
    const payeeP = Promise.resolve()
      .then(() => payeeUpsert(sheets, saveCtx.payees, { name: payee, ...payeeCoords({ lat, lon, updatePayeeLocation }) }))
      .catch((payeeErr) => console.error('Payee registry upsert failed (non-fatal):', payeeErr));
    const rowP = sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: { valueInputOption: 'RAW', data },
    });
    await Promise.all([rowP, payeeP]);

    // One leg of a Transfer linked to an investment Buy / Sell
    // (api/_lib/invest-links.js): a new amount or date moves the other leg
    // and the activity too. Only rows with a Payment ID pay for the extra
    // reads; a failure is reported, the row itself is already saved.
    let investmentSync;
    const pidIdx = headerMap['Payment ID'];
    const oldPid = pidIdx === undefined ? '' : String(saveCtx.current[pidIdx] || '').trim();
    if (oldPid) {
      const oldSerial = saveCtx.current[3];
      try {
        investmentSync = await investments.syncFromLeg(sheets, {
          paymentId: oldPid,
          rowNumber: Number(rowNumber),
          oldAmount: parseFloat(saveCtx.current[6]) || 0,
          amount: parsedAmount,
          oldDate: typeof oldSerial === 'number' ? serialToDate(oldSerial).toISOString().slice(0, 10) : '',
          date,
        }) || undefined;
      } catch (syncErr) {
        console.error('Investment sync after a leg edit failed:', syncErr);
        investmentSync = { error: syncErr.message };
      }
    }

    // A split parent moved to another date, account or type: the legs of its
    // transfer lines follow. Only such edits pay for the reads.
    let splitSyncError;
    const splitId = beforeCell(INBOX_ID_COLUMN);
    if (splitId && (before[3] !== dateSerial || !same(before[1], row[1]) || !same(before[2], row[2]))) {
      try {
        await syncLegsToParent(
          sheets,
          splitId,
          { sof, type: row[1], date: new Date(`${date}T00:00:00Z`) },
          typeof before[3] === 'number' ? serialToDate(before[3]).toISOString().slice(0, 10) : '',
        );
      } catch (syncErr) {
        console.error('Split legs not updated after an edit:', syncErr);
        splitSyncError = syncErr.message;
      }
    }

    res.status(200).json({
      ok: true,
      splitSyncError,
      kind: kindResult && kindResult.kind,
      kindRule: kindResult && kindResult.rule,
      category: categoryResult && categoryResult.category,
      categoryGroup: categoryResult && categoryResult.group,
      categoryRule: categoryResult && categoryResult.rule,
      billId: billIdResult === undefined ? undefined : (billIdResult || null),
      spreadWeeks: spreadResult,
      steal: stealResult,
      investment: investmentSync,
      // True when Kind and Category were both decided and written, so a
      // page can patch its copy of the row from this response instead of
      // refetching the list.
      complete: !!(kindResult && categoryResult),
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
