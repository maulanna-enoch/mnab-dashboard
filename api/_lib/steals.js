// Steals from the Future on the dashboard (the /steals page): the summary
// the `Steals Summary` tab shows, worked out from the log, and add / edit /
// delete for rows of the `Steals` log (apps-script/Steals.gs), so the log
// can be kept without opening the sheet.
//
// ---- Summary (summarizeSteals) --------------------------------------------
//
// Mirrors steals_summaryFormulas_() in Steals.gs, one row per pay cycle
// (25th -> 24th, PAYROLL_DAY in envelopes.js / STEALS_CONFIG.cycleStartDay,
// keyed 'YYYY-MM' by the month it starts in: '2026-11' = 25 Nov - 24 Dec)
// from the first logged cycle to the later of this cycle and the last logged
// one. Field names still say "month" (month / thisMonth / lastMonth); the
// values are pay-cycle keys:
//   steals    Steal rows that cycle, every type
//   delta     steals - last month's steals (null for the first month)
//   trend     zero      no steals            ("✓ Zero")
//             first     the first month      ("— First month")
//             on-track  this month, lower so far        ("✓ On track")
//             at-or-above  this month, already >= last  ("✗ Already ≥ …")
//             lower / not-lower  finished months ("✓ Lower" / "✗ Not lower")
//   paybacks  Payback rows that month, every type
//   net       steals - paybacks
//   owed      savings (debt.js RESERVE_TYPES, old type names mapped onto
//             new ones) plus loans (loans.js): steals - paybacks up to the
//             end of that month. Unlike the sheet tab, savings rows before
//             hole_start_date are left out, so the last month matches the
//             hole on Home. holeDelta = its change over the month.
// A loan's installments count as paybacks (fromBill rows); an installment
// logged by hand before its loan was linked (replaced) doesn't.
//   fees      Fee column that month
//   byType    steals by Type
// streak = finished months, counting back from last month, whose trend is
// zero / lower (the sheet's "starts with ✓").
//
// ---- Registry writes (saveSteal / deleteSteal) ----------------------------
//
// The log is read by header name. Writes never touch the Month column: it's
// one ARRAYFORMULA in its header cell and a value typed under it would break
// it. Writes are USER_ENTERED so a 'YYYY-MM-DD' date becomes a real date
// (the Date column has strict "is a date" validation); text that Sheets
// would read as a formula gets a leading apostrophe. An edit writes only the
// cells that changed, so a row whose Type is an old name that the dropdown
// no longer offers can still have its other cells edited.
//
// Edits and deletes name the row by number and send what the page showed
// (date, direction, amount): if the row no longer holds that -- the sheet
// was edited or sorted meanwhile -- they refuse with 409 rather than change
// the wrong row.
//
// STEAL_TYPES must stay in step with STEALS_CONFIG.types in Steals.gs
// (the sheet's dropdown): change both together.

const { RESERVE_TYPES, reserveTypeOf, isHoleType } = require('./debt');
const { isLoanType, parseBillIds } = require('./loans');
const { PAYROLL_DAY } = require('./envelopes');
const { ManageError, getTabs, readTab, ensureRows, ensureColumns, columnLetter } = require('./manage');

const STEALS_TAB = 'Steals';
const STEAL_DIRECTIONS = ['Steal', 'Payback'];
const STEAL_TYPES = ['Penarikan RD/Tbgn', 'Penarikan Dana CC', 'Pinjaman', 'Lainnya'];
// Log fields the page can write -> header names.
const FIELDS = {
  date: 'Date', direction: 'Direction', type: 'Type', source: 'Source', amount: 'Amount',
  fee: 'Fee', reason: 'Reason', notes: 'Notes', dueDate: 'Due Date', billId: 'Bill ID',
};
const REQUIRED = ['date', 'direction', 'type', 'amount'];

const pad2 = (n) => String(n).padStart(2, '0');
const norm = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const tidy = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');

