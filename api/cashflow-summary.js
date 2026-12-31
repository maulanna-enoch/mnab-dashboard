// Home page endpoint.
//
// The Diary-based monthly Cash Flow (?month=YYYY-MM and ?action=months) was
// removed when the Diary tab was retired (Debt Exit plan); Home now runs on
// the weekly budget and the debt projection below.
//
// GET ?action=settings        -> the Settings tab, typed and defaulted
//                                (see api/_lib/settings.js). Lives here
//                                because the 12-function cap is full.
//     &fresh=1                -> no CDN cache, plus each key's cell as
//                                typed and its notes (the /settings page)
// POST ?action=settings-save   { key, value } -> writes one value into the
//                                Settings tab (saveSetting() in sheets.js);
//                                blank value = clear it (use the default).
//
// GET ?action=week            -> the weekly budget (Debt Exit WS4): this
//                                week's Variable spending, allowance +
//                                rollover, what's left, a per-day hint and
//                                the last 12 weeks. Rules in api/_lib/week.js.
//     &date=YYYY-MM-DD        -> as of that day instead of today (Jakarta)
//     &weeks=N                -> N weeks of history (default 12, max 104)
//     &transactions=0         -> leave out this week's transaction list
//   The response also has `where`: this week's spending by category and top
//   payees (the Home "Where it went" card), same as ?action=where below.
//
// GET ?action=widget          -> today's and this week's budget left (plus
//                                streak, payday, envelopes, latest spending),
//                                for the Scriptable iPhone widget
//                                (api/_lib/widget.js). When WIDGET_TOKEN
//                                is set, needs "Authorization: Bearer
//                                <WIDGET_TOKEN>".
//
// GET ?action=where           -> Where it went (Debt Exit WS8): Variable
//                                spending by category and payee for a week
//                                or calendar month, compared with the one
//                                before. Rules in api/_lib/where.js.
//     &period=week|month      -> default week
//     &offset=N               -> 0 = current (default), -1 = the one before…
//     &category=NAME          -> also that category's last 12 periods,
//                                payees and transactions, and for a
//                                month what to fund it with
//                                (detail.suggest)
//     &date=YYYY-MM-DD        -> as of that day instead of today (Jakarta)
//
// GET ?action=averages&months=3|6|12 -> average Variable spending per
//                                pay cycle by category, over the last
//                                finished cycles, grouped by the envelope
//                                that pays for each category now
//                                (api/_lib/averages.js).
// GET ?action=allowance       -> how each week's allowance is built (base,
//                                rolled over, spread income, spread
//                                expenses) for 3 weeks before the chosen
//                                week to 4 after. Rules in
//                                api/_lib/allowance.js.
//     &offset=N               -> the chosen week, 0 = this week (default)
//     &date=YYYY-MM-DD        -> as of that day instead of today (Jakarta)
//
// GET ?action=debt            -> the actual hole and debt projection (Debt
//                                Exit WS6): the hole from the Steals log, the
//                                Payoff-plan projection month by month, the
//                                debt-free month and estimated date, the same
//                                at your recent pace, and how far last week
//                                moved it. Rules in api/_lib/debt.js.
//     &date=YYYY-MM-DD        -> as of that day instead of today (Jakarta)
//     &months=N               -> months projected (default 60, max 240)
//     &pace=N                 -> weeks averaged for "at your pace" (default 4)
//     &rows=0                 -> leave out the month-by-month table
//   The response also has `split`: this month's salary - bills - day-to-day
//   = what's left toward the hole (negative = borrowing more).
//
// GET ?action=envelopes       -> envelopes (api/_lib/envelopes.js): each
//                                envelope's balance, this pay cycle's
//                                funding and spending, the day-to-day total
//                                and the weekly allowance worked out from
//                                it. Also in ?action=week as `envelopes`.
//     &date=YYYY-MM-DD        -> as of that day instead of today (Jakarta)
//
// Envelope management (the /manage page; logic in api/_lib/manage.js),
// POST with a JSON body:
//   ?action=envelope-save    { original, envelope: { name, kind,
//                             monthlyRp, amountNeeded, neededBy,
//                             startMonth, active, notes } } -- original =
//                             the current name when editing, null to add.
//                             Optional in envelope: categories [names] and
//                             newCategories [{ name, group }] -- which
//                             categories it pays for.
//   ?action=envelope-reorder { names } -- every envelope, in the new order.
//   ?action=envelope-delete  { name }
//   ?action=override-save    { envelope, month, rp, notes, originalMonth }
//   ?action=override-delete  { envelope, month }
//   ?action=move-save        { from, to, rp, notes } -- moves money between
//                             two envelopes, or an envelope and the weekly
//                             budget ("Weekly budget"), dated today.
//   ?action=move-delete      { rowNumber, original: { date, from, to, rp } }
//   What can be moved, and what each holds, is `pockets` in ?action=week and
//   ?action=envelopes; the moves made are `moves` in the envelope summary.
//
// Steals from the Future (the /steals page; logic in api/_lib/steals.js):
// GET ?action=steals          -> the Steals log as a registry (newest
//                                first), the month-by-month summary the
//                                Steals Summary tab shows, and the type and
//                                direction lists for the form.
//     &date=YYYY-MM-DD        -> as of that day instead of today (Jakarta)
// POST ?action=steal-save     { rowNumber | null, original, steal } -- add
//                                a log row (rowNumber null) or edit one.
// POST ?action=steal-delete   { rowNumber, original }
//   original = { date, direction, amount } as the page showed them; a row
//   that no longer matches is refused with 409.
const {
  fetchSettings,
  fetchClassifiedTransactionRows,
  fetchStealsRows,
  fetchStealsLog,
  fetchTransactionSteals,
  fetchInstallmentRows,
  fetchBudgetContext,
  saveSetting,
  getWriteSheetsClient,
} = require('./_lib/sheets');
const { SETTINGS_SCHEMA } = require('./_lib/settings');
const { computeWeek, jakartaToday, isoFromDay } = require('./_lib/week');
const { movePockets } = require('./_lib/envelopes');
const { projectDebt } = require('./_lib/debt');
const { computeWhere } = require('./_lib/where');
const { computeAverages } = require('./_lib/averages');
const { computeAllowance, MAX_BACK: ALLOWANCE_MAX_BACK } = require('./_lib/allowance');
const manage = require('./_lib/manage');
const steals = require('./_lib/steals');
const { withTransactionSteals } = require('./_lib/txn-steals');
const { applyLoans, isLoanType, parseBillIds, chargeDates, LOAN_TYPES } = require('./_lib/loans');
const { KIND_INSTALLMENT } = require('./_lib/bills');
const widget = require('./_lib/widget');

