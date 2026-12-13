const { fetchClassifiedTransactionRowsWithSplits } = require('./_lib/sheets');

// A row's split (api/_lib/splits.js) as the list sends it: the lines that
// count, or -- when they don't add up -- the lines as typed plus the error.
function splitOut(r) {
  if (!r.split) return null;
  const lines = r.split.error
    ? r.split.raw.map((l) => ({ category: l.category, amount: l.amount, spreadWeeks: l.spreadWeeks, memo: l.memo, steal: !!l.steal }))
    : r.split.lines.map((l) => ({ category: l.category, group: l.group, amount: l.amount, role: l.role, spreadWeeks: l.spreadWeeks, memo: l.memo, steal: !!l.steal }));
  return { lines, error: r.split.error };
}

module.exports = async (req, res) => {
  try {
    const { rows, splitWarnings } = await fetchClassifiedTransactionRowsWithSplits();

    const sorted = rows.slice().sort((a, b) => {
      if (!a.date && !b.date) return b.rowNumber - a.rowNumber;
      if (!a.date) return 1;
      if (!b.date) return -1;
      return b.date - a.date;
    });

    // Always fresh -- this list changes as you add/edit/delete, unlike the
    // mostly-static read pages, so no CDN caching here.
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      transactions: sorted.map((r) => ({
        rowNumber: r.rowNumber,
        payee: r.payee,
        type: r.type,
        sof: r.sof,
        date: r.date ? r.date.toISOString().slice(0, 10) : null,
        month: r.month,
        cleared: r.isCleared ? 'Cleared' : 'Uncleared',
        amount: r.amount,
        notes: r.notes,
        pending: r.isPending,
        matchId: r.matchId,
        matchStatus: r.matchStatus,
        transfer: r.isTransfer,
        paymentId: r.paymentId,
        // WS1: effective Kind (Fixed / Variable / Transfer / Income), the
        // rule that set it, and the Bill ID (Source ID) if any.
        kind: r.kind,
        kindRule: r.kindRule,
        billId: r.billId,
        // Category system (C1): effective category, its group and the rule
        // that set it (see api/_lib/categories.js). category is null for
        // transfers and unmatched Income rows, "Uncategorised" for
        // unmatched Expense rows.
        category: r.category,
        categoryGroup: r.categoryGroup,
        categoryRule: r.categoryRule,
        // Spread income / spread expense (api/_lib/week.js): weeks this row
        // is spread over, or null.
        spreadWeeks: r.spreadWeeks,
        steal: !!r.steal,
        // Split transactions: the category lines, or null.
        split: splitOut(r),
      })),
      splitWarnings,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
