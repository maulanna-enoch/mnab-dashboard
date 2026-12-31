// What an installment ending buys you (Bills → Outlook, celebration).
//
// For each group of registry rows (the ones that end together in one
// month, or one paid-off installment) it compares the plan as it is with a
// plan where those rows never end:
//
//   weekly      how much bigger the weekly allowance gets: the freed-bills
//               boost (api/_lib/envelopes.js freedBillsFn) with the end
//               minus without it, at its largest over the months they
//               differ, * 12 / 52. null when the boost is off or the end gives
//               nothing (e.g. it ended before freed_bills_since_date).
//   soonerDays  days the date the hole is paid back from what's left
//               (restDate; loans follow their own installments) moves
//               earlier because of
//               the end (api/_lib/debt.js projectDebt, both runs with the
//               same hole, settings and timing; the run without the end
//               keeps paying the bill and loses its share of the boost).
//               null when either run isn't debt-free inside the horizon.
//
// Pure functions only; the endpoint is installments-summary ?action=impact.

const { projectDebt, planBillsFn } = require('./debt');
const { freedBillsFn } = require('./envelopes');
const { addMonths } = require('./bills');

const WEEKS_PER_MONTH = 52 / 12;
const SCAN_BACK = 24;
const SCAN_AHEAD = 48;
const DAY_MS = 24 * 60 * 60 * 1000;

function dayNumber(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS : null;
}

// inputs: { settings, stealsRows, billRows, isCardRow, billsFor,
//           dayToDayFor, today ('YYYY-MM-DD'), loans (applyLoans()) }
// groups: [[id, …], …] registry IDs (IB-n).
function endImpacts(inputs, groups) {
  const s = inputs.settings || {};
  const debtInputs = {
    settings: s,
    stealsRows: inputs.stealsRows,
    billRows: inputs.billRows,
    isCardRow: inputs.isCardRow,
    loans: inputs.loans,
    today: inputs.today,
    dayToDayFor: inputs.dayToDayFor,
  };
  const opts = { includeMonths: false };
  const base = projectDebt(debtInputs, opts);
  const plan = base.plan;
  const dayToDayBase = typeof s.daytoday_monthly_rp === 'number' ? s.daytoday_monthly_rp : null;
  const billsFor = inputs.billsFor || planBillsFn(inputs.billRows, inputs.isCardRow);
  const freedNow = freedBillsFn(s, dayToDayBase, billsFor, []);
  const currentMonth = String(inputs.today || '').slice(0, 7);

  const out = (groups || []).map((ids) => {
    const set = new Set(ids);
    const rows = (inputs.billRows || []).filter((r) => r.id && set.has(r.id));
    const result = { ids, amount: rows.reduce((a, r) => a + (Number(r.amount) || 0), 0), weekly: null, soonerDays: null, debtFreeWith: null, debtFreeWithout: null };
    if (!rows.length) return result;

    const keptRows = (inputs.billRows || []).map((r) => (r.id && set.has(r.id) ? { ...r, endDate: null } : r));
    const billsKept = planBillsFn(keptRows, inputs.isCardRow);
    const freedKept = freedBillsFn(s, dayToDayBase, billsKept, []);

    // Weekly boost: the most the end adds in any bill month (once every
    // row in the group has ended and the boost is on).
    let best = 0;
    for (let i = -SCAN_BACK; i <= SCAN_AHEAD; i += 1) {
      const m = addMonths(currentMonth, i);
      if (billsKept(m) === billsFor(m)) continue;
      best = Math.max(best, freedNow.forBillMonth(m) - freedKept.forBillMonth(m));
    }
    if (best > 0) result.weekly = Math.round(best / WEEKS_PER_MONTH);

    if (plan && plan.restDate) {
      const dayToDayKept = typeof inputs.dayToDayFor === 'function'
        ? (m) => inputs.dayToDayFor(m) - freedNow.forBillMonth(m) + freedKept.forBillMonth(m)
        : undefined;
      const alt = projectDebt({ ...debtInputs, billRows: keptRows, dayToDayFor: dayToDayKept }, opts);
      result.debtFreeWith = plan.restDate;
      if (alt.plan && alt.plan.restDate) {
        result.debtFreeWithout = alt.plan.restDate;
        result.soonerDays = dayNumber(alt.plan.restDate) - dayNumber(plan.restDate);
      }
    }
    return result;
  });

  return {
    on: !!(plan && plan.estimatedDate),
    debtFree: plan ? plan.estimatedDate : null,
    freedShare: typeof s.freed_bills_share_pct === 'number' ? s.freed_bills_share_pct : 0,
    groups: out,
    warnings: base.warnings,
  };
}

module.exports = { endImpacts };