async function actionSettings(req, res) {
  const q = req.query || {};
  const { values, warnings, tabFound, cells } = await fetchSettings();
  const schema = {};
  Object.keys(SETTINGS_SCHEMA).forEach((k) => {
    const spec = SETTINGS_SCHEMA[k];
    schema[k] = { type: spec.type, default: spec.default, description: spec.description, label: spec.label || k, group: spec.group || 'other', optional: !!spec.optional, max: typeof spec.max === 'number' ? spec.max : null };
  });
  if (q.fresh) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ settings: values, warnings, tabFound, schema, cells, updatedAt: new Date().toISOString() });
    return;
  }
  // Short cache: an edit in the sheet should show up within a minute.
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate');
  res.status(200).json({ settings: values, warnings, tabFound, schema, updatedAt: new Date().toISOString() });
}

async function actionSettingsSave(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Use POST for ?action=settings-save' });
    return;
  }
  const b = req.body || {};
  try {
    const result = await saveSetting(getWriteSheetsClient(), b.key, b.value);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    if (err.status === 400) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
}

// The Steals form's list of installments a loan can be linked to: the ones
// still running, plus any a loan already has. `loanRow` = that loan's row.
function loanInstallments(billRows, logRows, today) {
  const taken = new Map();
  logRows.filter((r) => isLoanType(r.type) && String(r.direction).toLowerCase() === 'steal')
    .forEach((r) => parseBillIds(r.billId).forEach((id) => taken.set(id, r.rowNumber)));
  return billRows.filter((b) => b.id && b.kind === KIND_INSTALLMENT).map((b) => {
    const dates = chargeDates(b);
    const id = String(b.id).toUpperCase();
    return { id, name: b.name, sof: b.sof, amount: b.amount, active: b.isActive, dates, loanRow: taken.get(id) || null };
  }).filter((b) => b.dates.length && (b.loanRow || (b.active && b.dates[b.dates.length - 1] >= today)));
}

