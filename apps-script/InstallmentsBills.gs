/**
 * Google Apps Script: Copy Installments & Bills to Transactions
 * ----------------------------------------------------------------
 * Two ways to run this:
 *   - Manually: Finances > Copy Installments & Bills to Transactions…
 *   - Automatically: Finances > Automations > Daily Bills Auto-Copy
 *     (On / Off)… -- installs a daily ~6am trigger so you never have to
 *     remember to run it. Safe to run daily because of the duplicate
 *     protection below: each day it just checks whether the next-due row
 *     already exists and is a no-op if so. The same item turns it off.
 * (onOpen() lives in Reconcile.gs -- Apps Script only allows one onOpen()
 * per project, so the menu wiring for all of the above is there, not here.)
 *
 * DEPENDS ON helpers already defined in Reconcile.gs -- every .gs file in
 * an Apps Script project shares one global namespace, so this reuses
 * headerIndexMap(), ensureColumn(), payeeHeaderName(), billingMonthForDate(),
 * isCreditCardAccount() and formatDate() rather than redefining them. Keep this file in the same
 * project as Reconcile.gs.
 *
 * installmentsbills columns: A Name | B SOF | C Amount | D is_active |
 *   E Ends | F Starts | G Months | H Remarks | I Day of Month
 * (matches the real sheet -- see mnab-dashboard/api/_lib/sheets.js's
 * fetchInstallmentRows for the read-side of this same tab). A new "ID"
 * column is self-provisioned by this script (appended after whatever's
 * already there) and auto-filled with a permanent IB-1, IB-2, ... code for
 * any row that doesn't have one yet -- once assigned, an ID never changes,
 * even if you reorder or edit other columns on that row. Don't hand-edit
 * these.
 *
 * For every row where is_active is TRUE, appends one row to `transactions`
 * (unless duplicate protection skips it -- see below):
 *   Payee          <- installmentsbills Name
 *   Income/Expense <- "Expense" (always)
 *   SOF            <- installmentsbills SOF
 *   Date           <- Day = installmentsbills "Day of Month" (clamped to
 *                     the target month's last valid day). Month/Year = the
 *                     first occurrence of that day on or after today --
 *                     e.g. run on Aug 19, Day of Month 15 -> Sep 15 (the
 *                     15th already passed this month); Day of Month 25 ->
 *                     Aug 25 (hasn't happened yet this month); Day of
 *                     Month 19 -> Aug 19 (today itself).
 *   Month          <- on a credit card, the "day 1-12 -> this calendar
 *                     month, day 13+ -> next month" guess (billingMonthForDate
 *                     in Reconcile.gs) for the Date above; blank on any other
 *                     account (only cards have billing months).
 *   Cleared        <- "Uncleared"
 *   Pending        <- TRUE -- same self-provisioned boolean column
 *                     EmailImport.gs uses (see issue #38); an auto-inserted
 *                     row hasn't been reviewed by you yet, so it's marked
 *                     pending the same way an auto-imported bank email is,
 *                     until you confirm/save it (which clears Pending, see
 *                     api/transactions-update.js).
 *   Amount/Expense/Income/Total <- installmentsbills Amount, taken as-is
 *                     (Expense = Amount, Income = 0, Total = Amount, since
 *                     every row here is an Expense)
 *   Notes          <- "Auto-insert NN/MM" for installments -- NN = which
 *                     installment this occurrence is, MM = the total
 *                     count, both INFERRED from Starts/Ends (not read from
 *                     the sheet's "Months" column) by counting calendar
 *                     months from Starts through the computed Date and
 *                     through Ends respectively. Just "Auto-insert" (no
 *                     number) for bills (Kind Cash bill / Card bill, or a
 *                     blank Kind with Ends >= year 2099 -- see KIND
 *                     below) -- they don't have an installment count to
 *                     show.
 *   Source ID      <- the installmentsbills row's ID (e.g. "IB-3"). This
 *                     column is self-provisioned on `transactions` too,
 *                     appended at the end so it doesn't disturb existing
 *                     columns. Only auto-inserted rows get one -- it's
 *                     blank on anything you enter by hand.
 *
 * DUPLICATE PROTECTION: keyed on (Source ID, cycle window) -- not the exact
 * Date, on purpose. Each row's "cycle window" is (previous month's
 * occurrence of this same due day, this occurrence] -- e.g. due day 14:
 * the window for the Oct 14 occurrence is everything after Sep 14 up to
 * and including Oct 14. A transaction dated anywhere in that window --
 * paid right on the computed due date, or a few days/weeks early -- is
 * recognized as "this cycle's occurrence" and blocks a second insert.
 * (Before this, an early manual payment landed on a different exact Date
 * than the computed due date, matched nothing, and got a duplicate
 * auto-inserted on top of it -- see the "early payment" fix below. A plain
 * calendar-month or billingMonthForDate() bucket doesn't work for this: a
 * late-month due date like the 14th falls in a different
 * billingMonthForDate() "billing month" than an early payment made earlier
 * in that same actual month, e.g. the 7th -- back to the same bug, just
 * shifted. The cycle window is anchored to each row's own due day instead,
 * so it doesn't depend on that statement-cycle heuristic.) NOT keyed on
 * Payee, SOF, or Amount, on purpose, since those are exactly the fields
 * you edit for readability after the fact (renaming payees, re-tagging
 * SOF, etc.). Source ID is stable and never displayed as something you'd
 * casually touch, so editing the transaction's other fields can never
 * cause a re-insert.
 *
 * ADOPT-INSTEAD-OF-DUPLICATE: covers two cases with one mechanism --
 * historical rows this script inserted before Source ID existed, AND (as
 * of the early-payment fix) any transaction you enter by hand yourself for
 * a bill/installment before this script gets to it, e.g. paying a card
 * statement a few days before its due date. Before creating anything, each
 * active installmentsbills row is checked against untagged transactions
 * matching on Payee + SOF (case-insensitive) with a Date inside that row's
 * cycle window (see above) -- a match found this way is ADOPTED: its
 * Source ID is backfilled in place rather than inserting a duplicate. Only
 * the Source ID cell is touched -- whatever Date, Amount, Cleared, etc.
 * you actually entered is left exactly as you entered it. This only works
 * for rows whose Payee and SOF match the installmentsbills row
 * (case-insensitive) and whose Date falls inside the cycle window -- if
 * you paid through a different SOF than configured, the payee text
 * doesn't match, or you paid more than about a month ahead of the due
 * date, it won't be found this way; you can always paste the Source ID
 * (e.g. "IB-3") into that transaction's Source ID column yourself as a
 * guaranteed alternative. Adoptions are reported in the run summary/log
 * distinctly from ordinary copies and skips.
 *
 * A row is SKIPPED (logged, nothing written for it) if:
 *   - a transaction with this Source ID already exists in this cycle
 *     window (ordinary duplicate protection, see above), or
 *   - it's an installment (not a bill) and Starts or Ends is missing/not a
 *     real date, so the installment number can't be computed, or
 *   - it's an installment and the computed Date's month falls outside
 *     [Starts, Ends] -- the installment hasn't started yet or has already
 *     finished, so writing a numbered installment transaction for it
 *     would be wrong.
 * Bills never hit the last two since they don't have a real end date.
 *
 * LOGGING: every run (manual or automatic, clean or not) appends one row
 * to an auto-created "Auto-Copy Log" tab: timestamp, how it was triggered,
 * how many copied, how many adopted (migration backfills), how many
 * skipped, and why. Manual runs also get a dialog; automatic runs never
 * call SpreadsheetApp.getUi() at all, since that throws when there's no
 * one there to show it to (this is the bug that would otherwise silently
 * kill the daily trigger).
 *
 * CATEGORY (Category system C2): installmentsbills may have a "Category"
 * column (added by Finances > Setup > Categories…). Once transactions has
 * the Category / Category Rule columns, each copied row gets its bill's
 * category (Category Rule "bill"), or whatever Categories.gs's rules give
 * when the bill has none. Rows already in transactions are never changed.
 *
 * KIND (Debt Exit plan WS2): a self-provisioned "Kind" column on
 * installmentsbills says what each row is -- "Cash bill" (paid from a cash
 * account), "Card bill" (charged to a credit card) or "Installment"
 * (cicilan, numbered NN/MM). Finances > Setup > Bill Kinds… adds the column
 * with a dropdown and pre-fills blank cells (see setupBillKinds below).
 * A blank Kind falls back to the old rule: Ends in 2099+ -> bill, anything
 * else -> installment. The same rule lives in api/_lib/bills.js; change
 * both together.
 *
 * STARTS / ENDS FOR BILLS: since WS2, Starts and Ends are honoured for
 * bills too, not just installments. A bill whose Ends has passed, or a row
 * whose Starts is still in the future (e.g. a price increase entered as its
 * own row), is skipped with a log line. Leave Starts blank for "since
 * forever" and Ends blank (or in 2099+) for "no end". Bills are never
 * numbered.
 *
 * SETUP:
 * 1. Extensions > Apps Script > add a new file (the + next to Files) named
 *    "InstallmentsBills", paste this in.
 * 2. The menu items are already wired in Reconcile.gs's onOpen():
 *    Copy Installments & Bills to Transactions… at the top level, and
 *    Daily Bills Auto-Copy (On / Off)… under Automations.
 * 3. Adjust INSTALLMENTS_CONFIG below if your column layout differs.
 * 4. Save, reload the sheet.
 * 5. Finances > Automations > Daily Bills Auto-Copy (On / Off)… and
 *    answer Yes (one-time -- you'll get an
 *    authorization prompt the first time since creating triggers needs
 *    extra permission). From then on it just runs itself.
 */

