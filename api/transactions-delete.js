const { getWriteSheetsClient, getSheetGridId, getHeaderMap } = require('./_lib/sheets');
const { deleteSplitLines, splitLegRows, splitOwner, legRefusal } = require('./_lib/split-store');
const { INBOX_ID_COLUMN, isSplitLegId } = require('./_lib/splits');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST' });
    return;
  }

  try {
    const { rowNumber, expect } = req.body || {};
    if (!rowNumber) {
      res.status(400).json({ error: 'Missing required field: rowNumber' });
      return;
    }

    const sheets = getWriteSheetsClient();

    // expect { payee, amount } (optional): refuse with 409 unless the row
    // still holds that transaction. Home's quick-add Undo sends it, so a row
    // that moved since the add (another row deleted above it) is never the
    // one deleted.
    if (expect) {
      const r = await sheets.spreadsheets.values.get({ spreadsheetId: process.env.SHEET_ID, range: `transactions!A${rowNumber}:G${rowNumber}`, valueRenderOption: 'UNFORMATTED_VALUE' });
      const row = (r.data.values || [])[0] || [];
      const norm = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toLowerCase();
      if (norm(row[0]) !== norm(expect.payee) || Math.round(Number(row[6])) !== Math.round(Number(expect.amount))) {
        res.status(409).json({ error: 'That transaction has moved in the sheet. Delete it from Transactions instead.' });
        return;
      }
    }

    const sheetId = await getSheetGridId(sheets, process.env.SHEET_ID, 'transactions');

    // Split transactions: the row's Inbox ID, read before the row goes, so
    // its lines on the Splits tab can go too, and the other-account legs of
    // its transfer lines go in the same request. A failed read stops the
    // delete: it would leave a leg with no split.
    const headerMap = await getHeaderMap(sheets, process.env.SHEET_ID, 'transactions');
    const live = await sheets.spreadsheets.values.get({ spreadsheetId: process.env.SHEET_ID, range: `transactions!A${rowNumber}:AZ${rowNumber}`, valueRenderOption: 'UNFORMATTED_VALUE' });
    const cell = (name) => {
      const v = headerMap[name] === undefined ? '' : ((live.data.values || [])[0] || [])[headerMap[name]];
      return v ? String(v).trim() : '';
    };
    const splitId = cell(INBOX_ID_COLUMN) || null;
    if (isSplitLegId(cell('Payment ID'))) {
      const owner = await splitOwner(sheets, cell('Payment ID'));
      if (owner) {
        res.status(409).json({ error: legRefusal(owner) });
        return;
      }
    }
    const legs = splitId ? await splitLegRows(sheets, splitId) : [];
    const lockedLeg = legs.find((l) => l.isReconciled);
    if (lockedLeg) {
      res.status(409).json({ error: `The ${lockedLeg.sof} entry from this split is reconciled. Undo that reconciliation first.` });
      return;
    }
    const deletedRowNumbers = [...new Set([Number(rowNumber), ...legs.map((l) => l.rowNumber)])].sort((a, b) => b - a);

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: {
        // Bottom-up, so one delete doesn't move the next.
        requests: deletedRowNumbers.map((n) => ({
          deleteDimension: {
            range: {
              sheetId,
              dimension: 'ROWS',
              startIndex: n - 1, // 0-based
              endIndex: n,
            },
          },
        })),
      },
    });

    let splitLinesRemoved = 0;
    if (splitId) {
      try {
        splitLinesRemoved = await deleteSplitLines(sheets, splitId);
      } catch (splitErr) {
        console.error(`Split lines for ${splitId} not removed (non-fatal):`, splitErr);
      }
    }

    res.status(200).json({ ok: true, splitLinesRemoved, deletedRowNumbers, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
