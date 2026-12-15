// MNAB budget widget for Scriptable (iOS). Setup: docs/scriptable-widget.md
//
// Shows what's left of today's soft budget and of this budget week, from
// GET /api/cashflow-summary?action=widget. Home Screen: small, medium or
// large. Lock Screen: rectangular, inline or circular.
// Taps: medium and large open MNAB Home, and their ↻ refreshes. Small and
// Lock Screen widgets have one tap area only, so tapping them refreshes.

// ---- Fill these in -------------------------------------------------------
const BASE_URL = 'https://mnab-dashboard.vercel.app';
// Vercel → Settings → Deployment Protection → Protection Bypass for Automation
const BYPASS = 'PASTE_VERCEL_BYPASS_SECRET_HERE';
// Only if you set WIDGET_TOKEN in Vercel; otherwise leave ''.
const TOKEN = '';
// ---------------------------------------------------------------------------

// Mirrors shared/theme.css (dark value, light value).
const dyn = (light, dark) => Color.dynamic(new Color(light), new Color(dark));
const C = {
  bg: dyn('#ffffff', '#1a1d24'),
  text: dyn('#111827', '#f4f4f5'),
  muted: dyn('#5f6673', '#9ca3af'),
  line: dyn('#e5e7eb', '#2a2e37'),
  track: dyn('#eef0f3', '#2a2e37'),
  accent: dyn('#15803d', '#22c55e'),
  warn: dyn('#c2410c', '#fb923c'),
  negative: dyn('#dc2626', '#e24b4a'),
  pink: dyn('#db2777', '#f472b6'),
};
const CACHE = 'mnab-widget-cache.json';
// Runs this script again in the Scriptable app, which fetches fresh numbers.
// iOS has no silent widget button for Scriptable, so this opens the app briefly.
const REFRESH_URL = 'scriptable:///run/' + encodeURIComponent(Script.name()) + '?refresh=1';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Content widths (points) inside the 14pt padding. iPhones differ by a few
// points; these fit the narrowest current sizes, and stacks just leave a
// little air on bigger phones.
const W_SMALL = 128;
const W_WIDE = 300;
const COL_WEEK = 150;
const COL_TODAY = 124;

// ---- Formatting ------------------------------------------------------------

