# Data format

Everything the app knows lives in one JSON document. It is what Export JSON
writes, what Import JSON reads, what is mirrored to `localStorage` under
`householdBills.data`, and what is written to the bound file when you use
"Save to a file…".

```jsonc
{
  "version": 2,             // data-format version; missing means 1
  "settings": {
    "leadDays": 3,          // alert window for "coming up"
    "notify": false,        // desktop notifications on/off
    "lastNotify": "",       // YYYY-MM-DD of the last notification sent
    "basis": "accrual"      // report chart basis: "accrual" | "cash"
  },
  "people": [
    { "id": "alex", "name": "Alex" },
    { "id": "sam",  "name": "Sam" }
  ],
  "bills": [
    {
      "id": "rent",
      "name": "Rent",
      "totalAmount": 2400.00,       // mirror of the amount in effect this month (see below)
      "period": "MONTHLY",          // WEEKLY | MONTHLY | QUARTERLY | YEARLY
      "dueDay": 1,                  // 1–31 or null; 31 clamps to short months
      "isActive": true,             // inactive bills are shown dimmed and excluded from totals
      "billMonth": null,            // QUARTERLY/YEARLY only: 1–12, one month the bill lands in
      "splits": [                   // mirror of this month's split; null for an unsplit bill
        { "personId": "alex", "name": "Alex", "percent": 60, "amount": 1440.00 },
        { "personId": "sam",  "name": "Sam",  "percent": 40, "amount": 960.00 }
      ],
      "amounts": [                  // source of truth for amount + split, by month (v2)
        { "from": "2026-01", "total": 2400.00, "splits": [ /* same shape as splits */ ] }
      ],
      "paidMonths": { "2026-08": true },          // paid checklist, keyed by month
      "actuals":    { "2026-08": 2400.00 },       // what it actually cost that month; marking
                                                  // paid fills in that month's amount when nothing is recorded
      "fund": null                                // QUARTERLY/YEARLY only, see below
    }
  ]
}
```

## Amount history

`amounts` is an array sorted ascending by `from` (`YYYY-MM`), each entry
`{ from, total, splits }` where `splits` has the same shape as the bill's
`splits` (or `null`). The entry with the greatest `from` that is on or before
a month is in effect for that month; the last entry runs forward
indefinitely, and a month before the first entry uses the first entry.

Everything tied to a specific month reads the entry in effect for it: the
checklist's due amount, placeholder and variance, the actual recorded when a
month is marked paid, the report's budget for each month (and so budgeted to
date and the full-year budget), alert amounts for the month an occurrence
falls in, and each month's set-aside contribution.

`totalAmount` and `splits` stay on the bill as **mirrors** of the entry in
effect for the current month. They are recomputed on load, after every edit
and at a month rollover, so present-tense figures (monthly contributions,
dashboard totals, the bill card) and older readers of the file still see
sensible values. On load the app ignores the stored mirrors and rebuilds them
from `amounts`.

Editing an existing bill's total or split asks when the change takes effect:
next month (default), this month or a picked month insert an entry at that
month, replacing one already there and leaving later entries alone; "correct
all months" overwrites the value of the entry in effect this month and keeps
its `from`. A split-only change (total unchanged) keeps the total already in
effect for the chosen month: a percent split is recomputed against it, and a
dollar split that doesn't add up to it is refused with an inline message.
New bills start with one entry from the current month.

On load, `amounts` is validated: entries with a bad `from` or a non-numeric
or negative `total` are dropped, entries are sorted, a repeated `from` keeps
the last one, totals are rounded to cents, and splits are cleaned like
`splits`. If nothing valid is left, the v1 migration below applies.

## Splits

Both `percent` and `amount` are always stored. A split is treated as
percent-driven when the percents sum to 100 (±0.01); otherwise the fixed
amounts win. That is how the app tells the two editor modes apart without a
separate flag, and it means a file edited by hand still behaves sensibly.

## Monthly normalization

Every figure that is compared across bills is normalized to a monthly amount:

| period    | factor  |
|-----------|---------|
| WEEKLY    | × 52/12 |
| MONTHLY   | × 1     |
| QUARTERLY | ÷ 3     |
| YEARLY    | ÷ 12    |

## Billing cycles

Weekly and monthly bills are due every month. A quarterly or yearly bill is
due only in its cycle months, anchored on `billMonth`: quarterly with
`billMonth: 2` means Feb · May · Aug · Nov; yearly with `billMonth: 11` means
November only. The checklist, the alert bar and the set-aside panel all use
this. When `billMonth` is missing on import it is inferred from the most
recent recorded actual, or defaults to January.

## Set-aside funds

```jsonc
"fund": { "opening": 40.00, "asOf": "2026-08" }
```

`opening` is the balance at the **start** of `asOf`, before that month's
contribution. The current balance is then

```
opening + Σ monthly(m) for each month m from asOf to now, inclusive − Σ actuals recorded in that range
```

where `monthly(m)` is the normalized amount in effect for month m, so the fund accrues automatically and every recorded payment draws it down.
Editing the balance in the UI re-anchors `asOf` to the current month. A bill
that gets a cycle for the first time is seeded "on track": enough banked that
the remaining monthly contributions land exactly on the amount due.

## Reports

* **Budgeted** is always the normalized monthly figure for the amount in
  effect that month, so a quarterly bill reads as one third every month.
  The by-bill table's **Budget/mo** is the bill's budget for the viewed year
  divided by 12, so the rows add up to the footer even when an amount
  changes mid-year.
* **Cash** basis puts each actual in the month it was paid.
* **Accrual** basis spreads a quarterly or yearly actual back across the
  months it covers. Spill into the previous year is trimmed at January.
* Months with no recorded actual are `null`, not `0`, and draw no bar.

## Versioning and snapshots

`version` is the data-format version, independent of the app version shown in
Settings → About. The app loads any older format (missing fields get defaults)
and warns if a file was written by a newer one. When the shape changes, bump
`SCHEMA_VERSION` in `index.html` and add a migration block in `normalize()`.

### v1 → v2

Version 2 added `amounts`. A version-1 bill (or a v2 bill whose `amounts` is
missing or empty after validation) gets a single entry
`{ from, total: totalAmount, splits }`, where `from` is the earliest month
among its `paidMonths` keys, `actuals` keys and `fund.asOf`, or the current
month if it has no history. That keeps every past month at the amount the
file already had. The document is written back as version 2.

Snapshots are stored separately in `localStorage` under
`householdBills.snapshots` as `[{ at, label, raw }]`, where `raw` is the full
JSON document as a string. They are not part of the export.
