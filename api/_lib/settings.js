// Settings tab: one place for the numbers the weekly-budget work depends on
// (Debt Exit plan, WS0).
//
// The sheet tab is a plain key/value list -- columns A: Key, B: Value,
// C: Notes -- read by KEY, never by row position, so rows can be reordered
// or annotated freely. Unknown keys are ignored; a bad value falls back to
// its default and adds a warning rather than throwing.
//
// This file is pure parsing (no Sheets API) so it can be tested in Node
// without credentials. The fetch lives in sheets.js as fetchSettings().
//
// Rupiah values here are the user's own figures and stay inside MNAB. Never
// copy them into the Claude Sheet (that side only ever gets percentages).

const SETTINGS_TAB = 'Settings';
const SETTINGS_RANGE = `${SETTINGS_TAB}!A2:C`;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// Every setting the app knows about. `default: null` means "no sensible
// default -- the page should ask the user to fill it in".
const SETTINGS_SCHEMA = {
  // ---- Weekly budget ----
  weekly_allowance_rp: { type: 'rupiah', default: null, group: 'budget', label: 'Weekly allowance (old way)', description: 'Weekly variable-spending allowance, in Rp (ignored while daytoday_monthly_rp is set)' },
  // Envelopes (api/_lib/envelopes.js): one monthly total for weekly
  // allowance + envelopes; the weekly allowance is worked out from it.
  daytoday_monthly_rp: { type: 'rupiah', default: null, optional: true, group: 'budget', label: 'Day-to-day per month', description: 'Day-to-day total per month, in Rp: weekly allowance + envelopes. Weekly = (this - envelopes) x 12 / 52. Blank = use weekly_allowance_rp' },
  // Freed bills (api/_lib/envelopes.js): when a bill or installment ends,
  // this share of the money it freed is added to the day-to-day total;
  // the rest goes to the hole.
  freed_bills_share_pct: { type: 'percent', default: 0, max: 1, optional: true, group: 'budget', label: 'Freed bills to day-to-day', description: 'When a bill ends, this share of what it freed goes to day-to-day spending; the rest goes to the hole. 0% = all to the hole' },
  freed_bills_since_date: { type: 'date', default: null, optional: true, group: 'budget', label: 'Freed bills counted from', description: "Bills due in this date's month are the starting point; only bills that end after it free up money" },
  week_start_day: { type: 'weekday', default: 'Wednesday', group: 'budget', label: 'Week starts on', description: 'First day of the budget week' },
  rollover_enabled: { type: 'boolean', default: true, group: 'budget', label: 'Roll over unspent money', description: 'Carry unspent allowance into the next week' },
  daily_soft_budget_enabled: { type: 'boolean', default: true, optional: true, group: 'budget', label: "Today's soft budget", description: "Show today's budget on Home and warn (and push) when a day's spending goes over it" },
  rollover_cap_rp: { type: 'rupiah', default: null, group: 'budget', label: 'Rollover cap', description: 'Max carried over, in Rp (blank = no cap)' },
  budget_start_date: { type: 'date', default: null, optional: true, group: 'budget', label: 'Budget starts', description: 'First day the weekly budget counts from; rollover starts that week (blank = oldest week shown)' },
  // ---- Income and the hole ----
  monthly_salary_rp: { type: 'rupiah', default: null, group: 'debt', label: 'Monthly salary', description: 'Monthly salary, in Rp' },
  hole_start_date: { type: 'date', default: null, group: 'debt', label: 'Hole counted from', description: 'Date the Steals hole is counted from' },
  // Debt projection (WS6). Mirror the Claude Sheet's Assumptions tab.
  hole_fee_pct: { type: 'percent', default: 0.01, max: 0.1, optional: true, group: 'debt', label: 'Lender fee per month', description: 'Lender fee on the hole per 30 days, e.g. 1%' },
  job_start_date: { type: 'date', default: null, optional: true, group: 'debt', label: 'Job start date', description: 'Start date at the current job (for the prorated THR)' },
  thr_date: { type: 'date', default: null, optional: true, group: 'debt', label: 'THR date', description: 'Date the THR is paid (blank = no THR in the projection)' },
  thr_rp: { type: 'rupiah', default: null, optional: true, group: 'debt', label: 'THR amount', description: 'THR amount in Rp (blank = worked out from job_start_date and salary)' },
  thr_share_pct: { type: 'percent', default: 1, max: 1, optional: true, group: 'debt', label: 'THR to the hole', description: 'Share of the THR put toward the hole, e.g. 100%' },
  raise_pct: { type: 'percent', default: 0.02, max: 0.5, optional: true, group: 'debt', label: 'Yearly raise', description: 'Yearly raise, e.g. 2%' },
  first_raise_date: { type: 'date', default: null, optional: true, group: 'debt', label: 'First raise', description: 'When the first raise takes effect (blank = no raises in the projection)' },
  // ---- Push notifications (WS8) ----
  push_budget_warn_pct: { type: 'percent', default: 0.7, max: 0.99, optional: true, group: 'push', label: 'Budget warning at', description: "Push a warning once this share of the week's budget is used, e.g. 70%" },
  // ---- Payday screen (WS8) ----
  payday_day_of_month: { type: 'dayOfMonth', default: 25, optional: true, group: 'debt', label: 'Payday', description: 'Day of the month salary is paid (1-31); the payday screen prefers the actual salary date' },
};

