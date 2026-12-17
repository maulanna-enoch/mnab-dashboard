const {
  getWriteSheetsClient,
  buildTransactionRow,
  dateToSerial,
  monthToSerial,
  upsertPayee,
  writeTransactionSpread,
  writeTransactionSteal,
} = require('./_lib/sheets');
const { parseSpreadWeeks } = require('./_lib/week');
const { categoryCells } = require('./_lib/categories');
const { saveSplit } = require('./_lib/split-store');
const {
  readSaveContext,
  planForAdd,
  cellRanges,
  payeeUpsert,
  payeeCoords,
  CATEGORY_COLUMN,
  CATEGORY_RULE_COLUMN,
  KIND_COLUMN,
  KIND_RULE_COLUMN,
  BILL_ID_COLUMN,
  SPREAD_WEEKS_COLUMN,
  STEAL_COLUMN,
} = require('./_lib/txn-save');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST' });
    return;
  }

  try {
    const { payee, type, sof, date, month, cleared, amount, notes, lat, lon, updatePayeeLocation, kind, kindManual, billId, category, categoryManual, spreadWeeks, split, steal } = req.body || {};

    if (!payee || !type || !sof || !date || !cleared || amount === undefined || amount === null) {
      res.status(400).json({ error: 'Missing required field: payee, type, sof, date, cleared, amount are all required' });
      return;
    }

    const parsedAmount = parseFloat(amount);
    if (Number.isNaN(parsedAmount)) {
      res.status(400).json({ error: 'amount must be a number' });
      return;
    }

    // date and month arrive as "YYYY-MM-DD" / "YYYY-MM" (month blank off cards).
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

    // Two rounds instead of 7–8 calls in a row (api/_lib/txn-save.js): the
    // append and every read the save needs go out together; then the extra
    // cells go in one batch write, with the Payees registry write beside it.
    const sheets = getWriteSheetsClient();
    const appendP = sheets.spreadsheets.values.append({
      spreadsheetId: process.env.SHEET_ID,
      range: 'transactions!A:K',
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] },
    });
    // Best-effort, like everything after the append: readers recompute Kind
    // and Category anyway, so a failed read can only lose a hand-set choice
    // or bill link, never the transaction itself.
    const ctxP = readSaveContext(sheets).catch((err) => {
      console.error('Save context read failed (non-fatal):', err);
      return null;
    });
    const [appended, saveCtx] = await Promise.all([appendP, ctxP]);

    let rowNumber = null;
    try {
      const updatedRange = (appended.data && appended.data.updates && appended.data.updates.updatedRange) || '';
      const m = updatedRange.match(/![A-Z]+(\d+)/);
      if (!m) throw new Error(`Couldn't read the new row number from "${updatedRange}"`);
      rowNumber = Number(m[1]);
    } catch (rowErr) {
      console.error('Kind/category write skipped (non-fatal):', rowErr);
    }

    // Category system C3 (decided BEFORE Kind: a spending category on an
    // Income row makes it Variable, an offset) and WS1 Kind / Kind Rule /
    // Bill ID -- see api/_lib/categories.js and kinds.js.
    let kindResult = null;
    let categoryResult = null;
    let linkResult = null;
    const cells = [];
    if (rowNumber && saveCtx) {
      const plan = planForAdd(saveCtx, row, { payee, category, categoryManual, kind, kindManual, billId });
      categoryResult = plan.categoryResult;
      kindResult = plan.kindResult;
      linkResult = plan.link || null;
      if (categoryResult) {
        const c = categoryCells(categoryResult);
        cells.push({ column: CATEGORY_COLUMN, value: c.category || '' }, { column: CATEGORY_RULE_COLUMN, value: c.rule || '' });
      }
      if (kindResult) {
        cells.push({ column: KIND_COLUMN, value: kindResult.kind }, { column: KIND_RULE_COLUMN, value: kindResult.rule });
        if (plan.link) cells.push({ column: BILL_ID_COLUMN, value: plan.link });
      }
    }

    // Spread income / spread expense (api/_lib/week.js): on an Income or
    // Expense row, only when asked. Readers use it only on plain Income and
    // on Variable Expense rows outside an envelope. Steal
    // (api/_lib/txn-steals.js): only on an Expense row.
    const spreadN = (row[1] === 'Income' || row[1] === 'Expense') ? parseSpreadWeeks(spreadWeeks) : null;
    const wantSteal = row[1] === 'Expense' && steal === true;
    if (rowNumber && saveCtx) {
      if (spreadN) cells.push({ column: SPREAD_WEEKS_COLUMN, value: spreadN });
      if (wantSteal) cells.push({ column: STEAL_COLUMN, value: true });
    }

    // Payee registry upsert (see issue #52): always ensures a `Payees` row
    // exists; (over)writes its coordinates only when the form captured a
    // position AND the location-pin toggle was left on. Best-effort.
    const coords = payeeCoords({ lat, lon, updatePayeeLocation });
    const payeeP = (saveCtx
      ? Promise.resolve(payeeUpsert(sheets, saveCtx.payees, { name: payee, ...coords }))
      : upsertPayee(sheets, { name: payee, ...coords })
    ).catch((payeeErr) => console.error('Payee registry upsert failed (non-fatal):', payeeErr));

    let cellsWritten = false;
    const cellsP = (async () => {
      if (rowNumber && !saveCtx && (spreadN || wantSteal)) {
        // The reads failed: fall back to the old one-column writers, which
        // read the header themselves.
        try {
          if (spreadN) await writeTransactionSpread(sheets, rowNumber, spreadN);
          if (wantSteal) await writeTransactionSteal(sheets, rowNumber, true);
          cellsWritten = true;
        } catch (cellErr) {
          console.error('Spread/steal write failed (non-fatal):', cellErr);
        }
        return;
      }
      if (!cells.length) return;
      try {
        const data = await cellRanges(sheets, saveCtx.headerMap, rowNumber, cells);
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: process.env.SHEET_ID,
          requestBody: { valueInputOption: 'RAW', data },
        });
        cellsWritten = true;
      } catch (cellErr) {
        console.error('Kind/category/spread/steal write failed (non-fatal):', cellErr);
      }
    })();
    await Promise.all([cellsP, payeeP]);
    if (!cellsWritten) { kindResult = null; categoryResult = null; }
    const spreadResult = cellsWritten && spreadN ? spreadN : null;
    const stealResult = cellsWritten && wantSteal;

    // Split transactions (api/_lib/splits.js): `split` = the category lines,
    // saved once the row and its Kind exist. The form checks they add up
    // first; if the server still refuses them, the row is kept unsplit and
    // splitError says why.
    let splitResult = null;
    let splitError = null;
    if (rowNumber && Array.isArray(split) && split.length) {
      try {
        splitResult = await saveSplit(sheets, { rowNumber, expect: { payee, amount: parsedAmount }, lines: split });
      } catch (splitErr) {
        splitError = splitErr.message;
        if (!splitErr.status || splitErr.status >= 500) console.error('Split save failed (non-fatal):', splitErr);
      }
    }

    res.status(200).json({
      ok: true,
      kind: kindResult && kindResult.kind,
      kindRule: kindResult && kindResult.rule,
      category: categoryResult && categoryResult.category,
      categoryGroup: categoryResult && categoryResult.group,
      categoryRule: categoryResult && categoryResult.rule,
      billId: kindResult ? linkResult : undefined,
      complete: !!(kindResult && categoryResult),
      spreadWeeks: spreadResult,
      steal: stealResult,
      rowNumber,
      split: splitResult ? splitResult.lines : null,
      splitError,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
