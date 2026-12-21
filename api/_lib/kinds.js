// Fixed / variable classification for `transactions` (Debt Exit plan, WS1).
//
// Every transaction has one Kind:
//   Transfer  money moving between your own accounts (Transfer flag TRUE),
//             incl. both legs of a card statement payment
//   Income    any other Income row -- unless it has a hand-picked
//             spending category (a refund, a reimbursement): then it's
//             Variable and takes its amount off that week's spending
//             (rule "offset", see api/_lib/categories.js)
//   Fixed     a bill or installment: linked to an installmentsbills row by
//             its IB-n code, or a row InstallmentsBills.gs auto-inserted
//   Variable  everything else -- day-to-day spending, card swipes included
//             on the day they happen. The weekly allowance (WS4) counts
//             only these.
//
// Rules, first match wins:
//   1. Transfer flag             -> Transfer   (rule "transfer")
//      the paying leg of a move
//      into an investment account -> Variable  (rule "invest"), or the
//                                     Kind picked by hand (Variable /
//                                     Fixed / Transfer, rule "manual")
//   2. Income                    -> Income     (rule "income")
//      with a spending category  -> Variable   (rule "offset")
//   3. Kind set by hand          -> as set     (rule "manual")
//   4. Has a Bill ID             -> Fixed      (rule "bill")
//      or Notes start "Auto-insert"           (rule "auto-insert")
//   5. Payee has a Kind on the
//      Payees tab                -> that Kind  (rule "payee")
//   6. Otherwise                 -> Variable   (rule "default")
//
// Rules 1-2 always win, even over a hand-set Kind: a hand-set "Fixed" on a
// row that later becomes a transfer leg must not keep counting as spending.
// The plan's rule list has no "manual" step; it's here so a choice made in
// the transaction form (or typed into the sheet) survives a backfill rerun.
//
// Columns on `transactions` (self-provisioned, read by header name):
//   Kind       the result above, written on every save/import/backfill
//   Kind Rule  which rule produced it. "manual" marks a hand-set Kind; a
//              Kind with a BLANK Kind Rule (typed straight into the sheet)
//              also counts as manual.
//   Source ID  the Bill ID. This column already exists: InstallmentsBills.gs
//              stamps it with the bill's permanent IB-n code on every row
//              it inserts, so WS1 reuses it rather than adding a second
//              "Bill ID" column.
//
// Readers should not trust a stored Kind blindly: classifyKind() is cheap,
// so readers recompute it from the row (keeping only a manual Kind). A
// stored auto Kind can be stale -- e.g. a payee override added after the
// row was written -- until the backfill (Kinds.gs) is rerun.
//
// The same rules live in apps-script/Kinds.gs (email import, inbox import,
// backfill). Change both together.

const KIND_COLUMN = 'Kind';
const KIND_RULE_COLUMN = 'Kind Rule';
const BILL_ID_COLUMN = 'Source ID';

const KINDS = ['Fixed', 'Variable', 'Transfer', 'Income'];
const SPENDING_KINDS = ['Fixed', 'Variable']; // the only two a person (or payee override) can pick
const BILL_ID_RE = /^IB-\d+$/;
const AUTO_INSERT_RE = /^\s*auto-insert\b/i;

function normalizeKind(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return KINDS.find((k) => k.toLowerCase() === s) || null;
}

// Only Fixed/Variable can be chosen; anything else reads as "no choice".
function normalizeSpendingKind(v) {
  const k = normalizeKind(v);
  return k && SPENDING_KINDS.includes(k) ? k : null;
}

function normalizeBillId(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  return BILL_ID_RE.test(s) ? s : null;
}

function isManualKind(storedKind, storedRule) {
  if (!normalizeSpendingKind(storedKind)) return false;
  const rule = String(storedRule == null ? '' : storedRule).trim().toLowerCase();
  return rule === '' || rule === 'manual';
}

// A transfer row's hand-picked Kind: only with Kind Rule "manual" (a
// blank rule there is the old automatic "Transfer").
function manualTransferKind(storedKind, storedRule) {
  const rule = String(storedRule == null ? '' : storedRule).trim().toLowerCase();
  if (rule !== 'manual') return null;
  const k = normalizeKind(storedKind);
  return k && k !== 'Income' ? k : null;
}

