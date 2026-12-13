/**
 * Steals.gs — "Set Up Steals from the Future…"
 *
 * Tracks money borrowed from your future self: cash advances on a credit
 * card (penarikan dana CC), selling mutual funds (penarikan reksadana),
 * paylater, loans, dipping into savings, and so on. The rule it measures:
 * the total stolen each pay cycle should be lower than the cycle before.
 *
 * A pay cycle runs from payday (the 25th) to the 24th and is named after the
 * month it starts in: 25 Nov – 24 Dec 2026 is "Nov 2026". That matches the
 * cash/bank billing month and the envelope pay cycles elsewhere in MNAB.
 *
 * The menu item creates (or repairs) two tabs. It never touches rows you've
 * typed into the log.
 *
 * `Steals` (the log, one row per event, typed in by hand)
 *   Date       when it happened
 *   Direction  Steal   = took from the future
 *              Payback = put it back (topped the reksadana up again, repaid
 *                        a loan, refilled savings)
 *   Type       what kind (STEALS_CONFIG.types); for a Payback, the kind
 *              being repaid
 *   Source     where it came from, e.g. "UOB Preferred", "Bibit RDPU"
 *   Amount     rupiah, > 0, without the fee
 *   Fee        what the steal cost on top (cash advance fee, interest,
 *              redemption fee). Optional
 *   Reason     why it was needed
 *   Notes
 *   Month      formula, don't type here: the pay cycle of Date (see above)
 *
 * `Steals Summary` (formulas only, rebuilt by this menu item)
 *   Top: this cycle vs last cycle, status, streak of cycles that came in
 *   lower, reserves still owed to the future, and a sparkline.
 *   Table, one row per cycle from the first logged cycle to now (cycles
 *   with no steals show 0 — those count as wins):
 *     Pay cycle, Steals, vs Last Cycle, Trend, Paybacks, Net, Owed to Future,
 *     Fees, then Steals split by Type.
 *   Trend: "✓ Zero", "✓ Lower", "✗ Not lower", "— First cycle"; the current
 *   (unfinished) cycle says "✓ On track" or "✗ Already ≥ last cycle".
 *   The streak counts finished cycles only.
 *   Owed to Future counts reserve types only (STEALS_CONFIG.reserveTypes:
 *   reksadana, savings, loans): what was taken out of a reserve and not put
 *   back yet. A credit card cash advance or paylater is left out. Paying
 *   that bill next month isn't a Payback (next month's income is paying
 *   for it), so it would never come off the total.
 *
 * The log itself is typed by hand. The cash advance or redemption itself
 * still goes into `transactions` as usual; logging it here as well is what
 * puts it on the scoreboard.
 *
 * `Steals Tx` (formulas only, rebuilt by this menu item)
 *   Spending marked "From the hole" in MNAB (api/_lib/txn-steals.js): a
 *   ticked `Steal` cell on a transactions row (Income/Expense = Expense,
 *   Kind = Variable, not split), or on a `Splits` line with a positive
 *   Amount whose transaction is an Expense. One row per item: Date (the
 *   transaction's, looked up live), Amount, Payee, transactions Row, and
 *   the pay cycle. They count as steals of the first type
 *   (STEALS_CONFIG.types[0], a reserve), with no source, in every column
 *   of the summary. Amounts and dates follow the transactions. The
 *   formulas name columns by letter: if a column of transactions or
 *   Splits moves, run this menu item again.
 *
 * Uses headerIndexMap() and ensureColumn() from Reconcile.gs
 * (apps-script/Reconciliations.gs), so it must live in the same Apps Script
 * project. Wired to the Finances menu in that file's onOpen().
 */