async function actionSteals(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  const today = q.date ? String(q.date) : isoFromDay(jakartaToday());
  const [stealLog, { values }, txSteals, billRows] = await Promise.all([fetchStealsLog(), fetchSettings(), fetchTransactionSteals(), fetchInstallmentRows()]);
  // Flagged transactions (api/_lib/txn-steals.js) join the log as steals.
  const log = stealLog || (txSteals.length ? { rows: [], columns: {} } : null);
  if (log) log.rows = log.rows.concat(txSteals);
  res.setHeader('Cache-Control', 'no-store');
  const base = {
    today,
    types: steals.STEAL_TYPES,
    directions: steals.STEAL_DIRECTIONS,
    reserveTypes: steals.RESERVE_TYPES,
    loanTypes: LOAN_TYPES,
    installments: loanInstallments(billRows, stealLog ? stealLog.rows : [], today),
    holeStartDate: values.hole_start_date || null,
    updatedAt: new Date().toISOString(),
  };
  if (!log) {
    res.status(200).json({ ...base, tabFound: false, rows: [], columns: {}, summary: null, sources: [] });
    return;
  }
  // Loans: their installments become paybacks (api/_lib/loans.js).
  const state = applyLoans(log.rows, billRows, { today });
  const opts = { today, startDate: values.hole_start_date || null };
  const sources = [...new Set(log.rows.map((r) => r.source).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  res.status(200).json({
    ...base,
    tabFound: true,
    columns: log.columns,
    rows: steals.registryRows(state.rows, opts),
    loans: state.loans,
    unlinkedLoans: state.unlinked,
    loanWarnings: state.warnings,
    summary: steals.summarizeSteals(state.rows, opts),
    sources,
  });
}

async function actionWeek(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  const ctx = await fetchBudgetContext({ asOf: q.date ? String(q.date) : undefined });
  const { settings: values, settingsWarnings, rows } = ctx;
  let result;
  let where;
  try {
    result = computeWeek(rows, values, {
      asOf: q.date ? String(q.date) : undefined,
      historyWeeks: q.weeks !== undefined ? parseInt(q.weeks, 10) : undefined,
      includeTransactions: q.transactions !== '0',
      ...ctx.weekOptions,
    });
    const w = computeWhere(rows, values, { period: 'week', asOf: q.date ? String(q.date) : undefined, topPayees: 3, ...ctx.weekOptions });
    where = { start: w.start, end: w.end, total: w.total, count: w.count, compare: w.compare, categories: w.categories, payees: w.payees, envelopes: w.envelopes };
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }
  // Same freshness as transactions-list: a new swipe should show at once.
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ...result,
    where,
    envelopes: ctx.envelopes,
    pockets: movePockets(ctx.envelopes, result.week),
    settingsWarnings,
    splitWarnings: ctx.splitWarnings,
    updatedAt: new Date().toISOString(),
  });
}

async function actionWidget(req, res) {
  if (process.env.WIDGET_TOKEN && !widget.tokenMatches(req.headers && req.headers.authorization)) {
    res.status(401).json({ error: 'Bad or missing bearer token' });
    return;
  }
  const ctx = await fetchBudgetContext();
  const result = computeWeek(ctx.rows, ctx.settings, { ...ctx.weekOptions });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...widget.widgetSummary(result, ctx.envelopes), updatedAt: new Date().toISOString() });
}

// ?action=allowance: how each week's allowance is built, for a strip of
// weeks around one (api/_lib/allowance.js). &offset=N picks the week (0 =
// this week), &date=YYYY-MM-DD sets "today".
async function actionAllowance(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  const ctx = await fetchBudgetContext({ asOf: q.date ? String(q.date) : undefined });
  let result;
  try {
    result = computeAllowance(ctx.rows, ctx.settings, {
      offset: q.offset !== undefined ? Number(q.offset) : 0,
      asOf: q.date ? String(q.date) : undefined,
      ...ctx.weekOptions,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...result, settingsWarnings: ctx.settingsWarnings, updatedAt: new Date().toISOString() });
}

async function actionWhere(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  if (q.period && !['week', 'month'].includes(String(q.period))) {
    res.status(400).json({ error: 'Invalid "period" -- expected week or month' });
    return;
  }
  // Same inputs as ?action=week, so envelope spending and the allowance
  // match the weekly budget exactly.
  const ctx = await fetchBudgetContext({ asOf: q.date ? String(q.date) : undefined });
  const { settings: values, settingsWarnings, rows } = ctx;
  let result;
  try {
    result = computeWhere(rows, values, {
      period: q.period ? String(q.period) : 'week',
      offset: q.offset !== undefined ? Number(q.offset) : 0,
      asOf: q.date ? String(q.date) : undefined,
      category: q.category ? String(q.category) : undefined,
      ...ctx.weekOptions,
      // Spent from the hole: a month counts it too (tagged).
      holeRows: ctx.holeRows,
      envelopes: ctx.envelopes && !ctx.envelopes.setupNeeded ? ctx.envelopes.envelopes : undefined,
    });
    // A week also brings its allowance view (the Allowance sheet), so the
    // page needs no second request.
    if (result.period === 'week' && !q.category && result.offset >= -ALLOWANCE_MAX_BACK) {
      result.allowanceView = computeAllowance(rows, values, {
        offset: result.offset,
        asOf: q.date ? String(q.date) : undefined,
        ...ctx.weekOptions,
      });
    }
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...result, settingsWarnings, splitWarnings: ctx.splitWarnings, updatedAt: new Date().toISOString() });
}