const INSTALLMENTS_CONFIG = {
  SOURCE_SHEET_NAME: 'installmentsbills',
  TRANSACTIONS_SHEET_NAME: 'transactions',
  LOG_SHEET_NAME: 'Auto-Copy Log',
  BILL_YEAR_THRESHOLD: 2099, // same convention as api/_lib/sheets.js
  DAILY_TRIGGER_HANDLER: 'automaticDailyCopy',
  DAILY_TRIGGER_HOUR: 6, // ~6am; Apps Script gives an hour-wide window, not the exact minute

  ID_COLUMN_NAME: 'ID',           // self-provisioned on installmentsbills
  ID_PREFIX: 'IB-',
  SOURCE_ID_COLUMN_NAME: 'Source ID', // self-provisioned on transactions
  PENDING_COLUMN_NAME: 'Pending', // self-provisioned on transactions -- same column EmailImport.gs uses
  KIND_COLUMN_NAME: 'Kind',       // self-provisioned on installmentsbills (WS2) by setupBillKinds()
  KIND_CASH_BILL: 'Cash bill',
  KIND_CARD_BILL: 'Card bill',
  KIND_INSTALLMENT: 'Installment',

  // installmentsbills column positions (1-indexed) -- unrelated to ID,
  // which is looked up by header name since it's appended dynamically.
  COL_NAME: 1,
  COL_SOF: 2,
  COL_AMOUNT: 3,
  COL_ACTIVE: 4,
  COL_ENDS: 5,
  COL_STARTS: 6,
  COL_MONTHS: 7,   // not used for the installment counter -- see file header
  COL_REMARKS: 8,  // not used
  COL_DAY_OF_MONTH: 9,
};

