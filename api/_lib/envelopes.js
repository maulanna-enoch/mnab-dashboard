// Envelopes: money set aside each payday for spending that is irregular but
// big (groceries), and sinking funds for rare known costs (school fees,
// Lebaran). Debt Exit plan follow-up to WS4, Dec 2026.
//
// Everything is configured in the Google Sheet, nothing here is hard-coded:
//
//   `Envelopes` tab, one row per envelope, read by header name:
//     Envelope        name, e.g. Groceries
//     Kind            Monthly (default) or Sinking
//     Monthly Rp      Monthly: put in every payday
//     Amount needed   Sinking: the total needed…
//     Needed by       …by this month (e.g. Jul 2027)
//     Start month     payday month funding starts (e.g. Nov 2026 = the
//                     25 Nov payday). Blank = the current pay cycle, with
//                     a warning (it would move every month).
//     Active          checkbox; unticked = switched off
//     Notes           free text
//   `Envelope overrides` tab: Envelope, Payday month, Rp, Notes. Replaces
//     one envelope's funding for one pay cycle (e.g. bigger groceries in
//     the Lebaran month). Optional.
//   `Envelope` column on the `Categories` tab: which envelope a category's
//     spending comes out of. Blank = the weekly allowance, as before. One
//     category, at most one envelope.
//   `daytoday_monthly_rp` on the `Settings` tab: the day-to-day total per
//     month, weekly allowance + envelopes together.
//
// Rules:
//   - Pay cycles run from the 25th (PAYROLL_DAY, as in bills-page.js and
//     morning.js) to the 24th, named after the month of their payday:
//     cycle "2026-11" = 25 Nov – 24 Dec. Each envelope is funded once per
//     cycle, on its payday.
//   - Funding: an override for that cycle if there is one; else Monthly Rp;
//     for a Sinking fund, what's still missing / paydays left before the
//     Needed by month, never below 0, and 0 from Needed by on. Missing =
//     Amount needed - what's been put in so far (sinkingMissing()), so money
//     already spent from the fund isn't asked for twice; once spending
//     passes Amount needed, the spending is the amount to reach. Amount
//     needed is one cost: the next one gets a fund of its own.
//   - Spending: Variable lines (api/_lib/week.js variableLines(), so
//     refunds count negative)
//     whose category maps to an active envelope, dated on or after that
//     envelope's first payday. Earlier spending stays in the weekly budget
//     it was already counted in.
//   - Balance = everything funded - everything spent since the start.
//     Leftover carries to the next cycle; an overspent envelope goes
//     negative and the next fundings fill the gap first. It never takes
//     from the weekly allowance.
//   - An envelope that isn't fully filled in (no Monthly Rp, or a Sinking
//     fund without Amount needed / Needed by) is left switched off with a
//     warning, so a half-typed row never moves spending out of the week.
//   - Weekly allowance: when daytoday_monthly_rp is set,
//       weekly = (daytoday_monthly_rp - envelope funding of that week's
//                 pay cycle) * 12 / 52, rounded, never below 0
//     for every week (a week belongs to the cycle of its first day), so
//     weeks before the first envelope keep the whole total. When it's
//     blank, weekly_allowance_rp is used as typed and envelopes come on
//     top of it (with a warning).
//   - Freed bills (Dec 2026): with freed_bills_share_pct and
//     freed_bills_since_date set, the day-to-day total grows as bills and
//     installments end:
//       freed(m)    = share * max(0, bills(since month) - bills(m))
//       day-to-day  = daytoday_monthly_rp + freed(m)
//     bills(m) is the installmentsbills registry with the debt projection's
//     timing (api/_lib/debt.js planBillsFn: what's paid in month m; a card
//     bill stops in its "first statement free" month). A pay cycle pays the
//     bills of the month after its payday (the 25 Nov payday pays what's
//     due 1-24 Dec), so cycle C uses freed(C + 1), and the debt projection,
//     which runs on bill months, uses freed(m). Months before the since
//     month get nothing, so past weeks don't change when it's switched on.
//     A new bill that pushes the total above the since month's never
//     shrinks the budget below daytoday_monthly_rp. The rest of what's
//     freed stays in "left for the hole". Needs daytoday_monthly_rp;
//     ignored (with a warning) without it.
//   - Moves (Dec 2026): money moved by hand between two pockets, an envelope
//     or the weekly budget, one dated row each on the `Envelope moves` tab:
//     Date, From, To, Rp, Notes ("Weekly budget" = this week's allowance).
//     A move counts in the pay cycle, or the budget week, of its Date; a
//     date still ahead waits. Unlike an override it never touches funding,
//     so no other week's allowance changes. It only moves money around: a
//     week it paid for still counts as kept. A Sinking fund asks for what's
//     missing over the paydays that are left, so taking from it raises
//     those. An envelope that's switched off or hadn't started on that date
//     counts as the weekly budget, which is where its money and spending
//     are, so the total stays the same.
//   - The debt projection's day-to-day spending is day-to-day(month) above,
//     month by month, or weekly_allowance_rp * 52 / 12 + this cycle's
//     envelope funding.
//
// Pure functions only, no Sheets API. Reads are in sheets.js
// (fetchEnvelopeTabs / fetchBudgetContext); the one-tap setup that creates
// the tabs is setupEnvelopes() in sheets.js.

