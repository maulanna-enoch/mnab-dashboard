// Clear / unclear one or more transactions without resending the row.
//
// `POST /api/transactions-update { action: 'set-cleared', changes: [{ rowNumber, cleared }] }`
// writes only the Cleared cell (column F) and, when the sheet has a Pending
// column, Pending = FALSE for every row in `changes` -- clearing or
// unclearing a row is reviewing it, same as a full save (issue #89). Nothing
// else on the row is touched: no payee upsert, no Kind / Category rewrite,
// and no stale page copy of payee / amount / notes written back over an
// edit made in the sheet since the page loaded.
//
// Used by public/shared/cleared-toggle.js (the instant C toggle, which
// batches quick taps into one call) and by the bulk bar's Clear / Unclear.
// One header read + one batch write per call, however many rows.

const CLEARED_COLUMN = 'F'; // core column, same as buildTransactionRow()'s index 5
const MAX_CHANGES = 500;

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

// Pure: validates `changes` and returns the cells to write. The last entry
// for a row wins, so a batch that toggled one row twice writes its final
// state once.
function planSetCleared(changes, headerMap, columnLetter) {
  if (!Array.isArray(changes) || !changes.length) throw badRequest('Missing required field: changes');
  if (changes.length > MAX_CHANGES) throw badRequest(`Too many changes (max ${MAX_CHANGES})`);
  const byRow = new Map();
  changes.forEach((c) => {
    const rowNumber = Number(c && c.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber < 2) throw badRequest('Each change needs a rowNumber of 2 or more');
    const cleared = String((c && c.cleared) || '').trim();
    if (cleared !== 'Cleared' && cleared !== 'Uncleared') throw badRequest('cleared must be "Cleared" or "Uncleared"');
    byRow.delete(rowNumber); // re-insert so the order follows the last tap
    byRow.set(rowNumber, cleared);
  });
  const pendingCol = headerMap && headerMap['Pending'] !== undefined ? columnLetter(headerMap['Pending']) : null;
  const data = [];
  byRow.forEach((cleared, rowNumber) => {
    data.push({ range: `transactions!${CLEARED_COLUMN}${rowNumber}`, values: [[cleared]] });
    if (pendingCol) data.push({ range: `transactions!${pendingCol}${rowNumber}`, values: [[false]] });
  });
  return {
    data,
    rows: [...byRow].map(([rowNumber, cleared]) => ({ rowNumber, cleared })),
    pendingCleared: !!pendingCol,
  };
}

async function setCleared({ sheets, spreadsheetId, getHeaderMap, columnLetter }, body) {
  const changes = body && body.changes;
  // Validate before any Sheets call, so a bad request costs no quota.
  planSetCleared(changes, {}, columnLetter);
  const headerMap = await getHeaderMap(sheets, spreadsheetId, 'transactions');
  const plan = planSetCleared(changes, headerMap, columnLetter);
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption: 'RAW', data: plan.data },
  });
  return { ok: true, rows: plan.rows, updatedAt: new Date().toISOString() };
}

module.exports = { planSetCleared, setCleared, CLEARED_COLUMN };