const pad2 = (n) => String(n).padStart(2, '0');

function isBlank(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

// Integer rupiah, >= 0. Accepts a number, or text like "5000000",
// "5.000.000", "Rp 5.000.000" or "5,000,000" (consistent thousand
// separators only -- "5,5" or "5.000,50" are rejected rather than guessed).
function parseRupiah(v) {
  if (typeof v === 'number') {
    return Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
  }
  const s = String(v).replace(/^\s*rp\.?\s*/i, '').replace(/\s+/g, '');
  if (/^\d+$/.test(s)) return Number(s);
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ''));
  if (/^\d{1,3}(,\d{3})+$/.test(s)) return Number(s.replace(/,/g, ''));
  return undefined;
}

// Full name, 3-letter prefix, or 0-6 (0 = Sunday). Case-insensitive.
function parseWeekday(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6) return WEEKDAYS[v];
  const s = String(v).trim().toLowerCase();
  if (s.length < 3) return undefined;
  return WEEKDAYS.find((d) => d.toLowerCase().startsWith(s) && (s.length === 3 || d.toLowerCase() === s));
}

function parseBoolean(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['true', 'yes', 'y', 'on', '1'].includes(s)) return true;
  if (['false', 'no', 'n', 'off', '0'].includes(s)) return false;
  return undefined;
}