const { parseRupiah } = require('./settings');
const { variableLines, jakartaToday, isoFromDay, dayFromIso } = require('./week');

const ENVELOPES_TAB = 'Envelopes';
const OVERRIDES_TAB = 'Envelope overrides';
const ENVELOPE_COLUMN = 'Envelope';
const ENVELOPE_HEADERS = ['Envelope', 'Kind', 'Monthly Rp', 'Amount needed', 'Needed by', 'Start month', 'Active', 'Notes'];
const OVERRIDE_HEADERS = ['Envelope', 'Payday month', 'Rp', 'Notes'];
const MOVES_TAB = 'Envelope moves';
const MOVE_HEADERS = ['Date', 'From', 'To', 'Rp', 'Notes'];
// The weekly budget's name in a move's From / To. No envelope can take it.
const WEEKLY_POCKET = 'Weekly budget';
const KIND_MONTHLY = 'Monthly';
const KIND_SINKING = 'Sinking';
const PAYROLL_DAY = 25;
const WEEKS_PER_MONTH = 52 / 12;

const MONTHS_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad2 = (n) => String(n).padStart(2, '0');

function norm(s) {
  return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
}
function isBlank(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

// 'YYYY-MM' arithmetic.
function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${pad2((t % 12) + 1)}`;
}
function monthDiff(from, to) {
  const [y1, m1] = from.split('-').map(Number);
  const [y2, m2] = to.split('-').map(Number);
  return (y2 - y1) * 12 + (m2 - m1);
}

// A month cell -> 'YYYY-MM', or undefined. Accepts a Sheets date serial
// (any day of the month), 'YYYY-MM', 'YYYY-MM-DD', 'Nov 2026' /
// 'November 2026', 'mm/yyyy' and 'dd/mm/yyyy' (the sheet's en_GB order).
function parseMonth(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
  }
  const s = String(v == null ? '' : v).trim();
  let m;
  const ok = (y, mo) => (mo >= 1 && mo <= 12 && y >= 2000 && y <= 2100 ? `${y}-${pad2(mo)}` : undefined);
  if ((m = s.match(/^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/))) return ok(Number(m[1]), Number(m[2]));
  if ((m = s.match(/^(\d{1,2})\/(\d{4})$/))) return ok(Number(m[2]), Number(m[1]));
  if ((m = s.match(/^\d{1,2}\/(\d{1,2})\/(\d{4})$/))) return ok(Number(m[2]), Number(m[1]));
  if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/))) {
    const i = MONTHS_SHORT.indexOf(m[1].slice(0, 3).toLowerCase());
    return i < 0 ? undefined : ok(Number(m[2]), i + 1);
  }
  return undefined;
}

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS_SHORT[m - 1][0].toUpperCase()}${MONTHS_SHORT[m - 1].slice(1)} ${y}`;
}

function parseKind(v) {
  const s = norm(v);
  if (!s || s === 'monthly' || s === 'month') return KIND_MONTHLY;
  if (s === 'sinking' || s === 'sinking fund' || s === 'sinking funds') return KIND_SINKING;
  return undefined;
}

// Blank counts as active, so a row typed without the checkbox still works.
function parseActive(v) {
  if (isBlank(v)) return true;
  if (typeof v === 'boolean') return v;
  const s = norm(v);
  if (['false', 'no', 'n', 'off', '0'].includes(s)) return false;
  return true;
}