// Sets r.investOut on every row: true on the Expense leg, on a cash, bank
// or card account, of a transfer whose other leg (same Payment ID) is on an
// investment account (Accounts Type contains "invest"); false otherwise.
// A leg with no partner row falls back to its payee ("Transfer to <acct>").
// accounts: [{ name, type }]. Returns rows.
function markInvestLegs(rows, accounts) {
  const invest = new Set((accounts || [])
    .filter((a) => /invest/i.test(String(a.type || '')))
    .map((a) => normalizePayeeKey(a.name)));
  const byPid = new Map();
  (rows || []).forEach((r) => {
    if (!r.isTransfer || !r.paymentId) return;
    if (!byPid.has(r.paymentId)) byPid.set(r.paymentId, []);
    byPid.get(r.paymentId).push(r);
  });
  (rows || []).forEach((r) => {
    r.investOut = false;
    if (!invest.size || !r.isTransfer || r.type === 'Income' || invest.has(normalizePayeeKey(r.sof))) return;
    const other = (byPid.get(r.paymentId) || []).find((o) => o !== r && o.type === 'Income');
    if (other) { r.investOut = invest.has(normalizePayeeKey(other.sof)); return; }
    const m = /^\s*(?:transfer|payment)\s+to\s+(.+?)\s*$/i.exec(String(r.payee || ''));
    r.investOut = !!(m && invest.has(normalizePayeeKey(m[1])));
  });
  return rows;
}

function normalizePayeeKey(name) {
  return String(name || '').trim().toLowerCase();
}

// fields: { type, isTransfer, billId, notes, payee, storedKind, storedRule,
//           offset }
// offset: the row's classifyCategory() result had offset: true (an Income
//   row with a spending category). Callers that don't know the category
//   leave it out and an Income row reads Income, as before.
// payeeKinds: { lowercasedPayee: 'Fixed' | 'Variable' } (optional)
// Returns { kind, rule }.
// investOut: this row is the paying leg (Expense, cash/bank/card) of a
//   transfer into an investment account (markInvestLegs()). true -> rule
//   "invest"; false -> a plain transfer; undefined (a save path that didn't
//   look) -> a Kind picked by hand on a transfer row is kept as is, so it
//   gets written; readers recompute with the real flag.
function classifyKind(fields, payeeKinds) {
  const f = fields || {};
  if (f.isTransfer) {
    if (f.investOut !== false) {
      const picked = manualTransferKind(f.storedKind, f.storedRule);
      if (picked) return { kind: picked, rule: 'manual' };
    }
    if (f.investOut) return { kind: 'Variable', rule: 'invest' };
    return { kind: 'Transfer', rule: 'transfer' };
  }
  if (f.type === 'Income') return f.offset ? { kind: 'Variable', rule: 'offset' } : { kind: 'Income', rule: 'income' };
  if (isManualKind(f.storedKind, f.storedRule)) {
    return { kind: normalizeSpendingKind(f.storedKind), rule: 'manual' };
  }
  if (normalizeBillId(f.billId)) return { kind: 'Fixed', rule: 'bill' };
  if (AUTO_INSERT_RE.test(String(f.notes || ''))) return { kind: 'Fixed', rule: 'auto-insert' };
  const payeeKind = payeeKinds ? payeeKinds[normalizePayeeKey(f.payee)] : null;
  if (payeeKind) return { kind: payeeKind, rule: 'payee' };
  return { kind: 'Variable', rule: 'default' };
}

// rows: the Payees tab as fetchPayeeRows() returns it.
function payeeKindMap(payeeRows) {
  const map = {};
  (payeeRows || []).forEach((p) => {
    const k = normalizeSpendingKind(p.kind);
    if (k) map[normalizePayeeKey(p.name)] = k;
  });
  return map;
}

