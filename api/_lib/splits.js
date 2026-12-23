// Split transactions: one transactions row, several category lines.
//
// The transactions row (the "parent") stays exactly as the bank shows it:
// balances, reconciliation, card statements and bills keep reading it
// whole. Only the weekly budget and everything built on it (Home, Where it
// went, envelopes, debt, pushes, payday) read the lines instead: see
// expandSplitRows(), applied in fetchBudgetContext() (api/_lib/sheets.js).
//
// Where the lines live: the `Splits` tab, one sheet row per line, read by
// header name:
//   Inbox ID      which transactions row the line belongs to (below)
//   Category      a category from the Categories tab
//   Amount        rupiah. Positive = the same direction as the parent
//                 (spent on an Expense row, received on an Income row);
//                 negative = the other way. The lines add up to the
//                 parent's Amount.
//   Spread Weeks  optional, same meaning as on transactions (1..52)
//   Memo          optional
//   Steal         optional checkbox: this line is paid by the hole, not the
//                 weekly budget (api/_lib/txn-steals.js). Spending lines of
//                 an expense only; ignored anywhere else. A split row's own
//                 Steal cell is ignored: its lines decide.
//   Transfer Account  optional: the line is money moved to (Expense row) or
//                 from (Income row) another of your own accounts, not
//                 spending. Its Category cell is then only a label:
//                 'Transfer', or 'Investing' when it counts in the budget
//                 (below).
//   Payment ID    transfer lines only: 'spl_…', shared with the other leg
//   Payee, Date   copied from the parent when the dashboard saves, so the
//                 tab is readable on its own. Never read back.
// The dashboard creates the tab on the first split it saves.
//
// The link: the parent's `Inbox ID` cell. Rows imported through the MNAB
// Import Inbox already have one (INB-…, permanent and unique). A row typed
// in by hand gets an SPL-YYYYMMDD-nn ID the first time it's split. So a
// row with an Inbox ID is NOT necessarily an imported row: only
// InboxImport.gs reads the column (its duplicate check), and SPL- IDs can
// never collide with its INB- ones.
//
// What a line counts as, by its direction and its category:
//   money out, spending category -> Variable spending
//   money in,  spending category -> an offset (a refund: negative spending)
//   money in,  Income category   -> Income (can be spread income)
//   money out, Income category   -> not allowed
//   transfer line              -> Transfer: outside the budget
//   ... out, into an investment account -> Variable, category Investing,
//                                 like a whole-row transfer (kinds.js rule
//                                 "invest"), unless its label is 'Transfer'
//
// A transfer line's other side is a real transactions row on the other
// account (the "leg": Transfer = TRUE, Payment ID = the line's), so that
// account's balance, reconciliation and card statement see the money. The
// parent has no Payment ID: its own amount already holds the line. The leg
// follows the split -- api/_lib/split-store.js writes, updates and deletes it,
// and other endpoints refuse to change its amount, type or account.
//
// Spread Weeks follows the rules that already exist for whole rows:
// spending and Income lines can spread; offsets never do; an envelope pays
// its line whole (api/_lib/week.js).
//
// Only Variable and Income rows can be split. Transfers, Fixed rows
// (bills, installments) and card payments stay whole. A split that doesn't
// add up, or names a category that isn't on the list, is ignored (the
// parent counts whole as before) and reported in `split.error`.
//
// The parent's own Category / Kind cells are left alone: the Apps Script
// classifiers keep writing them. Whether a row is split is decided only by
// the Splits tab.

const { INCOME_GROUP } = require('./categories');

const SPLITS_TAB = 'Splits';
const SPLITS_RANGE = `${SPLITS_TAB}!A1:Z`;
// New columns go at the end: Steals Tx's formulas name columns by letter.
const SPLIT_HEADERS = ['Inbox ID', 'Category', 'Amount', 'Spread Weeks', 'Memo', 'Payee', 'Date', 'Steal', 'Transfer Account', 'Payment ID'];
const SPLIT_LEG_PREFIX = 'spl';
const TRANSFER_LABEL = 'Transfer';
const INVEST_LABEL = 'Investing';
const INBOX_ID_COLUMN = 'Inbox ID';
const SPLIT_ID_PREFIX = 'SPL-';
const MAX_SPREAD_WEEKS = 52;
const MAX_LINES = 20;