async function actionAverages(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  const ctx = await fetchBudgetContext({ asOf: q.date ? String(q.date) : undefined });
  let result;
  try {
    result = computeAverages(ctx.rows, {
      months: q.months !== undefined ? Number(q.months) : undefined,
      asOf: q.date ? String(q.date) : undefined,
      envelopes: (ctx.envelopes && ctx.envelopes.envelopes) || [],
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...result, splitWarnings: ctx.splitWarnings, updatedAt: new Date().toISOString() });
}

async function actionDebt(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  const today = q.date ? String(q.date) : isoFromDay(jakartaToday());
  const [ctx, logRows] = await Promise.all([
    fetchBudgetContext({ asOf: today }),
    fetchStealsRows(),
  ]);
  // Flagged transactions are steals too (api/_lib/txn-steals.js).
  const { settings: values, settingsWarnings, rows: txRows, billRows, isCardRow, dayToDayFor } = ctx;
  const { rows: stealsRows, loans, warnings: loanWarnings } = applyLoans(withTransactionSteals(logRows, ctx.stealRows), billRows, { today });

  let week = null;
  try {
    week = computeWeek(txRows, values, { asOf: today, includeTransactions: false, ...ctx.weekOptions });
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }

  const result = projectDebt(
    { settings: values, stealsRows, loans, loanWarnings, billRows, isCardRow, week, today, dayToDayFor },
    {
      months: q.months !== undefined ? parseInt(q.months, 10) : undefined,
      paceWeeks: q.pace !== undefined ? parseInt(q.pace, 10) : undefined,
      includeMonths: q.rows !== '0',
    },
  );
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...result, settingsWarnings, updatedAt: new Date().toISOString() });
}

async function actionEnvelopes(req, res) {
  const q = req.query || {};
  if (q.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(q.date))) {
    res.status(400).json({ error: 'Invalid "date" -- expected YYYY-MM-DD' });
    return;
  }
  const asOf = q.date ? String(q.date) : undefined;
  const ctx = await fetchBudgetContext({ asOf });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...ctx.envelopes, pockets: pocketsNow(ctx, asOf), settingsWarnings: ctx.settingsWarnings, updatedAt: new Date().toISOString() });
}

// What each envelope and the weekly budget hold (envelopes.js movePockets).
function pocketsNow(ctx, asOf) {
  const { week } = computeWeek(ctx.rows, ctx.settings, { asOf, includeTransactions: false, ...ctx.weekOptions });
  return movePockets(ctx.envelopes, week);
}

const MANAGE_ACTIONS = {
  'steal-save': (s, b) => steals.saveSteal(s, b),
  'steal-delete': (s, b) => steals.deleteSteal(s, b),
  'envelope-save': (s, b) => manage.saveEnvelope(s, b.original || null, b.envelope || {}),
  'envelope-reorder': (s, b) => manage.reorderEnvelopes(s, b.names),
  'envelope-delete': (s, b) => manage.deleteEnvelope(s, b.name),
  'override-save': (s, b) => manage.saveOverride(s, b),
  'override-delete': (s, b) => manage.deleteOverride(s, b),
  'move-save': async (s, b) => manage.saveMove(s, b, pocketsNow(await fetchBudgetContext())),
  'move-delete': (s, b) => manage.deleteMove(s, b),
};

async function actionManage(req, res, action) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: `Use POST for ?action=${action}` });
    return;
  }
  try {
    const result = await MANAGE_ACTIONS[action](getWriteSheetsClient(), req.body || {});
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(result);
  } catch (err) {
    if (err instanceof manage.ManageError) {
      res.status(err.status).json({ error: err.message, setupNeeded: err.setupNeeded });
      return;
    }
    throw err;
  }
}

module.exports = async (req, res) => {
  try {
    if (req.query && req.query.action === 'settings') return await actionSettings(req, res);
    if (req.query && req.query.action === 'settings-save') return await actionSettingsSave(req, res);
    if (req.query && req.query.action === 'steals') return await actionSteals(req, res);
    if (req.query && req.query.action === 'week') return await actionWeek(req, res);
    if (req.query && req.query.action === 'debt') return await actionDebt(req, res);
    if (req.query && req.query.action === 'where') return await actionWhere(req, res);
    if (req.query && req.query.action === 'averages') return await actionAverages(req, res);
    if (req.query && req.query.action === 'allowance') return await actionAllowance(req, res);
    if (req.query && req.query.action === 'widget') return await actionWidget(req, res);
    if (req.query && req.query.action === 'envelopes') return await actionEnvelopes(req, res);
    if (req.query && MANAGE_ACTIONS[req.query.action]) return await actionManage(req, res, req.query.action);
    // WS8 payday screen: rules and fetch live in api/_lib/payday.js.
    if (req.query && req.query.action === 'payday') return await require('./_lib/payday').handlePayday(req, res);

    res.status(400).json({ error: 'Unknown or missing action. Use ?action=week, ?action=widget, ?action=where, ?action=allowance, ?action=debt, ?action=envelopes, ?action=payday, ?action=steals or ?action=settings.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