function rp(n) {
  const abs = Math.abs(Math.round(n));
  return (n < 0 ? '−' : '') + 'Rp ' + abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// Short form for tight spots, as Money.short: 1.250.000 -> 1,25jt, 85.000 -> 85rb.
function rpShort(n, withRp) {
  const sign = n < 0 ? '−' : '';
  const a = Math.abs(n);
  let s;
  if (a >= 1e6) s = (a / 1e6).toFixed(a >= 1e7 ? 1 : 2).replace(/\.?0+$/, '').replace('.', ',') + 'jt';
  else if (a >= 1e3) s = Math.round(a / 1e3) + 'rb';
  else s = String(Math.round(a));
  return sign + (withRp ? 'Rp' : '') + s;
}

function parseDay(iso) {
  return new Date(iso + 'T00:00:00');
}

function shortDate(iso) {
  const d = parseDay(iso);
  return d.getDate() + ' ' + MONTHS[d.getMonth()];
}

function weekRange(wk) {
  if (!wk.start || !wk.end) return '';
  const a = parseDay(wk.start);
  const b = parseDay(wk.end);
  return a.getMonth() === b.getMonth()
    ? a.getDate() + '–' + b.getDate() + ' ' + MONTHS[b.getMonth()]
    : shortDate(wk.start) + ' – ' + shortDate(wk.end);
}

function daysText(wk, short) {
  if (wk.daysLeft === null || wk.daysLeft === undefined) return '';
  if (wk.daysLeft === 1) return 'last day';
  return short ? wk.daysLeft + 'd left' : wk.daysLeft + ' days left';
}

// A recent line's day: "Today", or the weekday.
function dayLabel(iso, todayIso) {
  if (iso === todayIso) return 'Today';
  return WEEKDAYS[parseDay(iso).getDay()];
}

function paydayText(p) {
  if (!p || p.daysUntil === null || p.daysUntil === undefined) return '';
  if (p.daysUntil <= 0) return 'Payday today';
  if (p.daysUntil === 1) return 'Payday tomorrow';
  return 'Payday in ' + p.daysUntil + ' days';
}

function streakText(n) {
  return n > 0 ? n + '-week streak' : '';
}

// ---- Data ------------------------------------------------------------------

async function load() {
  const fm = FileManager.local();
  const path = fm.joinPath(fm.documentsDirectory(), CACHE);
  try {
    const req = new Request(BASE_URL + '/api/cashflow-summary?action=widget');
    req.headers = { 'x-vercel-protection-bypass': BYPASS };
    if (TOKEN) req.headers.Authorization = 'Bearer ' + TOKEN;
    req.timeoutInterval = 20;
    const text = await req.loadString();
    const status = req.response && req.response.statusCode;
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    // Vercel's sign-in page instead of JSON: the bypass secret is wrong or missing.
    if (!data) throw new Error(status === 401 || status === 403 || /vercel/i.test(text) ? 'Vercel sign-in: check BYPASS' : 'HTTP ' + status);
    if (status !== 200) throw new Error(data.error || 'HTTP ' + status);
    fm.writeString(path, JSON.stringify(data));
    return { data, stale: false };
  } catch (err) {
    // Offline or a cold start timing out: show the last good numbers, marked stale.
    if (fm.fileExists(path)) return { data: JSON.parse(fm.readString(path)), stale: true, error: String(err.message || err) };
    return { data: null, stale: true, error: String(err.message || err) };
  }
}

// Share of the week gone by the end of today (1/7 on the first day).
function paceFraction(wk) {
  if (wk.daysLeft === null || wk.daysLeft === undefined) return null;
  return Math.min(1, Math.max(0, (8 - wk.daysLeft) / 7));
}

function spentFraction(spent, available) {
  if (available === null || available === undefined) return 0;
  if (available <= 0) return spent > 0 ? 1 : 0;
  return Math.min(1, Math.max(0, spent / available));
}

// Green on pace, orange when spending runs ahead of the week, red when over.
function weekColor(wk) {
  if (wk.left === null) return C.text;
  if (wk.left < 0) return C.negative;
  const pace = paceFraction(wk);
  if (pace !== null && wk.available > 0 && wk.spent > wk.available * pace) return C.warn;
  return C.accent;
}

function todayColor(t) {
  if (t.left === null) return C.text;
  return t.left < 0 ? C.negative : C.accent;
}

// ---- Building blocks -------------------------------------------------------

function addLabel(stack, text, size, color, weight) {
  const t = stack.addText(text);
  if (weight === 'bold') t.font = Font.boldRoundedSystemFont(size);
  else if (weight === 'semibold') t.font = Font.semiboldSystemFont(size);
  else t.font = Font.mediumSystemFont(size);
  t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.5;
  return t;
}

// A small caps-style section label.
function caption(stack, text) {
  return addLabel(stack, text.toUpperCase(), 9, C.muted, 'semibold');
}

function box(stack, width, height, color, radius) {
  const s = stack.addStack();
  s.size = new Size(width, height);
  if (color) s.backgroundColor = color;
  if (radius) s.cornerRadius = radius;
  return s;
}

// A progress bar built from stacks (images can't follow light/dark mode).
// `pace` (0–1, optional) draws a thin tick where spending should be by the
// end of today.
function bar(stack, width, frac, color, opts) {
  const o = opts || {};
  const h = o.height || 5;
  const track = o.track || C.track;
  const row = stack.addStack();
  row.size = new Size(width, h);
  row.backgroundColor = track;
  row.cornerRadius = h / 2;
  row.layoutHorizontally();
  const fillW = Math.round(width * Math.min(1, Math.max(0, frac)));
  const tick = o.pace === null || o.pace === undefined ? null : Math.round(width * o.pace);
  const tickW = 2;
  if (tick === null || tick <= tickW || tick >= width - tickW) {
    if (fillW > 0) box(row, fillW, h, color);
  } else if (fillW <= tick) {
    if (fillW > 0) box(row, fillW, h, color);
    if (tick - fillW > 0) box(row, tick - fillW, h);
    box(row, tickW, h, o.tickColor || C.text);
  } else {
    box(row, tick, h, color);
    box(row, tickW, h, o.tickColor || C.text);
    if (fillW - tick - tickW > 0) box(row, fillW - tick - tickW, h, color);
  }
  row.addSpacer();
  return row;
}

function hRule(w, width) {
  box(w, width, 1, C.line);
}

function vRule(stack, height) {
  box(stack, 1, height, C.line);
}

// "This week · 10–16 Dec ........ 4 days left ↻"
function header(w, d, opts) {
  const h = w.addStack();
  h.centerAlignContent();
  addLabel(h, opts.title, 13, C.text, 'semibold');
  const range = weekRange(d.week);
  if (range && opts.range) { h.addSpacer(6); addLabel(h, range, 12, C.muted); }
  h.addSpacer();
  const days = daysText(d.week, opts.shortDays);
  if (days) addLabel(h, days, 11, C.muted);
  if (opts.refresh) {
    const b = h.addStack();
    b.url = REFRESH_URL;
    b.setPadding(0, 10, 0, 0);
    addLabel(b, '↻', 14, C.muted, 'bold');
  }
}

// Bottom line: payday and streak on the left, fetch time on the right.
// mode 'hint' puts a ↻ before the time, for widgets that refresh on tap.
function footer(w, d, res, opts) {
  const f = w.addStack();
  f.centerAlignContent();
  const bits = opts.info ? [paydayText(d.payday), streakText(d.streak)].filter(Boolean) : [];
  if (bits.length) addLabel(f, bits.join(' · '), 10, C.muted);
  f.addSpacer();
  const when = d.updatedAt ? new Date(d.updatedAt) : null;
  const df = new DateFormatter();
  df.useNoDateStyle();
  df.useShortTimeStyle();
  const time = when ? df.string(when) : '';
  const t = addLabel(f, (res.stale ? '⚠︎ ' : '') + (opts.hint ? '↻ ' : '') + time, 10, res.stale ? C.warn : C.muted);
  t.rightAlignText();
}

// ---- Hero columns ----------------------------------------------------------

// Left this week: amount, a bar of spent against what's available with a
// tick for today's pace, and "Rp 588rb of 1jt spent".
function weekColumn(stack, wk, width, big) {
  const col = stack.addStack();
  col.layoutVertically();
  col.size = new Size(width, 0);
  if (wk.left === null) {
    caption(col, 'Spent this week');
    col.addSpacer(2);
    addLabel(col, rp(wk.spent), big ? 24 : 18, C.text, 'bold');
    return col;
  }
  caption(col, wk.left < 0 ? 'Over this week' : 'Left this week');
  col.addSpacer(2);
  addLabel(col, rp(wk.left < 0 ? -wk.left : wk.left), big ? 24 : 18, weekColor(wk), 'bold');
  col.addSpacer(5);
  bar(col, width, spentFraction(wk.spent, wk.available), weekColor(wk), { pace: wk.left < 0 ? null : paceFraction(wk) });
  col.addSpacer(4);
  addLabel(col, rpShort(wk.spent, true) + ' of ' + rpShort(wk.available, true) + ' spent', 10, C.muted);
  const extra = weekExtras(wk);
  if (extra) { col.addSpacer(1); addLabel(col, extra, 10, C.muted); }
  return col;
}

// What changed this week's money beyond the allowance, as Home's Left this
// week lists it: rollover in, spread income, spread expenses.
function weekExtras(wk) {
  const bits = [];
  if (wk.carryIn) bits.push(rpShort(wk.carryIn, true).replace(/^(?!−)/, '+') + ' rolled in');
  if (wk.boost) bits.push('+' + rpShort(wk.boost, true) + ' spread in');
  if (wk.spreadOut) bits.push('−' + rpShort(wk.spreadOut, true) + ' spread');
  return bits.join(' · ');
}

// Today: what's left of today's soft budget. With no today figure (week
// over, or the daily budget off), what each remaining day can take.
function todayColumn(stack, d, width) {
  const col = stack.addStack();
  col.layoutVertically();
  col.size = new Size(width, 0);
  const t = d.today;
  const wk = d.week;
  if (t) {
    caption(col, t.left < 0 ? 'Over today' : 'Left today');
    col.addSpacer(2);
    addLabel(col, rp(t.left < 0 ? -t.left : t.left), 20, todayColor(t), 'bold');
    col.addSpacer(5);
    bar(col, width, spentFraction(t.spent, t.budget), todayColor(t));
    col.addSpacer(4);
    addLabel(col, 'of ' + rpShort(t.budget, true), 10, C.muted);
    if (wk.nextPerDay !== null && wk.nextPerDay !== undefined && wk.daysLeft > 1) {
      col.addSpacer(1);
      addLabel(col, 'then ' + rpShort(wk.nextPerDay, true) + '/day', 10, C.muted);
    }
  } else if (wk.left !== null && wk.left >= 0) {
    caption(col, 'Per day');
    col.addSpacer(2);
    addLabel(col, rp(wk.perDay || 0), 20, C.text, 'bold');
    col.addSpacer(5);
    addLabel(col, daysText(wk, false), 10, C.muted);
  } else {
    caption(col, 'Spent this week');
    col.addSpacer(2);
    addLabel(col, rp(wk.spent), 20, C.text, 'bold');
    col.addSpacer(5);
    if (typeof wk.count === 'number') addLabel(col, wk.count + ' transaction' + (wk.count === 1 ? '' : 's'), 10, C.muted);
  }
  return col;
}

function hero(w, d) {
  const row = w.addStack();
  row.topAlignContent();
  weekColumn(row, d.week, COL_WEEK, true);
  row.addSpacer(12);
  vRule(row, 74);
  row.addSpacer(12);
  todayColumn(row, d, COL_TODAY);
  row.addSpacer();
}

// ---- Large-only sections ---------------------------------------------------

function sectionTitle(w, left, right) {
  const s = w.addStack();
  s.centerAlignContent();
  caption(s, left);
  s.addSpacer();
  if (right) addLabel(s, right, 9, C.muted, 'semibold');
}

function envelopesSection(w, envs, max) {
  const total = envs.reduce((a, e) => a + (e.balance || 0), 0);
  sectionTitle(w, 'Envelopes', rpShort(total, true));
  envs.slice(0, max).forEach((e) => {
    w.addSpacer(5);
    const r = w.addStack();
    r.centerAlignContent();
    addLabel(r, e.name, 12, C.text);
    r.addSpacer();
    addLabel(r, rp(e.balance || 0), 12, (e.balance || 0) < 0 ? C.negative : C.text, 'semibold');
    w.addSpacer(3);
    const used = spentFraction(e.spent, Math.max(0, e.available || 0));
    bar(w, W_WIDE, used, (e.balance || 0) < 0 ? C.negative : C.pink, { height: 4 });
  });
}

function recentSection(w, d, max) {
  const lines = (d.recent || []).slice(0, max);
  sectionTitle(w, 'Latest this week', d.week.count ? d.week.count + ' total' : '');
  if (!lines.length) {
    w.addSpacer(5);
    addLabel(w, 'Nothing spent yet', 12, C.muted);
    return;
  }
  lines.forEach((l) => {
    w.addSpacer(5);
    const r = w.addStack();
    r.centerAlignContent();
    const day = r.addStack();
    day.size = new Size(38, 0);
    addLabel(day, dayLabel(l.date, d.date), 11, C.muted);
    const p = addLabel(r, l.payee || l.category || '—', 12, C.text);
    p.minimumScaleFactor = 0.8;
    r.addSpacer();
    addLabel(r, l.amount < 0 ? '+' + rpShort(-l.amount, true) : rpShort(l.amount, true), 12, l.amount < 0 ? C.accent : C.text, 'semibold');
  });
}

// ---- Families ----------------------------------------------------------------

function homeSmall(w, d, res) {
  const t = d.today;
  const wk = d.week;
  const top = w.addStack();
  top.centerAlignContent();
  addLabel(top, t ? 'Today' : 'This week', 13, C.text, 'semibold');
  top.addSpacer();
  addLabel(top, daysText(wk, true), 11, C.muted);
  w.addSpacer(6);

  if (t) {
    caption(w, t.left < 0 ? 'Over' : 'Left');
    addLabel(w, rp(t.left < 0 ? -t.left : t.left), 22, todayColor(t), 'bold');
    w.addSpacer(5);
    bar(w, W_SMALL, spentFraction(t.spent, t.budget), todayColor(t));
    w.addSpacer(3);
    addLabel(w, 'of ' + rpShort(t.budget, true), 10, C.muted);
    w.addSpacer();
    hRule(w, W_SMALL);
    w.addSpacer(6);
    const r = w.addStack();
    r.centerAlignContent();
    addLabel(r, 'Week', 11, C.muted, 'semibold');
    r.addSpacer();
    addLabel(r, wk.left === null ? '—' : rpShort(wk.left, true), 13, weekColor(wk), 'bold');
    w.addSpacer(4);
    bar(w, W_SMALL, spentFraction(wk.spent, wk.available), weekColor(wk), { height: 4, pace: paceFraction(wk) });
  } else {
    caption(w, wk.left === null ? 'Spent' : wk.left < 0 ? 'Over' : 'Left');
    const amt = wk.left === null ? wk.spent : Math.abs(wk.left);
    addLabel(w, rp(amt), 22, weekColor(wk), 'bold');
    w.addSpacer(5);
    if (wk.left !== null) bar(w, W_SMALL, spentFraction(wk.spent, wk.available), weekColor(wk), { pace: wk.left < 0 ? null : paceFraction(wk) });
    w.addSpacer(3);
    if (wk.left !== null) addLabel(w, rpShort(wk.spent, true) + ' of ' + rpShort(wk.available, true), 10, C.muted);
    w.addSpacer();
    hRule(w, W_SMALL);
    w.addSpacer(6);
    const r = w.addStack();
    r.centerAlignContent();
    const perDay = wk.left !== null && wk.left >= 0;
    addLabel(r, perDay ? 'Per day' : d.payday ? 'Payday' : 'Spent', 11, C.muted, 'semibold');
    r.addSpacer();
    const right = perDay
      ? rpShort(wk.perDay || 0, true)
      : d.payday ? (d.payday.daysUntil <= 0 ? 'today' : d.payday.daysUntil + 'd') : rpShort(wk.spent, true);
    addLabel(r, right, 13, C.text, 'bold');
  }
  w.addSpacer(6);
  footer(w, d, res, { hint: true, info: false });
}

function homeMedium(w, d, res) {
  header(w, d, { title: 'This week', range: true, refresh: true });
  w.addSpacer(10);
  hero(w, d);
  w.addSpacer();
  footer(w, d, res, { info: true });
}

function homeLarge(w, d, res) {
  header(w, d, { title: 'This week', range: true, refresh: true });
  w.addSpacer(10);
  hero(w, d);
  w.addSpacer(9);
  hRule(w, W_WIDE);
  w.addSpacer(8);
  const envs = d.envelopes || [];
  const envMax = Math.min(3, envs.length);
  if (envMax) {
    envelopesSection(w, envs, envMax);
    w.addSpacer(9);
    hRule(w, W_WIDE);
    w.addSpacer(8);
  }
  // Older servers send no `recent`: leave the section out rather than say "nothing".
  if (Array.isArray(d.recent)) recentSection(w, d, envMax >= 3 ? 4 : envMax ? 5 : 7);
  w.addSpacer();
  footer(w, d, res, { info: true });
}

// ---- Lock Screen -------------------------------------------------------------

const WHITE = Color.white();
const WHITE_DIM = new Color('#ffffff', 0.3);

function lockRect(w, d) {
  const t = d.today;
  const wk = d.week;
  const top = w.addStack();
  top.centerAlignContent();
  addLabel(top, t ? 'Today' : 'This week', 11, WHITE, 'semibold');
  top.addSpacer();
  addLabel(top, daysText(wk, true), 11, WHITE);
  const main = t ? t.left : wk.left;
  addLabel(w, main === null || main === undefined ? '—' : rp(main), 17, WHITE, 'bold');
  w.addSpacer(3);
  bar(w, 140, spentFraction(wk.spent, wk.available), WHITE, { height: 4, track: WHITE_DIM, pace: wk.left < 0 ? null : paceFraction(wk), tickColor: WHITE_DIM });
  w.addSpacer(2);
  const sub = t
    ? 'Week ' + (wk.left === null ? '—' : rpShort(wk.left, true)) + ' left'
    : (wk.left !== null && wk.left >= 0 ? rpShort(wk.perDay || 0, true) + '/day' : rpShort(wk.spent, true) + ' spent');
  addLabel(w, sub, 11, WHITE);
}

// A ring of the week's money still left, with today's (or the week's)
// amount inside. Drawn as an image: the Lock Screen tints it anyway.
function ringImage(frac, value, label) {
  const S = 64;
  const ctx = new DrawContext();
  ctx.size = new Size(S, S);
  ctx.opaque = false;
  ctx.respectScreenScale = true;
  const lw = 5;
  const r = S / 2 - lw / 2 - 1;
  const arc = (from, to, color) => {
    const p = new Path();
    const steps = Math.max(2, Math.ceil((to - from) * 90));
    for (let i = 0; i <= steps; i += 1) {
      const a = -Math.PI / 2 + 2 * Math.PI * (from + (to - from) * (i / steps));
      const pt = new Point(S / 2 + r * Math.cos(a), S / 2 + r * Math.sin(a));
      if (i === 0) p.move(pt); else p.addLine(pt);
    }
    ctx.addPath(p);
    ctx.setStrokeColor(color);
    ctx.setLineWidth(lw);
    ctx.strokePath();
  };
  arc(0, 1, WHITE_DIM);
  if (frac > 0.005) arc(0, Math.min(1, frac), WHITE);
  ctx.setTextColor(WHITE);
  ctx.setTextAlignedCenter();
  ctx.setFont(Font.boldRoundedSystemFont(value.length > 5 ? 12 : 14));
  ctx.drawTextInRect(value, new Rect(6, S / 2 - 12, S - 12, 18));
  ctx.setFont(Font.mediumSystemFont(8));
  ctx.drawTextInRect(label, new Rect(6, S / 2 + 6, S - 12, 11));
  return ctx.getImage();
}

function lockCircular(w, d) {
  const t = d.today;
  const wk = d.week;
  const amount = t && t.left !== null ? t.left : wk.left;
  const leftFrac = wk.left === null || !(wk.available > 0) ? 0 : Math.max(0, wk.left) / wk.available;
  w.addAccessoryWidgetBackground = true;
  const s = w.addStack();
  s.addSpacer();
  const img = s.addImage(ringImage(leftFrac, amount === null ? '—' : rpShort(amount), t ? 'today' : 'week'));
  img.imageSize = new Size(58, 58);
  s.addSpacer();
}

// ---- Entry -------------------------------------------------------------------

async function build() {
  const res = await load();
  // In the app (no widgetFamily), ?size= picks the preview: small|medium|large.
  const family = config.widgetFamily || (args.queryParameters && args.queryParameters.size) || 'medium';
  const w = new ListWidget();
  const lock = family.startsWith('accessory');
  // One tap area on small and Lock Screen widgets: make it refresh.
  w.url = lock || family === 'small' ? REFRESH_URL : BASE_URL + '/';
  // Ask iOS to refresh in ~15 min; iOS decides the real timing.
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  if (!lock) {
    w.backgroundColor = C.bg;
    w.setPadding(14, 14, 12, 14);
  }

  if (!res.data) {
    addLabel(w, 'MNAB', 12, lock ? WHITE : C.muted);
    addLabel(w, res.error || 'No data', 11, lock ? WHITE : C.negative);
    return w;
  }
  const d = res.data;
  if (family === 'accessoryInline') {
    const t = d.today;
    addLabel(w, (t && t.left !== null ? 'Today ' + rpShort(t.left) + ' · ' : '') + 'Wk ' + (d.week.left === null ? '—' : rpShort(d.week.left)), 12, WHITE);
  } else if (family === 'accessoryRectangular') lockRect(w, d);
  else if (family === 'accessoryCircular') lockCircular(w, d);
  else if (family === 'small') homeSmall(w, d, res);
  else if (family === 'large' || family === 'extraLarge') homeLarge(w, d, res);
  else homeMedium(w, d, res);
  return w;
}

const widget = await build();
if (config.runsInWidget) Script.setWidget(widget);
else {
  const size = (args.queryParameters && args.queryParameters.size) || 'medium';
  if (size === 'small') await widget.presentSmall();
  else if (size === 'large') await widget.presentLarge();
  else await widget.presentMedium();
}
Script.complete();