const truthy = (v) => v === true || /^(true|yes|y|1|x)$/i.test(String(v == null ? '' : v).trim());
const key = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const idKey = (s) => String(s == null ? '' : s).trim().toUpperCase();

// Amount cell -> whole rupiah, or null. Numbers come through unformatted;
// a typed string may carry "." / "," thousands separators.
function parseAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : null;
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const neg = /^-|^\(.*\)$/.test(s);
  const digits = s.replace(/[^\d]/g, '');
  if (!digits) return null;
  const n = parseInt(digits, 10);
  return neg ? -n : n;
}

function parseWeeks(v) {
  if (v === undefined || v === null || v === '' || v === false) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1 || Math.floor(n) !== n || n > MAX_SPREAD_WEEKS) return null;
  return n;
}

// Splits tab values (row 1 = headers) -> { byId: Map(ID -> lines[]),
// warnings }. A missing tab is just no splits: pass [].
function parseSplitRows(values) {
  const byId = new Map();
  const warnings = [];
  const all = values || [];
  if (!all.length) return { byId, warnings };
  const header = (all[0] || []).map((h) => key(h));
  const col = (name) => header.indexOf(key(name));
  const cId = col('Inbox ID');
  const cCat = col('Category');
  const cAmt = col('Amount');
  const cWeeks = col('Spread Weeks');
  const cMemo = col('Memo');
  const cSteal = col('Steal');
  const cPayee = col('Payee');
  const cAcct = col('Transfer Account');
  const cPid = col('Payment ID');
  const text = (row, c) => (c >= 0 && row[c] != null ? String(row[c]).trim() : '');
  if (cId < 0 || cCat < 0 || cAmt < 0) {
    warnings.push(`The ${SPLITS_TAB} tab needs Inbox ID, Category and Amount headers in row 1.`);
    return { byId, warnings };
  }
  for (let i = 1; i < all.length; i += 1) {
    const row = all[i] || [];
    const id = idKey(row[cId]);
    if (!id) continue;
    const list = byId.get(id) || [];
    list.push({
      sheetRow: i + 1,
      category: String(row[cCat] == null ? '' : row[cCat]).trim(),
      amount: parseAmount(row[cAmt]),
      spreadWeeks: cWeeks >= 0 ? parseWeeks(row[cWeeks]) : null,
      spreadRaw: cWeeks >= 0 ? row[cWeeks] : null,
      memo: cMemo >= 0 ? String(row[cMemo] == null ? '' : row[cMemo]).trim() : '',
      steal: cSteal >= 0 ? truthy(row[cSteal]) : false,
      transferAccount: text(row, cAcct),
      paymentId: text(row, cPid),
      payee: text(row, cPayee), // the parent's, as last saved: messages only
    });
    byId.set(id, list);
  }
  return { byId, warnings };
}

// Why a row can't be split (a short phrase), or null if it can. `r` is a
// classified transactions row (fetchClassifiedTransactionRows).
function splitBlocker(r) {
  if (!r) return 'no such transaction';
  if (r.isTransfer) return 'transfers stay whole';
  if (r.kind === 'Fixed') return 'bills and installments stay whole';
  if (r.kind !== 'Variable' && r.kind !== 'Income') return 'only spending and income can be split';
  if (!(Math.round(Number(r.amount) || 0) > 0)) return 'the amount must be above zero';
  return null;
}

