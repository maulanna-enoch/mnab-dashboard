// iPhone home-screen widget (Scriptable): GET /api/cashflow-summary?action=widget
//
// A small, read-only summary of the weekly budget for widget/mnab-widget.js:
// what's left today and this week, plus what the bigger widget sizes show
// (streak, the next payday, envelope balances, this week's latest
// spending). Numbers come from the same computeWeek() result as Home's
// "Left this week", which the caller builds through fetchBudgetContext() so
// envelopes are taken out the same way.
//
// Auth: production sits behind Vercel Authentication, so the widget sends
// Vercel's Protection Bypass for Automation secret
// (x-vercel-protection-bypass); that's what keeps this endpoint private.
// WIDGET_TOKEN (a Vercel env var) is an optional second lock: when set,
// requests also need "Authorization: Bearer <WIDGET_TOKEN>".
// See docs/scriptable-widget.md.

const crypto = require('crypto');

function tokenMatches(header, secret = process.env.WIDGET_TOKEN || '') {
  const given = String(header || '').replace(/^Bearer\s+/i, '').trim();
  if (!secret || !given) return false;
  const a = Buffer.from(secret);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const RECENT_MAX = 7; // the large widget shows up to 7 with no envelopes
const DAY_MS = 86400000;

function addDays(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10); // UTC midnight in, UTC date out: no shift
}

function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso + 'T00:00:00Z') - Date.parse(fromIso + 'T00:00:00Z')) / DAY_MS);
}

// Envelope summary (fetchBudgetContext().envelopes) -> next payday and the
// active envelopes' balances, in the Envelopes tab's order.
function envelopeParts(envSummary, todayIso) {
  if (!envSummary) return { payday: null, envelopes: [] };
  const cycle = envSummary.cycle || null;
  let payday = null;
  if (cycle && cycle.end && todayIso) {
    const next = addDays(cycle.end, 1);
    payday = { last: cycle.payday || null, next, daysUntil: daysBetween(todayIso, next) };
  }
  const envelopes = envSummary.setupNeeded ? [] : (envSummary.envelopes || [])
    .filter((e) => e.active && e.started)
    .map((e) => ({
      name: e.name,
      kind: e.kind || null,
      balance: numOrNull(e.balance),
      available: numOrNull(e.available),
      spent: numOrNull(e.spent) || 0,
    }));
  return { payday, envelopes };
}

// computeWeek(...) result -> the widget payload.
//   today: null when the daily soft budget is off, there's no allowance, or
//          the week is already over (Home hides today's ring then too).
//   week.left: null when no allowance is set (spending only).
//   recent: this week's newest spending lines (needs includeTransactions),
//           carried spread parts left out (they were bought in an earlier week).
//   payday / envelopes: from the envelope summary, when one is passed.
function widgetSummary(weekResult, envSummary) {
  const w = (weekResult && weekResult.week) || {};
  const left = numOrNull(w.left);
  const todayBudget = numOrNull(w.todayBudget);
  const weekOver = left !== null && left < 0;
  const todayIso = weekResult ? weekResult.today : null;
  const recent = (w.transactions || [])
    .filter((l) => !l.spreadCarried)
    .slice(0, RECENT_MAX)
    .map((l) => ({ date: l.date, payee: l.payee || '', category: l.category || null, amount: l.amount }));
  return {
    date: todayIso,
    today: todayBudget === null || weekOver ? null : {
      budget: todayBudget,
      spent: numOrNull(w.spentToday) || 0,
      left: numOrNull(w.todayLeft),
      over: !!w.overToday,
    },
    week: {
      start: w.start || null,
      end: w.end || null,
      daysLeft: numOrNull(w.daysLeft),
      allowance: numOrNull(w.allowance),
      carryIn: numOrNull(w.carryIn),
      boost: numOrNull(w.boost) || 0,
      spreadOut: numOrNull(w.spreadOut) || 0,
      moved: numOrNull(w.moved) || 0,
      available: numOrNull(w.available),
      spent: numOrNull(w.spent) || 0,
      left,
      over: weekOver,
      perDay: numOrNull(w.perDay),
      nextPerDay: numOrNull(w.nextPerDay),
      envelopeSpent: numOrNull(w.envelopeSpent) || 0,
      count: numOrNull(w.transactionCount) || 0,
    },
    streak: weekResult && typeof weekResult.streak === 'number' ? weekResult.streak : 0,
    recent,
    ...envelopeParts(envSummary, todayIso),
  };
}

module.exports = { tokenMatches, widgetSummary };
