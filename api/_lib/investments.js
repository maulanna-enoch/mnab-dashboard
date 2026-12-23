// Investments (the /investments page): investment accounts tracked off the
// budget, from a log of activities.
//
// ---- Which accounts -----------------------------------------------------
//
// An investment account is a row of the Accounts tab whose Type contains
// "invest" (e.g. "Investment", or "Investment: Reksa dana" -- the part after
// the colon or dash is the class the allocation bar groups by; no class =
// the account's own name). An optional Purpose column on Accounts (found by
// header, added by the page the first time a purpose is set) says what the
// money is for ("Emergency fund", a child's name...); the page groups and
// sorts accounts by it. The page adds them (saveAccount below), so the
// sheet never needs editing by hand. Nothing else changes for those accounts: money
// moved in or out is still a normal Transfer in `transactions` (Kind
// Transfer, so the budget never counts it), and they stay available as a
// SOF in the transaction form.
//
// ---- The log ------------------------------------------------------------
//
// INVESTMENTS_TAB, created on the first save, one row per activity:
//   Date | Account | Type | Units | Price | Amount | Notes | Steal | Payment ID
// Type:
//   Buy    money in.  Amount (Rp) required; Units (and Price per unit)
//          for an account tracked in units. Price blank = Amount / Units.
//          Steal TRUE = it puts back a steal: it has a Payback row in the
//          Steals log, kept in step by edits (planPayback below).
//   Sell   money out. Same fields. Steal TRUE = it covers the hole.
//   Income coupon, interest or dividend paid out. Amount; or, on a
//          holdings account, Units when it's paid in units (USD yield,
//          fund units): they add to the units held, worth units x Price
//          (blank = the latest price on or before that date). Amount, when
//          given, overrides that worth.
//   Price  the price per unit on that date (NAB/UP, Jago's buyback rate,
//          the exchange's sell price, gold's buyback price). Price.
//   Value  the whole account's value on that date, for an account with
//          no units (deposito, SBN). Amount.
// Payment ID (added the first time it's needed): a Buy / Sell saved with the
// cash it moved -- "Paid from" / "Received into" on the page, or a Transfer
// to/from an investment account in Add transaction -- holds the Payment ID
// of that Transfer pair in `transactions` (api/_lib/invest-links.js). Edits
// and deletes on either side keep the two in step (saveActivity,
// deleteActivity, syncFromLeg, unlinkPayment below).
// An account with any Buy/Sell that has Units is a *holdings* account:
// value = units x the latest price (from a Price row or a Buy/Sell). Any
// other account is *balance-only*: value = the latest Value row, plus Buys
// and minus Sells dated after it.
//
// ---- Numbers (computeInvestments) ----------------------------------------
//
//   contributed  Buy amounts - Sell amounts (money put in, net)
//   income       Income amounts (income in units at its worth that day)
//   gain         value + cash income - contributed (income in units is
//                already in the value)
//   avgCost      moving average cost per unit: a Buy adds its amount to the
//                cost, a Sell takes out cost at the average (the average
//                itself doesn't change), as fund and exchange apps show it
//   market move  change in value over a period minus the money added and
//                plus the money withdrawn in it, so a redemption doesn't
//                read as a loss; income in units is taken out too
//   xirr         money-weighted annual return: Buys out, Sells and cash
//                Income in, today's value in. Only once the first activity is at
//                least XIRR_MIN_DAYS old (a few weeks annualised is noise).
// Values are worked out as of any date from the rows up to it, so history
// (month ends) and "since last review" need no stored snapshots.

const { getTabs, readTab, ensureRows, ensureColumns, ManageError } = require('./manage');
const steals = require('./steals');
const links = require('./invest-links');

// Type given to a Steal / Payback logged from here: a withdrawal from an
// investment is taking from a reserve (debt.js RESERVE_TYPES), so it counts
// toward Owed to the future.
const STEAL_TYPE = 'Penarikan RD/Tbgn';

const INVESTMENTS_TAB = 'Investments';
const HEADERS = ['Date', 'Account', 'Type', 'Units', 'Price', 'Amount', 'Notes', 'Steal', 'Payment ID'];
const PAYMENT_ID = 'Payment ID';
const TYPES = ['Buy', 'Sell', 'Income', 'Price', 'Value'];
// Value freshness (the account's dot): green up to FRESH_AMBER_DAYS since
// the last price or value, amber up to FRESH_RED_DAYS, red after that and
// when there's none. 2x the Accounts page's reconciled windows (7 / 14).
const FRESH_AMBER_DAYS = 14;
const FRESH_RED_DAYS = 28;
const XIRR_MIN_DAYS = 90;
const HISTORY_MONTHS = 12;

const pad2 = (n) => String(n).padStart(2, '0');
const tidy = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const key = (s) => tidy(s).toLowerCase();
const DAY = 86400000;

function isInvestmentType(type) {
  return /invest/i.test(String(type || ''));
}

// "Investment: Reksa dana" -> "Reksa dana"; "Investment" -> ''.
function classOf(type) {
  const m = /invest\w*\s*[:\-–—]\s*(.+)$/i.exec(String(type || ''));
  return m ? tidy(m[1]) : '';
}

function serialIso(raw) {
  if (typeof raw === 'number' && raw > 0) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(raw) * DAY);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  const s = tidy(raw);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) return s;
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return dmy ? `${dmy[3]}-${pad2(dmy[2])}-${pad2(dmy[1])}` : '';
}

const numOrNull = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const dayNum = (iso) => Date.parse(`${iso}T00:00:00Z`) / DAY;

// ---- reading ---------------------------------------------------------------

// The log's header columns (missing ones are -1).
function columnsOf(values) {
  const header = ((values && values[0]) || []).map(key);
  const col = {};
  HEADERS.forEach((h) => { col[h] = header.indexOf(key(h)); });
  return col;
}

// Raw tab values -> activity rows (rowNumber = sheet row). Rows without a
// date, account or known type are skipped and counted.
function parseActivities(values) {
  const out = [];
  let skipped = 0;
  if (!values || !values.length) return { rows: out, skipped };
  const col = columnsOf(values);
  const cell = (row, h) => (col[h] >= 0 ? row[col[h]] : '');
  for (let i = 1; i < values.length; i += 1) {
    const row = values[i] || [];
    if (!row.some((c) => tidy(c) !== '')) continue;
    const date = serialIso(cell(row, 'Date'));
    const account = tidy(cell(row, 'Account'));
    const type = TYPES.find((t) => key(t) === key(cell(row, 'Type')));
    if (!date || !account || !type) { skipped += 1; continue; }
    const stealRaw = cell(row, 'Steal');
    out.push({
      rowNumber: i + 1,
      date,
      account,
      type,
      units: numOrNull(cell(row, 'Units')),
      price: numOrNull(cell(row, 'Price')),
      amount: numOrNull(cell(row, 'Amount')),
      notes: tidy(cell(row, 'Notes')),
      steal: stealRaw === true || key(stealRaw) === 'true',
      paymentId: tidy(cell(row, PAYMENT_ID)) || null,
    });
  }
  return { rows: out, skipped };
}

