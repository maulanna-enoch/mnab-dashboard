// Payee registry endpoint. Dispatches on `action` the same way
// api/reconcile.js does, rather than adding a sibling file -- Vercel
// Hobby's 12-Serverless-Function cap was already fully used before issue
// #52 (see MNAB-project-state.md).
//
// GET (no action, or ?action=list): read-only. Powers the Payee field's
// autocomplete <datalist> (transaction-form.js) and the Payees management
// page's list view. Reads ONLY from the `Payees` tab -- it no longer
// touches `transactions` at all. `Payees` is now the single source of
// truth for "which payees exist," populated automatically by
// transactions-add.js's upsert on every save (see api/_lib/sheets.js's
// upsertPayee) plus the one-time/rerunnable backfill below.
//
// GET ?action=categories (Category system C1): the category list for
// pickers and colours -- the Categories tab, or the built-in starter list
// when that tab doesn't exist yet (fromTab false). Lives here rather than
// in a new file for the same function-cap reason.
//
// POST action=set-coords: manual-override write path for the Payees page --
// set (or, by omitting lat/lon, clear) one payee's stored coordinates.
// Also how a payee with no transactions yet gets pre-seeded.
//
// POST action=set-category (Category system C3): set or clear one payee's
// default category (Payees column F). category: a name from the Categories
// tab, or '' / null to clear.
//
// POST action=set-kind: set or clear one payee's Fixed / Variable override
// (WS1, the "payee rule" step of api/_lib/kinds.js), stored in the Payees
// tab's Kind column.
//
// Category management (the /manage page; logic in api/_lib/manage.js):
//   GET ?action=categories&details=1 -> also each category's envelope and
//       how many stored references (transactions, payee defaults, bills,
//       payee rules) a rename or delete would move.
//   POST action=category-create  { category: { name, group, colour,
//       active, bankLabels, envelope } }
//   POST action=category-update  { name, changes: {...same fields},
//       merge } -- a rename moves every stored reference to the new name;
//       renaming onto an existing category answers 409 unless merge: true.
//   POST action=category-delete  { name, moveTo } -- references move to
//       moveTo, or are cleared (automatic categorising again) when blank.
//
// Payee rules (the Rules tab on /payees; logic in api/_lib/payee-rules.js):
//   GET ?action=rules[&from=<transactions row>] -> every rule in run order
//       (with any problem), the distinct original texts in transactions for
//       the live preview, and, with `from`, that row's original text to
//       start a new rule from.
//   POST action=rule-save    { row?, expect?, rule, position? }
//   POST action=rule-reorder { rows, expect }
//   POST action=rule-delete  { row, expect }
//   POST action=rule-apply-plan            -> what Apply would change
//   POST action=rule-apply   { rows: [{ row, payee }] }
//
// Transaction shortcuts (Home's quick-add chips, edited on /shortcuts;
// logic in api/_lib/shortcuts.js), addressed by label:
//   GET ?action=shortcuts                 -> { shortcuts, fromTab }
//   POST action=shortcut-save    { original?, shortcut }
//   POST action=shortcut-delete  { label }
//   POST action=shortcut-reorder { labels }
//
// POST action=backfill: seeds `Payees` (existence-only, no coordinates)
// from every distinct payee name already in `transactions` history. Needed
// once after this feature ships, since `Payees` starts empty -- without it
// the autocomplete would show nothing until each payee is used again
// post-migration (same trap as issue #38's Gmail-label backlog). Safe to
// re-run any time -- skips whatever already has a row.
const {
  getSheetsClient,
  getWriteSheetsClient,
  fetchTransactionRows,
  fetchPayeeRows,
  fetchCategoryRows,
  upsertPayee,
  clearPayeeCoords,
  setPayeeKind,
  setPayeeCategory,
} = require('./_lib/sheets');
const { normalizeSpendingKind } = require('./_lib/kinds');
const manage = require('./_lib/manage');
const payeeRules = require('./_lib/payee-rules');
const shortcuts = require('./_lib/shortcuts');
const { sortCategories, UNCATEGORISED, normalizeCategoryName } = require('./_lib/categories');

