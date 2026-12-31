// Loans in the hole (Steals type Pinjaman).
//
// A loan is a Steal row of a LOAN_TYPES type. It counts in the hole like
// money taken from savings, but it's repaid differently: a fixed
// installment that already sits in Bills, not whatever is left over. So a
// loan is linked to its installment with the Steals tab's `Bill ID` column
// (IB-n, or "IB-3, IB-9" when an amount change split the bill in two), and
// its paybacks are worked out from the bill instead of being logged:
//
//   principal per payment = loan amount / number of payments
//   payments = the bill's Starts..Ends months, on its Day of month, dated on
//              or after the loan's own date
//
// Only principal counts: the rest of the installment is the loan's own
// interest. The last payment takes the rounding.
//
// Payback rows of a loan type on the Steals tab:
//   with a Bill ID        an extra payment on that loan: counts, and the
//                         schedule stops once nothing is left
//   no Bill ID, Source = a linked loan's Source
//                         an installment logged by hand before the loan was
//                         linked: `replaced`, not counted
//   anything else         counts as logged (a loan that isn't linked)
//
// A loan with no usable link still counts in the hole, and is then cleared
// from what's left, like savings.
//
// Loans ignore hole_start_date: one taken before it is still owed, and
// counting only its later paybacks would shrink the hole below the truth.
//
// The same rules live in apps-script/Steals.gs (STEALS_LOAN_PAYBACKS):
// change both together. Pure functions only.

const { isOpenEndDate } = require('./bills');

const LOAN_TYPES = ['Pinjaman'];

const pad2 = (n) => String(n).padStart(2, '0');
const norm = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
const LOAN_NORMS = new Set(LOAN_TYPES.map(norm));

function isLoanType(type) {
  return LOAN_NORMS.has(norm(type));
}

// "ib-3, IB-9" -> ['IB-3', 'IB-9']
function parseBillIds(v) {
  const found = String(v == null ? '' : v).toUpperCase().match(/\bIB-\d+\b/g) || [];
  return [...new Set(found)];
}

// Every month a bill row is charged, as 'YYYY-MM-DD' dates. [] when it has
// no fixed end.
function chargeDates(bill) {
  if (!bill || !bill.startDate || isOpenEndDate(bill.endDate)) return [];
  const out = [];
  let y = bill.startDate.getUTCFullYear();
  let m = bill.startDate.getUTCMonth();
  const last = bill.endDate.getUTCFullYear() * 12 + bill.endDate.getUTCMonth();
  while (y * 12 + m <= last && out.length < 600) {
    const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    out.push(`${y}-${pad2(m + 1)}-${pad2(Math.min(dim, bill.dayOfMonth || 1))}`);
    m += 1;
    if (m === 12) { m = 0; y += 1; }
  }
  return out;
}