function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad2((t % 12) + 1)}`;
}

// 'YYYY-MM-DD' -> its pay cycle 'YYYY-MM' (the month of the last payday on
// or before it), as Steals.gs's steals_cycleOf_() and envelopes.js's
// cycleOfDay(). '' for no date.
function cycleOf(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  const ym = `${m[1]}-${m[2]}`;
  return Number(m[3]) >= PAYROLL_DAY ? ym : addMonths(ym, -1);
}

// Pay cycle 'YYYY-MM' -> { start, end } as 'YYYY-MM-DD'.
function cycleRange(ym) {
  const next = addMonths(ym, 1);
  const end = new Date(Date.UTC(+next.slice(0, 4), +next.slice(5, 7) - 1, PAYROLL_DAY - 1));
  return {
    start: `${ym}-${pad2(PAYROLL_DAY)}`,
    end: `${end.getUTCFullYear()}-${pad2(end.getUTCMonth() + 1)}-${pad2(end.getUTCDate())}`,
  };
}

// ---- summary -----------------------------------------------------------------

// rows: fetchStealsLog().rows. options: { today 'YYYY-MM-DD', startDate }.
function summarizeSteals(rows, options = {}) {
  const today = options.today;
  const thisMonth = cycleOf(today);
  const startDate = options.startDate || null;
  const dated = (rows || []).filter((r) => r.date && Number(r.amount) > 0 && !r.replaced);
  const by = new Map();
  const month = (m) => {
    if (!by.has(m)) by.set(m, { steals: 0, paybacks: 0, fees: 0, byType: {}, savingsNet: 0, loanNet: 0 });
    return by.get(m);
  };
  dated.forEach((r) => {
    const m = month(cycleOf(r.date));
    const dir = norm(r.direction);
    const amount = Number(r.amount) || 0;
    if (dir === 'steal') {
      m.steals += amount;
      const t = reserveTypeOf(r.type) || tidy(r.type) || '(no type)';
      m.byType[t] = (m.byType[t] || 0) + amount;
    } else if (dir === 'payback') {
      m.paybacks += amount;
    }
    m.fees += Number(r.fee) || 0;
    // Owed to the future: same rows as the hole (debt.js actualHole), except
    // that future-dated rows count in their own month.
    const loan = isLoanType(r.type);
    if (isHoleType(r.type) && (loan || !startDate || r.date >= startDate)) {
      const part = loan ? 'loanNet' : 'savingsNet';
      if (dir === 'steal') m[part] += amount;
      else if (dir === 'payback') m[part] -= amount;
    }
  });

  const keys = [...by.keys()].sort();
  const months = [];
  if (keys.length) {
    const last = keys[keys.length - 1] > thisMonth ? keys[keys.length - 1] : thisMonth;
    let savings = 0;
    let loans = 0;
    let prev = null;
    for (let m = keys[0]; m <= last; m = addMonths(m, 1)) {
      const d = by.get(m) || { steals: 0, paybacks: 0, fees: 0, byType: {}, savingsNet: 0, loanNet: 0 };
      savings += d.savingsNet;
      loans += d.loanNet;
      const owed = Math.max(0, savings) + Math.max(0, loans);
      const delta = prev === null ? null : d.steals - prev.steals;
      let trend;
      if (d.steals === 0) trend = 'zero';
      else if (delta === null) trend = 'first';
      else if (m === thisMonth) trend = delta < 0 ? 'on-track' : 'at-or-above';
      else trend = delta < 0 ? 'lower' : 'not-lower';
      const row = {
        month: m,
        ...cycleRange(m),
        steals: d.steals,
        delta,
        trend,
        paybacks: d.paybacks,
        net: d.steals - d.paybacks,
        owed,
        loansOwed: Math.max(0, loans),
        holeDelta: owed - (prev ? prev.owed : 0),
        fees: d.fees,
        byType: Object.keys(d.byType).map((type) => ({ type, amount: d.byType[type] })).sort((a, b) => b.amount - a.amount),
        current: m === thisMonth,
        future: m > thisMonth,
      };
      months.push(row);
      prev = row;
    }
  }

  const get = (m) => months.find((r) => r.month === m) || null;
  const now = get(thisMonth);
  const lastMonth = get(addMonths(thisMonth, -1));
  let streak = 0;
  const finished = months.filter((r) => r.month < thisMonth);
  for (let i = finished.length - 1; i >= 0; i -= 1) {
    if (finished[i].trend === 'zero' || finished[i].trend === 'lower') streak += 1;
    else break;
  }
  const totals = dated.reduce((t, r) => {
    const dir = norm(r.direction);
    if (dir === 'steal') t.steals += Number(r.amount);
    else if (dir === 'payback') t.paybacks += Number(r.amount);
    t.fees += Number(r.fee) || 0;
    return t;
  }, { steals: 0, paybacks: 0, fees: 0 });

  return {
    thisMonth: { month: thisMonth, ...cycleRange(thisMonth), steals: now ? now.steals : 0, trend: now ? now.trend : 'zero', delta: now ? now.delta : null },
    lastMonth: { month: addMonths(thisMonth, -1), ...cycleRange(addMonths(thisMonth, -1)), steals: lastMonth ? lastMonth.steals : 0 },
    streak,
    totals,
    months: months.slice().reverse(),
  };
}

// The registry as the page lists it, newest first. holeAfter: for a row
// counted in the hole, the hole right after it -- a running total of the
// inHole rows, oldest first (same date: Steals-tab rows in row order, then
// flagged transactions), so the newest row's holeAfter is the hole on Home
// (debt.js actualHole). null for rows not in it.
function registryRows(rows, options = {}) {
  const startDate = options.startDate || null;
  const today = options.today || null;
  const out = (rows || []).map((r) => {
    const reserve = reserveTypeOf(r.type);
    const loan = isLoanType(r.type);
    const dir = norm(r.direction);
    return {
      ...r,
      cycle: cycleOf(r.date),
      reserve: !!reserve,
      loan,
      // Counted in the hole on Home (debt.js actualHole).
      inHole: (!!reserve || loan) && !r.replaced && !!r.date && Number(r.amount) > 0 && (dir === 'steal' || dir === 'payback')
        && (loan || !startDate || r.date >= startDate) && (!today || r.date <= today),
      holeAfter: null,
    };
  });
  const seq = (r) => (r.rowNumber == null ? Number.MAX_SAFE_INTEGER : r.rowNumber);
  const net = { savings: 0, loans: 0 };
  out.filter((r) => r.inHole)
    .sort((a, b) => a.date.localeCompare(b.date) || seq(a) - seq(b) || (a.loanRow || 0) - (b.loanRow || 0) || (a.txRow || 0) - (b.txRow || 0) || (a.splitLine || 0) - (b.splitLine || 0))
    .forEach((r) => {
      net[r.loan ? 'loans' : 'savings'] += norm(r.direction) === 'steal' ? Number(r.amount) : -Number(r.amount);
      r.holeAfter = Math.max(0, net.savings) + Math.max(0, net.loans);
    });
  return out.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || seq(b) - seq(a) || (b.loanRow || 0) - (a.loanRow || 0));
}

// ---- writes ------------------------------------------------------------------

function parseIsoDate(v, label, required) {
  const s = String(v == null ? '' : v).trim();
  if (!s) {
    if (required) throw new ManageError(`${label} is needed.`);
    return '';
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new ManageError(`${label} should be a date.`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new ManageError(`${label} isn't a real date.`);
  return s;
}