// ---- computing -------------------------------------------------------------

const unitPriceOf = (r) => (r.price != null ? r.price : (r.units && r.amount != null ? r.amount / r.units : null));
const inKind = (r) => r.type === 'Income' && r.units > 0;

// Income paid in units -> r.worth (Rp): its Amount, else units x its Price,
// else x the latest price on or before its date (the first one after when
// there's none before). rows: one account's, oldest first.
function priceInKindIncome(rows) {
  const prices = rows
    .map((r) => ({ date: r.date, p: r.type === 'Price' ? r.price : ((r.type === 'Buy' || r.type === 'Sell') && r.units ? unitPriceOf(r) : (inKind(r) ? r.price : null)) }))
    .filter((x) => x.p != null);
  rows.forEach((r) => {
    if (!inKind(r)) return;
    if (r.amount != null) { r.worth = r.amount; return; }
    let p = r.price;
    if (p == null) {
      const before = prices.filter((x) => x.date <= r.date);
      p = before.length ? before[before.length - 1].p : (prices.find((x) => x.date > r.date) || {}).p;
    }
    r.worth = p == null ? null : Math.round(r.units * p);
  });
}

// '' (green), 'amber' or 'red' for days since the last price / value
// (null = never).
function freshnessOf(days) {
  if (days == null) return 'red';
  return days > FRESH_RED_DAYS ? 'red' : days > FRESH_AMBER_DAYS ? 'amber' : '';
}

// One account's state from its rows (sorted by date, then row) up to and
// including `asOf`.
function accountState(rows, asOf) {
  const s = {
    holdings: rows.some((r) => (r.type === 'Buy' || r.type === 'Sell') && r.units),
    units: 0, cost: 0, contributed: 0, added: 0, withdrawn: 0, income: 0, incomeInKind: 0,
    price: null, priceDate: null, lastValue: null, lastValueDate: null, flowsAfterValue: 0,
  };
  rows.forEach((r) => {
    if (asOf && r.date > asOf) return;
    const amount = r.amount || 0;
    if (r.type === 'Buy') {
      s.contributed += amount; s.added += amount; s.flowsAfterValue += amount;
      if (r.units) { s.units += r.units; s.cost += amount; }
    } else if (r.type === 'Sell') {
      s.contributed -= amount; s.withdrawn += amount; s.flowsAfterValue -= amount;
      if (r.units) {
        const share = s.units > 0 ? Math.min(1, r.units / s.units) : 1;
        s.cost -= s.cost * share;
        s.units -= r.units;
      }
    } else if (inKind(r) && s.holdings) {
      const worth = r.worth || 0;
      s.units += r.units; s.cost += worth;
      s.income += worth; s.incomeInKind += worth;
    } else if (r.type === 'Income') {
      s.income += amount;
    } else if (r.type === 'Value' && r.amount != null) {
      s.lastValue = r.amount; s.lastValueDate = r.date; s.flowsAfterValue = 0;
    }
    const p = r.type === 'Price' || inKind(r) ? r.price : ((r.type === 'Buy' || r.type === 'Sell') && r.units ? unitPriceOf(r) : null);
    if (p != null && (!s.priceDate || r.date >= s.priceDate)) { s.price = p; s.priceDate = r.date; }
  });
  if (Math.abs(s.units) < 1e-9) { s.units = 0; s.cost = 0; }
  if (s.holdings) {
    s.value = s.price != null ? s.units * s.price : (s.units === 0 ? 0 : null);
    s.asOf = s.priceDate;
  } else if (s.lastValue != null) {
    s.value = s.lastValue + s.flowsAfterValue;
    s.asOf = s.lastValueDate;
  } else {
    s.value = null;
    s.asOf = null;
  }
  return s;
}

// Annual money-weighted return. flows: [{ day (number), amount }], money out
// of your pocket negative. null when it can't be solved.
function xirr(flows) {
  if (!flows.length || !flows.some((f) => f.amount < 0) || !flows.some((f) => f.amount > 0)) return null;
  const d0 = flows[0].day;
  const npv = (r) => flows.reduce((sum, f) => sum + f.amount / Math.pow(1 + r, (f.day - d0) / 365), 0);
  let lo = -0.9999;
  let hi = 10;
  let flo = npv(lo);
  const fhi = npv(hi);
  if (!Number.isFinite(flo) || !Number.isFinite(fhi) || flo * fhi > 0) return null;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) / 2;
    const fm = npv(mid);
    if (Math.abs(fm) < 1e-6 || hi - lo < 1e-9) return mid;
    if (flo * fm < 0) hi = mid; else { lo = mid; flo = fm; }
  }
  return (lo + hi) / 2;
}

function flowsFor(rows, endValue, today) {
  const flows = [];
  rows.forEach((r) => {
    if (r.date > today || !r.amount) return;
    if (r.type === 'Buy') flows.push({ day: dayNum(r.date), amount: -r.amount });
    else if (r.type === 'Sell' || (r.type === 'Income' && !inKind(r))) flows.push({ day: dayNum(r.date), amount: r.amount });
  });
  if (endValue) flows.push({ day: dayNum(today), amount: endValue });
  return flows.sort((a, b) => a.day - b.day);
}

function xirrFor(rows, endValue, today) {
  const dated = rows.filter((r) => r.date <= today && (r.type === 'Buy' || r.type === 'Sell' || r.type === 'Income'));
  if (!dated.length) return null;
  const first = dated.reduce((m, r) => (r.date < m ? r.date : m), dated[0].date);
  if (dayNum(today) - dayNum(first) < XIRR_MIN_DAYS) return null;
  const r = xirr(flowsFor(rows, endValue, today));
  return r == null ? null : Math.round(r * 10000) / 10000;
}

function monthEnds(today, n) {
  const [y, m] = today.split('-').map(Number);
  const out = [];
  for (let i = n - 1; i >= 1; i -= 1) {
    const end = new Date(Date.UTC(y, m - i, 0));
    out.push(end.toISOString().slice(0, 10));
  }
  out.push(today);
  return out;
}