// rows: Steals rows (fetchStealsLog() shape), flagged transactions included
// or not. billRows: fetchInstallmentRows(). today: 'YYYY-MM-DD'.
// Returns {
//   rows      the same rows, replaced paybacks marked `replaced: true`, plus
//             one `fromBill: true` Payback row per payment up to today
//   loans     the linked loans, oldest first: { id, ids, name, source,
//             rowNumber, date, amount, perPayment, payments, paidCount,
//             paid, left, endsOn, active, schedule: [{ date, amount }] }
//   unlinked  Steal rows of a loan type with no usable link: { rowNumber,
//             date, source, amount }
//   warnings
// }
function applyLoans(rows, billRows, { today }) {
  if (!rows) return { rows, loans: [], unlinked: [], warnings: [] }; // no Steals tab
  const list = rows;
  const bills = new Map((billRows || []).filter((b) => b.id).map((b) => [String(b.id).toUpperCase(), b]));
  const warnings = [];
  const unlinked = [];
  const groups = new Map(); // bill ID -> loan; every ID of a loan points to it
  // Steals that share a bill are one loan.
  const merge = (g, x) => {
    g.amount += x.amount;
    if (x.date < g.date) g.date = x.date;
    x.sources.forEach((s) => g.sources.add(s));
    x.ids.forEach((id) => { groups.set(id, g); if (!g.ids.includes(id)) g.ids.push(id); });
  };

  const loanSteals = list.filter((r) => isLoanType(r.type) && norm(r.direction) === 'steal' && r.date && Number(r.amount) > 0);
  loanSteals.forEach((r) => {
    const ids = parseBillIds(r.billId);
    const found = ids.map((id) => bills.get(id)).filter(Boolean);
    const hits = [...new Set(ids.map((id) => groups.get(id)).filter(Boolean))];
    if (hits.length) {
      merge(hits[0], { amount: Number(r.amount), date: r.date, sources: [norm(r.source)], ids });
      hits.slice(1).forEach((x) => merge(hits[0], x));
      return;
    }
    if (!found.length) {
      unlinked.push({ rowNumber: r.rowNumber, date: r.date, source: r.source || '', amount: Number(r.amount), lostBill: ids.join(', ') });
      return;
    }
    const loan = {
      ids, amount: Number(r.amount), date: r.date, source: r.source || '', sources: new Set([norm(r.source)]),
      rowNumber: r.rowNumber, extras: [],
    };
    ids.forEach((id) => groups.set(id, loan));
  });

  const loans = [];
  [...new Set(groups.values())].forEach((g) => {
    const found = g.ids.map((id) => bills.get(id)).filter(Boolean);
    const byMonth = new Map();
    found.forEach((b) => chargeDates(b).forEach((d) => { if (d >= g.date) byMonth.set(d.slice(0, 7), d); }));
    const dates = [...byMonth.values()].sort();
    if (!dates.length) {
      g.ids.forEach((id) => groups.delete(id));
      unlinked.push({ rowNumber: g.rowNumber, date: g.date, source: g.source, amount: g.amount, lostBill: g.ids.join(', ') });
      return;
    }
    const newest = found.slice().sort((a, b) => (b.endDate || 0) - (a.endDate || 0))[0];
    loans.push(Object.assign(g, { id: g.ids[0], name: newest.name, active: newest.isActive !== false, dates }));
  });

  const linkedSources = new Set();
  loans.forEach((g) => g.sources.forEach((s) => linkedSources.add(s)));
  const looseSources = new Set(unlinked.map((u) => norm(u.source)));
  let stray = 0;
  const out = list.map((r) => {
    if (!isLoanType(r.type) || norm(r.direction) !== 'payback' || !r.date || !(Number(r.amount) > 0)) return r;
    const ids = parseBillIds(r.billId);
    const g = ids.map((id) => groups.get(id)).find(Boolean);
    if (g) { g.extras.push({ date: r.date, amount: Number(r.amount) }); return { ...r, extraPayment: true }; }
    if (!ids.length && linkedSources.has(norm(r.source))) return { ...r, replaced: true };
    if (!looseSources.has(norm(r.source))) stray += 1;
    return r;
  });

  loans.sort((a, b) => a.date.localeCompare(b.date) || String(a.id).localeCompare(String(b.id)));
  const result = loans.map((g) => {
    const per = Math.round(g.amount / g.dates.length);
    const extras = g.extras.slice().sort((a, b) => a.date.localeCompare(b.date));
    const schedule = [];
    let left = g.amount;
    let e = 0;
    g.dates.forEach((date, i) => {
      while (e < extras.length && extras[e].date <= date) { left -= extras[e].amount; e += 1; }
      const amount = Math.max(0, i === g.dates.length - 1 ? left : Math.min(per, left));
      if (amount > 0) schedule.push({ date, amount, n: i + 1 });
      left -= amount;
    });
    const done = schedule.filter((s) => s.date <= today);
    done.forEach((s) => out.push({
      rowNumber: null, fromBill: true, loanRow: g.rowNumber, billId: g.id, date: s.date, direction: 'Payback',
      type: LOAN_TYPES[0], source: g.source || g.name, amount: s.amount, fee: 0, reason: g.name, notes: '', dueDate: null,
      paymentNo: s.n, payments: g.dates.length,
    }));
    const paid = done.reduce((a, s) => a + s.amount, 0) + extras.filter((x) => x.date <= today).reduce((a, x) => a + x.amount, 0);
    const loan = {
      id: g.id, ids: g.ids, name: g.name, source: g.source, rowNumber: g.rowNumber, date: g.date, amount: g.amount,
      perPayment: per, payments: g.dates.length, paidCount: g.dates.filter((d) => d <= today).length,
      paid, left: Math.max(0, g.amount - paid), endsOn: schedule.length ? schedule[schedule.length - 1].date : null,
      active: g.active, schedule: schedule.map(({ date, amount }) => ({ date, amount })),
    };
    if (loan.left > 0 && !loan.active) warnings.push(`${loan.id} is switched off in Bills, but its loan isn't paid off.`);
    return loan;
  });

  if (unlinked.length) warnings.push(`${unlinked.length} loan(s) aren't linked to an installment -- if Bills already has it, it's planned for twice.`);
  if (stray) warnings.push(`${stray} loan payback(s) match no loan's Source -- link them or delete them, or they may count twice.`);
  return { rows: out, loans: result, unlinked, warnings };
}

// Scheduled principal still to come, of loans whose bill is on: what the
// installments in Bills will take off the hole. [{ date, amount }]
function upcomingPrincipal(loans, today) {
  const out = [];
  (loans || []).filter((l) => l.active).forEach((l) => l.schedule.forEach((s) => { if (s.date > today) out.push(s); }));
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = { LOAN_TYPES, isLoanType, parseBillIds, chargeDates, applyLoans, upcomingPrincipal };
