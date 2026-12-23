const { fetchAccountRows, fetchTransactionRows, fetchTabWithHeader, getWriteSheetsClient } = require('./_lib/sheets');
const { getSheetsClient, getLastReconciledTimestamps, fetchTransactionsForReconcile, parseISODate } = require('./_lib/reconcile');
const links = require('./_lib/invest-links');
const { jakartaToday, isoFromDay } = require('./_lib/week');
const investments = require('./_lib/investments');
const { ManageError } = require('./_lib/manage');
const { reorderAccounts } = require('./_lib/account-order');

// GET  (no query)              -> every Accounts row + lastReconciledAt
// GET  ?balances=1             -> name, type, running balance (sidebar);
//                                 investment accounts also carry `value`
// GET  ?action=investments     -> the /investments page (api/_lib/investments.js)
//      &since=YYYY-MM-DD       -> also the market move since that day
// GET  ?action=investment-cash-candidates&type=Buy|Sell&amount=&date=[&account=]
//                              -> imported rows that could be a Buy's / Sell's
//                                 cash leg (api/_lib/invest-links.js)
// GET  ?action=investment-cash&paymentId= -> a linked activity's Transfer legs
// POST ?action=investment-save   { rowNumber | null, original, activity, steal, payback, cash }
//      cash = { account, amount?, linkRowNumber? } also writes (or links) the
//      Transfer pair for a Buy / Sell; { amount } on a linked edit moves it
// POST ?action=investment-delete { rowNumber, original, deleteTransfer }
// POST ?action=investment-account-save   { original | null, name, class, purpose, start, dryRun }
//      (an edit with a new name renames the account everywhere it's stored)
// POST ?action=investment-account-delete { name }
// POST ?action=account-reorder   { names } -- one group's accounts in the
//      order wanted; their Accounts rows swap among the rows they already
//      take up (api/_lib/account-order.js). Row order = display order.
//   original = { date, account, type, amount } as the page showed them; a
//   row that no longer matches is refused with 409.
// Investments live here (not in their own /api file) because of the Vercel
// Hobby 12-function cap.

// Running balance per account: every row of the account dated today
// (Jakarta) or earlier, Income counting as money in. Same sum as the
// Accounts page's accountStats().runningTotal: negative = money you have
// (cash) or a card in credit, positive = owed.
function runningBalances(rows, todayIso) {
  const out = {};
  rows.forEach((r) => {
    if (r.date && r.date.toISOString().slice(0, 10) > todayIso) return;
    const key = String(r.sof || '').trim();
    out[key] = (out[key] || 0) + (r.type === 'Income' ? -r.amount : r.amount);
  });
  return out;
}

async function readInvestments(accounts, options) {
  const values = await fetchTabWithHeader(getSheetsClient(), `'${investments.INVESTMENTS_TAB}'!A1:Z`);
  const { rows, skipped } = investments.parseActivities(values);
  return { ...investments.computeInvestments(accounts, rows, options), tabFound: values !== null, skippedRows: skipped };
}

const isIso = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

async function actionInvestments(req, res) {
  const today = isoFromDay(jakartaToday());
  const since = isIso(req.query.since) ? req.query.since : null;
  // The whole Accounts tab by header, for the Purpose column.
  const accounts = investments.accountsFromValues(await fetchTabWithHeader(getSheetsClient(), `'${investments.ACCOUNTS_TAB}'!A1:AZ`));
  const data = await readInvestments(accounts, { today, since });
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...data, types: investments.TYPES, freshDays: { amber: investments.FRESH_AMBER_DAYS, red: investments.FRESH_RED_DAYS }, updatedAt: new Date().toISOString() });
}

async function actionCashCandidates(req, res) {
  const q = req.query || {};
  const amount = Number(q.amount);
  const date = parseISODate(q.date);
  if ((q.type !== 'Buy' && q.type !== 'Sell') || !(amount > 0) || !date) {
    res.status(400).json({ error: 'type (Buy or Sell), amount and date are required.' });
    return;
  }
  const [accounts, { rows }] = await Promise.all([fetchAccountRows(), fetchTransactionsForReconcile(getSheetsClient())]);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    candidates: links.cashCandidates(rows, accounts, { type: q.type, amount, date, account: q.account }).slice(0, 8),
    days: links.CANDIDATE_DAYS,
  });
}