// Checks one parent's lines against the category list. Returns
// { lines, error }: lines classified as { category, group, amount (signed,
// relative to the parent), direction ('out'|'in'), role ('spend'|'offset'|
// 'income'|'transfer'), spreadWeeks, memo }, error null or a plain sentence.
// Transfer lines also carry transferAccount, paymentId and inBudget (an
// outgoing line into an investment account that counts as Variable).
// ctx.accounts ([{ name, type }], optional) says which accounts are
// investment ones.
function resolveSplit(parent, rawLines, ctx) {
  const blocker = splitBlocker(parent);
  if (blocker) return { lines: [], error: `Can't split this row: ${blocker}.` };
  const list = rawLines || [];
  if (!list.length) return { lines: [], error: 'A split needs at least one line.' };
  if (list.length > MAX_LINES) return { lines: [], error: `A split can have at most ${MAX_LINES} lines.` };
  const parentOut = parent.type !== 'Income';
  const lines = [];
  for (let i = 0; i < list.length; i += 1) {
    const l = list[i] || {};
    const n = i + 1;
    const amount = parseAmount(l.amount);
    if (amount === null || amount === 0) return { lines: [], error: `Line ${n}: the amount must not be zero.` };
    if (l.transferAccount) {
      const name = String(l.transferAccount).trim();
      const out = parentOut === (amount > 0);
      const acct = ((ctx && ctx.accounts) || []).find((a) => key(a.name) === key(name));
      const inBudget = out && !!acct && isInvest(acct) && key(l.category) !== key(TRANSFER_LABEL);
      lines.push({
        category: null,
        group: null,
        amount,
        direction: out ? 'out' : 'in',
        role: 'transfer',
        spreadWeeks: inBudget ? parseWeeks(l.spreadWeeks) : null,
        memo: String(l.memo == null ? '' : l.memo).trim(),
        steal: false,
        transferAccount: acct ? acct.name : name,
        paymentId: String(l.paymentId || '').trim(),
        inBudget,
      });
      continue;
    }
    const c = ctx && ctx.byKey ? ctx.byKey[key(l.category)] : null;
    if (!c) return { lines: [], error: `Line ${n}: "${l.category || ''}" isn't a category on the Categories tab.` };
    const out = parentOut === (amount > 0);
    const isIncomeCat = c.group === INCOME_GROUP;
    if (isIncomeCat && out) return { lines: [], error: `Line ${n}: ${c.name} is an income category, so it can only be money in.` };
    const role = isIncomeCat ? 'income' : (out ? 'spend' : 'offset');
    let spreadWeeks = parseWeeks(l.spreadWeeks);
    const spreadTyped = l.spreadWeeks !== undefined && l.spreadWeeks !== null && String(l.spreadWeeks).trim() !== '';
    if (spreadTyped && spreadWeeks === null) return { lines: [], error: `Line ${n}: Spread Weeks must be a whole number from 1 to ${MAX_SPREAD_WEEKS}.` };
    if (role === 'offset') spreadWeeks = null; // refunds don't spread
    lines.push({
      category: c.name,
      group: c.group || null,
      amount,
      direction: out ? 'out' : 'in',
      role,
      spreadWeeks,
      memo: String(l.memo == null ? '' : l.memo).trim(),
      // Only spending lines of an expense can be paid by the hole
      // (api/_lib/txn-steals.js; Steals.gs reads the same rule).
      steal: role === 'spend' && parentOut && truthy(l.steal),
    });
  }
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const want = Math.round(Number(parent.amount) || 0);
  if (total !== want) {
    const diff = want - total;
    return { lines: [], error: `The lines add up to ${fmt(total)}, not ${fmt(want)} (${diff > 0 ? fmt(diff) + ' left' : fmt(-diff) + ' too much'}).` };
  }
  return { lines, error: null };
}

const isInvest = (a) => /invest/i.test(String((a && a.type) || ''));

