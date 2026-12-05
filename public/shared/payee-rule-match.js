/* Payee rules: the matcher, shared by the browser and the API.
 *
 * A port of the pure half of apps-script/PayeeRules.gs, which applies the
 * rules on the `PayeeRules` tab as emails import. Loaded in the browser by
 * /payees (live preview while editing a rule) and required by
 * api/_lib/payee-rules.js (the rules API and "Apply to existing rows"), the
 * same way api/transactions-update.js requires shared/txn-match.js.
 *
 * MIRRORED with PayeeRules.gs: parsePayeeRules_, matchPayeeRule_,
 * testRule_, renderRuleTemplate_, buildRawImport_, parseRawImport_,
 * planPayeeRuleChanges_ and their helpers. **Change both together**, or
 * the preview shows what the import won't do.
 *
 * How rules run: sorted by Order (blank = after every numbered rule; ties
 * by sheet row), and the FIRST active rule that matches wins. Rules don't
 * chain: every rule tests the parser's original payee / notes.
 *
 *   PayeeRuleMatch.parseRules(rows, knownCategories)
 *       rows: [{ row, order, active, source, sof, matchOn, matchType,
 *       pattern, setPayee, setNotes, transfer, setCategory }] as read from
 *       the tab. knownCategories: { lowercased name: canonical name } or
 *       null. -> { rules (sorted, active only), errors: [{ row, message }] }
 *   PayeeRuleMatch.match(rules, { source, sof, payee, notes, amount })
 *       -> null, or { rule, payee, notes, transfer, category }
 *   PayeeRuleMatch.plan(rules, rows, sourceForSof)
 *       -> the changes "Apply Payee Rules to All Rows" would make
 */