/** Menu entry point -- interactive, shows a dialog with the result. */
function copyInstallmentsBillsToTransactions() {
  const result = runInstallmentsBillsCopy_('Manual');
  if (result.error) {
    SpreadsheetApp.getUi().alert(result.error);
    return;
  }
  let msg = 'Copied ' + result.copiedCount + ' row(s) to ' + INSTALLMENTS_CONFIG.TRANSACTIONS_SHEET_NAME + '.';
  if (result.adopted.length) msg += '\n\nAdopted ' + result.adopted.length + ' existing row(s) onto their new Source ID:\n' + result.adopted.join('\n');
  if (result.skipped.length) msg += '\n\nSkipped ' + result.skipped.length + ':\n' + result.skipped.join('\n');
  SpreadsheetApp.getUi().alert(msg);
}

/**
 * Trigger entry point -- bound to the daily time-driven trigger by
 * setupDailyTrigger(). Deliberately never touches SpreadsheetApp.getUi():
 * calling it from an automatic trigger throws and would silently kill
 * every future scheduled run. All feedback goes to the Auto-Copy Log tab.
 */
function automaticDailyCopy() {
  runInstallmentsBillsCopy_('Automatic');
}

/**
 * Shared logic. Always writes one row to the Auto-Copy Log tab. Returns
 * { copiedCount, adopted, skipped, error } -- callers decide how to
 * surface it.
 */
