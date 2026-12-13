const {
  getWriteSheetsClient,
  buildTransactionRow,
  dateToSerial,
  upsertPayee,
  fetchPayeeRows,
  getHeaderMap,
  writeTransactionKind,
  fetchCategoryContext,
  writeTransactionCategory,
  writeTransactionSpread,
  writeTransactionSteal,
} = require('./_lib/sheets');
const { parseSpreadWeeks } = require('./_lib/week');
const { kindForSave, payeeKindMap, normalizeBillId } = require('./_lib/kinds');
const { categoryForSave, categoryCells } = require('./_lib/categories');
const { saveSplit } = require('./_lib/split-store');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST' });
    return;
  }

  try {
    const { payee, type, sof, date, month, cleared, amount, notes, lat, lon, updatePayeeLocation, kind, kindManual, billId, category, categoryManual, spreadWeeks, split, steal } = req.body || {};

    if (!payee || !type || !sof || !date || !month || !cleared || amount === undefined || amount === null) {
      res.status(400).json({ error: 'Missing required field: payee, type, sof, date, month, cleared, amount are all required' });
      return;
    }

    const parsedAmount = parseFloat(amount);
    if (Number.isNaN(parsedAmount)) {
      res.status(400).json({ error: 'amount must be a number' });
      return;
    }

    // date and month arrive as "YYYY-MM-DD" / "YYYY-MM" from the form.
    const dateSerial = dateToSerial(new Date(`${date}T00:00:00Z`));
    const monthSerial = dateToSerial(new Date(`${month}-01T00:00:00Z`));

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
    const appended = await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.SHEET_ID,
      range: 'transactions!A:K',
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] },
    });

    // Category system C3: Category / Category Rule -- see
    // api/_lib/categories.js. categoryManual true + category = picked in
    // the form; otherwise the rules decide (bill, payee default, bank
    // label). Decided BEFORE Kind: a spending category picked on an Income
    // row makes it Variable (an offset, api/_lib/kinds.js). Best-effort:
    // readers recompute both anyway, so a failure here can only lose a
    // hand-set choice or bill link, never the transaction itself.
    let kindResult = null;
    let categoryResult = null;
    let rowNumber = null;
    let headerMap = null;
    const link = normalizeBillId(billId);
    try {
      const updatedRange = (appended.data && appended.data.updates && appended.data.updates.updatedRange) || '';
      const m = updatedRange.match(/![A-Z]+(\d+)/);
      if (!m) throw new Error(`Couldn't read the new row number from "${updatedRange}"`);
      rowNumber = Number(m[1]);
    } catch (rowErr) {
      console.error('Kind/category write skipped (non-fatal):', rowErr);
    }

    if (rowNumber) {
      try {
        const ctx = await fetchCategoryContext(sheets);
        categoryResult = categoryForSave(
          { type: row[1], isTransfer: false, billId: link, notes: row[10], payee },
          { category, categoryManual },
          null,
          ctx,
        );
        headerMap = await getHeaderMap(sheets, process.env.SHEET_ID, 'transactions');
        await writeTransactionCategory(sheets, headerMap, rowNumber, categoryCells(categoryResult));
      } catch (catErr) {
        console.error('Category write failed (non-fatal):', catErr);
      }

      // WS1: Kind / Kind Rule and the Bill ID (Source ID).
      try {
        const payeeKinds = payeeKindMap(await fetchPayeeRows(sheets));
        kindResult = kindForSave(
          { type: row[1], isTransfer: false, billId: link, notes: row[10], payee, offset: !!(categoryResult && categoryResult.offset) },
          { kind, kindManual },
          null,
          payeeKinds,
        );
        if (!headerMap) headerMap = await getHeaderMap(sheets, process.env.SHEET_ID, 'transactions');
        await writeTransactionKind(sheets, headerMap, rowNumber, { ...kindResult, billId: link ? link : undefined });
      } catch (kindErr) {
        console.error('Kind write failed (non-fatal):', kindErr);
      }
    }

    // Spread income / spread expense (api/_lib/week.js): on an Income or
    // Expense row, only when asked. Readers use it only on plain Income and
    // on Variable Expense rows outside an envelope, and ignore it anywhere
    // else (a transfer, an offset, a Fixed bill), so it's safe even if Kind
    // changes later. Best-effort, like Kind and Category above.
    let spreadResult = null;
    if (rowNumber && (row[1] === 'Income' || row[1] === 'Expense') && parseSpreadWeeks(spreadWeeks)) {
      try {
        await writeTransactionSpread(sheets, rowNumber, spreadWeeks);
        spreadResult = parseSpreadWeeks(spreadWeeks);
      } catch (spreadErr) {
        console.error('Spread Weeks write failed (non-fatal):', spreadErr);
      }
    }

    // Steal (api/_lib/txn-steals.js): paid by the hole, not the weekly
    // budget. Only on an Expense row; readers ignore it on anything that
    // isn't Variable spending. Best-effort.
    let stealResult = false;
    if (rowNumber && row[1] === 'Expense' && steal === true) {
      try {
        await writeTransactionSteal(sheets, rowNumber, true);
        stealResult = true;
      } catch (stealErr) {
        console.error('Steal write failed (non-fatal):', stealErr);
      }
    }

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

    // Payee registry upsert (see issue #52). Always ensures a `Payees` row
    // exists for this payee; also (over)writes its coordinates, but ONLY
    // when the form actually captured a position AND the user left the
    // location-pin toggle on for this save -- `updatePayeeLocation` is that
    // toggle's state, sent explicitly by transaction-form.js rather than
    // inferred here. Best-effort: a failure here must never fail a
    // transaction save that already succeeded above.
    try {
      const numLat = Number(lat);
      const numLon = Number(lon);
      const hasCoords = updatePayeeLocation === true && Number.isFinite(numLat) && Number.isFinite(numLon);
      await upsertPayee(sheets, {
        name: payee,
        lat: hasCoords ? numLat : undefined,
        lon: hasCoords ? numLon : undefined,
      });
    } catch (payeeErr) {
      console.error('Payee registry upsert failed (non-fatal):', payeeErr);
    }

    res.status(200).json({
      ok: true,
      kind: kindResult && kindResult.kind,
      kindRule: kindResult && kindResult.rule,
      category: categoryResult && categoryResult.category,
      categoryRule: categoryResult && categoryResult.rule,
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
