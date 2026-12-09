const { fetchAccountRows, fetchTransactionRows } = require('./_lib/sheets');
const { getSheetsClient, getLastReconciledTimestamps } = require('./_lib/reconcile');
const { jakartaToday, isoFromDay } = require('./_lib/week');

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

module.exports = async (req, res) => {
  try {
    // ?balances=1 -- the desktop sidebar's account list (shared/bottom-nav.js):
    // name, type and running balance only, summed here so the sidebar never
    // downloads the whole transaction list. Lives in this file (not its own
    // /api file) because of the Vercel Hobby 12-function cap.
    if (req.query && req.query.balances) {
      const [accounts, rows] = await Promise.all([fetchAccountRows(), fetchTransactionRows()]);
      const sums = runningBalances(rows, isoFromDay(jakartaToday()));
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        accounts: accounts.map((a) => ({ name: a.name, type: a.type, balance: sums[String(a.name).trim()] || 0 })),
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