function runInstallmentsBillsCopy_(triggerType) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sourceSheet = ss.getSheetByName(INSTALLMENTS_CONFIG.SOURCE_SHEET_NAME);
  const txnSheet = ss.getSheetByName(INSTALLMENTS_CONFIG.TRANSACTIONS_SHEET_NAME);

  if (!sourceSheet || !txnSheet) {
    const error =
      `Check INSTALLMENTS_CONFIG: "${INSTALLMENTS_CONFIG.SOURCE_SHEET_NAME}" or ` +
      `"${INSTALLMENTS_CONFIG.TRANSACTIONS_SHEET_NAME}" sheet not found.`;
    logAutoCopyRun_(ss, triggerType, 0, 0, [error]);
    return { copiedCount: 0, adopted: [], skipped: [], error };
  }

  const lastRow = sourceSheet.getLastRow();
  if (lastRow < 2) {
    logAutoCopyRun_(ss, triggerType, 0, 0, []);
    return { copiedCount: 0, adopted: [], skipped: [] };
  }

  // ---- installmentsbills: ensure every row has a permanent ID ----
  const idCol = ensureColumn(sourceSheet, INSTALLMENTS_CONFIG.ID_COLUMN_NAME); // 0-based, from Reconcile.gs
  backfillSourceIds_(sourceSheet, idCol, lastRow);
  const idValues = sourceSheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues().map((r) => r[0]);

  // ---- installmentsbills: Kind (WS2) -- optional, read if present ----
  const sourceCols = headerIndexMap(sourceSheet); // from Reconcile.gs
  const kindCol = INSTALLMENTS_CONFIG.KIND_COLUMN_NAME in sourceCols ? sourceCols[INSTALLMENTS_CONFIG.KIND_COLUMN_NAME] : -1;
  const kindValues = kindCol >= 0
    ? sourceSheet.getRange(2, kindCol + 1, lastRow - 1, 1).getValues().map((r) => r[0])
    : [];

  // ---- transactions: ensure the Source ID and Pending columns exist ----
  ensureColumn(txnSheet, INSTALLMENTS_CONFIG.SOURCE_ID_COLUMN_NAME); // from Reconcile.gs
  ensureColumn(txnSheet, INSTALLMENTS_CONFIG.PENDING_COLUMN_NAME); // from Reconcile.gs -- same self-provisioned column EmailImport.gs uses
  const colIndex = headerIndexMap(txnSheet); // from Reconcile.gs, re-read after ensureColumn calls above
  ['SOF', 'Date', 'Cleared'].forEach((h) => {
    if (!(h in colIndex)) throw new Error(`transactions tab is missing a "${h}" column.`);
  });
  const payeeHeader = payeeHeaderName(colIndex); // from Reconcile.gs
  // Category system (Categories.gs): once Setup > Categories… has added the
  // Category columns, each copied row gets its bill's category (the
  // installmentsbills Category column), or whatever the category rules say.
  const writesCategory = CATEGORY_COLUMN_NAME in colIndex && CATEGORY_RULE_COLUMN_NAME in colIndex;
  if (writesCategory) resetCategoriesCache_();

  const { bySourceId, legacyByPayeeSof } = indexExistingTransactions_(txnSheet, colIndex, payeeHeader);

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const values = sourceSheet
    .getRange(2, 1, lastRow - 1, INSTALLMENTS_CONFIG.COL_DAY_OF_MONTH)
    .getValues();

  const newRows = [];
  const adopted = [];
  const skipped = [];

  values.forEach((row, i) => {
    const name = row[INSTALLMENTS_CONFIG.COL_NAME - 1];
    if (!name) return; // blank row

    const isActive = row[INSTALLMENTS_CONFIG.COL_ACTIVE - 1] === true;
    if (!isActive) return;

    const sourceId = idValues[i];
    const sof = row[INSTALLMENTS_CONFIG.COL_SOF - 1] || '';
    const amount = Number(row[INSTALLMENTS_CONFIG.COL_AMOUNT - 1]) || 0;
    const endsRaw = row[INSTALLMENTS_CONFIG.COL_ENDS - 1];
    const startsRaw = row[INSTALLMENTS_CONFIG.COL_STARTS - 1];
    const dayOfMonth = row[INSTALLMENTS_CONFIG.COL_DAY_OF_MONTH - 1];

    const endDate = endsRaw instanceof Date ? endsRaw : null;
    const startDate = startsRaw instanceof Date ? startsRaw : null;
    const kind = resolveBillKind_(kindValues[i], endDate);
    const isBill = kind !== INSTALLMENTS_CONFIG.KIND_INSTALLMENT;
    const hasRealEnd = !!endDate && endDate.getFullYear() < INSTALLMENTS_CONFIG.BILL_YEAR_THRESHOLD;

    // ---- Date: day-of-month, first occurrence on or after today ----
    const day = Math.max(1, Math.min(Number(dayOfMonth) || 1, 31));
    let targetMonth = today.getMonth();
    let date = clampedDate(today.getFullYear(), targetMonth, day);
    if (date < today) {
      date = clampedDate(today.getFullYear(), targetMonth + 1, day);
    }

    // This cycle's window: anything dated after the *previous* month's
    // occurrence of this same due day, up to and including this occurrence,
    // counts as the same cycle -- so a manual payment entered a few days
    // (or weeks) before the computed due date is still recognized as
    // covering it, not just an exact date match. Anchored to this row's own
    // due day rather than the shared billingMonthForDate() statement-cycle
    // heuristic on purpose: that heuristic's day-12/13 split can land a
    // late-month due date (e.g. the 14th) in a different "billing month"
    // than an early payment made earlier in that same actual month -- see
    // file header.
    const cycleStart = clampedDate(date.getFullYear(), date.getMonth() - 1, day);
    const inThisCycle = (d) => d > cycleStart && d <= date;

    // ---- duplicate protection: has this cycle already been copied? ----
    const existingDates = bySourceId.get(sourceId) || [];
    if (existingDates.some(inThisCycle)) {
      skipped.push(name + ' -- already exists for this cycle (due ' + formatDate(date) + ', Source ID ' + sourceId + '), skipped (duplicate protection).');
      return;
    }

    // ---- adopt an existing untagged transaction from this cycle (historical pre-Source-ID row, or a manual early payment) instead of inserting a duplicate ----
    const legacyKey = String(name).trim().toLowerCase() + '|' + String(sof).trim().toLowerCase();
    const legacyCandidates = legacyByPayeeSof.get(legacyKey) || [];
    const legacyMatch = legacyCandidates.find((c) => inThisCycle(c.date));
    if (legacyMatch) {
      txnSheet.getRange(legacyMatch.rowNumber, colIndex[INSTALLMENTS_CONFIG.SOURCE_ID_COLUMN_NAME] + 1).setValue(sourceId);
      existingDates.push(legacyMatch.date); // now covered, don't adopt or insert again this run
      bySourceId.set(sourceId, existingDates);
      adopted.push(name + ' -- tagged existing ' + formatDate(legacyMatch.date) + ' row with Source ID ' + sourceId + ' (due ' + formatDate(date) + ').');
      return;
    }

    // ---- installment numbering (skip for bills -- they're never numbered) ----
    let notes = 'Auto-insert';
    if (isBill) {
      // WS2: a bill only runs between Starts and Ends when they're set.
      if (startDate && date < startOfMonth(startDate)) {
        skipped.push(name + ' -- bill starts ' + formatDate(startDate) + ', not yet due (' + formatDate(date) + ').');
        return;
      }
      if (hasRealEnd && date > endOfMonth(endDate)) {
        skipped.push(name + ' -- bill ended ' + formatDate(endDate) + '; set is_active to FALSE to stop seeing this.');
        return;
      }
    } else {
      if (!startDate || !endDate) {
        skipped.push(name + ' -- missing Starts/Ends, can\'t compute installment number.');
        return;
      }
      if (date < startOfMonth(startDate) || date > endOfMonth(endDate)) {
        skipped.push(
          name + ' -- ' + formatDate(date) + ' falls outside its Starts/Ends range (' +
          formatDate(startDate) + ' to ' + formatDate(endDate) + ').'
        );
        return;
      }
      const total = monthDiff(startDate, endDate) + 1;
      const current = monthDiff(startDate, date) + 1;
      notes = 'Auto-insert ' + pad2(current) + '/' + pad2(total);
    }

    // From Reconcile.gs: the card guess, blank off cards. Month column only,
    // unrelated to the cycle-window dedup above.
    const month = billingMonthForDate(date, !isCreditCardAccount(sof));

    const txnRow = new Array(txnSheet.getLastColumn()).fill('');
    if (payeeHeader) txnRow[colIndex[payeeHeader]] = name;
    if ('Income/Expense' in colIndex) txnRow[colIndex['Income/Expense']] = 'Expense';
    txnRow[colIndex['SOF']] = sof;
    txnRow[colIndex['Date']] = date;
    if ('Month' in colIndex) txnRow[colIndex['Month']] = month;
    txnRow[colIndex['Cleared']] = 'Uncleared';
    txnRow[colIndex[INSTALLMENTS_CONFIG.PENDING_COLUMN_NAME]] = true;
    if ('Amount' in colIndex) txnRow[colIndex['Amount']] = amount;
    if ('Expense' in colIndex) txnRow[colIndex['Expense']] = amount;
    if ('Income' in colIndex) txnRow[colIndex['Income']] = 0;
    if ('Total' in colIndex) txnRow[colIndex['Total']] = amount;
    if ('Notes' in colIndex) txnRow[colIndex['Notes']] = notes;
    txnRow[colIndex[INSTALLMENTS_CONFIG.SOURCE_ID_COLUMN_NAME]] = sourceId;
    if (writesCategory) {
      const cat = categories_cellsFor_({ type: 'Expense', billId: sourceId, payee: name, notes: notes }, ss);
      txnRow[colIndex[CATEGORY_COLUMN_NAME]] = cat.category;
      txnRow[colIndex[CATEGORY_RULE_COLUMN_NAME]] = cat.rule;
    }

    newRows.push(txnRow);
    // guard against duplicate active rows within the same run
    existingDates.push(date);
    bySourceId.set(sourceId, existingDates);
  });

  if (newRows.length) {
    const startRow = txnSheet.getLastRow() + 1;
    txnSheet.getRange(startRow, 1, newRows.length, txnSheet.getLastColumn()).setValues(newRows);
  }

  logAutoCopyRun_(ss, triggerType, newRows.length, adopted.length, skipped);
  return { copiedCount: newRows.length, adopted, skipped };
}