function parseAmount(v, label, { required, allowZero }) {
  if (v === null || v === undefined || String(v).trim() === '') {
    if (required) throw new ManageError(`${label} is needed.`);
    return '';
  }
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[^\d]/g, ''));
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) throw new ManageError(`${label} should be ${allowZero ? '0 or more' : 'more than 0'}.`);
  return Math.round(n);
}

// Input from the page -> clean values, keyed like FIELDS. Throws ManageError.
function cleanSteal(input, current) {
  const i = input || {};
  const direction = STEAL_DIRECTIONS.find((d) => norm(d) === norm(i.direction));
  if (!direction) throw new ManageError('Direction should be Steal or Payback.');
  const typeKnown = STEAL_TYPES.find((t) => norm(t) === norm(i.type));
  // An old type name may stay on a row that already has it.
  const type = typeKnown || (current && norm(current.type) === norm(i.type) && tidy(i.type) ? tidy(current.type) : null);
  if (!type) throw new ManageError(`Type should be one of: ${STEAL_TYPES.join(', ')}.`);
  return {
    date: parseIsoDate(i.date, 'Date', true),
    direction,
    type,
    source: tidy(i.source).slice(0, 120),
    amount: parseAmount(i.amount, 'Amount', { required: true, allowZero: false }),
    fee: parseAmount(i.fee, 'Fee', { required: false, allowZero: true }),
    reason: tidy(i.reason).slice(0, 300),
    notes: tidy(i.notes).slice(0, 300),
    dueDate: parseIsoDate(i.dueDate, 'Due date', false),
    // Only a loan has an installment (api/_lib/loans.js).
    billId: isLoanType(type) ? parseBillIds(i.billId).join(', ') : '',
  };
}

