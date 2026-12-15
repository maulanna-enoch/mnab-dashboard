# iPhone widget (Scriptable)

A home-screen or Lock Screen widget showing what's left **today** and **this
budget week**: the same figures as Home's "Left this week" card and today's
soft budget.

| Size | Shows |
|---|---|
| Home, small | Today left with a bar against today's budget; the week's left with a pace bar; days left |
| Home, medium | Header with the week range and days left. Left this week (bar, spent of available) beside Left today (bar, today's budget); once there's no today figure, Per day (or Spent this week when over). Footer: payday countdown and on-budget streak |
| Home, large | Medium's top half, then envelope balances (up to 3, with bars) and this week's latest spending (4–7 lines) |
| Lock Screen, rectangular | Today left, a week bar with today's pace tick, the week's left |
| Lock Screen, inline | `Today 85rb · Wk 410rb` |
| Lock Screen, circular | A ring of the week's money left, today's amount (or the week's) inside |

**Colours.** Green while spending is on pace, **orange** once the week's
spending runs ahead of where it should be by the end of today, red when
over. The thin tick on the week bar marks that pace point. Once the week is
over, today's figure goes away (as on Home) and the widget shows the week
alone. The time at the bottom is when the numbers were fetched; a `⚠︎`
means the fetch failed and you're looking at the last good numbers.

**Privacy.** The large size lists payees from this week. Pick small or
medium if that's too much on a Home Screen.

**Taps.** Medium and large: tap anywhere to open MNAB Home, or the **↻** in
the top right to refresh. Small and Lock Screen widgets have only one tap area, so
tapping them **refreshes** (the small widget shows `↻` before the time). A
refresh opens the Scriptable app for a moment and shows the medium preview
with fresh numbers; swipe it away. iOS has no silent in-widget button for
Scriptable.

## Setup (once)

### 1. Get Vercel's bypass secret

Production is behind Vercel Authentication (Deployment Protection), and
Scriptable can't sign in to Vercel. Vercel's **Protection Bypass for
Automation** gives a secret that lets a script through instead.

1. Vercel → **mnab-dashboard** → Settings → **Deployment Protection** →
   **Protection Bypass for Automation** → add a secret (Vercel generates it).
2. Copy it. Treat it like a password: it gets past the sign-in on every
   page and API route, not just the widget.

Check it from a terminal (after this PR is merged and deployed):

```sh
curl -s https://mnab-dashboard.vercel.app/api/cashflow-summary?action=widget \
  -H "x-vercel-protection-bypass: YOUR_BYPASS_SECRET"
```

You should get JSON with `today` and `week`. An HTML page back means the
secret is wrong.

**Optional second lock: `WIDGET_TOKEN`.** To make the widget endpoint ask
for its own token too, add a `WIDGET_TOKEN` environment variable in Vercel
(e.g. `openssl rand -hex 24`), redeploy, and put the same value in the
script's `TOKEN`. Leave it unset and the bypass secret alone is enough.

### 2. Add the script to Scriptable

1. Install **Scriptable** from the App Store (free).
2. Open Scriptable → **+** (new script).
3. Paste the whole of [`widget/mnab-widget.js`](../widget/mnab-widget.js).
   Easiest: open the file on GitHub on the phone → **Raw** → select all → copy.
4. At the top, set:
   - `BASE_URL` — your dashboard address (default `https://mnab-dashboard.vercel.app`)
   - `BYPASS` — the Vercel bypass secret from step 1
   - `TOKEN` — leave `''`, unless you set `WIDGET_TOKEN`
5. Tap the title at the top and rename it **MNAB**.
6. Tap ▶︎ to run it: a medium preview should show your numbers. (To preview
   another size, run it from a URL: `scriptable:///run/MNAB?size=large`.)

### 3. Put it on the Home Screen

1. Long-press the Home Screen → **Edit** → **Add Widget** → **Scriptable**.
2. Pick **small**, **medium** or **large** → **Add Widget**.
3. Long-press the new widget → **Edit Widget** → **Script** → **MNAB**.
   Leave "When Interacting" as **Open URL** (the widget sets its own links:
   MNAB Home, or a refresh).

Lock Screen: long-press the Lock Screen → **Customize** → Lock Screen → tap
the widget area → **Scriptable** → tap a shape to place it. It shows
**"Set up"** until it has a script: close the widget gallery (✕), then **tap
the placed widget** → Script **MNAB** → Done. (Unlike the Home Screen, the
Lock Screen only offers the script picker once the widget is placed.)

## How fresh are the numbers?

iOS decides when widgets refresh, usually every 15–60 minutes, less often
on low battery. The script asks for 15 minutes but iOS may stretch it.
So a swipe you just logged can take a while to show. To force it, use the
widget's refresh tap (see **Taps** above), or open Scriptable and run
**MNAB**.

## How it works

```
Scriptable (phone) ──GET, x-vercel-protection-bypass──▶ /api/cashflow-summary?action=widget
                                                   │ fetchBudgetContext()  (envelopes taken out)
                                                   │ computeWeek()         (same as Home)
                                                   ▼
                                     { today: {budget, spent, left, over},
                                       week: {start, end, daysLeft, allowance,
                                              carryIn, boost, spreadOut,
                                              available, spent, left, over,
                                              perDay, nextPerDay, count},
                                       streak, recent: [{date, payee,
                                              category, amount}],
                                       payday: {last, next, daysUntil},
                                       envelopes: [{name, balance,
                                              available, spent}],
                                       updatedAt }
```

- Code: `api/_lib/widget.js` (optional token check + payload), the `widget` action in
  `api/cashflow-summary.js`, and the phone script in `widget/mnab-widget.js`.
  No new Vercel function (the 12-function cap is full).
- `recent` is this week's newest spending (up to 7; spread parts carried in
  from earlier weeks left out). `payday` and `envelopes` come from the same
  envelope summary as Home's Envelopes card (active, started envelopes only).
- `today` is `null` when the daily soft budget is off
  (`daily_soft_budget_enabled` in Settings) or the week is already over;
  `week.left` is `null` when no allowance is set.
- The script keeps the last good response in Scriptable's own storage, so a
  failed fetch (offline, a cold start timing out) still shows numbers.

## Changing the script

Scriptable doesn't sync from GitHub: after a PR that changes
`widget/mnab-widget.js` is merged, paste the new file over the **MNAB** script
in Scriptable (keep your `BYPASS` / `TOKEN` lines). **Every PR that changes
`widget/*.js` carries the `scriptable` label**, so those PRs are easy to find.

## Changing or revoking the secret

If the phone is lost or the secret leaks: in Vercel's Protection Bypass for
Automation, delete that secret and add a new one, then paste the new value
into the script. The old one stops working at once. (Same for `WIDGET_TOKEN`
if you use it: change it in Vercel, redeploy, update the script.)