/**
 * Assigns a permanent IB-N id to any installmentsbills row that doesn't
 * have one yet, continuing from the highest N already in use. Existing
 * IDs are never touched or reassigned.
 */
function backfillSourceIds_(sheet, idCol, lastRow) {
  if (lastRow < 2) return;
  const range = sheet.getRange(2, idCol + 1, lastRow - 1, 1);
  const values = range.getValues();

  let maxN = 0;
  const pattern = new RegExp('^' + INSTALLMENTS_CONFIG.ID_PREFIX + '(\\d+)$');
  values.forEach((r) => {
    const m = pattern.exec(String(r[0] || '').trim());
    if (m) maxN = Math.max(maxN, Number(m[1]));
  });

  let changed = false;
  const updated = values.map((r) => {
    const v = String(r[0] || '').trim();
    if (v) return [v];
    changed = true;
    maxN += 1;
    return [INSTALLMENTS_CONFIG.ID_PREFIX + maxN];
  });
  if (changed) range.setValues(updated);
}

/**
 * One pass over `transactions`, building:
 *   bySourceId     -- Map of sourceId (trimmed string) -> array of Date,
 *                      for rows that already carry a Source ID (the
 *                      current, stable scheme). One sourceId can map to
 *                      several dates (one per past cycle).
 *   legacyByPayeeSof -- Map of "payee|sof" (lowercased) -> array of
 *                      { rowNumber, date }, but ONLY for rows with a BLANK
 *                      Source ID -- these are candidates for adoption
 *                      (historical pre-Source-ID rows, or a manual early
 *                      payment entered before this script got to it).
 *
 * Callers match against these by testing each candidate Date against a
 * per-row cycle window (see runInstallmentsBillsCopy_'s `inThisCycle`),
 * not an exact date or a shared billing-month bucket -- see the file
 * header's DUPLICATE PROTECTION / ADOPT-INSTEAD-OF-DUPLICATE notes for why.
 */