function fmt(n) {
  const s = String(Math.abs(Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (n < 0 ? '-Rp ' : 'Rp ') + s;
}

// Puts each row's split on it: r.split = { id, lines, error } for every
// row whose Inbox ID has lines on the Splits tab. Rows are changed in
// place; returns the rows. Lines naming an ID no row has are left out
// (`orphans` in the second return value). `allRows`: every transactions row,
// when `rows` is only one account's -- a transfer line's other leg is on
// another account; the line gets its statement month from there (`month`), or
// legMissing when it's gone.
function attachSplits(rows, byId, ctx, allRows) {
  const seen = new Set();
  const legs = new Map();
  (allRows || rows || []).forEach((r) => { if (isSplitLegId(r.paymentId)) legs.set(r.paymentId, r); });
  (rows || []).forEach((r) => {
    const id = idKey(r.inboxId);
    if (!id || !byId || !byId.has(id)) return;
    seen.add(id);
    const res = resolveSplit(r, byId.get(id), ctx);
    const raw = byId.get(id).map((l) => ({ category: l.category, amount: l.amount, spreadWeeks: l.spreadWeeks, memo: l.memo || '', steal: !!l.steal, transferAccount: l.transferAccount || '', paymentId: l.paymentId || '' }));
    [res.lines, raw].forEach((list) => list.forEach((l) => {
      if (!l.transferAccount) return;
      const leg = legs.get(l.paymentId);
      l.month = (leg && leg.month) || null;
      l.legMissing = !leg;
    }));
    r.split = { id, lines: res.lines, error: res.error, raw };
  });
  const orphans = byId ? [...byId.keys()].filter((id) => !seen.has(id)) : [];
  return { rows, orphans };
}

function transferOut(l) {
  if (!l.transferAccount) return {};
  return {
    transferAccount: l.transferAccount,
    paymentId: l.paymentId,
    inBudget: l.inBudget === undefined ? key(l.category) !== key(TRANSFER_LABEL) : l.inBudget,
    month: l.month || null,
    legMissing: !!l.legMissing,
  };
}

// The Payment ID of a leg written for a split's transfer line?
function isSplitLegId(paymentId) {
  return String(paymentId || '').trim().split('_')[0] === SPLIT_LEG_PREFIX;
}

// A row's split as the list endpoints send it: the lines that count, or --
// when they don't add up -- the lines as typed plus the error. null when
// the row has no split. Used by transactions-list and Account detail.
function splitForList(r) {
  if (!r || !r.split) return null;
  const lines = r.split.error
    ? r.split.raw.map((l) => ({ category: l.category, amount: l.amount, spreadWeeks: l.spreadWeeks, memo: l.memo, steal: !!l.steal, ...transferOut(l) }))
    : r.split.lines.map((l) => ({ category: l.category, group: l.group, amount: l.amount, role: l.role, spreadWeeks: l.spreadWeeks, memo: l.memo, steal: !!l.steal, ...transferOut(l) }));
  return { lines, error: r.split.error };
}

// Budget view: every row with a valid split replaced by one row per line,
// each a copy of the parent with the line's type, amount, category, Kind
// and Spread Weeks. Rows without a valid split pass through untouched.
// Each line row keeps the parent's rowNumber (edit links still open the
// parent) and adds splitOf / splitLine / splitCount / splitMemo.
function expandSplitRows(rows) {
  const out = [];
  (rows || []).forEach((r) => {
    if (!r.split || r.split.error || !r.split.lines.length) { out.push(r); return; }
    const count = r.split.lines.length;
    r.split.lines.forEach((l, i) => {
      const isIn = l.direction === 'in';
      const isTransfer = l.role === 'transfer';
      // Same shape as a whole-row transfer into an investment account
      // (classifyRows in sheets.js).
      const kind = isTransfer ? (l.inBudget ? 'Variable' : 'Transfer') : (l.role === 'income' ? 'Income' : 'Variable');
      out.push({
        ...r,
        type: isIn ? 'Income' : 'Expense',
        amount: Math.abs(l.amount),
        isTransfer,
        investOut: !!l.inBudget,
        category: l.inBudget ? INVEST_LABEL : l.category,
        categoryGroup: l.inBudget ? 'Savings' : l.group,
        categoryRule: 'split',
        offset: l.role === 'offset',
        kind,
        kindRule: 'split',
        spreadWeeks: l.spreadWeeks,
        split: undefined,
        splitOf: r.rowNumber,
        splitLine: i + 1,
        splitCount: count,
        splitMemo: l.memo || (isTransfer ? `${isIn ? 'from' : 'to'} ${l.transferAccount}` : ''),
        // A split row: each line's own flag (the row's own is ignored).
        steal: !!l.steal,
      });
    });
  });
  return out;
}

// A new SPL- ID for `isoDate` (YYYY-MM-DD) that isn't in `taken`
// (a Set of upper-case IDs already used on transactions).
function newSplitId(isoDate, taken) {
  const day = String(isoDate || '').replace(/-/g, '').slice(0, 8);
  for (let n = 1; n < 1000; n += 1) {
    const id = `${SPLIT_ID_PREFIX}${day}-${String(n).padStart(2, '0')}`;
    if (!taken || !taken.has(id)) return id;
  }
  throw new Error('Ran out of split IDs for that day.');
}

module.exports = {
  SPLITS_TAB,
  SPLITS_RANGE,
  SPLIT_HEADERS,
  INBOX_ID_COLUMN,
  SPLIT_ID_PREFIX,
  SPLIT_LEG_PREFIX,
  TRANSFER_LABEL,
  INVEST_LABEL,
  MAX_LINES,
  isSplitLegId,
  parseAmount,
  parseSplitRows,
  splitBlocker,
  resolveSplit,
  attachSplits,
  splitForList,
  expandSplitRows,
  newSplitId,
};