// The Accounts tab (header row first, as fetchTabWithHeader returns it) ->
// [{ name, type, purpose }]. Name / Type by header (A / B when a header is
// missing, as fetchAccountRows() reads them); Purpose only by header.
function accountsFromValues(values) {
  const v = values || [];
  const header = (v[0] || []).map(key);
  let nameCol = header.indexOf('name');
  let typeCol = header.indexOf('type');
  if (nameCol < 0) nameCol = 0;
  if (typeCol < 0) typeCol = 1;
  const purposeCol = header.indexOf(key(PURPOSE_HEADER));
  return v.slice(1)
    .filter((row) => tidy((row || [])[nameCol]))
    .map((row) => ({
      name: row[nameCol],
      type: row[typeCol] || '',
      purpose: purposeCol >= 0 ? tidy(row[purposeCol]) : '',
    }));
}

// accounts: Accounts-tab rows ({ name, type, purpose }); activities: parseActivities
// rows; options: { today 'YYYY-MM-DD', since 'YYYY-MM-DD' }.
function computeInvestments(accounts, activities, options = {}) {
  const today = options.today;
  const since = options.since && options.since < today ? options.since : null;
  const invest = (accounts || []).filter((a) => isInvestmentType(a.type));
  const known = new Map(invest.map((a) => [key(a.name), a]));
  const byAccount = new Map(invest.map((a) => [key(a.name), []]));
  const unknownAccounts = new Set();
  (activities || []).forEach((r) => {
    const list = byAccount.get(key(r.account));
    if (list) list.push(r); else unknownAccounts.add(r.account);
  });

  const chronological = new Map(); // account name -> rows, oldest first
  const list = invest.map((a) => {
    const rows = byAccount.get(key(a.name)).sort((x, y) => x.date.localeCompare(y.date) || x.rowNumber - y.rowNumber);
    chronological.set(a.name, rows);
    priceInKindIncome(rows);
    const s = accountState(rows, today);
    const value = s.value;
    const gain = value == null ? null : value + s.income - s.incomeInKind - s.contributed;
    let move = null;
    if (since) {
      const b = accountState(rows, since);
      const added = s.added - b.added;
      const withdrawn = s.withdrawn - b.withdrawn;
      const income = s.income - b.income;
      const market = value != null && b.value != null ? value - b.value - added + withdrawn - (s.incomeInKind - b.incomeInKind) : null;
      move = { market, added, withdrawn, income, valueBefore: b.value };
    }
    const staleDays = s.asOf ? Math.round(dayNum(today) - dayNum(s.asOf)) : null;
    const freshness = freshnessOf(staleDays);
    return {
      name: a.name,
      type: a.type,
      class: classOf(a.type) || a.name,
      purpose: tidy(a.purpose),
      mode: s.holdings ? 'holdings' : 'balance',
      value: value == null ? null : Math.round(value),
      asOf: s.asOf,
      freshness,
      stale: staleDays != null && freshness === 'red',
      staleDays,
      units: s.holdings ? Math.round(s.units * 1e6) / 1e6 : null,
      price: s.holdings ? s.price : null,
      avgCost: s.holdings && s.units > 0 ? s.cost / s.units : null,
      contributed: Math.round(s.contributed),
      income: Math.round(s.income),
      incomeInKind: Math.round(s.incomeInKind),
      gain: gain == null ? null : Math.round(gain),
      xirr: xirrFor(rows, value, today),
      move,
      activities: rows.slice().reverse(),
    };
  });

  const valued = list.filter((a) => a.value != null);
  const sum = (arr, f) => arr.reduce((t, a) => t + (f(a) || 0), 0);
  const totalValue = sum(valued, (a) => a.value);
  const totalContributed = sum(list, (a) => a.contributed);
  const totalIncome = sum(list, (a) => a.income);
  const totalInKind = sum(list, (a) => a.incomeInKind);
  const allRows = list.reduce((all, a) => all.concat(chronological.get(a.name)), []);

  let move = null;
  if (since) {
    const moves = list.map((a) => a.move);
    const market = moves.some((m) => m.market == null && m.valueBefore != null) ? null : sum(moves, (m) => m.market);
    move = { since, market, added: sum(moves, (m) => m.added), withdrawn: sum(moves, (m) => m.withdrawn), income: sum(moves, (m) => m.income) };
  }

  // Month ends. An account with money in but no value or price yet counts
  // at what was put in, so it doesn't read as a loss.
  const history = monthEnds(today, HISTORY_MONTHS).map((date) => {
    let value = 0;
    let contributed = 0;
    let hasValue = false;
    list.forEach((a) => {
      const s = accountState(chronological.get(a.name), date);
      contributed += s.contributed;
      const v = s.value != null ? s.value : (s.contributed > 0 ? s.contributed : null);
      if (v != null) { value += v; hasValue = true; }
    });
    return { date, value: hasValue ? Math.round(value) : null, contributed: Math.round(contributed) };
  });

  const classes = new Map();
  valued.forEach((a) => classes.set(a.class, (classes.get(a.class) || 0) + a.value));
  const allocation = Array.from(classes, ([name, value]) => ({ name, value, share: totalValue > 0 ? value / totalValue : 0 }))
    .sort((x, y) => y.value - x.value);

  return {
    today,
    accounts: list,
    totals: {
      value: Math.round(totalValue),
      contributed: Math.round(totalContributed),
      income: Math.round(totalIncome),
      gain: Math.round(totalValue + totalIncome - totalInKind - totalContributed),
      xirr: xirrFor(allRows, totalValue, today),
      unvalued: list.filter((a) => a.value == null).map((a) => a.name),
      stale: list.filter((a) => a.stale).map((a) => a.name),
    },
    move,
    history,
    allocation,
    purposes: Array.from(new Set(list.map((a) => a.purpose).filter(Boolean))).sort((x, y) => x.localeCompare(y)),
    unknownAccounts: Array.from(unknownAccounts),
  };
}

// ---- writing ---------------------------------------------------------------

const quote = (title) => `'${String(title).replace(/'/g, "''")}'`;