const STEALS_CONFIG = {
  logSheet: 'Steals',
  summarySheet: 'Steals Summary',
  // Flagged transactions (see `Steals Tx` above). Mirrors
  // api/_lib/txn-steals.js: change both together.
  txSheet: 'Steals Tx',
  transactionsSheet: 'transactions',
  splitsSheet: 'Splits',
  stealColumn: 'Steal',
  directions: ['Steal', 'Payback'],
  types: [
    'Penarikan RD/Tbgn',
    'Penarikan Dana CC',
    'Pinjaman',
    'Lainnya',
  ],
  // Types counted in Owed to Future: reserves you draw down and can refill
  // with a Payback. Must be names from `types`.
  reserveTypes: [
    'Penarikan RD/Tbgn',
  ],
  // Log columns in the order a new tab gets them. An existing tab is matched
  // by header name, so reordering columns later is fine.
  logHeaders: ['Date', 'Direction', 'Type', 'Source', 'Amount', 'Fee', 'Reason', 'Notes', 'Month'],
  moneyFormat: '#,##0',
  dateFormat: 'dd/mm/yyyy',
  monthFormat: 'mmm yyyy',
  firstDataRow: 6, // summary table: header on row 5, cycles from row 6
  // Payday. A pay cycle runs from this day to the day before it next month,
  // and is keyed by the 1st of the month it starts in.
  cycleStartDay: 25,
};

/**
 * Formula text for the pay cycle a date falls in, as the 1st of the month the
 * cycle starts in. Works on a single date or a range inside ARRAYFORMULA.
 * DATE() rolls month 0 back to December of the year before.
 */
function steals_cycleOf_(d) {
  return 'DATE(YEAR(' + d + '), MONTH(' + d + ') - IF(DAY(' + d + ') < ' +
    STEALS_CONFIG.cycleStartDay + ', 1, 0), 1)';
}

/** Menu entry point. */
function setupSteals() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActive();

  let summary = ss.getSheetByName(STEALS_CONFIG.summarySheet);
  if (summary) {
    const answer = ui.alert(
      'Rebuild Steals Summary?',
      'The "' + STEALS_CONFIG.summarySheet + '" tab will be cleared and rebuilt. It only holds ' +
        'formulas, so nothing is lost. Your "' + STEALS_CONFIG.logSheet + '" rows are not touched.',
      ui.ButtonSet.OK_CANCEL);
    if (answer !== ui.Button.OK) return;
  }

  const log = steals_setupLog_(ss);
  const tx = steals_setupTx_(ss);
  summary = steals_setupSummary_(ss, log, tx);

  ui.alert('Steals from the Future',
    'Ready. Add one row per steal (or payback) in "' + STEALS_CONFIG.logSheet + '". "' +
      STEALS_CONFIG.summarySheet + '" updates by itself.',
    ui.ButtonSet.OK);
  summary.activate();
}

/** Creates the log tab, or adds any missing columns to an existing one. Returns the sheet. */
function steals_setupLog_(ss) {
  const C = STEALS_CONFIG;
  let sheet = ss.getSheetByName(C.logSheet);
  if (!sheet) {
    sheet = ss.insertSheet(C.logSheet);
    sheet.getRange(1, 1, 1, C.logHeaders.length - 1)
      .setValues([C.logHeaders.slice(0, -1)]);
  } else {
    C.logHeaders.slice(0, -1).forEach(function (h) { ensureColumn(sheet, h); });
  }

  let col = headerIndexMap(sheet);
  const L = steals_letters_(col);

  // Month (the pay cycle): one array formula in the header cell, so new rows
  // fill themselves. The header stays "Month" so existing tabs keep matching.
  const monthCol = 'Month' in col ? col['Month'] + 1 : sheet.getLastColumn() + 1;
  const dates = L.Date + '2:' + L.Date;
  sheet.getRange(1, monthCol).setFormula(
    '={"Month"; ARRAYFORMULA(IF(ISNUMBER(' + dates + '), ' + steals_cycleOf_(dates) + ', ""))}');
  SpreadsheetApp.flush();
  col = headerIndexMap(sheet);

  const maxRows = sheet.getMaxRows();
  const body = function (h) { return sheet.getRange(2, col[h] + 1, maxRows - 1, 1); };

  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, sheet.getLastColumn()).setFontWeight('bold');

  body('Date').setNumberFormat(C.dateFormat).setDataValidation(
    SpreadsheetApp.newDataValidation().requireDate().setAllowInvalid(false)
      .setHelpText('A date, e.g. 09/11/2026').build());
  body('Direction').setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(C.directions, true).setAllowInvalid(false)
      .setHelpText('Steal = took from the future. Payback = put it back.').build());
  body('Type').setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(C.types, true).setAllowInvalid(false).build());
  body('Amount').setNumberFormat(C.moneyFormat).setDataValidation(
    SpreadsheetApp.newDataValidation().requireNumberGreaterThan(0).setAllowInvalid(false)
      .setHelpText('Rupiah, more than 0, without the fee.').build());
  body('Fee').setNumberFormat(C.moneyFormat).setDataValidation(
    SpreadsheetApp.newDataValidation().requireNumberGreaterThanOrEqualTo(0).setAllowInvalid(false)
      .setHelpText('Optional: cash advance fee, interest, redemption fee.').build());
  body('Month').setNumberFormat(C.monthFormat).setFontColor('#888888');
  sheet.getRange(1, col['Month'] + 1).setNote('Pay cycle of Date (' + C.cycleStartDay + 'th to ' +
    (C.cycleStartDay - 1) + 'th), named after the month it starts in. Filled in from Date. ' +
    'Don\'t type in this column.');

  return sheet;
}

