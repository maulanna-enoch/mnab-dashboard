// iPhone home-screen widget (Scriptable): GET /api/cashflow-summary?action=widget
//
// A small, read-only summary of the weekly budget for widget/mnab-widget.js:
// what's left today and this week, nothing else. Numbers come from the same
// computeWeek() result as Home's "Left this week", which the caller builds
// through fetchBudgetContext() so envelopes are taken out the same way.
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

// computeWeek(...) result -> the widget payload.
//   today: null when the daily soft budget is off, there's no allowance, or
//          the week is already over (Home hides today's ring then too).
//   week.left: null when no allowance is set (spending only).
function widgetSummary(weekResult) {
  const w = (weekResult && weekResult.week) || {};
  const left = numOrNull(w.left);
  const todayBudget = numOrNull(w.todayBudget);
  const weekOver = left !== null && left < 0;
  return {
    date: weekResult ? weekResult.today : null,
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
      available: numOrNull(w.available),
      spent: numOrNull(w.spent) || 0,
      left,
      over: weekOver,
      perDay: numOrNull(w.perDay),
    },
  };
}

module.exports = { tokenMatches, widgetSummary };