// Pay cycle of a day number: the month of the last payday on or before it.
function cycleOfDay(day) {
  const d = new Date(day * 86400000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const ym = `${y}-${pad2(m)}`;
  return d.getUTCDate() >= PAYROLL_DAY ? ym : addMonths(ym, -1);
}
function paydayOf(ym) {
  return dayFromIso(`${ym}-${pad2(PAYROLL_DAY)}`);
}
function cycleRange(ym) {
  return { payday: isoFromDay(paydayOf(ym)), end: isoFromDay(paydayOf(addMonths(ym, 1)) - 1) };
}

// Values with the header row first -> column index by header name.
function headerIndex(values) {
  const idx = {};
  ((values && values[0]) || []).forEach((h, i) => {
    const k = norm(h);
    if (k && idx[k] === undefined) idx[k] = i;
  });
  return idx;
}

// `Envelopes` tab values (header row first). Returns { envelopes, warnings }.
// Every row comes back, with `active` false (and `inactiveReason`) when it
// can't be used yet, so the page can still list it.
function parseEnvelopeRows(values, options = {}) {
  const warnings = [];
  const envelopes = [];
  const idx = headerIndex(values);
  const col = (name) => idx[norm(name)];
  if (col('Envelope') === undefined) {
    if (values && values.length) warnings.push(`The "${ENVELOPES_TAB}" tab has no "Envelope" column.`);
    return { envelopes, warnings };
  }
  const get = (row, name) => (col(name) === undefined ? undefined : row[col(name)]);
  const seen = new Map();
  (values || []).slice(1).forEach((row, i) => {
    const rowNumber = i + 2;
    const name = String(get(row, 'Envelope') == null ? '' : get(row, 'Envelope')).trim().replace(/\s+/g, ' ');
    if (!name) return;
    const key = norm(name);
    if (seen.has(key)) {
      warnings.push(`Envelope "${name}" appears twice (rows ${seen.get(key)} and ${rowNumber}) -- using row ${seen.get(key)}.`);
      return;
    }
    seen.set(key, rowNumber);
    const env = {
      name,
      rowNumber,
      kind: KIND_MONTHLY,
      monthlyRp: null,
      amountNeeded: null,
      neededBy: null,
      startMonth: null,
      active: parseActive(get(row, 'Active')),
      inactiveReason: null,
      notes: String(get(row, 'Notes') == null ? '' : get(row, 'Notes')).trim(),
    };
    if (!env.active) env.inactiveReason = 'switched off';
    const off = (reason, warn) => {
      if (env.active) { env.active = false; env.inactiveReason = reason; }
      if (warn) warnings.push(warn);
    };

    const kind = parseKind(get(row, 'Kind'));
    if (kind === undefined) off('unknown kind', `${name} (row ${rowNumber}): Kind "${get(row, 'Kind')}" isn't Monthly or Sinking -- switched off.`);
    else env.kind = kind;

    const rp = (field) => {
      const raw = get(row, field);
      if (isBlank(raw)) return null;
      const n = parseRupiah(raw);
      if (n === undefined) warnings.push(`${name} (row ${rowNumber}): couldn't read ${field} "${raw}" as rupiah.`);
      return n === undefined ? null : n;
    };
    env.monthlyRp = rp('Monthly Rp');
    env.amountNeeded = rp('Amount needed');
    const neededRaw = get(row, 'Needed by');
    if (!isBlank(neededRaw)) {
      env.neededBy = parseMonth(neededRaw) || null;
      if (!env.neededBy) warnings.push(`${name} (row ${rowNumber}): couldn't read Needed by "${neededRaw}" as a month.`);
    }
    const startRaw = get(row, 'Start month');
    if (!isBlank(startRaw)) {
      env.startMonth = parseMonth(startRaw) || null;
      if (!env.startMonth) warnings.push(`${name} (row ${rowNumber}): couldn't read Start month "${startRaw}" as a month.`);
    }

    if (env.active && env.kind === KIND_MONTHLY && !(env.monthlyRp > 0)) {
      off('needs Monthly Rp', `${name}: fill in Monthly Rp on the ${ENVELOPES_TAB} tab to switch it on.`);
    }
    if (env.active && env.kind === KIND_SINKING && (!(env.amountNeeded > 0) || !env.neededBy)) {
      off('needs Amount needed and Needed by', `${name}: a Sinking fund needs Amount needed and Needed by to switch on.`);
    }
    if (env.active && !env.startMonth) {
      env.startMonth = options.currentCycle || null;
      warnings.push(`${name}: Start month is blank -- counting from this pay cycle (${options.currentCycle ? monthLabel(options.currentCycle) : '?'}). Type a month so it doesn't move.`);
    }
    envelopes.push(env);
  });
  return { envelopes, warnings };
}

// `Envelope overrides` values -> Map('envelope|YYYY-MM' -> Rp).
function parseOverrideRows(values, envelopeNames) {
  const warnings = [];
  const map = new Map();
  if (!values || !values.length) return { overrides: map, warnings };
  const idx = headerIndex(values);
  const cName = idx[norm('Envelope')];
  const cMonth = idx[norm('Payday month')];
  const cRp = idx[norm('Rp')];
  if (cName === undefined || cMonth === undefined || cRp === undefined) {
    warnings.push(`The "${OVERRIDES_TAB}" tab needs Envelope, Payday month and Rp columns -- overrides ignored.`);
    return { overrides: map, warnings };
  }
  const known = new Set((envelopeNames || []).map(norm));
  values.slice(1).forEach((row, i) => {
    const rowNumber = i + 2;
    const name = norm(row[cName]);
    if (!name) return;
    const month = parseMonth(row[cMonth]);
    const rp = isBlank(row[cRp]) ? undefined : parseRupiah(row[cRp]);
    if (!known.has(name)) { warnings.push(`${OVERRIDES_TAB} row ${rowNumber}: no envelope called "${row[cName]}".`); return; }
    if (!month) { warnings.push(`${OVERRIDES_TAB} row ${rowNumber}: couldn't read Payday month "${row[cMonth]}".`); return; }
    if (rp === undefined) { warnings.push(`${OVERRIDES_TAB} row ${rowNumber}: couldn't read Rp "${row[cRp]}".`); return; }
    const key = `${name}|${month}`;
    if (map.has(key)) { warnings.push(`${OVERRIDES_TAB} row ${rowNumber}: a second override for ${row[cName]} ${monthLabel(month)} -- using the first.`); return; }
    map.set(key, rp);
  });
  return { overrides: map, warnings };
}

// `Categories` tab values (header row first) -> Map(normalised category ->
// envelope name) for active envelopes. Warns about unknown or switched-off
// envelope names so a typo never silently does nothing.
function parseCategoryEnvelopes(values, envelopes) {
  const warnings = [];
  const map = new Map();
  if (!values || !values.length) return { map, warnings, columnFound: false };
  const idx = headerIndex(values);
  const cEnv = idx[norm(ENVELOPE_COLUMN)];
  const cName = idx[norm('Name')] !== undefined ? idx[norm('Name')] : 0;
  if (cEnv === undefined) return { map, warnings, columnFound: false };
  const byName = new Map((envelopes || []).map((e) => [norm(e.name), e]));
  values.slice(1).forEach((row) => {
    const cat = String(row[cName] == null ? '' : row[cName]).trim();
    const envName = norm(row[cEnv]);
    if (!cat || !envName) return;
    const env = byName.get(envName);
    if (!env) { warnings.push(`Category "${cat}" points to envelope "${row[cEnv]}", which isn't on the ${ENVELOPES_TAB} tab.`); return; }
    if (!env.active) return; // the envelope's own warning says why
    map.set(norm(cat), env.name);
  });
  return { map, warnings, columnFound: true };
}

// A Date cell -> day number, or null: a Sheets serial, 'YYYY-MM-DD' or
// 'dd/mm/yyyy'.
function parseDay(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.floor(v) - 25569 : null;
  const s = String(v == null ? '' : v).trim();
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return dayFromIso(m ? `${m[3]}-${pad2(m[2])}-${pad2(m[1])}` : s);
}

// `Envelope moves` values (header first) -> { moves, warnings }, in sheet
// order. Each: { rowNumber, day, date, from, to, rp, notes }, with from / to
// the envelope's own spelling, or WEEKLY_POCKET. A row that can't be read is
// left out whole (both sides), so a typo never makes or loses money.
function parseMoveRows(values, envelopeNames) {
  const moves = [];
  const warnings = [];
  if (!values || values.length < 2) return { moves, warnings };
  const idx = headerIndex(values);
  const col = {};
  MOVE_HEADERS.forEach((h) => { col[h] = idx[norm(h)]; });
  if (['Date', 'From', 'To', 'Rp'].some((h) => col[h] === undefined)) {
    warnings.push(`The "${MOVES_TAB}" tab needs Date, From, To and Rp columns -- moves ignored.`);
    return { moves, warnings };
  }
  const names = new Map([WEEKLY_POCKET].concat(envelopeNames || []).map((n) => [norm(n), n]));
  values.slice(1).forEach((row, i) => {
    const rowNumber = i + 2;
    if (['From', 'To', 'Rp'].every((h) => isBlank(row[col[h]]))) return;
    const skip = (why) => warnings.push(`${MOVES_TAB} row ${rowNumber}: ${why} -- ignored.`);
    const from = names.get(norm(row[col.From]));
    const to = names.get(norm(row[col.To]));
    if (!from || !to) { skip(`no envelope called "${String((from ? row[col.To] : row[col.From]) || '')}"`); return; }
    if (from === to) { skip('From and To are the same'); return; }
    const day = parseDay(row[col.Date]);
    if (day === null) { skip(`couldn't read Date "${row[col.Date]}"`); return; }
    const rp = isBlank(row[col.Rp]) ? undefined : parseRupiah(row[col.Rp]);
    if (!(rp > 0)) { skip(`couldn't read Rp "${row[col.Rp]}"`); return; }
    const notes = col.Notes === undefined || row[col.Notes] == null ? '' : String(row[col.Notes]).trim();
    moves.push({ rowNumber, day, date: isoFromDay(day), from, to, rp: Math.round(rp), notes });
  });
  return { moves, warnings };
}

// What a Sinking fund still has to be given. saved = everything put in so
// far (funding + moves) = balance + spent. Spent early or not, it counts
// towards the amount needed; an overspend is made up too. Same rule in
// public/shared/envelope-move.js.
function sinkingMissing(amountNeeded, balance, spentTotal) {
  return Math.max(0, Math.max(amountNeeded, spentTotal) - (balance + spentTotal));
}

// What money can be moved between: the weekly budget (when it has an
// allowance) and every running envelope, with what each holds now. The page
// and the move-save check both use it.
// summary: applyEnvelopes().summary; week: computeWeek().week.
function movePockets(summary, week) {
  if (!summary || summary.setupNeeded) return [];
  const out = [];
  if (week && typeof week.left === 'number') out.push({ name: WEEKLY_POCKET, weekly: true, balance: week.left });
  (summary.envelopes || []).filter((e) => e.active && e.started).forEach((e) => {
    out.push({
      name: e.name,
      weekly: false,
      balance: e.balance,
      // A Sinking fund's next paydays make up for a move: what the page
      // needs to say by how much.
      ...(e.kind === KIND_SINKING ? { sinking: { amountNeeded: e.amountNeeded, spentTotal: e.spentTotal, neededBy: e.neededBy, paydaysAfter: Math.max(0, monthDiff(summary.cycle.month, e.neededBy) - 1) } } : {}),
    });
  });
  return out;
}

// Runs every active envelope from its start cycle to `currentCycle`.
// movedBy: Map(cycle -> net Rp moved in) for this envelope.
function runEnvelope(env, lines, overrides, currentCycle, movedBy) {
  const cycles = [];
  if (!env.active || !env.startMonth) return { cycles, balance: 0, spentTotal: 0 };
  const startDay = paydayOf(env.startMonth);
  const mine = lines.filter((l) => l.envelope === env.name && l.day >= startDay);
  const spentBy = new Map();
  mine.forEach((l) => {
    const c = cycleOfDay(l.day);
    spentBy.set(c, (spentBy.get(c) || 0) + l.amount);
  });
  let balance = 0;
  let spentTotal = 0;
  for (let c = env.startMonth; monthDiff(c, currentCycle) >= 0; c = addMonths(c, 1)) {
    const carryIn = balance;
    const ov = overrides.get(`${norm(env.name)}|${c}`);
    let funded;
    let monthsLeft = null;
    if (ov !== undefined) funded = ov;
    else if (env.kind === KIND_MONTHLY) funded = env.monthlyRp;
    else {
      monthsLeft = monthDiff(c, env.neededBy);
      funded = monthsLeft > 0 ? Math.ceil(sinkingMissing(env.amountNeeded, balance, spentTotal) / monthsLeft) : 0;
    }
    const spent = spentBy.get(c) || 0;
    const moved = (movedBy && movedBy.get(c)) || 0;
    balance = carryIn + funded + moved - spent;
    spentTotal += spent;
    cycles.push({ cycle: c, carryIn, funded, overridden: ov !== undefined, moved, spent, balance, monthsLeft });
  }
  return { cycles, balance, spentTotal };
}

const MAX_MOVES_LISTED = 100;
function stripDay(line) {
  const { day, ...rest } = line;
  return rest;
}

// Freed bills -> { forBillMonth(m), forCycle(c), summary(currentCycle,
// funding) }. Both are 0 when switched off. Rounded to whole rupiah.
const FREED_LOOKAHEAD_MONTHS = 36;
function freedBillsFn(s, dayToDay, billsFor, warnings) {
  const share = typeof s.freed_bills_share_pct === 'number' ? s.freed_bills_share_pct : 0;
  const since = typeof s.freed_bills_since_date === 'string' ? s.freed_bills_since_date.slice(0, 7) : null;
  const off = (reason) => ({
    forBillMonth: () => 0,
    forCycle: () => 0,
    summary: () => ({ on: false, share, sinceMonth: since, reason }),
  });
  if (!(share > 0)) return off(null);
  if (dayToDay === null) {
    warnings.push('freed_bills_share_pct needs daytoday_monthly_rp -- no freed-bills boost.');
    return off('needs daytoday_monthly_rp');
  }
  if (!since) {
    warnings.push('freed_bills_share_pct is set but freed_bills_since_date isn\'t -- no freed-bills boost yet.');
    return off('needs freed_bills_since_date');
  }
  if (typeof billsFor !== 'function') return off('bills not available');
  const baseline = billsFor(since);
  const cache = new Map();
  const forBillMonth = (m) => {
    if (!m || m < since) return 0;
    if (!cache.has(m)) cache.set(m, Math.round(share * Math.max(0, baseline - billsFor(m))));
    return cache.get(m);
  };
  const forCycle = (cycle) => forBillMonth(addMonths(cycle, 1));
  const summary = (currentCycle, funding) => {
    const weekly = (extra) => Math.max(0, Math.round((dayToDay + extra - funding) / WEEKS_PER_MONTH));
    // The paydays ahead where the boost changes, with the weekly allowance
    // they'd give at this cycle's envelope funding.
    const upcoming = [];
    let prev = forCycle(currentCycle);
    for (let i = 1; i <= FREED_LOOKAHEAD_MONTHS; i += 1) {
      const c = addMonths(currentCycle, i);
      const x = forCycle(c);
      if (x !== prev) {
        upcoming.push({ cycle: c, payday: cycleRange(c).payday, bills: billsFor(addMonths(c, 1)), extra: x, weekly: weekly(x) });
        prev = x;
      }
    }
    const now = forCycle(currentCycle);
    return {
      on: true,
      share,
      sinceMonth: since,
      sinceLabel: monthLabel(since),
      baselineBills: baseline,
      billsNow: billsFor(addMonths(currentCycle, 1)),
      extraNow: now,
      weeklyNow: weekly(now),
      upcoming,
    };
  };
  return { forBillMonth, forCycle, summary };
}

// The whole envelope picture plus what the weekly budget needs from it.
//
// inputs: {
//   settings        parseSettings().values
//   envelopeValues  `Envelopes` tab (header first), null = tab missing
//   overrideValues  `Envelope overrides` tab, null = missing
//   moveValues      `Envelope moves` tab, null = missing (no moves yet)
//   categoryValues  `Categories` tab A1:Z (header first), null = missing
//   rows            fetchClassifiedTransactionRows()
//   billsFor        (month 'YYYY-MM') -> bills that month (debt.js
//                   planBillsFn), optional: without it there's no freed-
//                   bills boost
// }
// options: { nowMs, asOf ('YYYY-MM-DD') }
//
// Returns {
//   settings      a copy of settings with weekly_allowance_rp derived (when
//                 daytoday_monthly_rp is set), day_to_day_monthly_rp and
//                 envelope_funding_monthly_rp, for computeWeek/projectDebt
//   weekOptions   { envelopeOf(line), allowanceFor(weekStartDay), moves } for
//                 computeWeek
//   fundingFor    (cycle 'YYYY-MM') -> envelope funding that cycle
//   dayToDayFor   (bill month) -> day-to-day total, freed bills included,
//                 for the debt projection (month m = the cycle paid on the
//                 25th of m - 1); null without daytoday_monthly_rp.
//   summary       for the page: envelopes, totals, warnings, setup state
// }
function applyEnvelopes(inputs, options = {}) {
  const s = { ...(inputs.settings || {}) };
  const warnings = [];
  let today = jakartaToday(options.nowMs);
  if (options.asOf) {
    const d = dayFromIso(options.asOf);
    if (d !== null) today = d;
  }
  const currentCycle = cycleOfDay(today);
  const dayToDay = typeof s.daytoday_monthly_rp === 'number' ? s.daytoday_monthly_rp : null;
  const typedWeekly = typeof s.weekly_allowance_rp === 'number' ? s.weekly_allowance_rp : null;

  const tabFound = inputs.envelopeValues !== null && inputs.envelopeValues !== undefined;
  const parsed = tabFound ? parseEnvelopeRows(inputs.envelopeValues, { currentCycle }) : { envelopes: [], warnings: [] };
  parsed.warnings.forEach((w) => warnings.push(w));
  const ov = parseOverrideRows(inputs.overrideValues, parsed.envelopes.map((e) => e.name));
  ov.warnings.forEach((w) => warnings.push(w));
  const cats = parseCategoryEnvelopes(inputs.categoryValues, parsed.envelopes);
  cats.warnings.forEach((w) => warnings.push(w));
  if (tabFound && !cats.columnFound) warnings.push(`The Categories tab has no "${ENVELOPE_COLUMN}" column -- no spending goes to envelopes yet. Tap Set up envelopes on Home to add it.`);

  const active = parsed.envelopes.filter((e) => e.active);
  const activeWithCats = new Set([...cats.map.values()]);
  active.forEach((e) => {
    if (!activeWithCats.has(e.name)) warnings.push(`${e.name}: no category points to it yet -- set "${e.name}" in the ${ENVELOPE_COLUMN} column of the Categories tab.`);
  });

  const envelopeOfCategory = (cat) => (cat ? cats.map.get(norm(cat)) || null : null);
  const startDayOf = new Map(active.map((e) => [e.name, paydayOf(e.startMonth)]));
  // A Variable line's envelope, or null when it stays in the weekly budget.
  const envelopeOf = (line) => {
    const env = envelopeOfCategory(line.category);
    if (!env) return null;
    return line.day >= startDayOf.get(env) ? env : null;
  };

  const { lines } = variableLines(inputs.rows || []);
  const envLines = [];
  lines.forEach((l) => {
    const env = envelopeOf(l);
    if (env) envLines.push({ ...l, envelope: env });
  });

  // Moves up to today: each side is an envelope that's running on that
  // date, or else the weekly budget.
  const parsedMoves = parseMoveRows(inputs.moveValues, parsed.envelopes.map((e) => e.name));
  parsedMoves.warnings.forEach((w) => warnings.push(w));
  const movedBy = new Map(active.map((e) => [e.name, new Map()]));
  const weeklyMoves = []; // { rowNumber, day, date, amount (+ in, - out), envelope, notes }
  parsedMoves.moves.filter((m) => m.day <= today).forEach((m) => {
    const running = (name) => startDayOf.has(name) && m.day >= startDayOf.get(name);
    const from = running(m.from);
    const to = running(m.to);
    const cycle = cycleOfDay(m.day);
    const add = (name, rp) => { const by = movedBy.get(name); by.set(cycle, (by.get(cycle) || 0) + rp); };
    if (from) add(m.from, -m.rp);
    if (to) add(m.to, m.rp);
    if (from !== to) weeklyMoves.push({ rowNumber: m.rowNumber, day: m.day, date: m.date, amount: from ? m.rp : -m.rp, envelope: from ? m.from : m.to, notes: m.notes });
  });

  const runs = new Map(active.map((e) => [e.name, runEnvelope(e, envLines, ov.overrides, currentCycle, movedBy.get(e.name))]));
  const fundingByCycle = new Map();
  runs.forEach((r) => r.cycles.forEach((c) => fundingByCycle.set(c.cycle, (fundingByCycle.get(c.cycle) || 0) + c.funded)));
  const fundingNow = fundingByCycle.get(currentCycle) || 0;

  // Freed bills: extra day-to-day money per cycle as bills end.
  const freed = freedBillsFn(s, dayToDay, inputs.billsFor, warnings);
  const dayToDayForCycle = (cycle) => dayToDay + freed.forCycle(cycle);
  const dayToDayFor = dayToDay === null ? null : (billMonth) => dayToDay + freed.forBillMonth(billMonth);

  // Weekly allowance per week, from the cycle its first day falls in.
  // Cycles after this one aren't run yet: they're expected to fund what
  // this one does, so a week ahead (the allowance view, a future week in
  // Where it went) doesn't get the whole day-to-day total.
  const fundingForWeekly = (cycle) => (fundingByCycle.has(cycle) || cycle < currentCycle ? (fundingByCycle.get(cycle) || 0) : fundingNow);
  let allowanceFor = null;
  // The parts of a week's allowance: { cycle, dayToDay, envelopes, weekly }.
  let allowanceInfo = null;
  if (dayToDay !== null) {
    const weeklyFor = (cycle) => Math.max(0, Math.round((dayToDayForCycle(cycle) - fundingForWeekly(cycle)) / WEEKS_PER_MONTH));
    allowanceFor = (weekStartDay) => weeklyFor(cycleOfDay(weekStartDay));
    allowanceInfo = (weekStartDay) => {
      const cycle = cycleOfDay(weekStartDay);
      return { cycle, dayToDay: dayToDayForCycle(cycle), envelopes: fundingForWeekly(cycle), weekly: weeklyFor(cycle) };
    };
    s.weekly_allowance_rp = weeklyFor(currentCycle);
    if (dayToDayForCycle(currentCycle) < fundingNow) warnings.push('Envelopes take more than the day-to-day total this pay cycle -- the weekly allowance is 0.');
    if (typedWeekly !== null && typedWeekly !== s.weekly_allowance_rp) {
      warnings.push('weekly_allowance_rp is ignored while daytoday_monthly_rp is set -- the weekly allowance is worked out from the day-to-day total.');
    }
  } else if (fundingNow > 0) {
    warnings.push('daytoday_monthly_rp is not set -- envelope money comes on top of weekly_allowance_rp. Set it so envelopes come out of one total.');
  }
  s.envelope_funding_monthly_rp = fundingNow;
  s.day_to_day_monthly_rp = dayToDay !== null
    ? dayToDayForCycle(currentCycle)
    : (typedWeekly !== null ? Math.round(typedWeekly * WEEKS_PER_MONTH) + fundingNow : null);

  const cur = cycleRange(currentCycle);
  const envelopes = parsed.envelopes.map((e) => {
    const out = {
      name: e.name,
      kind: e.kind,
      active: e.active,
      inactiveReason: e.inactiveReason,
      notes: e.notes,
      monthlyRp: e.monthlyRp,
      amountNeeded: e.amountNeeded,
      neededBy: e.neededBy,
      startMonth: e.startMonth,
      categories: [...cats.map.entries()].filter(([, env]) => env === e.name).map(([c]) => c),
    };
    if (!e.active) return out;
    const r = runs.get(e.name);
    const now = r.cycles[r.cycles.length - 1] || null;
    out.started = !!now;
    out.balance = r.balance;
    out.spentTotal = r.spentTotal; // since the start, not just this cycle
    if (now) {
      Object.assign(out, {
        carryIn: now.carryIn,
        funded: now.funded,
        overridden: now.overridden,
        moved: now.moved,
        spent: now.spent,
        available: now.carryIn + now.funded + now.moved,
        monthsLeft: now.monthsLeft,
      });
    }
    out.transactions = envLines
      .filter((l) => l.envelope === e.name && cycleOfDay(l.day) === currentCycle)
      .sort((a, b) => b.day - a.day || b.rowNumber - a.rowNumber)
      .map(stripDay);
    out.history = r.cycles.slice(-6).map((c) => ({ cycle: c.cycle, funded: c.funded, moved: c.moved, spent: c.spent, balance: c.balance }));
    return out;
  });
  // Show the real names of mapped categories, not the normalised keys.
  if (inputs.categoryValues) {
    const idx = headerIndex(inputs.categoryValues);
    const cName = idx[norm('Name')] !== undefined ? idx[norm('Name')] : 0;
    const realName = new Map(inputs.categoryValues.slice(1).map((row) => [norm(row[cName]), String(row[cName] == null ? '' : row[cName]).trim()]));
    envelopes.forEach((e) => { e.categories = e.categories.map((c) => realName.get(c) || c); });
  }

  return {
    settings: s,
    weekOptions: { envelopeOf, allowanceFor, allowanceInfo, moves: weeklyMoves },
    dayToDayFor,
    // Envelope funding of one pay cycle ('YYYY-MM'), for cycles up to the
    // current one (later cycles aren't worked out: 0).
    fundingFor: (cycle) => fundingByCycle.get(cycle) || 0,
    summary: {
      setupNeeded: !tabFound || !cats.columnFound,
      tabFound,
      categoryColumnFound: cats.columnFound,
      cycle: { month: currentCycle, label: monthLabel(currentCycle), payday: cur.payday, end: cur.end },
      dayToDayMonthly: s.day_to_day_monthly_rp,
      dayToDaySet: dayToDay !== null,
      freedBills: freed.summary(currentCycle, fundingNow),
      envelopeFunding: fundingNow,
      weeklyAllowance: typeof s.weekly_allowance_rp === 'number' ? s.weekly_allowance_rp : null,
      weeklyDerived: dayToDay !== null,
      envelopes,
      // Every readable override row, for the manage page.
      overrides: overrideList(inputs.overrideValues),
      // Moves, newest first. inCycle = dated in this pay cycle.
      moves: parsedMoves.moves
        .slice()
        .sort((a, b) => b.day - a.day || b.rowNumber - a.rowNumber)
        .slice(0, MAX_MOVES_LISTED)
        .map(({ day, ...m }) => ({ ...m, inCycle: cycleOfDay(day) === currentCycle })),
      warnings,
    },
  };
}

// `Envelope overrides` rows as a list (unreadable rows left out; their
// warnings come from parseOverrideRows).
function overrideList(values) {
  if (!values || values.length < 2) return [];
  const idx = headerIndex(values);
  const cName = idx[norm('Envelope')];
  const cMonth = idx[norm('Payday month')];
  const cRp = idx[norm('Rp')];
  const cNotes = idx[norm('Notes')];
  if (cName === undefined || cMonth === undefined || cRp === undefined) return [];
  const out = [];
  values.slice(1).forEach((row) => {
    const envelope = String(row[cName] == null ? '' : row[cName]).trim();
    const month = parseMonth(row[cMonth]);
    const rp = isBlank(row[cRp]) ? undefined : parseRupiah(row[cRp]);
    if (!envelope || !month || rp === undefined) return;
    out.push({ envelope, month, label: monthLabel(month), rp, notes: cNotes === undefined ? '' : String(row[cNotes] == null ? '' : row[cNotes]).trim() });
  });
  return out.sort((a, b) => a.envelope.localeCompare(b.envelope) || a.month.localeCompare(b.month));
}

module.exports = {
  ENVELOPES_TAB,
  OVERRIDES_TAB,
  ENVELOPE_COLUMN,
  ENVELOPE_HEADERS,
  OVERRIDE_HEADERS,
  MOVES_TAB,
  MOVE_HEADERS,
  WEEKLY_POCKET,
  KIND_MONTHLY,
  KIND_SINKING,
  PAYROLL_DAY,
  applyEnvelopes,
  freedBillsFn,
  parseEnvelopeRows,
  parseOverrideRows,
  parseMoveRows,
  movePockets,
  parseCategoryEnvelopes,
  parseMonth,
  monthLabel,
  cycleOfDay,
  paydayOf,
  addMonths,
  monthDiff,
};
