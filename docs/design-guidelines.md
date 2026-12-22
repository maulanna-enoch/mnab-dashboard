# MNAB design guidelines

Rules for anything on screen. Add to this list when a decision is made; keep
each rule short.

## Colour

- **Blue text means a link.** Never use a blue token (`--blue`, `--blue-text`,
  `--blue-text-2`, `--sky`, `--upcoming`) for text you can't tap: statuses,
  labels, amounts, hints. Plain status text such as "Estimate" is
  `var(--muted)`. Older blue labels (Upcoming, Transfer, the envelope and CC
  tags) predate this rule: don't copy them.
- **Green is for wins** (paid, freed, kept) and the accent on buttons and
  controls. Not for ordinary figures or bars.
- **Red is late or over; yellow is due soon or needs a look.**
- **Every colour is a token** from `public/shared/theme.css`, with a dark and
  a light value. No hex in a page.

## Text and amounts

- **State the figure, don't explain the feature.** Per-item detail only
  shows once a list is expanded. Description text is `var(--muted)`.
- **Amounts go through `Money.*`** (`public/shared/money.js`), so Hide
  Amounts masks them. A `~` in front marks an estimate.
- **An estimate is never below what's already known**: a card statement's
  estimate is at least the bills listed on it.

## Inputs

- **Date and month inputs must fit a phone.** Keep the global iOS width fix
  in `theme.css`, and check on a real iPhone.
