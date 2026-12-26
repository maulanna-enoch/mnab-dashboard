/* Payee rules: the Rules tab on /payees.
 *
 * Lists the `PayeeRules` tab in the order rules run (first match wins),
 * lets you drag to reorder, create / edit / delete a rule with a live
 * preview against the original bank text of every transaction, and apply
 * the current rules to existing rows. API: /api/payees-list
 * (?action=rules, rule-*), logic in api/_lib/payee-rules.js. Matching is
 * shared/payee-rule-match.js, mirrored with apps-script/PayeeRules.gs.
 *
 * Uses the page's apiGet / apiPost / goto / escapeHtml and CategoryUI.
 */
(function () {
  const M = window.PayeeRuleMatch;
  const MAX_EXAMPLES = 8;
  const MAX_APPLY_SHOWN = 100;

  const S = {
    loaded: false,
    loading: null,
    rules: [],        // in run order
    originals: [],
    pending: 0,
    known: null,      // { lowercased: canonical } category names
    editing: null,    // { row|null, index, rule }
    plan: null,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => escapeHtml(s);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'rl-toast';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  }

  // ── Data ──────────────────────────────────────────────────────────────
  async function load(from) {
    const url = '/api/payees-list?action=rules' + (from ? '&from=' + encodeURIComponent(from) : '');
    const [data] = await Promise.all([
      apiGet(url),
      CategoryUI.load().then((c) => {
        S.known = {};
        c.categories.forEach((x) => { S.known[x.name.toLowerCase()] = x.name; });
      }).catch(() => {}),
    ]);
    S.rules = data.rules || [];
    S.originals = data.originals || [];
    S.pending = data.pending || 0;
    S.loaded = true;
    return data;
  }

  // Active rules, compiled, in list order. Each keeps a pointer to its row.
  function compile(list) {
    const out = [];
    list.forEach((r, i) => {
      if (!r.active) return;
      const p = M.parseOne({ ...r, order: i }, S.known);
      if (p.rule) { p.rule.src = r; out.push(p.rule); }
    });
    return out;
  }
  const inputOf = (o) => ({ source: o.source, sof: o.sof, payee: o.payee, notes: o.notes, amount: o.amount });
  const labelOf = (r) => (r.order != null ? '#' + r.order : 'row ' + r.row);

  // Rows each rule renames today (first match wins).
  function hitCounts() {
    const compiled = compile(S.rules);
    const counts = new Map();
    S.originals.forEach((o) => {
      const hit = M.match(compiled, inputOf(o));
      if (hit) counts.set(hit.rule.src.row, (counts.get(hit.rule.src.row) || 0) + o.count);
    });
    return counts;
  }

  // ── List ──────────────────────────────────────────────────────────────
  const FIELD_LABEL = { payee: 'Payee', notes: 'Notes', either: 'Payee or notes' };
  function whenText(r) {
    return `${FIELD_LABEL[r.matchOn] || 'Payee'} ${esc(r.matchType)} <code>${esc(r.pattern)}</code>`;
  }
  function thenHtml(r) {
    const parts = [];
    if (M.tidy(r.setPayee)) parts.push(`<span class="rl-to">→ ${esc(r.setPayee)}</span>`);
    if (r.setNotes.trim()) parts.push(`<span class="rl-tag">${r.setNotes.trim() === '-' ? 'Clears notes' : 'Notes: ' + esc(r.setNotes)}</span>`);
    if (r.transfer === true) parts.push('<span class="rl-tag">Transfer</span>');
    if (r.transfer === false) parts.push('<span class="rl-tag">Not a transfer</span>');
    if (r.setCategory) parts.push(CategoryUI.nameChip(r.setCategory));
    return parts.join('');
  }
  function scopeText(r) {
    const bits = [];
    if (r.source && r.source !== 'any') bits.push(r.source);
    if (r.sof) bits.push(r.sof);
    return bits;
  }

  const HANDLE = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.3"/><circle cx="10.5" cy="3.5" r="1.3"/><circle cx="5.5" cy="8" r="1.3"/><circle cx="10.5" cy="8" r="1.3"/><circle cx="5.5" cy="12.5" r="1.3"/><circle cx="10.5" cy="12.5" r="1.3"/></svg>';

  function render() {
    const listEl = $('rl-list');
    $('rl-loading').hidden = true;
    $('rl-count').textContent = S.rules.length ? plural(S.rules.length, 'rule') : '';
    const banner = $('rl-apply');
    banner.hidden = !S.pending;
    $('rl-apply-text').textContent = S.pending ? plural(S.pending, 'existing row') + ' to update' : '';
    $('rl-apply-idle').hidden = !!S.pending || !S.rules.length;

    if (!S.rules.length) {
      listEl.innerHTML = '<div class="rl-empty">No rules yet.</div>';
      return;
    }
    const counts = hitCounts();
    listEl.innerHTML = S.rules.map((r, i) => {
      const meta = scopeText(r);
      const n = counts.get(r.row) || 0;
      meta.push(r.active ? plural(n, 'row') : 'Off');
      if (r.comment) meta.push(esc(r.comment));
      return `
        <div class="rl-card${r.active ? '' : ' off'}" data-i="${i}">
          <button type="button" class="rl-handle" aria-label="Move rule ${i + 1}. Arrow keys move it." data-i="${i}">${HANDLE}</button>
          <div class="rl-body" data-i="${i}">
            <div class="rl-when">${whenText(r)}</div>
            <div class="rl-then">${thenHtml(r)}</div>
            <div class="rl-meta">${meta.join(' · ')}</div>
            ${r.problem ? `<div class="rl-problem">${esc(r.problem)}</div>` : ''}
          </div>
        </div>`;
    }).join('');
  }

  async function show(from, blank) {
    $('rl-error').hidden = true;
    if (!S.loaded) $('rl-loading').hidden = false;
    try {
      const data = await load(from);
      render();
      if (from) {
        if (data.seed && !data.seed.skipped) openEditor(null, seedRule(data.seed));
        else if (data.seed) { $('rl-error').textContent = 'Rules never change this transaction.'; $('rl-error').hidden = false; }
      } else if (blank) {
        openEditor(null, { ...blankRule(), ...blank });
      }
    } catch (err) {
      $('rl-loading').hidden = true;
      $('rl-error').textContent = 'Couldn’t load rules: ' + err.message;
      $('rl-error').hidden = false;
    }
  }

  // A starting rule from a transaction's original text: "starts with" its
  // payee minus trailing words holding digits (reference numbers, ids).
  function seedRule(seed) {
    const words = M.tidy(seed.payee).split(' ');
    while (words.length > 1 && /\d/.test(words[words.length - 1])) words.pop();
    const pattern = words.join(' ');
    const renamed = M.tidy(seed.current) && M.tidy(seed.current) !== M.tidy(seed.payee);
    const cat = seed.category && seed.category.toLowerCase() !== CategoryUI.UNCATEGORISED.toLowerCase() ? seed.category : '';
    return {
      active: true, source: 'any', sof: '', matchOn: 'payee', matchType: 'starts with',
      pattern, setPayee: renamed ? seed.current : '', setNotes: '', transfer: null, comment: '', setCategory: cat,
    };
  }

  // ── Drag to reorder ───────────────────────────────────────────────────
  let drag = null;

  function onHandleDown(e) {
    const h = e.target.closest('.rl-handle');
    if (!h || e.button > 0) return;
    e.preventDefault();
    const card = h.closest('.rl-card');
    const cards = [...$('rl-list').querySelectorAll('.rl-card')];
    const from = cards.indexOf(card);
    const rects = cards.map((c) => c.getBoundingClientRect());
    const gap = cards.length > 1 ? rects[1].top - rects[0].bottom : 8;
    h.setPointerCapture(e.pointerId);
    card.classList.add('dragging');
    cards.forEach((c) => { if (c !== card) c.classList.add('shift'); });
    drag = {
      id: e.pointerId, h, card, cards, from, to: from, rects, size: rects[from].height + gap,
      startY: e.clientY, y: e.clientY, startScroll: window.scrollY, raf: 0,
    };
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function layout() {
    const d = drag;
    const dy = d.y - d.startY + (window.scrollY - d.startScroll);
    d.card.style.transform = `translateY(${dy}px)`;
    const mid = d.rects[d.from].top + d.rects[d.from].height / 2 + dy;
    let to = 0;
    d.rects.forEach((r, i) => { if (i !== d.from && r.top + r.height / 2 - (window.scrollY - d.startScroll) < mid) to += 1; });
    d.to = to;
    d.cards.forEach((c, i) => {
      if (i === d.from) return;
      let shift = 0;
      if (d.from < d.to && i > d.from && i <= d.to) shift = -d.size;
      if (d.from > d.to && i >= d.to && i < d.from) shift = d.size;
      c.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  }

  function autoScroll() {
    if (!drag) return;
    const edge = 70;
    let v = 0;
    if (drag.y < edge) v = -Math.ceil((edge - drag.y) / 6);
    else if (drag.y > window.innerHeight - edge - 60) v = Math.ceil((drag.y - (window.innerHeight - edge - 60)) / 6);
    if (v) { window.scrollBy(0, v); layout(); }
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function onHandleMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    drag.y = e.clientY;
    layout();
  }

  function onHandleUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    cancelAnimationFrame(d.raf);
    d.cards.forEach((c) => { c.style.transform = ''; c.classList.remove('shift', 'dragging'); });
    if (e.type === 'pointercancel' || d.to === d.from) return;
    moveRule(d.from, d.to);
  }

  function onHandleKey(e) {
    const h = e.target.closest('.rl-handle');
    if (!h || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const from = Number(h.dataset.i);
    const to = from + (e.key === 'ArrowUp' ? -1 : 1);
    if (to < 0 || to >= S.rules.length) return;
    moveRule(from, to).then(() => {
      const next = $('rl-list').querySelector(`.rl-handle[data-i="${to}"]`);
      if (next) next.focus();
    });
  }

  async function moveRule(from, to) {
    const before = S.rules.slice();
    const [r] = S.rules.splice(from, 1);
    S.rules.splice(to, 0, r);
    S.rules.forEach((x, i) => { x.order = (i + 1) * 10; });
    render();
    const expect = {};
    before.forEach((x) => { expect[x.row] = { pattern: x.pattern, setPayee: x.setPayee }; });
    try {
      await apiPost('/api/payees-list', { action: 'rule-reorder', rows: S.rules.map((x) => x.row), expect });
      await refresh();
    } catch (err) {
      S.rules = before;
      render();
      alert(err.message);
      refresh();
    }
  }

  async function refresh() {
    try { await load(); render(); } catch (err) { /* keep what's shown */ }
  }

  // ── Editor ────────────────────────────────────────────────────────────
  function blankRule() {
    return {
      active: true, source: 'any', sof: '', matchOn: 'payee', matchType: 'contains',
      pattern: '', setPayee: '', setNotes: '', transfer: null, comment: '', setCategory: '',
    };
  }

  function openEditor(index, seed) {
    const existing = index == null ? null : S.rules[index];
    const r = existing ? { ...existing } : seed || blankRule();
    S.editing = { row: existing ? existing.row : null, index: existing ? index : 0, original: existing, rule: r };

    $('re-title').textContent = existing ? 'Edit rule' : 'New rule';
    $('re-match-on').value = r.matchOn || 'payee';
    $('re-match-type').value = r.matchType || 'contains';
    $('re-pattern').value = r.pattern || '';
    $('re-source').value = r.source || 'any';
    fillSofs(r.sof);
    $('re-set-payee').value = r.setPayee || '';
    $('re-set-notes').value = r.setNotes || '';
    $('re-comment').value = r.comment || '';
    $('re-active').checked = r.active !== false;
    $('re-active-row').hidden = !existing;
    $('re-delete').hidden = !existing;
    $('re-error').hidden = true;
    $('re-advanced').open = !!(r.setNotes || r.comment || (r.source && r.source !== 'any') || r.sof);
    renderTransfer();
    renderCat();
    renderTokens();
    preview();
    goto('rule');
    if (!existing) $('re-pattern').focus();
  }

  function fillSofs(current) {
    const set = new Set();
    S.originals.forEach((o) => { if (o.sof) set.add(String(o.sof)); });
    if (current) set.add(current);
    const opts = [...set].sort((a, b) => a.localeCompare(b));
    $('re-sof').innerHTML = '<option value="">Any account</option>' +
      opts.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
    $('re-sof').value = current || '';
  }

  function readEditor() {
    const r = S.editing.rule;
    r.matchOn = $('re-match-on').value;
    r.matchType = $('re-match-type').value;
    r.pattern = $('re-pattern').value;
    r.source = $('re-source').value;
    r.sof = $('re-sof').value;
    r.setPayee = $('re-set-payee').value;
    r.setNotes = $('re-set-notes').value;
    r.comment = $('re-comment').value;
    r.active = $('re-active').checked;
    return r;
  }

  function renderTransfer() {
    const t = S.editing.rule.transfer;
    const v = t === true ? 'true' : t === false ? 'false' : '';
    document.querySelectorAll('#re-transfer button').forEach((b) => b.classList.toggle('active', b.dataset.v === v));
  }
  function renderCat() {
    const c = S.editing.rule.setCategory;
    $('re-cat-btn').innerHTML = (c ? CategoryUI.nameChip(c) : '<span class="cat-none">Don’t set</span>') + '<span class="cat-pick-change">Change</span>';
  }

  function groupCount(pattern) {
    try { return new RegExp(pattern + '|').exec('').length - 1; } catch (err) { return 0; }
  }
  function renderTokens() {
    const r = S.editing.rule;
    const tokens = [];
    if (r.matchType === 'regex') {
      const n = Math.min(groupCount(r.pattern || ''), 9);
      for (let i = 1; i <= n; i++) tokens.push('{' + i + '}');
    }
    tokens.push('{payee}', '{notes}', '{amount}');
    $('re-tokens').innerHTML = tokens.map((t) => `<button type="button" class="re-token" data-t="${t}">${t}</button>`).join('');
  }

  let lastText = null; // the Set Payee / Set Notes field a token goes into
  function insertToken(t) {
    const el = lastText || $('re-set-payee');
    const s = el.selectionStart == null ? el.value.length : el.selectionStart;
    const e = el.selectionEnd == null ? s : el.selectionEnd;
    el.value = el.value.slice(0, s) + t + el.value.slice(e);
    el.focus();
    el.setSelectionRange(s + t.length, s + t.length);
    onEdit();
  }

  let previewTimer = 0;
  function onEdit() {
    readEditor();
    renderTokens();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(preview, 120);
  }

  // What this rule would do, at its place in the list: rows it renames, and
  // rows a rule above it gets first.
  function preview() {
    const box = $('re-preview');
    const r = readEditor();
    if (!M.tidy(r.pattern)) { box.innerHTML = '<div class="re-preview-sum muted">Type something to look for.</div>'; return; }
    const parsed = M.parseOne({ ...r, row: 0, active: true, order: 0 }, S.known);
    if (parsed.error) { box.innerHTML = `<div class="rl-problem">${esc(parsed.error.replace(/^Row \d+: /, ''))}</div>`; return; }
    const draft = parsed.rule;

    const others = S.rules.filter((x) => x.row !== S.editing.row);
    const pos = S.editing.row == null ? 0 : S.editing.index;
    const above = compile(others.slice(0, pos));

    let wins = 0;
    let taken = 0;
    const takers = new Map();
    const examples = [];
    S.originals.forEach((o) => {
      const input = inputOf(o);
      const hit = M.applyRule(draft, input);
      if (!hit) return;
      const first = M.match(above, input);
      if (first) {
        taken += o.count;
        const l = labelOf(first.rule.src);
        takers.set(l, (takers.get(l) || 0) + o.count);
        examples.push({ o, taken: l, to: first.payee });
      } else {
        wins += o.count;
        examples.push({ o, to: hit.payee });
      }
    });
    if (!wins && !taken) { box.innerHTML = '<div class="re-preview-sum muted">No transactions match.</div>'; return; }

    const sum = [`<strong>${plural(wins, 'row')}</strong>`];
    if (taken) sum.push(`<span class="muted">${plural(taken, 'row')} caught first by ${[...takers.keys()].join(', ')}</span>`);
    examples.sort((a, b) => (!!a.taken - !!b.taken) || b.o.count - a.o.count);
    box.innerHTML = `<div class="re-preview-sum">${sum.join(' · ')}</div>` +
      examples.slice(0, MAX_EXAMPLES).map((x) => `
        <div class="re-ex${x.taken ? ' taken' : ''}">
          <span class="re-ex-from">${esc(x.o.payee)}${x.o.count > 1 ? ` <span class="re-ex-count">×${x.o.count}</span>` : ''}</span>
          <span class="re-ex-to">${x.taken ? esc(x.taken) + ' → ' : '→ '}${esc(x.to)}</span>
        </div>`).join('');
  }

  async function pickCat() {
    let choice;
    try {
      choice = await CategoryUI.pick({ title: 'Set category', current: S.editing.rule.setCategory, type: 'any', allowAuto: true, autoLabel: 'Don’t set' });
    } catch (err) { alert(err.message); return; }
    if (!choice) return;
    S.editing.rule.setCategory = choice === 'auto' ? '' : choice;
    renderCat();
  }

  function setBusy(busy) {
    ['re-save', 're-delete'].forEach((id) => { $(id).disabled = busy; });
  }
  function showError(msg) { $('re-error').textContent = msg; $('re-error').hidden = false; }

  async function save() {
    const r = readEditor();
    const ed = S.editing;
    setBusy(true);
    $('re-error').hidden = true;
    try {
      const body = {
        action: 'rule-save',
        rule: {
          active: r.active, source: r.source, sof: r.sof, matchOn: r.matchOn, matchType: r.matchType,
          pattern: r.pattern, setPayee: r.setPayee, setNotes: r.setNotes, transfer: r.transfer,
          comment: r.comment, setCategory: r.setCategory,
        },
      };
      if (ed.row != null) {
        body.row = ed.row;
        body.expect = { pattern: ed.original.pattern, setPayee: ed.original.setPayee };
      } else {
        body.position = 0;
      }
      await apiPost('/api/payees-list', body);
      setBusy(false);
      backToList();
      await refresh();
    } catch (err) {
      setBusy(false);
      showError(err.message);
    }
  }

  async function del() {
    const ed = S.editing;
    if (!ed || ed.row == null) return;
    if (!confirm('Delete this rule? Rows it renamed keep their names until you apply rules again.')) return;
    setBusy(true);
    try {
      await apiPost('/api/payees-list', { action: 'rule-delete', row: ed.row, expect: { pattern: ed.original.pattern, setPayee: ed.original.setPayee } });
      setBusy(false);
      backToList();
      await refresh();
    } catch (err) {
      setBusy(false);
      showError(err.message);
    }
  }

  function backToList() {
    goto('list');
    setTab('rules');
  }

  // ── Apply to existing rows ────────────────────────────────────────────
  async function openApply() {
    goto('apply');
    $('ap-list').innerHTML = '<div class="loading">Working out changes…</div>';
    $('ap-go').disabled = true;
    $('ap-go').textContent = 'Apply';
    $('ap-error').hidden = true;
    $('ap-sum').textContent = '';
    try {
      S.plan = await apiPost('/api/payees-list', { action: 'rule-apply-plan' });
      renderPlan();
    } catch (err) {
      $('ap-list').innerHTML = '';
      $('ap-error').textContent = err.message;
      $('ap-error').hidden = false;
    }
  }

  function renderPlan() {
    const p = S.plan;
    if (!p.count) {
      $('ap-sum').textContent = 'Every row already matches your rules.';
      $('ap-list').innerHTML = '';
      return;
    }
    $('ap-sum').textContent = plural(p.count, 'row') + ' will change.';
    $('ap-go').disabled = false;
    $('ap-go').textContent = 'Apply to ' + plural(p.count, 'row');
    // Identical changes (same original text, same result) shown once, ×N.
    const groups = new Map();
    p.changes.forEach((c) => {
      const k = JSON.stringify([c.before, c.after, c.rule]);
      const g = groups.get(k);
      if (g) g.n += 1; else groups.set(k, { c, n: 1 });
    });
    const list = [...groups.values()];
    $('ap-list').innerHTML = list.slice(0, MAX_APPLY_SHOWN).map(({ c, n }) => {
      const bits = [];
      if (c.before.payee !== c.after.payee) bits.push(`<span>${esc(c.after.payee)}</span>`);
      if (c.before.notes !== c.after.notes) bits.push(`<span class="rl-tag">Notes: ${esc(c.after.notes || '—')}</span>`);
      if (c.before.transfer !== c.after.transfer) bits.push(`<span class="rl-tag">${c.after.transfer ? 'Transfer' : 'Not a transfer'}</span>`);
      if (c.before.category !== c.after.category) bits.push(c.after.category ? CategoryUI.nameChip(c.after.category) : '<span class="rl-tag">Category: automatic</span>');
      return `
        <div class="ap-row">
          <div class="ap-before">${esc(c.before.payee)}</div>${n > 1 ? `<span class="re-ex-count ap-n">×${n}</span>` : ''}
          <div class="ap-after">${bits.join('')}<span class="ap-rule">${c.rule ? esc(c.rule) : 'no rule'}</span></div>
        </div>`;
    }).join('') + (list.length > MAX_APPLY_SHOWN ? `<div class="rl-empty">…and ${list.length - MAX_APPLY_SHOWN} more.</div>` : '');
  }

  async function runApply() {
    const p = S.plan;
    if (!p || !p.count) return;
    $('ap-go').disabled = true;
    $('ap-go').textContent = 'Applying…';
    try {
      const r = await apiPost('/api/payees-list', { action: 'rule-apply', rows: p.changes.map((c) => ({ row: c.row, payee: c.before.payee })) });
      backToList();
      toast(`Updated ${plural(r.applied, 'row')}` + (r.skipped ? ` · ${r.skipped} changed meanwhile, skipped` : ''));
      await refresh();
    } catch (err) {
      $('ap-go').disabled = false;
      $('ap-go').textContent = 'Apply to ' + plural(p.count, 'row');
      $('ap-error').textContent = err.message;
      $('ap-error').hidden = false;
    }
  }

  // ── Tabs and wiring ───────────────────────────────────────────────────
  function setTab(tab) {
    document.querySelectorAll('.pg-tab').forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on);
    });
    $('pane-payees').hidden = tab !== 'payees';
    $('pane-rules').hidden = tab !== 'rules';
    if (tab === 'rules' && !S.loaded && !S.loading) S.loading = show().finally(() => { S.loading = null; });
    try { history.replaceState(null, '', tab === 'rules' ? '?tab=rules' : location.pathname); } catch (err) { /* ignore */ }
  }

  function wire() {
    document.querySelectorAll('.pg-tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
    const list = $('rl-list');
    list.addEventListener('pointerdown', onHandleDown);
    list.addEventListener('pointermove', onHandleMove);
    list.addEventListener('pointerup', onHandleUp);
    list.addEventListener('pointercancel', onHandleUp);
    list.addEventListener('keydown', onHandleKey);
    list.addEventListener('click', (e) => {
      const body = e.target.closest('.rl-body');
      if (body) openEditor(Number(body.dataset.i));
    });
    $('rl-new').addEventListener('click', () => openEditor(null));
    $('rl-apply-btn').addEventListener('click', openApply);
    $('rl-apply-idle-btn').addEventListener('click', openApply);

    ['re-match-on', 're-match-type', 're-source', 're-sof', 're-active'].forEach((id) => $(id).addEventListener('change', onEdit));
    ['re-pattern', 're-set-payee', 're-set-notes', 're-comment'].forEach((id) => $(id).addEventListener('input', onEdit));
    ['re-set-payee', 're-set-notes'].forEach((id) => $(id).addEventListener('focus', () => { lastText = $(id); }));
    $('re-tokens').addEventListener('pointerdown', (e) => { if (e.target.closest('.re-token')) e.preventDefault(); });
    $('re-tokens').addEventListener('click', (e) => {
      const t = e.target.closest('.re-token');
      if (t) insertToken(t.dataset.t);
    });
    $('re-transfer').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      S.editing.rule.transfer = b.dataset.v === 'true' ? true : b.dataset.v === 'false' ? false : null;
      renderTransfer();
    });
    $('re-cat-btn').addEventListener('click', pickCat);
    $('re-save').addEventListener('click', save);
    $('re-delete').addEventListener('click', del);
    $('re-back').addEventListener('click', backToList);
    $('ap-back').addEventListener('click', backToList);
    $('ap-cancel').addEventListener('click', backToList);
    $('ap-go').addEventListener('click', runApply);

    const q = new URLSearchParams(location.search);
    const from = q.get('rule-from');
    if (from) {
      S.loading = show(from).finally(() => { S.loading = null; });
      setTab('rules');
    } else if (q.has('rule-new')) {
      // A new rule, renaming to the payee typed in the Add form.
      S.loading = show(null, { setPayee: q.get('rule-new').trim() }).finally(() => { S.loading = null; });
      setTab('rules');
    } else if (q.get('tab') === 'rules') {
      setTab('rules');
    }
  }

  window.PayeeRulesUI = { setTab };
  wire();
})();
