// MNAB budget widget for Scriptable (iOS). Setup: docs/scriptable-widget.md
//
// Shows what's left of today's soft budget and of this budget week, from
// GET /api/cashflow-summary?action=widget. Home Screen: small or medium.
// Lock Screen: rectangular, inline or circular.
// Taps: medium opens MNAB Home, and its ↻ refreshes. Small and Lock Screen
// widgets have one tap area only, so tapping them refreshes.

// ---- Fill these in -------------------------------------------------------
const BASE_URL = 'https://mnab-dashboard.vercel.app';
// Vercel → Settings → Deployment Protection → Protection Bypass for Automation
const BYPASS = 'PASTE_VERCEL_BYPASS_SECRET_HERE';
// Only if you set WIDGET_TOKEN in Vercel; otherwise leave ''.
const TOKEN = '';
// ---------------------------------------------------------------------------

const C = {
  bg: Color.dynamic(new Color('#ffffff'), new Color('#1a1d24')),
  text: Color.dynamic(new Color('#111827'), new Color('#f4f4f5')),
  muted: Color.dynamic(new Color('#5f6673'), new Color('#9ca3af')),
  accent: Color.dynamic(new Color('#15803d'), new Color('#22c55e')),
  negative: Color.dynamic(new Color('#dc2626'), new Color('#e24b4a')),
};
const CACHE = 'mnab-widget-cache.json';
// Runs this script again in the Scriptable app, which fetches fresh numbers.
// iOS has no silent widget button for Scriptable, so this opens the app briefly.
const REFRESH_URL = 'scriptable:///run/' + encodeURIComponent(Script.name()) + '?refresh=1';

function rp(n) {
  const abs = Math.abs(Math.round(n));
  return (n < 0 ? '−' : '') + 'Rp ' + abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// Short form for tight spots: 1.250.000 -> 1,25jt, 85.000 -> 85rb.
function rpShort(n) {
  const sign = n < 0 ? '−' : '';
  const a = Math.abs(n);
  if (a >= 1e6) return sign + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2).replace(/\.?0+$/, '').replace('.', ',') + 'jt';
  if (a >= 1e3) return sign + Math.round(a / 1e3) + 'rb';
  return sign + Math.round(a);
}

function shortDate(iso) {
  const d = new Date(iso + 'T00:00:00');
  return d.getDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
}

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

function colorFor(left) {
  return left !== null && left < 0 ? C.negative : C.accent;
}

function addLabel(stack, text, size, color, weight) {
  const t = stack.addText(text);
  t.font = weight === 'bold' ? Font.boldRoundedSystemFont(size) : Font.mediumSystemFont(size);
  t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.5;
  return t;
}

function block(stack, title, amount, sub, big) {
  const s = stack.addStack();
  s.layoutVertically();
  addLabel(s, title, 12, C.muted);
  s.addSpacer(2);
  if (amount === null) addLabel(s, '—', big ? 26 : 20, C.muted, 'bold');
  else addLabel(s, rp(amount), big ? 24 : 18, colorFor(amount), 'bold');
  if (sub) { s.addSpacer(2); addLabel(s, sub, 11, C.muted); }
  return s;
}

// mode 'button': a ↻ on the right with its own tap area (medium only: small
// widgets ignore per-element links). mode 'hint': a ↻ before the time, as the
// whole small widget refreshes on tap.
function footer(w, res, mode) {
  const f = w.addStack();
  f.centerAlignContent();
  const when = res.data && res.data.updatedAt ? new Date(res.data.updatedAt) : null;
  const df = new DateFormatter();
  df.useNoDateStyle();
  df.useShortTimeStyle();
  const time = when ? df.string(when) : '';
  addLabel(f, (res.stale ? '⚠︎ ' : '') + (mode === 'hint' ? '↻ ' : '') + time, 10, C.muted);
  if (mode === 'button') {
    f.addSpacer();
    const b = f.addStack();
    b.url = REFRESH_URL;
    b.setPadding(2, 10, 2, 2);
    addLabel(b, '↻', 15, C.muted, 'bold');
  }
}

function daysText(week) {
  if (week.daysLeft === 1) return 'last day';
  return week.daysLeft === null ? '' : week.daysLeft + ' days left';
}

function weekSub(wk, withRange) {
  const range = withRange && wk.start && wk.end ? shortDate(wk.start) + ' – ' + shortDate(wk.end) : '';
  return [daysText(wk), range].filter(Boolean).join(' · ');
}

// No today figure (daily budget off, or the week is already over): the week alone, big.
function weekOnly(w, d, res, withRange, mode) {
  block(w, 'This week', d.week.left, weekSub(d.week, withRange), true);
  w.addSpacer();
  footer(w, res, mode);
}

function homeSmall(w, d, res) {
  const t = d.today;
  if (!t) return weekOnly(w, d, res, false, 'hint');
  block(w, 'Today', t.left, 'of ' + rp(t.budget), true);
  w.addSpacer();
  block(w, 'This week', d.week.left, weekSub(d.week, false), false);
  w.addSpacer(4);
  footer(w, res, 'hint');
}

function homeMedium(w, d, res) {
  const t = d.today;
  if (!t) return weekOnly(w, d, res, true, 'button');
  const row = w.addStack();
  row.centerAlignContent();
  block(row, 'Today', t.left, 'of ' + rp(t.budget), true);
  row.addSpacer();
  block(row, 'This week', d.week.left, weekSub(d.week, true), true);
  w.addSpacer();
  footer(w, res, 'button');
}

function lockRect(w, d) {
  const t = d.today;
  addLabel(w, 'MNAB', 11, Color.white());
  addLabel(w, 'Today ' + (t && t.left !== null ? rp(t.left) : '—'), 14, Color.white(), 'bold');
  addLabel(w, 'Week ' + (d.week.left !== null ? rp(d.week.left) : '—'), 13, Color.white());
}

function lockCircular(w, d) {
  const t = d.today;
  w.addSpacer();
  const amount = t && t.left !== null ? t.left : d.week.left;
  const s = w.addStack();
  s.addSpacer();
  addLabel(s, amount === null ? '—' : rpShort(amount), 14, Color.white(), 'bold');
  s.addSpacer();
  const l = w.addStack();
  l.addSpacer();
  addLabel(l, t ? 'today' : 'week', 9, Color.white());
  l.addSpacer();
  w.addSpacer();
}

async function build() {
  const res = await load();
  const family = config.widgetFamily || 'medium';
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
    addLabel(w, 'MNAB', 12, lock ? Color.white() : C.muted);
    addLabel(w, res.error || 'No data', 11, lock ? Color.white() : C.negative);
    return w;
  }
  const d = res.data;
  if (family === 'accessoryInline') {
    const t = d.today;
    addLabel(w, (t && t.left !== null ? 'Today ' + rpShort(t.left) + ' · ' : '') + 'Wk ' + (d.week.left === null ? '—' : rpShort(d.week.left)), 12, Color.white());
  } else if (family === 'accessoryRectangular') lockRect(w, d);
  else if (family === 'accessoryCircular') lockCircular(w, d);
  else if (family === 'small') homeSmall(w, d, res);
  else homeMedium(w, d, res);
  return w;
}

const widget = await build();
if (config.runsInWidget) Script.setWidget(widget);
else await widget.presentMedium();
Script.complete();