function indexExistingTransactions_(txnSheet, colIndex, payeeHeader) {
  const bySourceId = new Map();
  const legacyByPayeeSof = new Map();
  const lastRow = txnSheet.getLastRow();
  if (lastRow < 2) return { bySourceId, legacyByPayeeSof };

  const values = txnSheet.getRange(2, 1, lastRow - 1, txnSheet.getLastColumn()).getValues();
  values.forEach((row, i) => {
    const date = row[colIndex['Date']];
    if (!(date instanceof Date)) return;

    const sourceId = row[colIndex[INSTALLMENTS_CONFIG.SOURCE_ID_COLUMN_NAME]];
    if (sourceId) {
      const key = String(sourceId).trim();
      if (!bySourceId.has(key)) bySourceId.set(key, []);
      bySourceId.get(key).push(date);
      return;
    }

    if (!payeeHeader) return;
    const payee = row[colIndex[payeeHeader]];
    const sof = row[colIndex['SOF']];
    if (!payee || !sof) return;
    const key = String(payee).trim().toLowerCase() + '|' + String(sof).trim().toLowerCase();
    if (!legacyByPayeeSof.has(key)) legacyByPayeeSof.set(key, []);
    legacyByPayeeSof.get(key).push({ rowNumber: i + 2, date });
  });

  return { bySourceId, legacyByPayeeSof };
}

function logAutoCopyRun_(ss, triggerType, copiedCount, adoptedCount, skipped) {
  let logSheet = ss.getSheetByName(INSTALLMENTS_CONFIG.LOG_SHEET_NAME);
  if (!logSheet) {
    logSheet = ss.insertSheet(INSTALLMENTS_CONFIG.LOG_SHEET_NAME);
    logSheet.getRange(1, 1, 1, 6).setValues([['Timestamp', 'Trigger', 'Copied', 'Adopted', 'Skipped Count', 'Skipped Details']]);
  }
  logSheet.appendRow([new Date(), triggerType, copiedCount, adoptedCount, skipped.length, skipped.join(' | ')]);
}