(function (global) {
  const SOURCES = ['any', 'mandiri', 'ocbc', 'jago'];
  const MATCH_ON = ['payee', 'notes', 'either'];
  const MATCH_TYPES = ['equals', 'contains', 'starts with', 'regex'];
  const SKIP_RE = /^\s*(\[NEEDS REVIEW\]|\[FAILED TRANSFER\]|\[NO RECEIPT\]|grab\s*\*|payment (to|from) )/i;
  const AUTO_IMPORTED_SUFFIX = ' (Auto-imported)';
  const ARROW = ' → ';

  function tidy(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  }
  function normalizeSource(v) {
    const s = String(v || '').trim().toLowerCase().replace(/^mnab\//, '');
    return s === 'any' ? '' : s;
  }
  function parseTransfer(v) {
    if (v === true) return true;
    if (v === false) return false;
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (s === 'true' || s === 'yes') return true;
    if (s === 'false' || s === 'no') return false;
    return null;
  }
  function isTruthy(v) {
    return v === true || String(v).trim().toUpperCase() === 'TRUE';
  }
  function normalizeMatchType(v) {
    let t = String(v || 'contains').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
    if (t === 'startswith') t = 'starts with';
    return t;
  }

  // ── Loading ──────────────────────────────────────────────────────────
  // One rule (as read from the tab) -> { rule } or { error }. Inactive
  // rows give { inactive: true } (still checked, so the list can flag a
  // broken rule before it's switched on).
  function parseOne(r, knownCategories) {
    const rowLabel = 'Row ' + r.row;
    const pattern = String(r.pattern == null ? '' : r.pattern);
    if (!pattern.trim()) return { error: rowLabel + ': no Pattern — skipped.' };

    const matchType = normalizeMatchType(r.matchType);
    if (MATCH_TYPES.indexOf(matchType) === -1) {
      return { error: rowLabel + ': unknown Match Type "' + r.matchType + '" — skipped.' };
    }
    const matchOn = String(r.matchOn || 'payee').trim().toLowerCase();
    if (MATCH_ON.indexOf(matchOn) === -1) {
      return { error: rowLabel + ': unknown Match On "' + r.matchOn + '" — skipped.' };
    }
    let re = null;
    if (matchType === 'regex') {
      try {
        re = new RegExp(pattern.trim(), 'i');
      } catch (err) {
        return { error: rowLabel + ': invalid regex /' + pattern + '/ (' + err.message + ') — skipped.' };
      }
    }
    const orderRaw = r.order;
    const order = orderRaw === '' || orderRaw == null || isNaN(Number(orderRaw)) ? Infinity : Number(orderRaw);

    let setCategory = tidy(r.setCategory);
    let warning = null;
    if (setCategory && knownCategories) {
      const known = knownCategories[setCategory.toLowerCase()];
      if (!known) {
        warning = rowLabel + ': Set Category "' + setCategory + '" is not on the Categories tab — the rule still runs, without a category.';
        setCategory = '';
      } else {
        setCategory = known;
      }
    }

    return {
      warning,
      rule: {
        rowNum: r.row,
        order,
        label: order === Infinity ? 'row ' + r.row : '#' + order,
        source: normalizeSource(r.source),
        sof: String(r.sof || '').trim().toLowerCase(),
        matchOn,
        matchType,
        pattern: matchType === 'regex' ? pattern.trim() : tidy(pattern).toLowerCase(),
        re,
        setPayee: String(r.setPayee == null ? '' : r.setPayee),
        setNotes: String(r.setNotes == null ? '' : r.setNotes),
        transfer: parseTransfer(r.transfer),
        setCategory,
      },
    };
  }

  function sortRules(rules) {
    return rules.sort((a, b) => {
      if (a.order !== b.order) return a.order < b.order ? -1 : 1;
      return a.rowNum - b.rowNum;
    });
  }

  function parseRules(rows, knownCategories) {
    const rules = [];
    const errors = [];
    (rows || []).forEach((r) => {
      if (!isTruthy(r.active)) return;
      const out = parseOne(r, knownCategories || null);
      if (out.error) { errors.push({ row: r.row, message: out.error }); return; }
      if (out.warning) errors.push({ row: r.row, message: out.warning });
      rules.push(out.rule);
    });
    return { rules: sortRules(rules), errors };
  }

  // ── Matching ─────────────────────────────────────────────────────────
  function testRule(rule, text) {
    if (rule.re) return text.match(rule.re);
    const hay = text.toLowerCase();
    const ok = rule.matchType === 'equals' ? hay === rule.pattern
      : rule.matchType === 'starts with' ? hay.indexOf(rule.pattern) === 0
      : hay.indexOf(rule.pattern) !== -1;
    return ok ? [text] : null;
  }

  function formatIdr(amount) {
    const n = Math.round(Number(amount) || 0);
    return 'Rp ' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }

  function renderTemplate(tpl, ctx, groups) {
    return String(tpl || '').replace(/\{([a-z]+|\d)\}/gi, (whole, key) => {
      if (/^\d$/.test(key)) {
        const n = Number(key);
        if (n === 0) return groups[0] || '';
        return groups.length > n && groups[n] != null ? groups[n] : '';
      }
      switch (key.toLowerCase()) {
        case 'payee': return ctx.payee;
        case 'notes': return ctx.notes;
        case 'sof': return ctx.sof;
        case 'amount': return formatIdr(ctx.amount);
        default: return whole;
      }
    });
  }

  // Applies ONE rule (no ordering): the result, or null.
  function applyRule(r, input) {
    const payee = tidy(input.payee);
    if (SKIP_RE.test(payee)) return null;
    const notes = tidy(input.notes);
    const source = normalizeSource(input.source);
    const sof = String(input.sof || '').trim().toLowerCase();
    if (r.source && r.source !== source) return null;
    if (r.sof && r.sof !== sof) return null;
    const targets = r.matchOn === 'payee' ? [payee] : r.matchOn === 'notes' ? [notes] : [payee, notes];
    let groups = null;
    for (let t = 0; t < targets.length && !groups; t++) groups = testRule(r, targets[t]);
    if (!groups) return null;
    const ctx = { payee, notes, sof: input.sof || '', amount: input.amount };
    const newPayee = tidy(renderTemplate(r.setPayee, ctx, groups));
    const notesTpl = r.setNotes.trim();
    const newNotes = notesTpl === '' ? null
      : notesTpl === '-' ? ''
      : tidy(renderTemplate(r.setNotes, ctx, groups));
    return {
      rule: r,
      payee: newPayee || payee, // a rule can't blank the payee
      notes: newNotes,
      transfer: r.transfer,
      category: r.setCategory || null,
    };
  }

  function match(rules, input) {
    for (let i = 0; i < rules.length; i++) {
      const hit = applyRule(rules[i], input);
      if (hit) return hit;
    }
    return null;
  }

  // ── Raw Import / Payee Rule cells ────────────────────────────────────
  function buildRawImport(source, payee, notes) {
    let src = String(source || '');
    if (src && src.indexOf('mnab/') !== 0) src = 'mnab/' + src;
    return [src, String(payee || ''), String(notes || '')].join('\n').replace(/\n+$/, '');
  }
  function parseRawImport(cell) {
    const lines = String(cell || '').split('\n');
    if (lines.length < 2 || !/^mnab\//.test(lines[0])) return null;
    return { source: lines[0], payee: lines[1] || '', notes: lines.slice(2).join(' ') };
  }
  function formatPayeeRuleCell(label, payee) { return label + ARROW + payee; }
  function parsePayeeRuleCell(cell) {
    const s = String(cell || '').trim();
    if (!s) return null;
    const i = s.indexOf(ARROW);
    if (i === -1) return { label: s, payee: null };
    return { label: s.slice(0, i), payee: s.slice(i + ARROW.length) };
  }
  function categoryRuleFor(label) { return 'rule ' + label; }
  function isRuleCategoryRule(v) { return /^rule\b/i.test(String(v || '').trim()); }
  function isManualCategory(category, categoryRule) {
    const cat = String(category || '').trim();
    const rule = String(categoryRule || '').trim().toLowerCase();
    if (!cat || cat.toLowerCase() === 'uncategorised') return false;
    return rule === '' || rule === 'manual';
  }

  // The text a row was imported with: its Raw Import, or (no Raw Import
  // yet) today's Payee / Notes with the " (Auto-imported)" suffix taken
  // off an email row. null for a row rules never touch.
  function originalOf(r, sourceForSof) {
    if (String(r.receiptId || '').trim()) return null; // Grab-enriched
    const currentPayee = tidy(r.payee);
    if (!currentPayee) return null;
    let raw = parseRawImport(r.raw);
    const hadRaw = !!raw;
    if (!raw) {
      let notes = String(r.notes || '');
      if (String(r.messageId || '').trim()) {
        if (notes.slice(-AUTO_IMPORTED_SUFFIX.length) === AUTO_IMPORTED_SUFFIX) {
          notes = notes.slice(0, -AUTO_IMPORTED_SUFFIX.length);
        } else if (notes === AUTO_IMPORTED_SUFFIX.trim()) {
          notes = '';
        }
      }
      raw = { source: (sourceForSof && sourceForSof(r.sof)) || 'mnab/other', payee: currentPayee, notes };
    }
    if (SKIP_RE.test(tidy(raw.payee)) || SKIP_RE.test(currentPayee)) return null;
    return { raw, hadRaw };
  }

  // ── Re-apply to rows already in the sheet ────────────────────────────
  // Same rules as planPayeeRuleChanges_: only a row whose Payee nobody
  // edited by hand changes. Returns [{ rowNum, before, after, rawToSave,
  // labelOnly }].
  function plan(rules, rows, sourceForSof) {
    const byLabel = {};
    rules.forEach((r) => { if (!byLabel[r.label]) byLabel[r.label] = r; });

    const changes = [];
    rows.forEach((r) => {
      const orig = originalOf(r, sourceForSof);
      if (!orig) return;
      const raw = orig.raw;
      const currentPayee = tidy(r.payee);
      const rawPayee = tidy(raw.payee);

      const input = { source: raw.source, sof: r.sof, payee: raw.payee, notes: raw.notes, amount: r.amount };
      const ruleOutput = (rule) => {
        try { const h = match([rule], input); return h ? h.payee : null; } catch (err) { return null; }
      };

      const prev = parsePayeeRuleCell(r.payeeRule);
      let untouched = currentPayee === rawPayee;
      if (!untouched && prev) {
        if (prev.payee !== null) {
          untouched = currentPayee === tidy(prev.payee);
        } else {
          const prevRule = byLabel[prev.label];
          untouched = isTruthy(r.pending) || (!!prevRule && ruleOutput(prevRule) === currentPayee);
        }
      }
      if (!untouched) return;

      let hit = null;
      try { hit = match(rules, input); } catch (err) { hit = null; }

      const before = {
        payee: String(r.payee || ''), notes: String(r.notes || ''),
        transfer: isTruthy(r.transfer), payeeRule: String(r.payeeRule || ''),
        category: String(r.category || ''), categoryRule: String(r.categoryRule || ''),
      };
      let after;
      if (hit) {
        after = {
          payee: hit.payee,
          notes: hit.notes !== null ? hit.notes : before.notes,
          transfer: hit.transfer !== null ? hit.transfer : before.transfer,
          payeeRule: formatPayeeRuleCell(hit.rule.label, hit.payee),
        };
      } else if (prev) {
        after = { payee: raw.payee, notes: before.notes, transfer: before.transfer, payeeRule: '' };
      } else if (isRuleCategoryRule(before.categoryRule) && !isManualCategory(before.category, before.categoryRule)) {
        after = { payee: before.payee, notes: before.notes, transfer: before.transfer, payeeRule: before.payeeRule };
      } else {
        return;
      }

      after.category = before.category;
      after.categoryRule = before.categoryRule;
      if (!isManualCategory(before.category, before.categoryRule)) {
        if (hit && hit.category) {
          after.category = hit.category;
          after.categoryRule = categoryRuleFor(hit.rule.label);
        } else if (isRuleCategoryRule(before.categoryRule)) {
          after.category = '';
          after.categoryRule = '';
        }
      }

      const textChanges = tidy(before.payee) !== tidy(after.payee) ||
        before.notes !== after.notes || before.transfer !== after.transfer;
      const visible = textChanges || before.category !== after.category || before.categoryRule !== after.categoryRule;
      if (!visible && before.payeeRule === after.payeeRule) return;
      changes.push({
        rowNum: r.rowNum, before, after, labelOnly: !visible,
        rawToSave: orig.hadRaw || !textChanges ? null : buildRawImport(raw.source, raw.payee, raw.notes),
      });
    });
    return changes;
  }

  const api = {
    SOURCES, MATCH_ON, MATCH_TYPES, SKIP_RE, AUTO_IMPORTED_SUFFIX,
    tidy, normalizeSource, normalizeMatchType, parseTransfer, isTruthy,
    parseOne, parseRules, sortRules, testRule, renderTemplate, formatIdr,
    applyRule, match, buildRawImport, parseRawImport, formatPayeeRuleCell,
    parsePayeeRuleCell, categoryRuleFor, isRuleCategoryRule, isManualCategory,
    originalOf, plan,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.PayeeRuleMatch = api;
})(typeof window !== 'undefined' ? window : globalThis);