// The Kind to store when a row is saved through the dashboard
// (transactions-add / transactions-update). The request may carry:
//   kindManual true + kind  -> the person picked Fixed / Variable
//   kindManual false        -> the person reset it to automatic
//   neither                 -> keep whatever the row had (an inline edit,
//                              swipe-to-clear etc. never mentions Kind)
// existing: { storedKind, storedRule } of the row being edited (add: none).
const f0 = (x) => x || {};
function kindForSave(fields, request, existing, payeeKinds) {
  const req = request || {};
  const ex = existing || {};
  let storedKind = ex.storedKind || null;
  let storedRule = ex.storedRule || null;
  const picked = f0(fields).isTransfer
    ? (normalizeKind(req.kind) !== 'Income' ? normalizeKind(req.kind) : null)
    : normalizeSpendingKind(req.kind);
  if (req.kindManual === true && picked) {
    storedKind = picked;
    storedRule = 'manual';
  } else if (req.kindManual === false) {
    storedKind = null;
    storedRule = null;
  }
  return classifyKind({ ...fields, storedKind, storedRule }, payeeKinds);
}

// Bulk "Set kind" (transactions-update { action: 'setKind' }).
// rows: fetchTransactionRows() rows (needs rowNumber, type, isTransfer,
//   billId, notes, payee, storedKind, storedKindRule).
// rowNumbers: the selection. choice: 'Variable' | 'Fixed' | 'auto'.
// Returns { writes: [{ rowNumber, kind, rule }], skipped: [rowNumber],
// missing: [rowNumber] }. Income and Transfer rows are skipped -- rules 1-2
// always decide those, so a hand-set Kind there would never take effect.
function planBulkKind(rows, rowNumbers, choice, payeeKinds) {
  const pick = choice === 'auto' ? 'auto' : normalizeSpendingKind(choice);
  if (!pick) throw new Error('kind must be Variable, Fixed or auto');
  const byRow = new Map((rows || []).map((r) => [r.rowNumber, r]));
  const writes = [];
  const skipped = [];
  const missing = [];
  const seen = new Set();
  (rowNumbers || []).forEach((raw) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || seen.has(n)) return;
    seen.add(n);
    const r = byRow.get(n);
    if (!r) { missing.push(n); return; }
    // A transfer into an investment account counts like spending, so it
    // can be set too (markInvestLegs() must have run on rows).
    if ((r.isTransfer && !r.investOut) || r.type === 'Income') { skipped.push(n); return; }
    const request = pick === 'auto' ? { kindManual: false } : { kindManual: true, kind: pick };
    const { kind, rule } = kindForSave(
      { type: r.type, isTransfer: r.isTransfer, investOut: r.investOut, billId: r.billId, notes: r.notes, payee: r.payee },
      request,
      { storedKind: r.storedKind, storedRule: r.storedKindRule },
      payeeKinds,
    );
    writes.push({ rowNumber: n, kind, rule });
  });
  return { writes, skipped, missing };
}

// ── Bill suggestions for the transaction form ─────────────────────────────
// "Payee and amount match the registry": the payee names the bill (same
// name, or one contains the other as whole words) and the amount is within
// 1% or Rp 1.000 of the bill's amount, whichever is larger -- loose enough
// for a few-rupiah price drift (the Vidio IB-18 case), tight enough that two
// different bills from one merchant don't both match.
function amountsClose(a, b) {
  const x = Number(a);
  const y = Number(b);
  if (!(x > 0) || !(y > 0)) return false;
  return Math.abs(x - y) <= Math.max(y * 0.01, 1000);
}

function nameTokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function namesMatch(payee, billName) {
  const p = nameTokens(payee);
  const b = nameTokens(billName);
  if (!p || !b) return false;
  if (p === b) return true;
  const [shorter, longer] = p.length <= b.length ? [p, b] : [b, p];
  if (shorter.length < 3) return false;
  return (' ' + longer + ' ').includes(' ' + shorter + ' ');
}

// bills: [{ id, name, amount, isActive }]. Returns matching active bills,
// closest amount first.
function suggestBills(bills, { payee, amount }) {
  return (bills || [])
    .filter((b) => b.id && b.isActive && namesMatch(payee, b.name) && amountsClose(amount, b.amount))
    .sort((a, b) => Math.abs(a.amount - amount) - Math.abs(b.amount - amount));
}

module.exports = {
  KIND_COLUMN,
  KIND_RULE_COLUMN,
  BILL_ID_COLUMN,
  KINDS,
  SPENDING_KINDS,
  normalizeKind,
  normalizeSpendingKind,
  normalizeBillId,
  isManualKind,
  classifyKind,
  markInvestLegs,
  kindForSave,
  planBulkKind,
  payeeKindMap,
  amountsClose,
  namesMatch,
  suggestBills,
};