/** Installs the daily trigger. Called from toggleDailyTrigger(). */
function setupDailyTrigger() {
  const ui = SpreadsheetApp.getUi();
  const already = ScriptApp.getProjectTriggers().some(
    (t) => t.getHandlerFunction() === INSTALLMENTS_CONFIG.DAILY_TRIGGER_HANDLER
  );
  if (already) {
    ui.alert('Daily Auto-Copy is already set up (runs ~' + INSTALLMENTS_CONFIG.DAILY_TRIGGER_HOUR + ':00 daily). Nothing changed.');
    return;
  }
  ScriptApp.newTrigger(INSTALLMENTS_CONFIG.DAILY_TRIGGER_HANDLER)
    .timeBased()
    .everyDays(1)
    .atHour(INSTALLMENTS_CONFIG.DAILY_TRIGGER_HOUR)
    .create();
  ui.alert(
    'Daily Auto-Copy is set up -- it\'ll run automatically around ' +
    INSTALLMENTS_CONFIG.DAILY_TRIGGER_HOUR + ':00 every day from now on. ' +
    'Check the "' + INSTALLMENTS_CONFIG.LOG_SHEET_NAME + '" tab for a record of every run.'
  );
}

/**
 * Menu entry point: Finances > Automations > Daily Bills Auto-Copy (On / Off)….
 * Says whether the daily trigger is on and offers to switch it, then hands
 * off to setupDailyTrigger() / removeDailyTrigger().
 */
function toggleDailyTrigger() {
  const ui = SpreadsheetApp.getUi();
  const on = ScriptApp.getProjectTriggers().some(
    (t) => t.getHandlerFunction() === INSTALLMENTS_CONFIG.DAILY_TRIGGER_HANDLER
  );
  const answer = ui.alert(
    'Daily Bills Auto-Copy',
    on
      ? 'Daily Bills Auto-Copy is ON: it copies installments & bills to transactions around ' +
        INSTALLMENTS_CONFIG.DAILY_TRIGGER_HOUR + ':00 every day.\n\nTurn it off?'
      : 'Daily Bills Auto-Copy is OFF: installments & bills are only copied when you run ' +
        'Finances > Copy Installments & Bills to Transactions….\n\nTurn it on (around ' +
        INSTALLMENTS_CONFIG.DAILY_TRIGGER_HOUR + ':00 daily)?',
    ui.ButtonSet.YES_NO
  );
  if (answer !== ui.Button.YES) return;
  if (on) removeDailyTrigger(); else setupDailyTrigger();
}

/** Undo setupDailyTrigger(). Called from toggleDailyTrigger(). */
function removeDailyTrigger() {
  const ui = SpreadsheetApp.getUi();
  const triggers = ScriptApp.getProjectTriggers().filter(
    (t) => t.getHandlerFunction() === INSTALLMENTS_CONFIG.DAILY_TRIGGER_HANDLER
  );
  if (!triggers.length) {
    ui.alert('No Daily Auto-Copy trigger is currently set up.');
    return;
  }
  triggers.forEach((t) => ScriptApp.deleteTrigger(t));
  ui.alert('Daily Auto-Copy trigger removed. Copying installments & bills to transactions is back to manual (Finances menu) only.');
}

function clampedDate(year, month, day) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(day, daysInMonth));
}

function startOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function endOfMonth(d) { return new Date(d.getFullYear(), d.getMonth() + 1, 0); }

function monthDiff(a, b) {
  return (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
}

function pad2(n) { return String(n).padStart(2, '0'); }

/**
 * Canonical Kind for a raw installmentsbills Kind cell, falling back to the
 * old Ends-year rule when it's blank or unrecognised. Mirrors
 * normalizeBillKind/resolveKind in api/_lib/bills.js.
 */
function resolveBillKind_(raw, endDate) {
  const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/s$/, '');
  if (s === 'cash bill' || s === 'cash') return INSTALLMENTS_CONFIG.KIND_CASH_BILL;
  if (s === 'card bill' || s === 'card') return INSTALLMENTS_CONFIG.KIND_CARD_BILL;
  if (s === 'installment' || s === 'instalment' || s === 'cicilan') return INSTALLMENTS_CONFIG.KIND_INSTALLMENT;
  const openEnded = endDate instanceof Date && endDate.getFullYear() >= INSTALLMENTS_CONFIG.BILL_YEAR_THRESHOLD;
  return openEnded ? 'Bill' : INSTALLMENTS_CONFIG.KIND_INSTALLMENT;
}