// The log tab, created with its header row on the first save.
async function loadLog(sheets) {
  const tabs = await getTabs(sheets);
  let props = tabs.get(INVESTMENTS_TAB);
  if (!props) {
    try {
      const res = await sheets.spreadsheets.batchUpdate({
        spreadsheetId: process.env.SHEET_ID,
        requestBody: { requests: [{ addSheet: { properties: { title: INVESTMENTS_TAB, gridProperties: { frozenRowCount: 1 } } } }] },
      });
      props = res.data.replies[0].addSheet.properties;
    } catch (err) {
      if (!/already exists/i.test(String(err && err.message))) throw err;
      props = (await getTabs(sheets)).get(INVESTMENTS_TAB);
    }
    tabs.set(INVESTMENTS_TAB, props);
    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.SHEET_ID,
      range: `${quote(INVESTMENTS_TAB)}!A1:${colLetter(HEADERS.length - 1)}1`,
      valueInputOption: 'RAW',
      requestBody: { values: [HEADERS] },
    });
  }
  let values = (await readTab(sheets, tabs, INVESTMENTS_TAB, 'Z')) || [];
  if (!values.length || !(values[0] || []).some((c) => tidy(c))) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.SHEET_ID,
      range: `${quote(INVESTMENTS_TAB)}!A1:${colLetter(HEADERS.length - 1)}1`,
      valueInputOption: 'RAW',
      requestBody: { values: [HEADERS] },
    });
    values = [HEADERS].concat(values.slice(1));
  }
  const col = columnsOf(values);
  const missing = ['Date', 'Account', 'Type'].filter((h) => col[h] < 0);
  if (missing.length) throw new ManageError(`The ${INVESTMENTS_TAB} tab has no ${missing.join(', ')} column.`);
  return { props, values, col };
}