/**
 * Clears and rebuilds the `Steals Tx` tab (flagged transactions). Returns
 * the tab, or null when there's no transactions tab.
 */
function steals_setupTx_(ss) {
  const C = STEALS_CONFIG;
  const t = ss.getSheetByName(C.transactionsSheet);
  if (!t) return null;
  ensureColumn(t, C.stealColumn);
  ensureColumn(t, 'Inbox ID');
  ensureColumn(t, 'Kind');
  const tc = headerIndexMap(t);
  const T = {
    id: steals_colLetter_(tc['Inbox ID'] + 1),
    kind: steals_colLetter_(tc['Kind'] + 1),
    steal: steals_colLetter_(tc[C.stealColumn] + 1),
  };
  let S = null;
  const sp = ss.getSheetByName(C.splitsSheet);
  if (sp) {
    const sc0 = headerIndexMap(sp);
    if ('Inbox ID' in sc0 && 'Amount' in sc0) {
      ensureColumn(sp, C.stealColumn);
      const sc = headerIndexMap(sp);
      S = {
        id: steals_colLetter_(sc['Inbox ID'] + 1),
        amount: steals_colLetter_(sc['Amount'] + 1),
        steal: steals_colLetter_(sc[C.stealColumn] + 1),
      };
    }
  }

  let sheet = ss.getSheetByName(C.txSheet);
  if (sheet) sheet.clear();
  else sheet = ss.insertSheet(C.txSheet);
  const f = steals_txFormulas_(T, S);
  sheet.getRange('A1').setFormula(f.items);
  sheet.getRange('E1').setFormula(f.month);
  const rows = sheet.getMaxRows() - 1;
  sheet.getRange(2, 1, rows, 1).setNumberFormat(C.dateFormat);
  sheet.getRange(2, 2, rows, 1).setNumberFormat(C.moneyFormat);
  sheet.getRange(2, 5, rows, 1).setNumberFormat(C.monthFormat);
  sheet.getRange(1, 1, 1, 5).setFontWeight('bold');
  sheet.setFrozenRows(1);
  sheet.getRange('A1').setNote('Spending marked "From the hole" in MNAB. Formulas only: ' +
    'tick or untick Steal on the transaction (or its split line) instead. Rebuilt by ' +
    'Finances › Setup › Steals from the Future….');
  return sheet;
}

/**
 * Formulas for `Steals Tx`. `T` = transactions column letters for Inbox ID,
 * Kind and Steal (Payee A, Income/Expense B, Date D and Amount G are fixed,
 * as everywhere in MNAB); `S` = Splits letters for Inbox ID, Amount and
 * Steal, or null. Pure, so it can be tested outside Apps Script.
 */
