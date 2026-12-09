const { getWriteSheetsClient, getSheetGridId, getHeaderMap } = require('./_lib/sheets');
const { deleteSplitLines } = require('./_lib/split-store');
const { INBOX_ID_COLUMN } = require('./_lib/splits');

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
    // its lines on the Splits tab can go too. Best-effort.
    let splitId = null;
    try {
      const headerMap = await getHeaderMap(sheets, process.env.SHEET_ID, 'transactions');
      const c = headerMap[INBOX_ID_COLUMN];
      if (c !== undefined) {
        const r = await sheets.spreadsheets.values.get({ spreadsheetId: process.env.SHEET_ID, range: `transactions!A${rowNumber}:AZ${rowNumber}`, valueRenderOption: 'UNFORMATTED_VALUE' });
        const v = ((r.data.values || [])[0] || [])[c];
        splitId = v ? String(v).trim() : null;
      }
    } catch (idErr) {
      console.error('Inbox ID read before delete failed (non-fatal):', idErr);
    }

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: {
        requests: [{
          deleteDimension: {
            range: {
              sheetId,
              dimension: 'ROWS',
              startIndex: rowNumber - 1, // 0-based
              endIndex: rowNumber,
            },
          },
        }],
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

    res.status(200).json({ ok: true, splitLinesRemoved, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