function parseIsoDate(v) {
  const s = tidy(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new ManageError('Date should be a date.');
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new ManageError("Date isn't a real date.");
  return s;
}

function positive(v, label, required) {
  const n = numOrNull(v);
  if (n == null) {
    if (required) throw new ManageError(`${label} is needed.`);
    return null;
  }
  if (!(n > 0)) throw new ManageError(`${label} should be more than 0.`);
  return n;
}

// Page input -> a clean activity. accounts: investment account names.
function cleanActivity(input, accountNames) {
  const i = input || {};
  const account = accountNames.find((n) => key(n) === key(i.account));
  if (!account) throw new ManageError("Pick an investment account (an Accounts row whose Type says Investment).");
  const type = TYPES.find((t) => key(t) === key(i.type));
  if (!type) throw new ManageError(`Type should be one of: ${TYPES.join(', ')}.`);
  const a = { date: parseIsoDate(i.date), account, type, units: null, price: null, amount: null, notes: tidy(i.notes).slice(0, 300) };
  if (type === 'Buy' || type === 'Sell') {
    a.amount = positive(i.amount, 'Amount', true);
    a.units = positive(i.units, 'Units', false);
    a.price = positive(i.price, 'Price', false);
    if (a.price != null && a.units == null) throw new ManageError('Add the units too, or leave the price blank.');
  } else if (type === 'Income' && numOrNull(i.units) != null) {
    a.units = positive(i.units, 'Units', true);
    a.price = positive(i.price, 'Price', false);
    a.amount = positive(i.amount, 'Amount', false);
  } else if (type === 'Income' || type === 'Value') {
    a.amount = numOrNull(i.amount);
    if (a.amount == null || a.amount < 0 || (type === 'Income' && a.amount === 0)) throw new ManageError('Amount is needed.');
  } else {
    a.price = positive(i.price, 'Price', true);
  }
  if (a.amount != null) a.amount = Math.round(a.amount);
  return a;
}

function rowCells(a, steal) {
  const n = (v) => (v == null ? '' : v);
  const notes = /^[=+\-@']/.test(a.notes) ? `'${a.notes}` : a.notes;
  return [a.date, a.account, a.type, n(a.units), n(a.price), n(a.amount), notes, steal ? true : ''];
}

// The row still holds what the page showed?
function sameRow(current, original) {
  return !!(current && original)
    && current.date === String(original.date || '')
    && key(current.account) === key(original.account)
    && current.type === original.type
    && Number(current.amount || 0) === Number(original.amount || 0);
}

function currentRow(values, rowNumber) {
  const { rows } = parseActivities([values[0]].concat(values.slice(1).map((r, i) => (i + 2 === rowNumber ? r : []))));
  return rows.find((r) => r.rowNumber === rowNumber) || null;
}

// The Payment ID column's index, added after the last header the first time
// a linked activity is saved.
async function paymentIdCol(sheets, props, values, col) {
  if (col[PAYMENT_ID] >= 0) return col[PAYMENT_ID];
  const header = (values[0] || []);
  let last = -1;
  header.forEach((h, i) => { if (tidy(h)) last = i; });
  const at = Math.max(last + 1, HEADERS.length - 1);
  await ensureColumns(sheets, props, at);
  await sheets.spreadsheets.values.update({
    spreadsheetId: process.env.SHEET_ID,
    range: `${quote(INVESTMENTS_TAB)}!${colLetter(at)}1`,
    valueInputOption: 'RAW',
    requestBody: { values: [[PAYMENT_ID]] },
  });
  col[PAYMENT_ID] = at;
  return at;
}

const sameDay = (a, b) => String(a || '') === String(b || '');

// ---- a Buy's Payback in Steals ----------------------------------------------

const sameFlow = (a, b) => a.date === b.date && key(a.account) === key(b.account) && Number(a.amount || 0) === Number(b.amount || 0);
const paybackKey = (a) => ({ source: a.account, date: a.date, amount: a.amount });

function newPayback(activity) {
  return {
    rowNumber: null,
    steal: {
      date: activity.date,
      direction: 'Payback',
      type: STEAL_TYPE,
      source: activity.account,
      amount: activity.amount,
      notes: activity.notes ? `Investments: ${activity.notes}` : 'From Investments',
    },
  };
}

// What an edit does to the Payback: { action, run }, with nothing written
// until run(). The Payback is found by the Buy's old date, account and
// amount (steals.findPaybacks). action:
//   added    newly ticked
//   existing newly ticked, but Steals already has a Payback for it that no
//            other ticked Buy accounts for (typed by hand, or left by a save
//            that failed halfway): used as is, so the hole isn't cut twice
//   updated  still ticked, with a new date, account or amount
//   removed  unticked, or no longer a Buy
//   missing  should be updated or removed, but was changed or deleted on
//            the Steals page: left alone, and the page says so
// null when there's nothing to do.
async function planPayback(sheets, { before, after, was, want, rows }) {
  if (!was && !want) return null;
  const noop = async () => {};
  if (!was) {
    if (!(after.amount > 0)) throw new ManageError('Amount should be more than 0 to put back a steal.');
    const found = await steals.findPaybacks(sheets, paybackKey(after));
    const taken = rows.filter((r) => r.type === 'Buy' && r.steal && r.rowNumber !== before.rowNumber && sameFlow(r, after)).length;
    if (found.length > taken) return { action: 'existing', run: noop };
    return { action: 'added', run: () => steals.saveSteal(sheets, newPayback(after)) };
  }
  if (want && sameFlow(before, after)) return null;
  if (want && !(after.amount > 0)) throw new ManageError('Amount should be more than 0 to put back a steal.');
  const [hit] = await steals.findPaybacks(sheets, paybackKey(before));
  if (!hit) return { action: 'missing', run: noop };
  if (!want) return { action: 'removed', run: () => steals.deleteSteal(sheets, { rowNumber: hit.rowNumber, original: hit.steal }) };
  return {
    action: 'updated',
    run: () => steals.saveSteal(sheets, {
      rowNumber: hit.rowNumber,
      original: hit.steal,
      steal: { ...hit.steal, date: after.date, source: after.account, amount: after.amount },
    }),
  };
}

// body: { rowNumber | null, original, activity, steal, payback, cash }.
//   Buy   new: steal: true logs a Payback in the Steals log. Edit: payback
//         true / false adds or removes it, and a new date or amount moves it
//         (planPayback). Sent without payback, an edit keeps the current
//         mark (a page loaded before this existed sends steal: false).
//   Sell  steal: true marks the Sell "Covers the hole" (the Steal column),
//         new or edited; it logs nothing in Steals. The spending it pays
//         for is flagged From the hole on the transaction itself
//         (api/_lib/txn-steals.js), so a Steal here would count it twice.
//         Payday's Withdrawn counts these Sells (payday.js).
//         Sent without steal, an edit keeps the current mark.
//   cash  Buy / Sell only: the money that moved (api/_lib/invest-links.js).
//         { account, amount?, linkRowNumber? } on a new row, or on an edit
//         of a row with no cash linked yet: writes the Transfer pair (or
//         converts the imported row linkRowNumber into its cash leg) and
//         keeps its Payment ID on the row. { amount } on an edit of a
//         linked row: the pair's new amount. A linked row moved to another
//         date moves its pair too. A linked row keeps its account and type.
// opts: { accounts } -- every Accounts row ({ name, type }), needed for cash;
//       { paymentId } -- the pair was written by the caller (a Transfer in
//       Add transaction): just keep its Payment ID on the new row.
async function saveActivity(sheets, body, accountNames, opts = {}) {
  const b = body || {};
  const activity = cleanActivity(b.activity, accountNames);
  const { props, values, col } = await loadLog(sheets);
  const isEdit = b.rowNumber !== null && b.rowNumber !== undefined && b.rowNumber !== '';
  let rowNumber;
  let keepSteal = false; // a Sell's mark
  let hadPayback = false; // a Buy's
  let current = null;
  if (isEdit) {
    rowNumber = Number(b.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber < 2) throw new ManageError('Unknown row.');
    current = currentRow(values, rowNumber);
    if (!sameRow(current, b.original)) throw new ManageError('That row changed in the sheet since this page loaded. Reload and try again.', 409);
    keepSteal = current.steal && current.type === 'Sell';
    hadPayback = current.steal && current.type === 'Buy';
  } else {
    let last = 1;
    for (let i = 1; i < values.length; i += 1) if ((values[i] || []).some((c) => tidy(c))) last = i + 1;
    rowNumber = last + 1;
    await ensureRows(sheets, props, rowNumber);
  }

  // The cash side, planned before anything is written.
  const linkedId = current && current.paymentId;
  const flow = activity.type === 'Buy' || activity.type === 'Sell';
  const cash = b.cash && typeof b.cash === 'object' ? b.cash : null;
  let newCash = null; // write a pair
  let legUpdate = null; // move an existing pair
  if (linkedId) {
    if (activity.type !== current.type || key(activity.account) !== key(current.account)) {
      throw new ManageError(`This ${current.type.toLowerCase()} is linked to a transfer, so it keeps its account and type. Delete it and add it again to change them.`);
    }
    const amount = cash && cash.amount !== undefined && cash.amount !== null && cash.amount !== '' ? positive(cash.amount, 'The amount from the account', true) : null;
    const date = sameDay(activity.date, current.date) ? null : activity.date;
    if (amount != null || date) legUpdate = { amount: amount == null ? null : Math.round(amount), date };
  } else if (opts.paymentId) {
    if (isEdit || !flow) throw new ManageError('Only a new buy or sell can take a transfer.');
  } else if (cash && cash.account) {
    if (!flow) throw new ManageError('Only a buy or a sell moves cash.');
    if (!opts.accounts) throw new ManageError('Accounts are needed to move cash.');
    try {
      links.planCash(opts.accounts, activity, cash);
    } catch (err) {
      throw new ManageError(err.message, err.status);
    }
    newCash = cash;
  }

  const logSteal = !isEdit && !!b.steal && activity.type === 'Buy';
  const hasSteal = Object.prototype.hasOwnProperty.call(b, 'steal');
  const wantPayback = isEdit && activity.type === 'Buy' && (typeof b.payback === 'boolean' ? b.payback : hadPayback);
  const mark = activity.type === 'Sell'
    ? (hasSteal ? !!b.steal : keepSteal)
    : (logSteal || wantPayback);
  // Read before anything is written: a missing Steals tab stops the save.
  const payback = isEdit
    ? await planPayback(sheets, { before: current, after: activity, was: hadPayback, want: wantPayback, rows: parseActivities(values).rows })
    : null;

  // Pair moves first: a reconciled leg refuses, and then nothing changes.
  let legsUpdated = 0;
  if (legUpdate) {
    try {
      legsUpdated = await links.updateLegs(sheets, linkedId, legUpdate);
    } catch (err) {
      if (err instanceof links.LinkError) throw new ManageError(err.message, err.status);
      throw err;
    }
  }

  let paymentId = opts.paymentId || null;
  let cashResult = null;
  if (newCash) {
    try {
      cashResult = await links.writeCash(sheets, opts.accounts, activity, newCash);
    } catch (err) {
      if (err instanceof links.LinkError) throw new ManageError(err.message, err.status);
      throw err;
    }
    paymentId = cashResult.paymentId;
  }

  let steal = null;
  try {
    if (logSteal) {
      // Written before the activity: if the Steals tab is missing the
      // activity isn't saved either, so the page can say so.
      steal = await steals.saveSteal(sheets, newPayback(activity));
    }
    if (payback) await payback.run();
    const data = [{ range: `${quote(INVESTMENTS_TAB)}!A${rowNumber}:H${rowNumber}`, values: [rowCells(activity, mark)] }];
    if (paymentId) {
      const pc = await paymentIdCol(sheets, props, values, col);
      data.push({ range: `${quote(INVESTMENTS_TAB)}!${colLetter(pc)}${rowNumber}`, values: [[paymentId]] });
    }
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { valueInputOption: 'USER_ENTERED', data },
    });
  } catch (err) {
    // A pair written here for an activity that didn't save is taken back.
    if (cashResult) {
      try { await links.removeCash(sheets, cashResult.paymentId); } catch (undoErr) { console.error('Cash undo after a failed activity save failed:', undoErr); }
    }
    throw err;
  }
  return {
    rowNumber,
    created: !isEdit,
    activity,
    steal,
    payback: payback ? payback.action : null,
    paymentId: paymentId || linkedId || null,
    cash: cashResult ? { account: cashResult.cashAccount, linked: cashResult.linked } : null,
    legsUpdated,
  };
}

// body: { rowNumber, original, deleteTransfer }. A linked row's pair goes
// too unless deleteTransfer is false (a fresh pair is deleted; an imported
// row that was linked goes back to a plain transaction -- deletePaymentRows).
// A Buy that puts back a steal takes its Payback in Steals with it.
async function deleteActivity(sheets, body) {
  const b = body || {};
  const { props, values } = await loadLog(sheets);
  const rowNumber = Number(b.rowNumber);
  if (!Number.isInteger(rowNumber) || rowNumber < 2 || rowNumber > values.length) throw new ManageError('Unknown row.');
  const current = currentRow(values, rowNumber);
  if (!sameRow(current, b.original)) throw new ManageError('That row changed in the sheet since this page loaded. Reload and try again.', 409);
  // First, so a failure here leaves the activity to try again.
  let payback = null;
  if (current.type === 'Buy' && current.steal) {
    try {
      payback = await planPayback(sheets, { before: current, after: null, was: true, want: false, rows: [] });
    } catch (err) {
      if (!(err instanceof ManageError)) throw err;
      payback = { action: 'missing', run: async () => {} }; // no usable Steals tab: nothing to remove
    }
    await payback.run();
  }
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId: props.sheetId, dimension: 'ROWS', startIndex: rowNumber - 1, endIndex: rowNumber } } }] },
  });
  let transfer = null;
  if (current.paymentId && b.deleteTransfer !== false) {
    const r = await links.removeCash(sheets, current.paymentId);
    transfer = { deleted: r.deletedCount || 0, reverted: r.revertedCount || 0 };
  }
  return { deleted: rowNumber, activity: current, transfer, payback: payback ? payback.action : null };
}

// ---- links from the transactions side ---------------------------------------

// The log, read without creating it: { values, col, rows } or null.
async function readLog(sheets) {
  const tabs = await getTabs(sheets);
  const values = await readTab(sheets, tabs, INVESTMENTS_TAB, 'Z');
  if (!values || !values.length) return null;
  const col = columnsOf(values);
  if (col[PAYMENT_ID] < 0) return null;
  return { values, col, rows: parseActivities(values).rows };
}

// For the edit sheet on /investments: the linked pair's legs.
async function cashLegs(sheets, paymentId) {
  const legs = await links.readLegs(sheets, paymentId);
  return { legs };
}

// One leg of a linked pair was edited in the transaction form
// (transactions-update.js): the other leg and the activity follow its new
// amount and date. The activity's amount follows only when it equalled the
// leg's old amount (with a fee they differ, and the fund's figure stays).
// A Buy that puts back a steal takes its Payback along.
// Returns null when the pair isn't linked to an activity.
async function syncFromLeg(sheets, { paymentId, rowNumber, oldAmount, amount, oldDate, date }) {
  const amountChanged = Math.abs(Number(oldAmount) - Number(amount)) >= 0.5;
  const dateChanged = !sameDay(oldDate, date);
  if (!paymentId || (!amountChanged && !dateChanged)) return null;
  const log = await readLog(sheets);
  const act = log && log.rows.find((r) => r.paymentId === paymentId);
  if (!act) return null;
  await links.updateLegs(sheets, paymentId, {
    amount: amountChanged ? Math.round(Number(amount)) : null,
    date: dateChanged ? date : null,
    exceptRow: rowNumber,
  });
  const amountFollows = amountChanged && log.col.Amount >= 0 && Math.abs((act.amount || 0) - Number(oldAmount)) < 0.5;
  const cells = [];
  let payback = null;
  if (act.type === 'Buy' && act.steal) {
    const after = { ...act, amount: amountFollows ? Math.round(Number(amount)) : act.amount, date: dateChanged ? date : act.date };
    payback = await planPayback(sheets, { before: act, after, was: true, want: true, rows: log.rows });
    if (payback) await payback.run();
  }
  const at = (h) => `${quote(INVESTMENTS_TAB)}!${colLetter(log.col[h])}${act.rowNumber}`;
  if (amountFollows) {
    cells.push({ range: at('Amount'), values: [[Math.round(Number(amount))]] });
  }
  if (dateChanged && log.col.Date >= 0) cells.push({ range: at('Date'), values: [[date]] });
  if (cells.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { valueInputOption: 'USER_ENTERED', data: cells },
    });
  }
  return { account: act.account, type: act.type, rowNumber: act.rowNumber, amountFollowed: amountFollows, payback: payback ? payback.action : null };
}

// The pair was undone from the transactions side (undo-payment): the
// activity stays, unlinked. Returns how many rows were unlinked.
async function unlinkPayment(sheets, paymentId) {
  if (!paymentId) return 0;
  const log = await readLog(sheets);
  if (!log) return 0;
  const hits = log.rows.filter((r) => r.paymentId === String(paymentId).trim());
  if (!hits.length) return 0;
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: {
      valueInputOption: 'RAW',
      data: hits.map((r) => ({ range: `${quote(INVESTMENTS_TAB)}!${colLetter(log.col[PAYMENT_ID])}${r.rowNumber}`, values: [['']] })),
    },
  });
  return hits.length;
}

// Which side of a transfer is an investment: { account, type } for a Buy
// (money into an investment account from a cash/bank or card one) or a Sell
// (out of one into a cash/bank account), else null.
function investSideOf(from, to) {
  const fi = !!from && isInvestmentType(from.type);
  const ti = !!to && isInvestmentType(to.type);
  if (ti && !fi) return { account: to.name, type: 'Buy' };
  if (fi && !ti) return { account: from.name, type: 'Sell' };
  return null;
}

// ---- investment accounts (set up from the page) -----------------------------
//
// An investment account is an Accounts row: Name, and Type `Investment` or
// `Investment: <class>`. The page adds one (with an optional starting point,
// written to the log in the same call), changes its class, or deletes it
// while nothing refers to it. Renaming rewrites the name everywhere it's
// stored (RENAME_PLACES below) in one values.batchUpdate.

const ACCOUNTS_TAB = 'Accounts';
const PURPOSE_HEADER = 'Purpose';
const NAME_MAX = 60;

function typeFor(cls) {
  const c = tidy(cls);
  return c ? `Investment: ${c}` : 'Investment';
}

function cleanName(v) {
  const name = tidy(v);
  if (!name) throw new ManageError('Name is needed.');
  if (name.length > NAME_MAX) throw new ManageError(`Keep the name under ${NAME_MAX} characters.`);
  if (/^[=+\-@']/.test(name)) throw new ManageError("Name can't start with = + - @ or '.");
  return name;
}

function cleanLabel(v, label) {
  const c = tidy(v);
  if (c.length > 40) throw new ManageError(`Keep the ${label.toLowerCase()} under 40 characters.`);
  if (/^[=+\-@']/.test(c)) throw new ManageError(`${label} can't start with = + - @ or '.`);
  return c;
}
const cleanClass = (v) => cleanLabel(v, 'Class');
const cleanPurpose = (v) => cleanLabel(v, 'Purpose');

// Starting point -> activities (not yet validated by cleanActivity).
//   { mode: 'balance', date, contributed, value }  a Buy of what was put in
//     so far, and a Value of what it's worth now. One without the other: a
//     value alone counts as contributed too (gain starts at 0).
//   { mode: 'units', date, units, cost, price }   a Buy of the units at what
//     was paid (cost; units x price when blank), and a Price when given.
// Nothing filled in = no rows.
function startActivities(name, start) {
  const s = start || {};
  const date = s.date;
  const note = 'Starting point';
  if (s.mode === 'units') {
    const units = numOrNull(s.units);
    const price = numOrNull(s.price);
    let cost = numOrNull(s.cost);
    if (units == null && cost == null && price == null) return [];
    if (units == null) throw new ManageError('Add the units you hold, or leave the starting point blank.');
    if (cost == null) {
      if (price == null) throw new ManageError("Add what you paid, or today's price.");
      cost = units * price;
    }
    const rows = [{ account: name, type: 'Buy', date, units, amount: cost, notes: note }];
    if (price != null) rows.push({ account: name, type: 'Price', date, price, notes: '' });
    return rows;
  }
  const value = numOrNull(s.value);
  let contributed = numOrNull(s.contributed);
  if (value == null && contributed == null) return [];
  if (contributed == null) contributed = value;
  const rows = [];
  if (contributed > 0) rows.push({ account: name, type: 'Buy', date, amount: contributed, notes: note });
  if (value != null) rows.push({ account: name, type: 'Value', date, amount: value, notes: '' });
  return rows;
}

// The Accounts tab with its Name / Type columns (by header; A / B when a
// header is missing, as fetchAccountRows() reads them).
async function loadAccounts(sheets) {
  const tabs = await getTabs(sheets);
  const props = tabs.get(ACCOUNTS_TAB);
  if (!props) throw new ManageError(`There's no ${ACCOUNTS_TAB} tab.`, 404);
  const values = (await readTab(sheets, tabs, ACCOUNTS_TAB, 'AZ')) || [];
  const header = ((values[0]) || []).map(key);
  let nameCol = header.indexOf('name');
  let typeCol = header.indexOf('type');
  if (nameCol < 0) nameCol = 0;
  if (typeCol < 0) typeCol = 1;
  const purposeCol = header.indexOf(key(PURPOSE_HEADER));
  const rowOf = (name) => {
    for (let i = 1; i < values.length; i += 1) if (key((values[i] || [])[nameCol]) === key(name)) return i + 1;
    return -1;
  };
  return { props, values, nameCol, typeCol, purposeCol, rowOf };
}

// Every place an account's name is stored, by header (row 1). Matching is
// trimmed and case-insensitive; fallback = the column used when the header
// is missing (as the readers do), or -1 to skip the tab.
const RENAME_PLACES = [
  { tab: 'transactions', header: 'SOF', fallback: 2, label: 'transaction' },
  { tab: INVESTMENTS_TAB, header: 'Account', fallback: -1, label: 'activity', plural: 'activities' },
  { tab: 'Splits', header: 'Transfer Account', fallback: -1, label: 'split line' },
  { tab: 'Steals', header: 'Source', fallback: -1, label: 'steal' },
  { tab: 'Shortcuts', header: 'Account', fallback: -1, label: 'shortcut' },
  { tab: 'Reconciliations', header: 'Account', fallback: -1, label: 'reconciliation' },
  { tab: 'installmentsbills', header: 'SOF', fallback: 1, label: 'bill' },
  { tab: 'PayeeRules', header: 'SOF', fallback: -1, label: 'payee rule' },
];

// Names EmailImport.gs writes as the SOF (mirrored in payee-rules.js):
// renaming one would split its future imports from its history.
function emailImportSof(name) {
  // Required here, not at the top: payee-rules.js isn't needed otherwise.
  const { sourceForSof } = require('./payee-rules');
  return !!sourceForSof(name);
}

// The cells to change, and how many per place. Reads every tab in one call.
async function renamePlan(sheets, from, to) {
  const tabs = await getTabs(sheets);
  const places = RENAME_PLACES.filter((p) => tabs.has(p.tab));
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: process.env.SHEET_ID,
    ranges: places.map((p) => `${quote(p.tab)}!A1:AZ`),
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  const ranges = (res.data && res.data.valueRanges) || [];
  const data = [];
  const counts = [];
  places.forEach((p, i) => {
    const values = (ranges[i] && ranges[i].values) || [];
    let col = (values[0] || []).map(key).indexOf(key(p.header));
    if (col < 0) col = p.fallback;
    if (col < 0) return;
    let n = 0;
    for (let r = 1; r < values.length; r += 1) {
      if (key((values[r] || [])[col]) !== key(from)) continue;
      data.push({ range: `${quote(p.tab)}!${colLetter(col)}${r + 1}`, values: [[to]] });
      n += 1;
    }
    if (n) counts.push({ tab: p.tab, count: n, label: n === 1 ? p.label : (p.plural || `${p.label}s`) });
  });
  return { data, counts };
}

// The Purpose column, added after the last named header the first time a
// purpose is written.
async function accountsPurposeCol(sheets, acc) {
  if (acc.purposeCol >= 0) return acc.purposeCol;
  const head = acc.values[0] || [];
  const col = Math.max(head.reduce((last, h, i) => (tidy(h) ? i : last), -1) + 1, acc.nameCol + 1, acc.typeCol + 1);
  await ensureColumns(sheets, acc.props, col);
  await sheets.spreadsheets.values.update({
    spreadsheetId: process.env.SHEET_ID,
    range: `${quote(ACCOUNTS_TAB)}!${colLetter(col)}1`,
    valueInputOption: 'RAW',
    requestBody: { values: [[PURPOSE_HEADER]] },
  });
  if (!acc.values[0]) acc.values[0] = [];
  acc.values[0][col] = PURPOSE_HEADER;
  acc.purposeCol = col;
  return col;
}

const colLetter = (i) => {
  let n = i + 1;
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
};

// body: { original: null | current name, name, class, purpose, start, dryRun }.
// New: adds the Accounts row, then the starting point's rows to the log
// (everything is checked before anything is written). Edit: the class, the
// purpose when sent, and the name when `name` differs from `original` --
// renamed everywhere it's stored, in the same request as the rest.
// dryRun (edit only): nothing is written; returns what a rename would change.
async function saveAccount(sheets, body) {
  const b = body || {};
  const cls = cleanClass(b.class);
  const hasPurpose = Object.prototype.hasOwnProperty.call(b, 'purpose');
  const purpose = cleanPurpose(b.purpose);
  const acc = await loadAccounts(sheets);
  const range = (row, col) => `${quote(ACCOUNTS_TAB)}!${colLetter(col)}${row}`;

  if (b.original) {
    const rowNumber = acc.rowOf(b.original);
    if (rowNumber < 0) throw new ManageError(`There's no account called "${tidy(b.original)}".`, 404);
    const row = acc.values[rowNumber - 1] || [];
    if (!isInvestmentType(row[acc.typeCol])) throw new ManageError(`"${tidy(row[acc.nameCol])}" isn't an investment account.`, 409);
    const from = tidy(row[acc.nameCol]);
    const to = b.name == null ? from : cleanName(b.name);
    const renaming = to !== from;
    let plan = { data: [], counts: [] };
    if (renaming) {
      const clash = acc.rowOf(to);
      if (clash > 0 && clash !== rowNumber) throw new ManageError(`There's already an account called "${tidy(acc.values[clash - 1][acc.nameCol])}".`, 409);
      if (emailImportSof(from)) throw new ManageError(`"${from}" is the account email imports write to, so it can't be renamed here.`, 409);
      plan = await renamePlan(sheets, from, to);
    }
    if (b.dryRun) return { name: from, to, renaming, changes: plan.counts };
    const type = typeFor(cls);
    const data = [{ range: range(rowNumber, acc.typeCol), values: [[type]] }];
    if (renaming) data.push({ range: range(rowNumber, acc.nameCol), values: [[to]] }, ...plan.data);
    // Writing a blank purpose where there's no column yet adds nothing.
    if (hasPurpose && (purpose || acc.purposeCol >= 0)) {
      data.push({ range: range(rowNumber, await accountsPurposeCol(sheets, acc)), values: [[purpose]] });
    }
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEET_ID,
      requestBody: { valueInputOption: 'RAW', data },
    });
    const purposeNow = hasPurpose ? purpose : (acc.purposeCol >= 0 ? tidy(row[acc.purposeCol]) : '');
    return { name: to, renamedFrom: renaming ? from : null, changes: plan.counts, type, purpose: purposeNow, created: false, activities: 0 };
  }

  const name = cleanName(b.name);
  const existing = acc.rowOf(name);
  if (existing > 0) {
    const other = tidy((acc.values[existing - 1] || [])[acc.typeCol]);
    throw new ManageError(`There's already an account called "${tidy(acc.values[existing - 1][acc.nameCol])}"${other ? ` (${other})` : ''}.`, 409);
  }
  const start = b.start || {};
  const rows = startActivities(name, start).map((a) => cleanActivity({ ...a, date: start.date }, [name]));

  const type = typeFor(cls);
  let rowNumber = 1;
  for (let i = 1; i < acc.values.length; i += 1) if (tidy((acc.values[i] || [])[acc.nameCol])) rowNumber = i + 1;
  rowNumber += 1;
  await ensureRows(sheets, acc.props, rowNumber);
  const data = [
    { range: range(rowNumber, acc.nameCol), values: [[name]] },
    { range: range(rowNumber, acc.typeCol), values: [[type]] },
  ];
  if (purpose) data.push({ range: range(rowNumber, await accountsPurposeCol(sheets, acc)), values: [[purpose]] });
  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });

  if (rows.length) {
    const log = await loadLog(sheets);
    let last = 1;
    for (let i = 1; i < log.values.length; i += 1) if ((log.values[i] || []).some((c) => tidy(c))) last = i + 1;
    const first = last + 1;
    await ensureRows(sheets, log.props, first + rows.length - 1);
    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.SHEET_ID,
      range: `${quote(INVESTMENTS_TAB)}!A${first}:H${first + rows.length - 1}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: rows.map((a) => rowCells(a, false)) },
    });
  }
  return { name, type, purpose, created: true, rowNumber, activities: rows.length };
}

// body: { name }. usedBy: how many transactions rows have this account as
// their SOF (the caller counts them). Refused while the account has
// transactions or log rows, so nothing is left pointing at a missing account.
async function deleteAccount(sheets, body, usedBy) {
  const b = body || {};
  const acc = await loadAccounts(sheets);
  const rowNumber = acc.rowOf(b.name);
  if (rowNumber < 0) throw new ManageError(`There's no account called "${tidy(b.name)}".`, 404);
  const row = acc.values[rowNumber - 1] || [];
  const name = tidy(row[acc.nameCol]);
  if (!isInvestmentType(row[acc.typeCol])) throw new ManageError(`"${name}" isn't an investment account.`, 409);
  if (usedBy > 0) throw new ManageError(`"${name}" has ${usedBy} transaction${usedBy === 1 ? '' : 's'}, so it can't be deleted.`, 409);
  const tabs = await getTabs(sheets);
  const log = (await readTab(sheets, tabs, INVESTMENTS_TAB, 'Z')) || [];
  const logged = parseActivities(log).rows.filter((r) => key(r.account) === key(name)).length;
  if (logged) throw new ManageError(`"${name}" has ${logged} logged activit${logged === 1 ? 'y' : 'ies'}. Delete them first.`, 409);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEET_ID,
    requestBody: { requests: [{ deleteDimension: { range: { sheetId: acc.props.sheetId, dimension: 'ROWS', startIndex: rowNumber - 1, endIndex: rowNumber } } }] },
  });
  return { deleted: name };
}

module.exports = {
  INVESTMENTS_TAB,
  ACCOUNTS_TAB,
  PURPOSE_HEADER,
  RENAME_PLACES,
  accountsFromValues,
  typeFor,
  startActivities,
  saveAccount,
  deleteAccount,
  HEADERS,
  TYPES,
  FRESH_AMBER_DAYS,
  FRESH_RED_DAYS,
  freshnessOf,
  isInvestmentType,
  classOf,
  parseActivities,
  accountState,
  computeInvestments,
  xirr,
  cleanActivity,
  saveActivity,
  deleteActivity,
  cashLegs,
  syncFromLeg,
  unlinkPayment,
  investSideOf,
};
