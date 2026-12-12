// Account order on the Accounts page and in the sidebar = the Accounts
// tab's row order (as envelope order is the Envelopes tab's).
//
// POST /api/accounts-list?action=account-reorder { names }
//   names = one group's accounts (Credit cards, Cash & bank or
//   Investments) in the order wanted. Their rows are reordered among the
//   rows they already take up; every other row stays exactly where it is.
//   Rows move whole (moveDimension), so formatting and any other columns
//   travel with each account. Every name must be an existing account.
//
// How: selection sort by swaps. Swapping rows a < b takes two moves in one
// batchUpdate (later requests see earlier ones): a to just after b, then b
// (now one row up) to a. The rows between them shift down and back up, so
// they end where they started.

const { ManageError, getTabs, readTab } = require('./manage');

const ACCOUNTS_TAB = 'Accounts';
const tidy = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
const key = (v) => tidy(v).toLowerCase();

// The moves that put `wanted` (keys, in order) into `slots` (0-based grid
// rows, ascending) given `rows` (key per 0-based grid row). Mutates a copy
// of rows to track them; returns { requests, rows }.
function planAccountReorder(rows, slots, wanted, sheetId) {
  const grid = rows.slice();
  const requests = [];
  const move = (from, to) => {
    requests.push({ moveDimension: { source: { sheetId, dimension: 'ROWS', startIndex: from, endIndex: from + 1 }, destinationIndex: to } });
    const [r] = grid.splice(from, 1);
    grid.splice(to > from ? to - 1 : to, 0, r);
  };
  wanted.forEach((k, i) => {
    const a = slots[i];
    if (grid[a] === k) return;
    const b = slots.find((s, j) => j > i && grid[s] === k);
    move(a, b + 1); // a now sits at b; old b at b - 1
    move(b - 1, a); // old b to a; the rows between go back down
  });
  return { requests, rows: grid };
}

async function reorderAccounts(sheets, names) {
  if (!Array.isArray(names) || names.length < 2) throw new ManageError('Send the account names in the order you want (names).');
  const tabs = await getTabs(sheets);
  const props = tabs.get(ACCOUNTS_TAB);
  if (!props) throw new ManageError(`There's no ${ACCOUNTS_TAB} tab.`, 404);
  const values = (await readTab(sheets, tabs, ACCOUNTS_TAB, 'B')) || [];
  let nameCol = (values[0] || []).map(key).indexOf('name');
  if (nameCol < 0) nameCol = 0;
  // rows[i] = the key of the account on 0-based grid row i (row 0 = header).
  const rows = values.map((r, i) => (i === 0 ? '' : key((r || [])[nameCol])));
  const wanted = [];
  names.forEach((n) => {
    const k = key(n);
    if (!k || rows.indexOf(k, 1) < 1) throw new ManageError(`There's no account called "${tidy(n)}".`);
    if (wanted.includes(k)) throw new ManageError(`"${tidy(n)}" is listed twice.`);
    wanted.push(k);
  });
  const slots = wanted.map((k) => rows.indexOf(k, 1)).sort((x, y) => x - y);
  const { requests } = planAccountReorder(rows, slots, wanted, props.sheetId);
  if (requests.length) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: process.env.SHEET_ID, requestBody: { requests } });
  }
  return { ok: true, order: wanted.map((k) => tidy(values[rows.indexOf(k, 1)][nameCol])), moved: requests.length / 2 };
}

module.exports = { reorderAccounts, planAccountReorder };