async function actionCashLegs(req, res) {
  const paymentId = String((req.query && req.query.paymentId) || '').trim();
  if (!paymentId) {
    res.status(400).json({ error: 'paymentId is required.' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(await investments.cashLegs(getSheetsClient(), paymentId));
}

async function actionInvestmentWrite(req, res, action) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: `Use POST for ?action=${action}` });
    return;
  }
  try {
    const sheets = getWriteSheetsClient();
    let result;
    if (action === 'investment-save') {
      const accounts = await fetchAccountRows();
      const names = accounts.filter((a) => investments.isInvestmentType(a.type)).map((a) => a.name);
      result = await investments.saveActivity(sheets, req.body || {}, names, { accounts });
    } else if (action === 'investment-delete') {
      result = await investments.deleteActivity(sheets, req.body || {});
    } else if (action === 'investment-account-save') {
      result = await investments.saveAccount(sheets, req.body || {});
    } else {
      const name = String((req.body && req.body.name) || '').trim().toLowerCase();
      const rows = await fetchTransactionRows();
      const usedBy = rows.filter((r) => String(r.sof || '').trim().toLowerCase() === name).length;
      result = await investments.deleteAccount(sheets, req.body || {}, usedBy);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(result);
  } catch (err) {
    if (err instanceof ManageError) {
      res.status(err.status).json({ error: err.message, setupNeeded: err.setupNeeded });
      return;
    }
    throw err;
  }
}

async function actionAccountReorder(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'Use POST for ?action=account-reorder' });
    return;
  }
  try {
    const result = await reorderAccounts(getWriteSheetsClient(), (req.body || {}).names);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(result);
  } catch (err) {
    if (err instanceof ManageError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    throw err;
  }
}

module.exports = async (req, res) => {
  try {
    const action = req.query && req.query.action;
    if (action === 'investments') return await actionInvestments(req, res);
    if (action === 'investment-cash-candidates') return await actionCashCandidates(req, res);
    if (action === 'investment-cash') return await actionCashLegs(req, res);
    if (/^investment-(account-)?(save|delete)$/.test(action || '')) return await actionInvestmentWrite(req, res, action);
    if (action === 'account-reorder') return await actionAccountReorder(req, res);

    // ?balances=1 -- the desktop sidebar's account list (shared/bottom-nav.js):
    // name, type and running balance only, summed here so the sidebar never
    // downloads the whole transaction list. Investment accounts also get
    // `value` (what they're worth, from the Investments tab).
    if (req.query && req.query.balances) {
      const [accounts, rows] = await Promise.all([fetchAccountRows(), fetchTransactionRows()]);
      const today = isoFromDay(jakartaToday());
      const sums = runningBalances(rows, today);
      let values = {};
      if (accounts.some((a) => investments.isInvestmentType(a.type))) {
        try {
          const inv = await readInvestments(accounts, { today });
          inv.accounts.forEach((a) => { values[a.name] = a.value; });
        } catch (err) {
          console.error('Investment values skipped (non-fatal):', err);
          values = {};
        }
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        accounts: accounts.map((a) => {
          const out = { name: a.name, type: a.type, balance: sums[String(a.name).trim()] || 0 };
          if (investments.isInvestmentType(a.type)) out.value = values[a.name] === undefined ? null : values[a.name];
          return out;
        }),
        updatedAt: new Date().toISOString(),
      });
      return;
    }

    const [accounts, lastReconciledByName] = await Promise.all([
      fetchAccountRows(),
      getLastReconciledTimestamps(getSheetsClient()),
    ]);
    // lastReconciledAt is an ISO timestamp (when the reconciliation action was
    // logged), not a statement date -- see accounts/index.html's
    // lastReconciledLabel() for how it's turned into "Today"/"Yesterday"/etc.
    const accountsWithReconciled = accounts.map((a) => ({
      ...a,
      lastReconciledAt: lastReconciledByName[String(a.name).trim().toLowerCase()] || null,
    }));
    // No caching: lastReconciledAt (and the balances shown alongside it) must
    // reflect the current sheet state every time the accounts page opens --
    // an s-maxage here previously let Vercel's edge cache serve up to a few
    // minutes of stale post-reconciliation data.
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ accounts: accountsWithReconciled, updatedAt: new Date().toISOString() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
