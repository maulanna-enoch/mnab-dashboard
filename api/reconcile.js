// Single consolidated endpoint for all reconciliation actions. Vercel's
// Hobby plan caps a deployment at 12 Serverless Functions total (one per
// file in /api), and this app was already at 10 before reconciliation --
// six separate reconcile-*.js files would have pushed it to 16 and broken
// every deployment. Dispatching on `action` here keeps it to one function
// while still mirroring Reconcile.gs's six server-side callables 1:1 --
// each case below is line-for-line what used to be its own file.
const {
  getSheetsClient,
  getWriteSheetsClient,
  fetchAccountsForReconcile,
  findAccount,
  fetchTransactionsForReconcile,
  sumClearedTransactions,
  sumCumulativeClearedTransactions,
  markRowsReconciled,
  markRowsCleared,
  unmarkRowsReconciled,
  appendAdjustmentRow,
  appendPlainTransactionRow,
  appendCardPaymentRows,
  appendTransferRows,
  isTransferPaymentId,
  convertRowToTransfer,
  findTransferCandidates,
  getCardStatement,
  deletePaymentRows,
  shiftMonth,
  updateAccountLastReconciled,
  clearAccountLastReconciled,
  logReconciliation,
  getReconciliationLogRows,
  deleteSheetRow,
  parseISODate,
  parseISOMonth,
  billingMonthForDate,
  isCashAccountType,
  formatISODate,
  todayWIBDate,
  round2,
  RECONCILE_SHEETS,
} = require('./_lib/reconcile');
const { statementsFor, isCreditCardType, STATUS_PAID, STATUS_BILLED, shiftMonthKey } = require('./_lib/statements');
const {
  monthKey, fetchPayeeRows, fetchCategoryRows, fetchInstallmentRows, billCategoryMap, classifyTransactionCategory,
  fetchSplitRows,
} = require('./_lib/sheets');
const { attachSplits, splitForList } = require('./_lib/splits');
const { buildCategoryContext, DEFAULT_CATEGORIES } = require('./_lib/categories');
const { classifyKind, payeeKindMap } = require('./_lib/kinds');
const investments = require('./_lib/investments');

// A Transfer (or Convert to transfer) to or from an investment account can
// also log the Buy / Sell on /investments, linked to the pair by its Payment
// ID (api/_lib/invest-links.js). body.investment = { log, units, price,
// notes }; log false (or no investment) = transfer only. Checked before the
// pair is written: returns { input, names } to save afterwards, null when
// there's nothing to log, or throws a ManageError for a bad entry.
function planInvestment(body, accounts, from, to, dateStr, amount) {
  const inv = body && body.investment;
  if (!inv || inv.log === false) return null;
  const side = investments.investSideOf(from, to);
  if (!side) return null;
  const names = accounts.filter((a) => investments.isInvestmentType(a.type)).map((a) => a.name);
  const input = {
    account: side.account,
    type: side.type,
    date: dateStr,
    amount,
    units: inv.units,
    price: inv.price,
    notes: inv.notes || '',
  };
  investments.cleanActivity(input, names);
  return { input, names };
}

// After the pair is written: the activity, best-effort (the transfer stands
// either way; the reply says what happened).
async function saveInvestment(sheets, plan, paymentId) {
  if (!plan) return {};
  try {
    const r = await investments.saveActivity(sheets, { rowNumber: null, activity: plan.input }, plan.names, { paymentId });
    return { investment: { account: r.activity.account, type: r.activity.type, rowNumber: r.rowNumber } };
  } catch (err) {
    console.error('Investment activity after a transfer failed:', err);
    return { investmentError: err.message, investmentType: plan.input.type };
  }
}

// After a card payment is written or undone: the statement it belongs to,
// worked out from transactions. Best-effort -- never fails the request.
async function statementAfterWrite(sheets, cardAccount, month) {
  try {
    return await getCardStatement(sheets, { cardAccount, month });
  } catch (err) {
    console.error('Statement lookup after write failed (non-fatal):', err);
    return null;
  }
}

// Mirrors Reconcile.gs's rc_getSystemTotal. Read-only.
async function actionCalculate(body, res) {
  const { account: accountName, asOfDate: asOfDateStr } = body || {};
  if (!accountName || !asOfDateStr) {
    res.status(400).json({ error: 'account and asOfDate are required' });
    return;
  }
  const asOfDate = parseISODate(asOfDateStr);
  if (!asOfDate) {
    res.status(400).json({ error: 'Invalid date.' });
    return;
  }

  const sheets = getSheetsClient();
  const { accounts } = await fetchAccountsForReconcile(sheets);
  const account = findAccount(accounts, accountName);
  if (!account) {
    res.status(404).json({ error: `Account "${accountName}" not found.` });
    return;
  }

  const { rows: txnRows } = await fetchTransactionsForReconcile(sheets);
  const sinceDate = account.lastReconciledThrough || new Date(0);

  const { matchedRows } = sumClearedTransactions(txnRows, account.name, asOfDate);
  const { sum: rawCumulativeSum, count: cumulativeCount } = sumCumulativeClearedTransactions(txnRows, account.name, asOfDate);
  // The "Total" column (and therefore this cumulative sum) follows the same
  // ledger convention for every account: Expense adds, Income subtracts --
  // i.e. positive = "amount owed". That reads naturally for a credit card
  // statement, but for a cash/bank account it means a healthy balance (more
  // income than expense) comes out negative even though the user has money.
  // Flip it to the asset-facing sign (positive = you have money) for cash
  // accounts only, so the statement amount the user types in -- their real,
  // positive bank balance -- compares correctly. Credit cards are left on
  // the original "amount owed" convention.
  const isCash = isCashAccountType(account.type);
  const cumulativeSum = isCash ? round2(-rawCumulativeSum) : rawCumulativeSum;

  res.status(200).json({
    matchedCount: matchedRows.length,
    cumulativeSum,
    cumulativeCount,
    sinceDateLabel: account.lastReconciledThrough ? formatISODate(sinceDate) : '(beginning)',
    sinceDateIso: account.lastReconciledThrough ? formatISODate(sinceDate) : null,
    accountType: account.type,
  });
}