function steals_txFormulas_(T, S) {
  const tq = "'" + STEALS_CONFIG.transactionsSheet + "'!";
  const tr = function (c) { return tq + '$' + c + '$2:$' + c; };
  const tA = tr('A'), tB = tr('B'), tD = tr('D'), tG = tr('G');
  const tId = tr(T.id), tKind = tr(T.kind), tSteal = tr(T.steal);
  // Ticked: a checkbox TRUE, or typed true / yes / y / 1 / x (as txn-steals.js).
  const ticked = function (r) { return 'REGEXMATCH(LOWER(' + r + ' & ""), "^(true|yes|y|1|x)$")'; };
  const blank4 = '{"", "", "", ""}';
  let splitIds = null;
  let lines = null;
  if (S) {
    const sq = "'" + STEALS_CONFIG.splitsSheet + "'!";
    const sr = function (c) { return sq + '$' + c + '$2:$' + c; };
    const sId = sr(S.id), sAmt = sr(S.amount), sSteal = sr(S.steal);
    splitIds = sId;
    const look = function (r) { return 'XLOOKUP(' + sId + ', ' + tId + ', ' + r + ', "")'; };
    lines = 'IFERROR(FILTER(HSTACK(' + look(tD) + ', ' + sAmt + ', ' + look(tA) + ', ' + look('ROW(' + tD + ')') + '), ' +
      ticked(sSteal) + ', ISNUMBER(' + sAmt + '), ' + sAmt + ' > 0, ' + look(tB) + ' = "Expense", ' +
      'ISNUMBER(' + look(tD) + ')), ' + blank4 + ')';
  }
  // A split row's own Steal is ignored: its lines decide.
  const notSplit = splitIds
    ? '((' + tId + ' = "") + ISNA(MATCH(' + tId + ', ' + splitIds + ', 0)) > 0)'
    : 'TRUE';
  const whole = 'IFERROR(FILTER(HSTACK(' + tD + ', ' + tG + ', ' + tA + ', ROW(' + tD + ')), ' +
    ticked(tSteal) + ', ' + tB + ' = "Expense", ' + tKind + ' = "Variable", ISNUMBER(' + tD + '), ' +
    notSplit + '), ' + blank4 + ')';
  const all = lines ? 'VSTACK(' + whole + ', ' + lines + ')' : whole;
  return {
    items: '={"Date", "Amount", "Payee", "Row"; ARRAYFORMULA(IFERROR(LET(a, ' + all + ', ' +
      'SORT(FILTER(a, ISNUMBER(INDEX(a, 0, 1))), 1, FALSE)), ' + blank4 + '))}',
    month: '={"Month"; ARRAYFORMULA(IF(ISNUMBER(A2:A), ' + steals_cycleOf_('A2:A') + ', ""))}',
  };
}