async function actionList(res) {
  const sheets = getSheetsClient();
  const rows = await fetchPayeeRows(sheets);
  const payees = rows
    .map((r) => ({ name: r.name, lat: r.lat, lon: r.lon, kind: r.kind, category: r.category || null }))
    .sort((a, b) => a.name.localeCompare(b.name));

  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate');
  res.status(200).json({ payees, updatedAt: new Date().toISOString() });
}

async function actionCategories(res, withDetails) {
  const sheets = getSheetsClient();
  const [{ categories, fromTab }, details] = await Promise.all([
    fetchCategoryRows(sheets),
    withDetails ? manage.categoryDetails(sheets) : Promise.resolve(null),
  ]);
  // The manage page needs what it just wrote; pickers can be a minute old.
  res.setHeader('Cache-Control', withDetails ? 'no-store' : 's-maxage=60, stale-while-revalidate');
  res.status(200).json({
    categories: sortCategories(categories).map((c) => {
      const out = {
        name: c.name,
        group: c.group,
        colour: c.colour,
        order: c.order,
        active: c.active,
      };
      if (details) {
        const d = details.byCategory[c.name.trim().replace(/\s+/g, ' ').toLowerCase()] || {};
        Object.assign(out, { bankLabels: c.bankLabels || [], envelope: d.envelope || null, customColour: d.customColour || null, used: d.used || 0 });
      }
      return out;
    }),
    uncategorised: UNCATEGORISED,
    fromTab,
    warning: fromTab ? null : 'No Categories tab yet: showing the starter list. Your first change here creates the tab from it.',
    updatedAt: new Date().toISOString(),
  });
}

async function actionSetCoords(body, res) {
  const { name, lat, lon } = body || {};
  if (!name || !String(name).trim()) {
    res.status(400).json({ error: 'name is required' });
    return;
  }

  const sheets = getWriteSheetsClient();
  const clearing = lat === null || lat === undefined || lat === '' || lon === null || lon === undefined || lon === '';

  if (clearing) {
    await clearPayeeCoords(sheets, name);
    res.status(200).json({ ok: true, cleared: true });
    return;
  }

  const numLat = Number(lat);
  const numLon = Number(lon);
  if (!Number.isFinite(numLat) || numLat < -90 || numLat > 90) {
    res.status(400).json({ error: 'lat must be a number between -90 and 90' });
    return;
  }
  if (!Number.isFinite(numLon) || numLon < -180 || numLon > 180) {
    res.status(400).json({ error: 'lon must be a number between -180 and 180' });
    return;
  }

  await upsertPayee(sheets, { name, lat: numLat, lon: numLon });
  res.status(200).json({ ok: true, cleared: false });
}

// POST action=set-kind (WS1): a payee's Fixed / Variable override, used by
// every transaction with that payee that has no Bill ID and no hand-set
// Kind (see api/_lib/kinds.js). kind: 'Fixed' | 'Variable' | '' / null to
// clear.
async function actionSetCategory(body, res) {
  const { name, category } = body || {};
  if (!name || !String(name).trim()) {
    res.status(400).json({ error: 'name is required' });
    return;
  }
  const wanted = normalizeCategoryName(category);
  let canonical = '';
  if (wanted) {
    const { categories } = await fetchCategoryRows(getSheetsClient());
    const hit = categories.find((c) => c.name.toLowerCase() === wanted.toLowerCase());
    if (!hit || wanted.toLowerCase() === UNCATEGORISED.toLowerCase()) {
      res.status(400).json({ error: `"${wanted}" is not a category on the Categories tab` });
      return;
    }
    canonical = hit.name;
  }
  await setPayeeCategory(getWriteSheetsClient(), name, canonical || null);
  res.status(200).json({ ok: true, category: canonical || null });
}

async function actionSetKind(body, res) {
  const { name, kind } = body || {};
  if (!name || !String(name).trim()) {
    res.status(400).json({ error: 'name is required' });
    return;
  }
  const clearing = kind === null || kind === undefined || kind === '';
  if (!clearing && !normalizeSpendingKind(kind)) {
    res.status(400).json({ error: 'kind must be Fixed, Variable, or empty to clear' });
    return;
  }
  await setPayeeKind(getWriteSheetsClient(), name, clearing ? null : kind);
  res.status(200).json({ ok: true, kind: clearing ? null : normalizeSpendingKind(kind) });
}