/**
 * Menu entry point: Finances > Setup > Bill Kinds… (WS2). Safe to rerun.
 *   1. Adds the "Kind" column to installmentsbills if it's missing.
 *   2. Puts a Cash bill / Card bill / Installment dropdown on it.
 *   3. Pre-fills BLANK Kind cells only -- a Kind you've set is never
 *      changed: Ends blank or in 2099+ -> "Card bill" if the SOF is a
 *      credit card account (Accounts Type contains "credit"), else
 *      "Cash bill"; a real Ends date -> "Installment".
 * Shows what it would fill and asks before writing. Check the result:
 * a bill with a real end date (one that stops) gets pre-filled as an
 * Installment here, so switch those to Cash bill / Card bill by hand.
 */
function setupBillKinds() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ui = SpreadsheetApp.getUi();
  const sheet = ss.getSheetByName(INSTALLMENTS_CONFIG.SOURCE_SHEET_NAME);
  if (!sheet) {
    ui.alert('Couldn\'t find a sheet named "' + INSTALLMENTS_CONFIG.SOURCE_SHEET_NAME + '".');
    return;
  }

  const kindCol = ensureColumn(sheet, INSTALLMENTS_CONFIG.KIND_COLUMN_NAME); // from Reconcile.gs, 0-based
  const lastRow = sheet.getLastRow();
  const kinds = [INSTALLMENTS_CONFIG.KIND_CASH_BILL, INSTALLMENTS_CONFIG.KIND_CARD_BILL, INSTALLMENTS_CONFIG.KIND_INSTALLMENT];
  const rule = SpreadsheetApp.newDataValidation().requireValueInList(kinds, true).setAllowInvalid(false).build();
  sheet.getRange(2, kindCol + 1, Math.max(sheet.getMaxRows() - 1, 1), 1).setDataValidation(rule);
  if (lastRow < 2) {
    ui.alert('Kind column is ready. No rows to fill yet.');
    return;
  }

  // SOF -> is it a credit card? From the Accounts tab.
  const creditSof = new Set();
  const accountsSheet = ss.getSheetByName(RECONCILE_CONFIG.accountsSheet); // from Reconcile.gs
  if (accountsSheet) {
    getAccountRows(accountsSheet).forEach((a) => {
      if (String(a.type || '').toLowerCase().indexOf('credit') >= 0) creditSof.add(a.name.toLowerCase());
    });
  }

  const values = sheet.getRange(2, 1, lastRow - 1, INSTALLMENTS_CONFIG.COL_DAY_OF_MONTH).getValues();
  const kindRange = sheet.getRange(2, kindCol + 1, lastRow - 1, 1);
  const kindValues = kindRange.getValues();
  const counts = {};
  let filled = 0;
  const updated = kindValues.map((k, i) => {
    const current = String(k[0] || '').trim();
    const name = values[i][INSTALLMENTS_CONFIG.COL_NAME - 1];
    if (current || !name) return [current];
    const endsRaw = values[i][INSTALLMENTS_CONFIG.COL_ENDS - 1];
    const sof = String(values[i][INSTALLMENTS_CONFIG.COL_SOF - 1] || '').trim().toLowerCase();
    const openEnded = !(endsRaw instanceof Date) || endsRaw.getFullYear() >= INSTALLMENTS_CONFIG.BILL_YEAR_THRESHOLD;
    const kind = !openEnded
      ? INSTALLMENTS_CONFIG.KIND_INSTALLMENT
      : (creditSof.has(sof) ? INSTALLMENTS_CONFIG.KIND_CARD_BILL : INSTALLMENTS_CONFIG.KIND_CASH_BILL);
    counts[kind] = (counts[kind] || 0) + 1;
    filled += 1;
    return [kind];
  });

  if (!filled) {
    ui.alert('Kind column is ready, and every row already has a Kind. Nothing changed.');
    return;
  }
  const summary = Object.keys(counts).map((k) => counts[k] + ' × ' + k).join(', ');
  const answer = ui.alert(
    'Set Up Bill Kinds',
    'Fill ' + filled + ' blank Kind cell(s): ' + summary + '.\n\n' +
    'Rows with a real end date are filled as Installment. Change any bill that ends (but isn\'t a cicilan) to Cash bill or Card bill afterwards.\n\nContinue?',
    ui.ButtonSet.YES_NO
  );
  if (answer !== ui.Button.YES) return;
  kindRange.setValues(updated);
  ui.alert('Filled ' + filled + ' Kind cell(s). Kinds you had already set were left alone.');
}