/** Clears and rebuilds the summary tab. Returns the sheet. */
function steals_setupSummary_(ss, log, tx) {
  const C = STEALS_CONFIG;
  let sheet = ss.getSheetByName(C.summarySheet);
  if (sheet) {
    sheet.clear();
    sheet.clearConditionalFormatRules();
    sheet.getDataRange().clearDataValidations();
  } else {
    sheet = ss.insertSheet(C.summarySheet);
  }

  const R = C.firstDataRow;
  const f = steals_summaryFormulas_(steals_letters_(headerIndexMap(log)), R, !!tx);
  const typeCount = C.types.length;
  const lastCol = 8 + typeCount;
  const need = Math.max(lastCol, 6);
  if (sheet.getMaxColumns() < need) sheet.insertColumnsAfter(sheet.getMaxColumns(), need - sheet.getMaxColumns());

  // ---- title + scoreboard ----
  sheet.getRange('A1').setValue('Steals from the Future')
    .setFontSize(14).setFontWeight('bold');
  sheet.getRange('C1').setValue('Goal: every pay cycle lower than the one before.')
    .setFontColor('#666666').setFontStyle('italic');
  sheet.getRange('A2:F2').setValues([[
    'This cycle', 'Last cycle', 'Status', 'Streak (cycles lower)', 'Owed to future (reserves)', 'Steals by cycle',
  ]]).setFontColor('#666666').setFontSize(9);
  sheet.getRange('A3:F3').setFormulas([[f.kpiThis, f.kpiLast, f.kpiStatus, f.kpiStreak, f.kpiOwed, f.kpiSpark]])
    .setFontSize(13).setFontWeight('bold');
  sheet.getRange('A3:B3').setNumberFormat(C.moneyFormat);
  sheet.getRange('D3').setNumberFormat('0');
  sheet.getRange('E3').setNumberFormat(C.moneyFormat);

  // ---- table, one row per pay cycle ----
  const headers = ['Pay cycle', 'Steals', 'vs Last Cycle', 'Trend', 'Paybacks', 'Net', 'Owed to Future', 'Fees']
    .concat(C.types);
  sheet.getRange(R - 1, 1, 1, headers.length).setValues([headers])
    .setFontWeight('bold').setBackground('#f1f3f4').setWrap(true);

  sheet.getRange(R - 1, 7).setNote(
    'Reserves taken and not put back yet, up to this cycle. Counts only: ' +
      C.reserveTypes.join(', ') + '. Credit card cash advances and paylater are left out.');

  const row = [f.month, f.steals, f.delta, f.trend, f.paybacks, f.net, f.owed, f.fees];
  for (let i = 0; i < typeCount; i++) row.push(f.byType(steals_colLetter_(9 + i)));
  sheet.getRange(R, 1, 1, row.length).setFormulas([row]);

  const rows = sheet.getMaxRows() - R + 1;
  sheet.getRange(R, 1, rows, 1).setNumberFormat(C.monthFormat);
  sheet.getRange(R, 2, rows, 1).setNumberFormat(C.moneyFormat);
  sheet.getRange(R, 3, rows, 1).setNumberFormat('+#,##0;-#,##0;0');
  sheet.getRange(R, 5, rows, lastCol - 4).setNumberFormat(C.moneyFormat);

  // ---- colours: lower is green, higher is red ----
  const trendRange = sheet.getRange(R, 4, rows, 1);
  const deltaRange = sheet.getRange(R, 3, rows, 1);
  const status = sheet.getRange('C3');
  const green = '#137333', greenBg = '#e6f4ea', red = '#c5221f', redBg = '#fce8e6';
  sheet.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('✓')
      .setFontColor(green).setBackground(greenBg).setRanges([trendRange, status]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenTextStartsWith('✗')
      .setFontColor(red).setBackground(redBg).setRanges([trendRange, status]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(0)
      .setFontColor(green).setRanges([deltaRange]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThan(0)
      .setFontColor(red).setRanges([deltaRange]).build(),
  ]);

  sheet.setFrozenRows(R - 1);
  sheet.setColumnWidth(1, 100);
  sheet.setColumnWidths(2, lastCol - 1, 115);
  sheet.setColumnWidth(4, 170);
  sheet.setColumnWidth(6, 160); // sparkline
  sheet.setRowHeight(R - 1, 36);
  sheet.setRowHeight(3, 40); // room for the sparkline
  return sheet;
}

/**
 * Builds every summary formula. `L` maps log header -> column letter; `R` is
 * the first data row of the cycle table; `withTx` adds the flagged
 * transactions on `Steals Tx` (steals of types[0]). Pure (no Sheet calls),
 * so it can be tested outside Apps Script.
 */
function steals_summaryFormulas_(L, R, withTx) {
  const log = "'" + STEALS_CONFIG.logSheet + "'!";
  const rng = function (h) { return log + '$' + L[h] + '$2:$' + L[h]; };
  const amt = rng('Amount'), dir = rng('Direction'), mon = rng('Month'),
    typ = rng('Type'), fee = rng('Fee');
  const thisCycle = steals_cycleOf_('TODAY()');
  const col = function (c) { return c + R + ':' + c; };
  const A = col('A'), B = col('B'), C = col('C'), D = col('D'), E = col('E');
  const reserves = '{' + STEALS_CONFIG.reserveTypes.map(function (t) {
    return '"' + t.replace(/"/g, '""') + '"';
  }).join(', ') + '}';
  // Reserve-type total for a direction, optionally only up to cycle m.
  const reserveSum = function (direction, m) {
    return 'SUM(SUMIFS(' + amt + (m ? ', ' + mon + ', "<=" & ' + m : '') + ', ' +
      dir + ', "' + direction + '", ' + typ + ', ' + reserves + '))';
  };
  const tx = "'" + STEALS_CONFIG.txSheet + "'!";
  const xAmt = tx + '$B$2:$B', xMon = tx + '$E$2:$E';
  const txType = STEALS_CONFIG.types[0].replace(/"/g, '""');
  // Flagged transactions in cycle m (or up to it with "<=" & m); 0 without the tab.
  const txIn = function (m) { return withTx ? ' + SUMIFS(' + xAmt + ', ' + xMon + ', ' + m + ')' : ''; };
  const stealsIn = function (m) { return 'SUMIFS(' + amt + ', ' + mon + ', ' + m + ', ' + dir + ', "Steal")' + txIn(m); };
  const months = withTx ? 'VSTACK(' + mon + ', ' + xMon + ')' : mon;

  return {
    // Every cycle from the first logged one to the later of now and the last logged one.
    month:
      '=IFERROR(LET(all, ' + months + ', m, FILTER(all, ISNUMBER(all)), s, MIN(m), ' +
      'e, MAX(MAX(m), ' + thisCycle + '), ' +
      'n, (YEAR(e) - YEAR(s)) * 12 + MONTH(e) - MONTH(s) + 1, ' +
      // DATE() only works through a list inside ARRAYFORMULA; without it only
      // the first cycle shows.
      'ARRAYFORMULA(DATE(YEAR(s), MONTH(s) + SEQUENCE(n) - 1, 1))), "")',
    steals: '=MAP(' + A + ', LAMBDA(m, IF(m = "", "", ' + stealsIn('m') + ')))',
    delta:
      '=MAP(' + A + ', ' + B + ', LAMBDA(m, b, IF(OR(m = "", m = $A$' + R + '), "", ' +
      'b - ' + stealsIn('EDATE(m, -1)') + ')))',
    trend:
      '=MAP(' + A + ', ' + B + ', ' + C + ', LAMBDA(m, b, d, IF(m = "", "", ' +
      'IF(b = 0, "✓ Zero", IF(d = "", "— First cycle", ' +
      'IF(m = ' + thisCycle + ', IF(d < 0, "✓ On track", "✗ Already ≥ last cycle"), ' +
      'IF(d < 0, "✓ Lower", "✗ Not lower")))))))',
    paybacks:
      '=MAP(' + A + ', LAMBDA(m, IF(m = "", "", SUMIFS(' + amt + ', ' + mon + ', m, ' + dir + ', "Payback"))))',
    net: '=MAP(' + A + ', ' + B + ', ' + E + ', LAMBDA(m, b, p, IF(m = "", "", b - p)))',
    owed:
      '=MAP(' + A + ', LAMBDA(m, IF(m = "", "", ' +
      reserveSum('Steal', 'm') + txIn('"<=" & m') + ' - ' + reserveSum('Payback', 'm') + ')))',
    fees: '=MAP(' + A + ', LAMBDA(m, IF(m = "", "", SUMIFS(' + fee + ', ' + mon + ', m))))',
    byType: function (c) {
      return '=MAP(' + A + ', LAMBDA(m, IF(m = "", "", SUMIFS(' + amt + ', ' + mon + ', m, ' +
        dir + ', "Steal", ' + typ + ', ' + c + '$' + (R - 1) + ')' +
        (withTx ? ' + IF(' + c + '$' + (R - 1) + ' = "' + txType + '", SUMIFS(' + xAmt + ', ' + xMon + ', m), 0)' : '') +
        ')))';
    },

    kpiThis: '=' + stealsIn(thisCycle),
    kpiLast: '=' + stealsIn('EDATE(' + thisCycle + ', -1)'),
    kpiStatus: '=IFERROR(XLOOKUP(' + thisCycle + ', ' + A + ', ' + D + '), "—")',
    // Trailing run of finished cycles whose Trend starts with ✓.
    kpiStreak:
      '=IFERROR(LET(t, FILTER(' + D + ', ISNUMBER(' + A + '), ' + A + ' < ' + thisCycle + '), ' +
      'n, ROWS(t), IFERROR(n - MAX(FILTER(SEQUENCE(n), LEFT(t, 1) <> "✓")), n)), 0)',
    kpiOwed: '=' + reserveSum('Steal') + (withTx ? ' + SUM(' + xAmt + ')' : '') + ' - ' + reserveSum('Payback'),
    kpiSpark:
      '=IFERROR(SPARKLINE(FILTER(' + B + ', ISNUMBER(' + A + ')), ' +
      '{"charttype", "column"; "color", "#c5221f"}), "")',
  };
}

/** Header -> column letter for the log's columns. Throws if one is missing. */
function steals_letters_(col) {
  const out = {};
  STEALS_CONFIG.logHeaders.forEach(function (h) {
    if (h === 'Month' && !(h in col)) return; // set up right after this call
    if (!(h in col)) throw new Error('"' + STEALS_CONFIG.logSheet + '" is missing the "' + h + '" column.');
    out[h] = steals_colLetter_(col[h] + 1);
  });
  return out;
}

/** 1-based column number -> letter(s): 1 -> A, 27 -> AA. */
function steals_colLetter_(n) {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