// Mirrors Reconcile.gs's rc_confirmReconcile.
async function actionConfirm(body, res) {
  const { account: accountName, asOfDate: asOfDateStr, statementAmount } = body || {};
  if (!accountName || !asOfDateStr || statementAmount === undefined || statementAmount === null) {
    res.status(400).json({ error: 'account, asOfDate and statementAmount are required' });
    return;
  }
  const numStatementAmount = Number(statementAmount);
  if (Number.isNaN(numStatementAmount)) {
    res.status(400).json({ error: 'statementAmount must be a number' });
    return;
  }
  const asOfDate = parseISODate(asOfDateStr);
  if (!asOfDate) {
    res.status(400).json({ error: 'Invalid date.' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { map: accountsColMap, accounts } = await fetchAccountsForReconcile(sheets);
  const account = findAccount(accounts, accountName);
  if (!account) {
    res.status(404).json({ error: `Account "${accountName}" not found.` });
    return;
  }

  const { map: txnMap, rows: txnRows } = await fetchTransactionsForReconcile(sheets);
  const sinceDate = account.lastReconciledThrough || new Date(0);
  const { matchedRows } = sumClearedTransactions(txnRows, account.name, asOfDate);
  const { sum: rawCumulativeSum } = sumCumulativeClearedTransactions(txnRows, account.name, asOfDate);
  // Same asset-facing sign flip as actionCalculate (see its comment) --
  // keep this in sync with what the client already showed/matched against.
  const isCash = isCashAccountType(account.type);
  const cumulativeSum = isCash ? round2(-rawCumulativeSum) : rawCumulativeSum;

  await markRowsReconciled(sheets, txnMap, matchedRows, asOfDate);
  await updateAccountLastReconciled(sheets, accountsColMap, account.rowNumber, asOfDate, numStatementAmount, isCash);
  await logReconciliation(sheets, {
    account: account.name,
    periodStart: sinceDate,
    periodEnd: asOfDate,
    systemTotal: cumulativeSum,
    statementAmount: numStatementAmount,
    variance: round2(numStatementAmount - cumulativeSum),
    matchedCount: matchedRows.length,
    adjustmentType: null,
    adjustmentAmount: null,
    status: 'Reconciled',
  });

  res.status(200).json({ matchedCount: matchedRows.length });
}

// Mirrors Reconcile.gs's rc_insertAdjustmentAndReconcile.
async function actionAddAdjustment(body, res) {
  const { account: accountName, asOfDate: asOfDateStr, statementAmount } = body || {};
  if (!accountName || !asOfDateStr || statementAmount === undefined || statementAmount === null) {
    res.status(400).json({ error: 'account, asOfDate and statementAmount are required' });
    return;
  }
  const numStatementAmount = Number(statementAmount);
  if (Number.isNaN(numStatementAmount)) {
    res.status(400).json({ error: 'statementAmount must be a number' });
    return;
  }
  const asOfDate = parseISODate(asOfDateStr);
  if (!asOfDate) {
    res.status(400).json({ error: 'Invalid date.' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { map: accountsColMap, accounts } = await fetchAccountsForReconcile(sheets);
  const account = findAccount(accounts, accountName);
  if (!account) {
    res.status(404).json({ error: `Account "${accountName}" not found.` });
    return;
  }

  const { map: txnMap, amountHeader, payeeHeader, rows: txnRows } = await fetchTransactionsForReconcile(sheets);
  const sinceDate = account.lastReconciledThrough || new Date(0);
  const { matchedRows } = sumClearedTransactions(txnRows, account.name, asOfDate);
  const { sum: rawCumulativeSum } = sumCumulativeClearedTransactions(txnRows, account.name, asOfDate);
  // Same asset-facing sign flip as actionCalculate (see its comment).
  const isCash = isCashAccountType(account.type);
  const cumulativeSum = isCash ? round2(-rawCumulativeSum) : rawCumulativeSum;

  const delta = round2(numStatementAmount - cumulativeSum);

  if (delta === 0) {
    await markRowsReconciled(sheets, txnMap, matchedRows, asOfDate);
    await updateAccountLastReconciled(sheets, accountsColMap, account.rowNumber, asOfDate, numStatementAmount, isCash);
    await logReconciliation(sheets, {
      account: account.name,
      periodStart: sinceDate,
      periodEnd: asOfDate,
      systemTotal: cumulativeSum,
      statementAmount: numStatementAmount,
      variance: 0,
      matchedCount: matchedRows.length,
      adjustmentType: null,
      adjustmentAmount: null,
      status: 'Reconciled',
    });
    res.status(200).json({ matchedCount: matchedRows.length, amount: 0, type: 'none' });
    return;
  }

  // On the "amount owed" ledger convention (credit cards, unflipped), a
  // positive delta means the statement is higher than what's logged -- an
  // Expense is missing. On the flipped asset convention (cash accounts),
  // a positive delta means the user has more money than what's logged --
  // an Income is missing instead, so the mapping is swapped.
  const type = isCash ? (delta > 0 ? 'Income' : 'Expense') : (delta > 0 ? 'Expense' : 'Income');
  const amount = Math.abs(delta);
  const newRowNumber = await appendAdjustmentRow(sheets, txnMap, amountHeader, payeeHeader, {
    account: account.name,
    type,
    amount,
    date: asOfDate,
    isCash,
  });

  const allRows = matchedRows.concat([newRowNumber]);
  await markRowsReconciled(sheets, txnMap, allRows, asOfDate);
  await updateAccountLastReconciled(sheets, accountsColMap, account.rowNumber, asOfDate, numStatementAmount, isCash);
  await logReconciliation(sheets, {
    account: account.name,
    periodStart: sinceDate,
    periodEnd: asOfDate,
    systemTotal: cumulativeSum,
    statementAmount: numStatementAmount,
    variance: delta,
    matchedCount: allRows.length,
    adjustmentType: type,
    adjustmentAmount: amount,
    status: 'Reconciled via adjustment',
  });

  res.status(200).json({ matchedCount: allRows.length, amount, type });
}

// Mirrors Reconcile.gs's rc_addTransaction.
async function actionAddTransaction(body, res) {
  const { account: accountName, name, type, date: dateStr, amount, month: monthStr } = body || {};

  if (!name || !String(name).trim()) {
    res.status(400).json({ error: 'Name is required.' });
    return;
  }
  const numAmount = Number(amount);
  if (Number.isNaN(numAmount) || numAmount <= 0) {
    res.status(400).json({ error: 'Amount must be a positive number.' });
    return;
  }
  if (type !== 'Expense' && type !== 'Income') {
    res.status(400).json({ error: 'Type must be Expense or Income.' });
    return;
  }
  const date = parseISODate(dateStr);
  if (!date) {
    res.status(400).json({ error: 'Invalid date.' });
    return;
  }
  if (!accountName) {
    res.status(400).json({ error: 'account is required.' });
    return;
  }

  const sheets = getWriteSheetsClient();

  let month = monthStr ? parseISOMonth(monthStr) : null;
  if (!month) {
    // monthStr should always be filled in by the client (it pre-fills the
    // dialog's editable "Billing month" field), but fall back to the
    // day-of-month guess if it's ever missing -- which heuristic applies
    // depends on whether accountName is a cash account or a credit card.
    const { accounts } = await fetchAccountsForReconcile(sheets);
    const account = findAccount(accounts, accountName);
    month = billingMonthForDate(date, isCashAccountType(account && account.type));
  }
  if (!month) {
    res.status(400).json({ error: 'Invalid billing month.' });
    return;
  }

  const { map, amountHeader, payeeHeader } = await fetchTransactionsForReconcile(sheets);

  await appendPlainTransactionRow(sheets, map, amountHeader, payeeHeader, {
    name: String(name).trim(),
    sof: accountName,
    type,
    amount: numAmount,
    date,
    month,
  });

  res.status(200).json({ ok: true });
}

// New: "Clear existing transactions" option in the reconcile mismatch flow --
// alongside "Add adjustment" and "Add transaction", this lets the user
// resolve a variance by marking something *already logged* on this account
// (just not yet Cleared) as Cleared, rather than inserting a plug row or a
// brand-new transaction. Mirrors actionAddTransaction's contract: a plain
// write, the client re-runs `calculate` afterward to see the updated book
// balance.
async function actionClearTransactions(body, res) {
  const { account: accountName, rowNumbers } = body || {};
  if (!accountName) {
    res.status(400).json({ error: 'account is required.' });
    return;
  }
  if (!Array.isArray(rowNumbers) || !rowNumbers.length) {
    res.status(400).json({ error: 'Select at least one transaction to clear.' });
    return;
  }
  const cleanRowNumbers = [...new Set(rowNumbers.map((n) => Number(n)))].filter((n) => Number.isInteger(n) && n > 1);
  if (!cleanRowNumbers.length) {
    res.status(400).json({ error: 'No valid transactions selected.' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { map: txnMap, rows: txnRows } = await fetchTransactionsForReconcile(sheets);

  // Validate against the current sheet state rather than trusting whatever
  // the client had cached -- guards against a row that was edited, deleted,
  // or already cleared elsewhere (e.g. another tab) since the reconcile
  // sheet was opened, and against clearing a wrong-account row by mistake.
  const rowsByNumber = new Map(txnRows.map((r) => [r.rowNumber, r]));
  const badRow = cleanRowNumbers.find((n) => {
    const r = rowsByNumber.get(n);
    return !r || !r.sof || r.sof.toLowerCase() !== String(accountName).toLowerCase() || r.isCleared;
  });
  if (badRow !== undefined) {
    res.status(409).json({ error: 'One or more selected transactions are no longer uncleared on this account -- refresh and try again.' });
    return;
  }

  await markRowsCleared(sheets, txnMap, cleanRowNumbers);
  res.status(200).json({ ok: true, clearedCount: cleanRowNumbers.length });
}

// New: "Add Payment" on a credit card's account detail page (besides
// Reconcile). Mirrors Payments.gs's "Log Credit Card Payment" macro --
// writes two Transfer=TRUE legs (see appendCardPaymentRows) so the mobile
// app's payments carry the same reconciliation-accuracy/aggregation
// semantics as a desktop-logged one. `month` defaults to the same
// billing-month heuristic used everywhere else in this app, MINUS one month
// -- a payment made now is normally paying down the PRIOR closed statement,
// not the one still accruing.
async function actionPayCard(body, res) {
  const { cardAccount, cashAccount, amount, date: dateStr, month: monthStr } = body || {};

  if (!cardAccount) {
    res.status(400).json({ error: 'cardAccount is required.' });
    return;
  }
  if (!cashAccount) {
    res.status(400).json({ error: 'cashAccount is required.' });
    return;
  }
  if (String(cardAccount).trim().toLowerCase() === String(cashAccount).trim().toLowerCase()) {
    res.status(400).json({ error: 'The card and the paying account must be different.' });
    return;
  }
  const numAmount = Number(amount);
  if (Number.isNaN(numAmount) || numAmount <= 0) {
    res.status(400).json({ error: 'Amount must be a positive number.' });
    return;
  }
  const date = parseISODate(dateStr);
  if (!date) {
    res.status(400).json({ error: 'Invalid payment date.' });
    return;
  }
  // Deliberately the card (credit) heuristic, not cashAccount's -- this
  // guesses which of the CARD's own statement months a payment made now is
  // most likely closing out, so it's never the cash-account 25th-cycle rule
  // regardless of what's paying it.
  const month = monthStr ? parseISOMonth(monthStr) : shiftMonth(billingMonthForDate(date), -1);
  if (!month) {
    res.status(400).json({ error: 'Invalid billing month.' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { accounts } = await fetchAccountsForReconcile(sheets);
  const card = findAccount(accounts, cardAccount);
  if (!card) {
    res.status(404).json({ error: `Account "${cardAccount}" not found.` });
    return;
  }
  const cash = findAccount(accounts, cashAccount);
  if (!cash) {
    res.status(404).json({ error: `Account "${cashAccount}" not found.` });
    return;
  }

  const result = await appendCardPaymentRows(sheets, {
    cardAccount: card.name,
    cashAccount: cash.name,
    amount: numAmount,
    date,
    month,
  });

  // Paid / unpaid is worked out from transactions (api/_lib/statements.js),
  // so there's nothing else to update -- just report where the statement
  // stands now.
  const statement = await statementAfterWrite(sheets, card.name, month);
  res.status(200).json({
    ok: true,
    ...result,
    statement,
    statementPaid: !!statement && statement.status === STATUS_PAID,
  });
}

// "Move balance" on a credit card's account detail page: the bank moves
// this card's statement balance onto another card (posted on both), and the
// other card's payment then covers both. Written as a linked Transfer pair
// ('trf_' Payment ID, so undo deletes both legs):
//   - `card` gets a Transfer Income leg whose Month is the statement it
//     clears (default: the card's billing month for the date, minus one,
//     like Add Payment) -- it counts as a payment on that statement;
//   - `toCard` gets a Transfer Expense leg whose Month is the statement it
//     lands on (default: toCard's billing month for the date) -- it counts
//     as a charge there (api/_lib/statements.js).
// Both must be credit cards.
async function actionMoveBalance(body, res) {
  const { card: cardName, toCard: toName, amount, date: dateStr, month: monthStr, toMonth: toMonthStr } = body || {};

  if (!cardName || !toName) {
    res.status(400).json({ error: 'card and toCard are required.' });
    return;
  }
  if (String(cardName).trim().toLowerCase() === String(toName).trim().toLowerCase()) {
    res.status(400).json({ error: 'Pick a different card to move the balance to.' });
    return;
  }
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    res.status(400).json({ error: 'Amount must be a positive number.' });
    return;
  }
  const date = parseISODate(dateStr);
  if (!date) {
    res.status(400).json({ error: 'Invalid date.' });
    return;
  }
  // Card rule on both legs (billingMonthForDate's default), not the cash one.
  const month = monthStr ? parseISOMonth(monthStr) : shiftMonth(billingMonthForDate(date, false), -1);
  const toMonth = toMonthStr ? parseISOMonth(toMonthStr) : billingMonthForDate(date, false);
  if (!month || !toMonth) {
    res.status(400).json({ error: 'Invalid statement month.' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { accounts } = await fetchAccountsForReconcile(sheets);
  const card = findAccount(accounts, cardName);
  if (!card) {
    res.status(404).json({ error: `Account "${cardName}" not found.` });
    return;
  }
  const to = findAccount(accounts, toName);
  if (!to) {
    res.status(404).json({ error: `Account "${toName}" not found.` });
    return;
  }
  if (!isCreditCardType(card.type) || !isCreditCardType(to.type)) {
    res.status(400).json({ error: 'Both accounts must be credit cards.' });
    return;
  }

  const result = await appendTransferRows(sheets, {
    fromAccount: to.name,
    toAccount: card.name,
    amount: numAmount,
    date,
    fromMonth: toMonth,
    toMonth: month,
    cleared: 'Cleared',
    notes: 'Balance transfer',
    fromPayee: `Balance from ${card.name}`,
    toPayee: `Balance moved to ${to.name}`,
  });

  const statement = await statementAfterWrite(sheets, card.name, month);
  res.status(200).json({
    ok: true,
    paymentId: result.paymentId,
    cardRowNumber: result.toRowNumber,
    toCardRowNumber: result.fromRowNumber,
    statement,
    statementPaid: !!statement && statement.status === STATUS_PAID,
  });
}

// "Transfer" from the Add transaction sheet: moves money between any two of
// the user's own accounts as a linked, Transfer=TRUE pair (see
// appendTransferRows). Lives in this dispatcher rather than its own
// /api file because of the Vercel Hobby 12-function cap. Card-statement
// payments go through Add Payment instead, which stamps the statement month.
async function actionTransfer(body, res) {
  const {
    fromAccount, toAccount, amount, date: dateStr,
    fromMonth: fromMonthStr, toMonth: toMonthStr, cleared, notes,
  } = body || {};

  if (!fromAccount || !toAccount) {
    res.status(400).json({ error: 'fromAccount and toAccount are required.' });
    return;
  }
  if (String(fromAccount).trim().toLowerCase() === String(toAccount).trim().toLowerCase()) {
    res.status(400).json({ error: 'From and To must be different accounts.' });
    return;
  }
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    res.status(400).json({ error: 'Amount must be a positive number.' });
    return;
  }
  const date = parseISODate(dateStr);
  if (!date) {
    res.status(400).json({ error: 'Invalid transfer date.' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { accounts } = await fetchAccountsForReconcile(sheets);
  const from = findAccount(accounts, fromAccount);
  if (!from) {
    res.status(404).json({ error: `Account "${fromAccount}" not found.` });
    return;
  }
  const to = findAccount(accounts, toAccount);
  if (!to) {
    res.status(404).json({ error: `Account "${toAccount}" not found.` });
    return;
  }

  // Each leg's month defaults to ITS OWN account's heuristic -- always pass
  // the isCash flag explicitly (billingMonthForDate's default is the card rule).
  const fromMonth = fromMonthStr ? parseISOMonth(fromMonthStr) : billingMonthForDate(date, isCashAccountType(from.type));
  const toMonth = toMonthStr ? parseISOMonth(toMonthStr) : billingMonthForDate(date, isCashAccountType(to.type));
  if (!fromMonth || !toMonth) {
    res.status(400).json({ error: 'Invalid billing month.' });
    return;
  }

  let investPlan;
  try {
    investPlan = planInvestment(body, accounts, from, to, String(dateStr).trim(), numAmount);
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }

  const result = await appendTransferRows(sheets, {
    fromAccount: from.name,
    toAccount: to.name,
    amount: numAmount,
    date,
    fromMonth,
    toMonth,
    cleared,
    notes,
  });

  res.status(200).json({ ok: true, ...result, ...(await saveInvestment(sheets, investPlan, result.paymentId)) });
}

// "Convert to transfer" from the Edit transaction sheet (its Transfer
// toggle). For an existing row -- typically an EmailImport.gs bank
// notification such as an OCBC "transfer to other bank" or "Successful Bill
// Payment" -- that was really one half of a move between two of the user's
// own accounts. An Expense row becomes the "from" leg, an Income row the
// "to" leg; the other leg is appended on `otherAccount`, or, with
// `linkRowNumber`, an existing row there (the other half, imported
// separately) is tagged into the pair instead of writing a duplicate. See
// convertRowToTransfer.
//
// A cash/bank -> credit card move is a card payment (replaces the old
// convert-to-card-payment action): both legs take `month` as the card
// statement being paid, which is what makes it count towards that
// statement (api/_lib/statements.js). Field values come from the edit form
// so anything the user changed before converting is saved too.
async function actionConvertToTransfer(body, res) {
  const {
    rowNumber: rowNumberRaw, sof, type: typeRaw, otherAccount: otherName, amount,
    date: dateStr, month: monthStr, otherMonth: otherMonthStr, cleared, notes,
    linkRowNumber: linkRaw,
  } = body || {};

  const rowNumber = parseInt(rowNumberRaw, 10);
  if (!rowNumber || rowNumber < 2) {
    res.status(400).json({ error: 'rowNumber is required.' });
    return;
  }
  const type = typeRaw === 'Income' ? 'Income' : typeRaw === 'Expense' ? 'Expense' : null;
  if (!type) {
    res.status(400).json({ error: 'type must be Expense or Income.' });
    return;
  }
  if (!sof || !otherName) {
    res.status(400).json({ error: 'Both accounts are required.' });
    return;
  }
  if (String(sof).trim().toLowerCase() === String(otherName).trim().toLowerCase()) {
    res.status(400).json({ error: 'From and To must be different accounts.' });
    return;
  }
  // `payee` is ignored: both legs are renamed "Transfer/Payment to/from X"
  // (see convertRowToTransfer).
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    res.status(400).json({ error: 'Amount must be a positive number.' });
    return;
  }
  const date = parseISODate(dateStr);
  if (!date) {
    res.status(400).json({ error: 'Invalid date.' });
    return;
  }
  let linkRowNumber = null;
  if (linkRaw !== undefined && linkRaw !== null && linkRaw !== '') {
    linkRowNumber = parseInt(linkRaw, 10);
    if (!linkRowNumber || linkRowNumber < 2) {
      res.status(400).json({ error: 'Invalid linkRowNumber.' });
      return;
    }
  }

  const sheets = getWriteSheetsClient();
  const { accounts } = await fetchAccountsForReconcile(sheets);
  const acct = findAccount(accounts, sof);
  if (!acct) {
    res.status(404).json({ error: `Account "${sof}" not found.` });
    return;
  }
  const other = findAccount(accounts, otherName);
  if (!other) {
    res.status(404).json({ error: `Account "${otherName}" not found.` });
    return;
  }
  const from = type === 'Expense' ? acct : other;
  const to = type === 'Expense' ? other : acct;
  const cardPayment = isCashAccountType(from.type) && !isCashAccountType(to.type);

  // Card payment: one month for both legs -- the card statement being paid,
  // defaulting (like actionPayCard) to the card rule's guess minus one.
  // Otherwise each leg defaults to ITS OWN account's heuristic (always pass
  // isCash explicitly -- billingMonthForDate defaults to the card rule).
  let month;
  let otherMonth;
  if (cardPayment) {
    month = monthStr ? parseISOMonth(monthStr) : shiftMonth(billingMonthForDate(date), -1);
    otherMonth = month;
  } else {
    month = monthStr ? parseISOMonth(monthStr) : billingMonthForDate(date, isCashAccountType(acct.type));
    otherMonth = otherMonthStr ? parseISOMonth(otherMonthStr) : billingMonthForDate(date, isCashAccountType(other.type));
  }
  if (!month || !otherMonth) {
    res.status(400).json({ error: 'Invalid billing month.' });
    return;
  }

  let investPlan;
  try {
    investPlan = cardPayment ? null : planInvestment(body, accounts, from, to, String(dateStr).trim(), numAmount);
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }

  let result;
  try {
    result = await convertRowToTransfer(sheets, {
      rowNumber,
      account: acct.name,
      type,
      otherAccount: other.name,
      amount: numAmount,
      date,
      month,
      otherMonth,
      cleared,
      notes: notes ? String(notes).trim() : '',
      linkRowNumber,
      cardPayment,
    });
  } catch (err) {
    // convertRowToTransfer's guard failures are user-facing (stale row,
    // already a payment, link mismatch) -- a conflict, not a server fault.
    res.status(409).json({ error: err.message });
    return;
  }

  const investSaved = await saveInvestment(sheets, investPlan, result.paymentId);
  const statement = cardPayment ? await statementAfterWrite(sheets, to.name, month) : null;
  res.status(200).json({
    ok: true,
    ...result,
    ...investSaved,
    cardPayment,
    fromAccount: from.name,
    toAccount: to.name,
    statement,
    statementPaid: !!statement && statement.status === STATUS_PAID,
  });
}

// Read-only. Possible other halves for the Edit sheet's Convert to transfer
// (see findTransferCandidates): same amount, opposite type, a different
// account (or exactly `otherAccount`), not already paired, dated within a
// week. Lets the form offer "link this existing entry" instead of writing a
// duplicate when both halves were imported.
async function actionTransferCandidates(query, res) {
  const { account, otherAccount, type, amount, date: dateStr } = query || {};
  const rowNumber = parseInt(query && query.rowNumber, 10) || null;
  const numAmount = Number(amount);
  const date = parseISODate(dateStr);
  if (!account || !Number.isFinite(numAmount) || numAmount <= 0 || !date || (type !== 'Expense' && type !== 'Income')) {
    res.status(400).json({ error: 'account, type, amount and date are required.' });
    return;
  }
  const sheets = getSheetsClient();
  const { rows } = await fetchTransactionsForReconcile(sheets);
  const matches = findTransferCandidates(rows, {
    rowNumber, account, otherAccount, type, amount: numAmount, date, windowDays: 7,
  }).slice(0, 10);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    candidates: matches.map((r) => ({
      rowNumber: r.rowNumber,
      payee: r.payee,
      sof: r.sof,
      type: r.type,
      date: formatISODate(r.date),
      month: r.month,
      amount: r.displayAmount,
      cleared: r.cleared,
      notes: r.notes,
      pending: r.isPending,
    })),
  });
}

// New: "Undo payment" -- deletes both legs of a card payment written by
// actionPayCard, keyed on the shared "Payment ID" column rather than a
// rowNumber (a payment's two rows live on two different accounts, and
// either leg could have shifted row position since it was logged).
async function actionUndoPayment(body, res) {
  const { paymentId } = body || {};
  if (!paymentId) {
    res.status(400).json({ error: 'paymentId is required' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { deletedCount, revertedCount, cardAccount, month } = await deletePaymentRows(sheets, paymentId);
  if (!deletedCount && !revertedCount) {
    res.status(404).json({ error: 'Could not find any transactions for this payment -- they may already have been removed.' });
    return;
  }

  // With the legs gone the statement is worked out again from what's left
  // (GitHub issue #37 used to need a Diary Paid->Billed flip here). A plain
  // account-to-account transfer ('trf_', or a converted 'cvt*_' one -- see
  // paymentIdKind) isn't a statement payment, so there's no statement to
  // report even when its "to" leg is a credit card.
  // A pair linked to an investment Buy / Sell: the activity stays, unlinked.
  let investmentUnlinked = 0;
  try {
    investmentUnlinked = await investments.unlinkPayment(sheets, paymentId);
  } catch (err) {
    console.error('Unlinking the investment activity failed (non-fatal):', err);
  }
  const statement = cardAccount && month && !isTransferPaymentId(paymentId)
    ? await statementAfterWrite(sheets, cardAccount, month)
    : null;
  res.status(200).json({
    deletedCount,
    revertedCount,
    investmentUnlinked,
    statement,
    statementReopened: !!statement && statement.status === STATUS_BILLED,
  });
}

// Read-only. The card's statement for a given month, worked out from
// transactions (api/_lib/statements.js; no longer the Diary), so the Add
// Payment form can pre-fill what's still owed and the Convert to card
// payment check can compare against it. `found` means the statement has
// closed and isn't covered yet; `amount` is what's left to pay. The full
// statement comes back as `statement`.
async function actionBilledAmount(query, res) {
  const cardAccount = query && query.cardAccount;
  const monthStr = query && query.month;
  if (!cardAccount || !monthStr) {
    res.status(400).json({ error: 'cardAccount and month are required' });
    return;
  }
  const month = parseISOMonth(monthStr);
  if (!month) {
    res.status(400).json({ error: 'Invalid billing month.' });
    return;
  }

  const sheets = getSheetsClient();
  const statement = await getCardStatement(sheets, { cardAccount, month });
  if (!statement) {
    res.status(404).json({ error: `Account "${cardAccount}" not found.` });
    return;
  }
  const found = statement.status === STATUS_BILLED && statement.remaining > 0.5;
  res.status(200).json({ found, amount: found ? statement.remaining : 0, statement });
}

// Read-only. GET ?action=statements[&month=YYYY-MM][&months=N][&card=Name]
// -- every credit card's statements, worked out from transactions, for N
// months (default 3, max 24) ending at `month` (default: this Jakarta
// month, i.e. the one still open). For the Bills page's Card statements
// section (WS3). See api/_lib/statements.js for the rules.
async function actionStatements(query, res) {
  const q = query || {};
  const today = todayWIBDate();
  let toMonth = monthKey(today);
  if (q.month) {
    const m = parseISOMonth(q.month);
    if (!m) {
      res.status(400).json({ error: 'Invalid month: use YYYY-MM.' });
      return;
    }
    toMonth = monthKey(m);
  }
  const months = q.months === undefined ? 3 : Number(q.months);
  if (!Number.isInteger(months) || months < 1 || months > 24) {
    res.status(400).json({ error: 'months must be a whole number from 1 to 24.' });
    return;
  }
  const sheets = getSheetsClient();
  const [{ accounts }, { rows }] = await Promise.all([
    fetchAccountsForReconcile(sheets),
    fetchTransactionsForReconcile(sheets),
  ]);
  const statements = statementsFor(rows, accounts, { toMonth, months, today, card: q.card || null });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ toMonth, fromMonth: shiftMonthKey(toMonth, -(months - 1)), statements });
}

// Read-only. Returns one account's transactions (with reconciled status,
// which the general transactions-list endpoint doesn't expose) plus
// running-balance stats, for the Accounts > account detail screen. Folded
// in here (rather than its own api/accounts-detail.js) for the same
// Serverless Function count reason as the reconcile-* actions above.
function kindFields(r, payeeKinds, categoryCtx) {
  // A spending category on an Income row makes it Variable (offset).
  const offset = !!(categoryCtx && classifyTransactionCategory(r, categoryCtx).offset);
  const { kind, rule } = classifyKind({
    offset,
    type: r.type,
    isTransfer: r.isTransfer,
    billId: r.billId,
    notes: r.notes,
    payee: r.payee,
    storedKind: r.storedKind,
    storedRule: r.storedKindRule,
  }, payeeKinds);
  return { kind, kindRule: rule, billId: r.billId || null };
}

function categoryFields(r, ctx) {
  const cat = classifyTransactionCategory(r, ctx);
  return { category: cat.category, categoryGroup: cat.group, categoryRule: cat.rule };
}

async function actionDetail(query, res) {
  const accountName = query && query.name;
  if (!accountName) {
    res.status(400).json({ error: 'name is required' });
    return;
  }

  const sheets = getSheetsClient();
  const { accounts } = await fetchAccountsForReconcile(sheets);
  const account = findAccount(accounts, accountName);
  if (!account) {
    res.status(404).json({ error: `Account "${accountName}" not found.` });
    return;
  }

  const [{ rows: txnRows }, payeeRows, catRows, billRows, splitRows] = await Promise.all([
    fetchTransactionsForReconcile(sheets),
    // Kind is best-effort here: a Payees read failure just drops payee
    // overrides from the classification instead of failing the page.
    fetchPayeeRows(sheets).catch(() => []),
    // Category, same best-effort footing: a failed read falls back to the
    // built-in categories / no bill categories rather than failing the page.
    fetchCategoryRows(sheets).catch(() => ({ categories: DEFAULT_CATEGORIES })),
    fetchInstallmentRows().catch(() => []),
    // Split lines, best-effort too: without them a split row shows whole.
    fetchSplitRows(sheets).catch(() => null),
  ]);
  const payeeKinds = payeeKindMap(payeeRows);
  const categoryCtx = buildCategoryContext(catRows.categories, payeeRows, billCategoryMap(billRows));
  const rows = txnRows
    .filter((r) => r.sof && r.sof.toLowerCase() === account.name.toLowerCase())
    .sort((a, b) => {
      if (!a.date && !b.date) return b.rowNumber - a.rowNumber;
      if (!a.date) return 1;
      if (!b.date) return -1;
      return b.date - a.date;
    });

  // Kind / Category per row, then each split row's lines, the same way
  // /api/transactions-list does (resolveSplit wants the positive amount
  // and the effective Kind).
  const classified = rows.map((r) => {
    const kf = kindFields(r, payeeKinds, categoryCtx);
    const cf = categoryFields(r, categoryCtx);
    return { ...r, amount: r.displayAmount, kind: kf.kind, kf, cf };
  });
  if (splitRows) attachSplits(classified, splitRows.byId, categoryCtx);

  // Running balance = only transactions through today, same cutoff the
  // detail screen's own "Upcoming" toggle uses for what it shows by default
  // -- a scheduled/future-dated transaction hasn't happened yet, so it
  // shouldn't move the balance the user sees at the top of the screen.
  // `rows` itself stays unfiltered (still returned in full below, so the
  // Upcoming toggle can reveal those rows on demand); only the stats sums
  // below skip them.
  const todayWIB = todayWIBDate();
  let clearedTotal = 0;
  let unclearedTotal = 0;
  let unclearedCount = 0;
  rows.forEach((r) => {
    if (r.date && r.date > todayWIB) return;
    if (r.isCleared) clearedTotal += r.amount;
    else {
      unclearedTotal += r.amount;
      unclearedCount++;
    }
  });

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    account: {
      name: account.name,
      type: account.type,
      lastReconciledThrough: account.lastReconciledThrough ? formatISODate(account.lastReconciledThrough) : null,
      lastReconciledStatement: account.lastReconciledStatement,
    },
    transactions: rows.map((r, i) => ({
      rowNumber: r.rowNumber,
      payee: r.payee,
      type: r.type,
      sof: r.sof,
      date: r.date ? formatISODate(r.date) : null,
      month: r.month,
      cleared: r.cleared,
      isCleared: r.isCleared,
      reconciled: r.isReconciled,
      amount: r.displayAmount,
      // Signed Total (Expense − Income): what the book balance sums.
      total: r.amount,
      notes: r.notes,
      transfer: r.isTransfer,
      paymentId: r.paymentId,
      pending: r.isPending,
      // Same effective Kind as /api/transactions-list (see api/_lib/kinds.js).
      ...classified[i].kf,
      // Same effective Category as /api/transactions-list.
      ...classified[i].cf,
      spreadWeeks: r.spreadWeeks,
      steal: !!r.steal,
      // Split lines, same shape as /api/transactions-list, or null.
      split: splitForList(classified[i]),
    })),
    stats: {
      clearedTotal: Math.round(clearedTotal * 100) / 100,
      unclearedTotal: Math.round(unclearedTotal * 100) / 100,
      runningTotal: Math.round((clearedTotal + unclearedTotal) * 100) / 100,
      unclearedCount,
    },
    updatedAt: new Date().toISOString(),
  });
}

// Mirrors Reconcile.gs's rc_getLastReconciliation. Read-only.
async function actionLast(query, res) {
  const accountName = query && query.account;
  if (!accountName) {
    res.status(400).json({ error: 'account is required' });
    return;
  }

  const sheets = getSheetsClient();
  const { accounts } = await fetchAccountsForReconcile(sheets);
  const account = findAccount(accounts, accountName);
  if (!account) {
    res.status(404).json({ error: `Account "${accountName}" not found.` });
    return;
  }

  const { rows } = await getReconciliationLogRows(sheets, account.name);
  if (!rows.length) {
    res.status(200).json({ found: false });
    return;
  }

  const entry = rows[rows.length - 1];
  const isCurrent =
    account.lastReconciledThrough &&
    entry.periodEnd &&
    formatISODate(account.lastReconciledThrough) === formatISODate(entry.periodEnd);

  const periodStartIsBeginning = !entry.periodStart || entry.periodStart.getUTCFullYear() < 1971;

  res.status(200).json({
    found: true,
    periodStartLabel: periodStartIsBeginning ? '(beginning)' : formatISODate(entry.periodStart),
    periodEndLabel: entry.periodEnd ? formatISODate(entry.periodEnd) : '',
    systemTotal: entry.systemTotal,
    statementAmount: entry.statementAmount,
    variance: entry.variance,
    matchedCount: entry.matchedCount,
    adjustmentType: entry.adjustmentType,
    adjustmentAmount: entry.adjustmentAmount,
    isCurrent: !!isCurrent,
  });
}

// Mirrors Reconcile.gs's rc_undoLastReconciliation.
async function actionUndo(body, res) {
  const { account: accountName } = body || {};
  if (!accountName) {
    res.status(400).json({ error: 'account is required' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const { map: accountsColMap, accounts } = await fetchAccountsForReconcile(sheets);
  const account = findAccount(accounts, accountName);
  if (!account) {
    res.status(404).json({ error: `Account "${accountName}" not found.` });
    return;
  }

  const { rows: logRows } = await getReconciliationLogRows(sheets, account.name);
  if (!logRows.length) {
    res.status(400).json({ error: 'No reconciliation history found for this account.' });
    return;
  }

  const entry = logRows[logRows.length - 1];
  const previousEntry = logRows.length > 1 ? logRows[logRows.length - 2] : null;

  if (
    !account.lastReconciledThrough ||
    !entry.periodEnd ||
    formatISODate(account.lastReconciledThrough) !== formatISODate(entry.periodEnd)
  ) {
    res.status(409).json({
      error: 'This account has been reconciled again since this entry -- undoing it now is not safe.',
    });
    return;
  }

  const { map: txnMap, payeeHeader, rows: txnRows } = await fetchTransactionsForReconcile(sheets);
  const periodEndLabel = formatISODate(entry.periodEnd);

  let restoredCount = 0;
  let adjustmentRowNumber = null;
  const toUnmark = [];

  txnRows.forEach((r) => {
    if (!r.sof || r.sof.toLowerCase() !== account.name.toLowerCase()) return;
    if (!r.reconciledDate || formatISODate(r.reconciledDate) !== periodEndLabel) return;
    if (!r.isReconciled) return;

    const isAdjustmentRow =
      entry.adjustmentType &&
      payeeHeader &&
      String(r.payee).trim() === 'Reconciliation' &&
      String(r.notes).trim() === 'Auto-inserted to reconcile against statement';

    if (isAdjustmentRow && adjustmentRowNumber === null) {
      adjustmentRowNumber = r.rowNumber;
    } else {
      toUnmark.push(r.rowNumber);
      restoredCount++;
    }
  });

  await unmarkRowsReconciled(sheets, txnMap, toUnmark);

  let deletedAdjustment = false;
  if (adjustmentRowNumber !== null) {
    await deleteSheetRow(sheets, RECONCILE_SHEETS.transactions, adjustmentRowNumber);
    deletedAdjustment = true;
  }

  if (previousEntry) {
    await updateAccountLastReconciled(sheets, accountsColMap, account.rowNumber, previousEntry.periodEnd, previousEntry.statementAmount, isCashAccountType(account.type));
  } else {
    await clearAccountLastReconciled(sheets, accountsColMap, account.rowNumber);
  }

  await deleteSheetRow(sheets, RECONCILE_SHEETS.log, entry.rowNumber);

  res.status(200).json({ restoredCount, deletedAdjustment });
}

module.exports = async (req, res) => {
  try {
    const action = (req.method === 'GET' ? req.query && req.query.action : (req.body && req.body.action) || (req.query && req.query.action));

    if (req.method === 'GET') {
      if (action === 'last') return await actionLast(req.query, res);
      if (action === 'detail') return await actionDetail(req.query, res);
      if (action === 'billed-amount') return await actionBilledAmount(req.query, res);
      if (action === 'statements') return await actionStatements(req.query, res);
      if (action === 'transfer-candidates') return await actionTransferCandidates(req.query, res);
      res.status(400).json({ error: 'Unknown or missing GET action. Use ?action=last, ?action=detail, ?action=billed-amount, ?action=statements, or ?action=transfer-candidates.' });
      return;
    }

    if (req.method !== 'POST') {
      res.status(405).json({ error: 'Use GET or POST' });
      return;
    }

    switch (action) {
      case 'calculate':
        return await actionCalculate(req.body, res);
      case 'confirm':
        return await actionConfirm(req.body, res);
      case 'add-adjustment':
        return await actionAddAdjustment(req.body, res);
      case 'add-transaction':
        return await actionAddTransaction(req.body, res);
      case 'clear-transactions':
        return await actionClearTransactions(req.body, res);
      case 'pay-card':
        return await actionPayCard(req.body, res);
      case 'undo-payment':
        return await actionUndoPayment(req.body, res);
      case 'convert-to-transfer':
        return await actionConvertToTransfer(req.body, res);
      case 'transfer':
        return await actionTransfer(req.body, res);
      case 'move-balance':
        return await actionMoveBalance(req.body, res);
      case 'undo':
        return await actionUndo(req.body, res);
      default:
        res.status(400).json({ error: 'Unknown or missing action. Use one of: calculate, confirm, add-adjustment, add-transaction, clear-transactions, pay-card, undo-payment, convert-to-transfer, transfer, move-balance, undo.' });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