// Returns 'YYYY-MM-DD'. Accepts a Sheets date serial (UNFORMATTED_VALUE),
// dd/mm/yyyy (the sheet's en_GB locale) or yyyy-mm-dd. Built from date
// parts only -- never via toISOString(), which shifts WIB dates back a day.
function parseDate(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    // A serial is a calendar date with no time zone; reading it in UTC is exact.
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  const s = String(v).trim();
  let y, m, d;
  let match = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (match) [, d, m, y] = match.map(Number);
  else if ((match = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [, y, m, d] = match.map(Number);
  else return undefined;
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return undefined;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

// A fraction (0.01 = 1%). Accepts a cell formatted as a percentage (Sheets
// returns 0.01 for "1%"), text with a % sign ("1%", "1,5%", "2.5 %"), or a
// bare number: up to 1 is read as a fraction, above 1 as percentage points
// (so 2 = 2%, but 1 = 100% -- type "1%" for one percent). Negative -> invalid.
function parsePercent(v) {
  let n;
  let isPoints = false;
  if (typeof v === 'number') {
    n = v;
  } else {
    let s = String(v).trim().replace(/\s+/g, '');
    if (s.endsWith('%')) { isPoints = true; s = s.slice(0, -1); }
    s = s.replace(',', '.');
    if (!/^\d+(\.\d+)?$|^\.\d+$/.test(s)) return undefined;
    n = Number(s);
  }
  if (!Number.isFinite(n) || n < 0) return undefined;
  if (isPoints || n > 1) n /= 100;
  return n;
}

// A day of the month, 1-31 (a number, or text like "25").
function parseDayOfMonth(v) {
  const n = typeof v === 'number' ? v : (/^\s*\d{1,2}\s*$/.test(String(v)) ? Number(v) : NaN);
  return Number.isInteger(n) && n >= 1 && n <= 31 ? n : undefined;
}

const PARSERS = { rupiah: parseRupiah, weekday: parseWeekday, boolean: parseBoolean, date: parseDate, percent: parsePercent, dayOfMonth: parseDayOfMonth };

function normalizeKey(k) {
  return String(k || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

// rows: the raw values from SETTINGS_RANGE (array of [key, value, notes]),
// or null when the tab doesn't exist yet.
// Returns { values, warnings, tabFound }.
function parseSettings(rows) {
  const values = {};
  const warnings = [];
  const seen = {};
  // What each known key's cell holds as typed, its notes and its row, for
  // the Settings page (key -> { raw, notes, rowNumber }).
  const cells = {};
  Object.keys(SETTINGS_SCHEMA).forEach((k) => { values[k] = SETTINGS_SCHEMA[k].default; });

  if (!rows) {
    warnings.push(`No "${SETTINGS_TAB}" tab found -- using defaults.`);
  } else {
    rows.forEach((row, i) => {
      const rowNumber = i + 2;
      const key = normalizeKey(row && row[0]);
      if (!key) return;
      const spec = SETTINGS_SCHEMA[key];
      if (!spec) return; // unknown keys are allowed (notes, future settings)
      if (seen[key]) {
        warnings.push(`${key} appears twice (rows ${seen[key]} and ${rowNumber}) -- using row ${seen[key]}.`);
        return;
      }
      seen[key] = rowNumber;
      const raw = row[1];
      cells[key] = { raw: isBlank(raw) ? null : raw, notes: isBlank(row[2]) ? '' : String(row[2]), rowNumber };
      if (isBlank(raw)) return; // blank = default
      const parsed = PARSERS[spec.type](raw);
      if (parsed === undefined) {
        warnings.push(`${key} (row ${rowNumber}): couldn't read "${raw}" as ${spec.type} -- using the default.`);
        return;
      }
      if (typeof spec.max === 'number' && parsed > spec.max) {
        warnings.push(`${key} (row ${rowNumber}): "${raw}" is more than ${spec.max * 100}% -- using the default.`);
        return;
      }
      values[key] = parsed;
    });
  }

  Object.keys(SETTINGS_SCHEMA).forEach((k) => {
    if (values[k] !== null || k === 'rollover_cap_rp' || SETTINGS_SCHEMA[k].optional) return;
    // The day-to-day total stands in for the weekly allowance.
    if (k === 'weekly_allowance_rp' && values.daytoday_monthly_rp !== null) return;
    warnings.push(`${k} is not set.`);
  });

  values.week_start_index = WEEKDAYS.indexOf(values.week_start_day);
  return { values, warnings, tabFound: !!rows, cells };
}

// A value from the Settings page -> what to write into column B (RAW), so
// that parseSettings() reads it back as the same value. Blank (null, '')
// clears the cell, which means "use the default". Throws on a value the
// key's parser rejects, with a message for the page.
//   rupiah   a number or digits ("5.000.000" too)    -> number
//   percent  percentage points (50 or "50%")         -> text "50%"
//   date     'YYYY-MM-DD' or dd/mm/yyyy              -> text 'YYYY-MM-DD'
//   weekday  a name or prefix                         -> the full name
//   boolean  true / false                             -> boolean
// Percent and date are written as text on purpose: parseSettings() reads
// "50%" and 'YYYY-MM-DD' exactly, whatever the cell's format or the
// sheet's locale.
function badSetting(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function settingCellValue(key, input) {
  const spec = SETTINGS_SCHEMA[normalizeKey(key)];
  if (!spec) throw badSetting(`Unknown setting "${key}".`);
  if (input === null || input === undefined || (typeof input === 'string' && input.trim() === '')) {
    return { cell: '', value: spec.default };
  }
  let cell;
  let value;
  if (spec.type === 'percent') {
    const s = String(input).trim().replace(/%$/, '').replace(',', '.');
    if (!/^\d+(\.\d+)?$/.test(s)) throw badSetting('Type a percentage, e.g. 50.');
    const points = Number(s);
    cell = `${points}%`;
    value = points / 100;
  } else if (spec.type === 'rupiah') {
    value = typeof input === 'number' ? parseRupiah(input) : parseRupiah(String(input).replace(/[^\d]/g, '') || 'x');
    if (value === undefined) throw badSetting('Type an amount in rupiah.');
    cell = value;
  } else if (spec.type === 'date') {
    value = parseDate(input);
    if (value === undefined) throw badSetting('Type a date.');
    cell = value;
  } else if (spec.type === 'dayOfMonth') {
    value = parseDayOfMonth(input);
    if (value === undefined) throw badSetting('Type a day of the month, 1 to 31.');
    cell = value;
  } else if (spec.type === 'weekday') {
    value = parseWeekday(input);
    if (value === undefined) throw badSetting('Pick a day of the week.');
    cell = value;
  } else {
    value = parseBoolean(input);
    if (value === undefined) throw badSetting('Choose on or off.');
    cell = value;
  }
  if (typeof spec.max === 'number' && value > spec.max) {
    throw badSetting(`That's more than ${Math.round(spec.max * 100)}%.`);
  }
  return { cell, value };
}

module.exports = {
  settingCellValue,
  normalizeKey,
  SETTINGS_TAB,
  SETTINGS_RANGE,
  SETTINGS_SCHEMA,
  WEEKDAYS,
  parseSettings,
  parseRupiah,
  parseWeekday,
  parseBoolean,
  parseDate,
  parsePercent,
};