// USER_ENTERED cell for a field. Text Sheets could read as a formula,
// number or date keeps its text through a leading apostrophe.
function cellFor(field, value) {
  if (value === '' || value === null || value === undefined) return '';
  if (field === 'amount' || field === 'fee') return value;
  if (field === 'date' || field === 'dueDate') return value; // 'YYYY-MM-DD' -> a date
  const s = String(value);
  return /^[=+\-@'0-9.,(]/.test(s) ? `'${s}` : s;
}

// The log tab with its header columns. Throws ManageError when it's missing.
async function loadLog(sheets) {
  const tabs = await getTabs(sheets);
  const props = tabs.get(STEALS_TAB);
  if (!props) throw new ManageError('There is no Steals tab yet. Set it up from Finances › Setup › Steals from the Future… in the sheet.', 400, { setupNeeded: true });
  const values = (await readTab(sheets, tabs, STEALS_TAB, 'Z')) || [];
  const header = (values[0] || []).map((h) => norm(h));
  const col = {};
  Object.keys(FIELDS).forEach((f) => { col[f] = header.indexOf(norm(FIELDS[f])); });
  const missing = REQUIRED.filter((f) => col[f] < 0);
  if (missing.length) throw new ManageError(`The Steals tab has no ${missing.map((f) => FIELDS[f]).join(', ')} column.`);
  return { props, values, col };
}

// A log row's current values, comparable with cleanSteal() output.
function rowValues(values, col, rowNumber) {
  const row = values[rowNumber - 1] || [];
  const serialIso = (raw) => {
    if (typeof raw !== 'number' || !(raw > 0)) return String(raw == null ? '' : raw).trim();
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(raw) * 86400000);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  };
  const out = {};
  Object.keys(FIELDS).forEach((f) => {
    if (col[f] < 0) return;
    const raw = row[col[f]];
    if (f === 'date' || f === 'dueDate') out[f] = raw === '' || raw == null ? '' : serialIso(raw);
    else if (f === 'amount' || f === 'fee') out[f] = raw === '' || raw == null ? '' : Number(raw);
    else out[f] = tidy(raw);
  });
  return out;
}

// The row still holds what the page showed?
function sameRow(current, original) {
  if (!original) return false;
  return current.date === String(original.date || '')
    && norm(current.direction) === norm(original.direction)
    && Number(current.amount) === Number(original.amount);
}

function hasContent(row, col) {
  return REQUIRED.some((f) => tidy(row[col[f]]) !== '');
}

// body: { rowNumber (edit) | null (add), original: { date, direction,
// amount } (edit), steal: { date, direction, type, source, amount, fee,
// reason, notes, dueDate } }. Returns { rowNumber, created, steal, skipped }.
async function saveSteal(sheets, body) {
  const b = body || {};
  const { props, values, col } = await loadLog(sheets);
  const isEdit = b.rowNumber !== null && b.rowNumber !== undefined && b.rowNumber !== '';
  let rowNumber;
  let current = null;
  if (isEdit) {
    rowNumber = Number(b.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber < 2) throw new ManageError('Unknown row.');
    current = rowValues(values, col, rowNumber);
    if (!sameRow(current, b.original)) {
      throw new ManageError('That row changed in the sheet since this page loaded. Reload and try again.', 409);
    }
  }
  const steal = cleanSteal(b.steal, current);
  // The first linked loan adds the Bill ID column, after the last header.
  if (steal.billId && col.billId < 0) {
    const header = values[0] || [];
    let last = header.length;
    while (last > 0 && tidy(header[last - 1]) === '') last -= 1;
    await ensureColumns(sheets, props, last);
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { valueInputOption: 'RAW', data: [{ range: `'${STEALS_TAB}'!${columnLetter(last)}1`, values: [[FIELDS.billId]] }] },
    });
    col.billId = last;
    if (current) current.billId = '';
  }

  if (!isEdit) {
    let last = 1;
    for (let i = 1; i < values.length; i += 1) if (hasContent(values[i] || [], col)) last = i + 1;
    rowNumber = last + 1;
  }

  // Fields the tab has no column for are left out (and reported).
  const skipped = Object.keys(FIELDS).filter((f) => col[f] < 0 && steal[f] !== '' && steal[f] !== null);
  const data = [];
  Object.keys(FIELDS).forEach((f) => {
    if (col[f] < 0) return;
    if (current) {
      const before = current[f];
      const same = (f === 'amount' || f === 'fee')
        ? (before === '' ? '' : Number(before)) === (steal[f] === '' ? '' : Number(steal[f]))
        : String(before == null ? '' : before) === String(steal[f]);
      if (same) return;
    } else if (steal[f] === '') {
      return;
    }
    data.push({ f, range: `'${STEALS_TAB}'!${columnLetter(col[f])}${rowNumber}`, values: [[cellFor(f, steal[f])]] });
  });

  if (!isEdit) await ensureRows(sheets, props, rowNumber);
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { valueInputOption: 'USER_ENTERED', data: data.map((d) => ({ range: d.range, values: d.values })) },
    });
  }
  return { rowNumber, created: !isEdit, changed: data.map((d) => FIELDS[d.f]), skipped: skipped.map((f) => FIELDS[f]), steal };
}

// body: { rowNumber, original: { date, direction, amount } }.
async function deleteSteal(sheets, body) {
  const b = body || {};
  const { props, values, col } = await loadLog(sheets);
  const rowNumber = Number(b.rowNumber);
  if (!Number.isInteger(rowNumber) || rowNumber < 2 || rowNumber > values.length) throw new ManageError('Unknown row.');
  const current = rowValues(values, col, rowNumber);
  if (!sameRow(current, b.original)) {
    throw new ManageError('That row changed in the sheet since this page loaded. Reload and try again.', 409);
  }
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId: props.sheetId, dimension: 'ROWS', startIndex: rowNumber - 1, endIndex: rowNumber } } }] },
  });
  return { deleted: rowNumber, steal: current };
}

// An amount change on the Bills page ends a bill and starts a new one
// (bills-write.js updateBill). Loans linked to the old bill get the new ID
// added, so their payments carry on. Returns how many rows changed.
async function extendLoanBill(sheets, oldId, newId) {
  const { values, col } = await loadLog(sheets);
  if (col.billId < 0) return 0;
  const data = [];
  for (let i = 1; i < values.length; i += 1) {
    const ids = parseBillIds((values[i] || [])[col.billId]);
    if (!ids.includes(oldId) || ids.includes(newId)) continue;
    data.push({ range: `'${STEALS_TAB}'!${columnLetter(col.billId)}${i + 1}`, values: [[ids.concat(newId).join(', ')]] });
  }
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: process.env.SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  }
  return data.length;
}

// Ending a bill switches off the rows that would have carried it on at a new
// amount: take their IDs off linked loans. A loan linked to nothing else
// keeps its link. Returns how many rows changed.
async function dropLoanBills(sheets, dropIds) {
  const { values, col } = await loadLog(sheets);
  if (col.billId < 0) return 0;
  const drop = new Set(dropIds.flatMap(parseBillIds));
  const data = [];
  for (let i = 1; i < values.length; i += 1) {
    const ids = parseBillIds((values[i] || [])[col.billId]);
    const kept = ids.filter((id) => !drop.has(id));
    if (!kept.length || kept.length === ids.length) continue;
    data.push({ range: `'${STEALS_TAB}'!${columnLetter(col.billId)}${i + 1}`, values: [[kept.join(', ')]] });
  }
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: process.env.SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  }
  return data.length;
}

// Payback rows matching an investment Buy (investments.js), which keeps no
// row reference: same source account, date and amount. Rows logged from
// /investments first. Each is { rowNumber, steal } for saveSteal / deleteSteal.
async function findPaybacks(sheets, { source, date, amount }) {
  const { values, col } = await loadLog(sheets);
  const out = [];
  for (let i = 1; i < values.length; i += 1) {
    if (!hasContent(values[i] || [], col)) continue;
    const s = rowValues(values, col, i + 1);
    if (norm(s.direction) === 'payback' && norm(s.source) === norm(source)
      && s.date === date && Number(s.amount) === Number(amount)) out.push({ rowNumber: i + 1, steal: s });
  }
  const ours = (x) => (/^(investments: |from investments$)/i.test(x.steal.notes || '') ? 0 : 1);
  return out.sort((a, b) => ours(a) - ours(b) || a.rowNumber - b.rowNumber);
}

module.exports = {
  STEALS_TAB,
  STEAL_DIRECTIONS,
  STEAL_TYPES,
  RESERVE_TYPES,
  cycleOf,
  cycleRange,
  summarizeSteals,
  registryRows,
  cleanSteal,
  saveSteal,
  deleteSteal,
  findPaybacks,
  extendLoanBill,
  dropLoanBills,
};