async function actionBackfill(res) {
  const sheets = getWriteSheetsClient();
  const [txnRows, payeeRows] = await Promise.all([
    fetchTransactionRows(),
    fetchPayeeRows(sheets),
  ]);

  const existingKeys = new Set(payeeRows.map((r) => r.name.trim().toLowerCase()));
  const seen = new Set();
  const toAdd = [];
  txnRows.forEach((r) => {
    const name = (r.payee || '').trim();
    if (!name) return;
    const key = name.toLowerCase();
    if (existingKeys.has(key) || seen.has(key)) return;
    seen.add(key);
    toAdd.push(name);
  });

  // Sequential, not Promise.all -- each upsertPayee does its own
  // read-then-write against the same tab, and running them concurrently
  // would race (two inserts could both read "not found yet" and append
  // duplicate rows for the same payee).
  for (const name of toAdd) {
    await upsertPayee(sheets, { name });
  }

  res.status(200).json({ ok: true, added: toAdd.length, alreadyPresent: existingKeys.size });
}

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') {
      const action = (req.query && req.query.action) || 'list';
      if (action === 'list') return await actionList(res);
      if (action === 'categories') return await actionCategories(res, req.query && req.query.details === '1');
      if (action === 'rules') {
        const data = await payeeRules.listRules(getSheetsClient(), { from: req.query && req.query.from });
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json(data);
      }
      if (action === 'shortcuts') {
        const data = await shortcuts.listShortcuts(getSheetsClient());
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json(data);
      }
      res.status(400).json({ error: 'Unknown GET action. Use ?action=list (or omit action), ?action=categories, ?action=rules or ?action=shortcuts.' });
      return;
    }

    if (req.method !== 'POST') {
      res.status(405).json({ error: 'Use GET or POST' });
      return;
    }

    const action = req.body && req.body.action;
    switch (action) {
      case 'set-coords':
        return await actionSetCoords(req.body, res);
      case 'set-kind':
        return await actionSetKind(req.body, res);
      case 'set-category':
        return await actionSetCategory(req.body, res);
      case 'backfill':
        return await actionBackfill(res);
      case 'category-create':
        return res.status(200).json(await manage.createCategory(getWriteSheetsClient(), (req.body && req.body.category) || {}));
      case 'category-update':
        return res.status(200).json(await manage.updateCategory(getWriteSheetsClient(), req.body.name, req.body.changes || {}, { merge: req.body.merge === true }));
      case 'category-delete':
        return res.status(200).json(await manage.deleteCategory(getWriteSheetsClient(), req.body.name, req.body.moveTo || null));
      case 'rule-save':
        return res.status(200).json(await payeeRules.saveRule(getWriteSheetsClient(), req.body));
      case 'rule-reorder':
        return res.status(200).json(await payeeRules.reorderRules(getWriteSheetsClient(), req.body));
      case 'rule-delete':
        return res.status(200).json(await payeeRules.deleteRule(getWriteSheetsClient(), req.body));
      case 'rule-apply-plan':
        return res.status(200).json(await payeeRules.applyPlan(getSheetsClient()));
      case 'rule-apply':
        return res.status(200).json(await payeeRules.applyRules(getWriteSheetsClient(), req.body));
      case 'shortcut-save':
        return res.status(200).json(await shortcuts.saveShortcut(getWriteSheetsClient(), req.body));
      case 'shortcut-delete':
        return res.status(200).json(await shortcuts.deleteShortcut(getWriteSheetsClient(), req.body));
      case 'shortcut-reorder':
        return res.status(200).json(await shortcuts.reorderShortcuts(getWriteSheetsClient(), req.body));
      default:
        res.status(400).json({ error: 'Unknown or missing action. Use one of: set-coords, set-kind, set-category, backfill, category-create, category-update, category-delete, rule-save, rule-reorder, rule-delete, rule-apply-plan, rule-apply, shortcut-save, shortcut-delete, shortcut-reorder.' });
    }
  } catch (err) {
    if (err instanceof manage.ManageError) {
      res.status(err.status).json({ error: err.message, mergeInto: err.mergeInto, setupNeeded: err.setupNeeded });
      return;
    }
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
