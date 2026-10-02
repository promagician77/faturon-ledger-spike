# Faturon accounting: ledger core spike

A working core for an accounting application integrated with Faturon:

- **Double-entry rules enforced by PostgreSQL itself.** Entries balance at
  commit, posted entries can never be edited or deleted (corrections are
  reversals), nothing posts into a locked month, months lock in order, and
  reopening a month needs a second person.
- **Separate books per client business.** Row-level security under a
  non-owner role, for the web app and the sync service alike.
- **A Faturon sync that is safe to repeat.** Idempotent ingestion keyed by
  Faturon id and NSLF; NIVF attached when it arrives; corrective invoices,
  cancellations, partial payments and exchange differences; documents for a
  locked month handled by policy; failures logged and retried; three-way
  daily reconciliation against Faturon's own totals.
- **A hash-chained audit trail** that detects direct database edits.

The same code runs in Node (tests) and in the browser (the live demo on the
document site), on PostgreSQL 18 via PGlite.

## Run it

Requires Node 22.

```bash
npm ci
npm test        # 38 tests, about 75 seconds
npm start       # builds public/ and serves the site on http://localhost:3000
```

## Layout

| Path | What it is |
| --- | --- |
| `core/schema.js` | PostgreSQL schema: constraints, triggers, row-level security, audit chain, sync inbox |
| `core/ledger.js` | Sessions, posting, reversals, locked-period policy, reports, demo seed |
| `core/posting.js` | Posting rules engine (rules are versioned data) |
| `core/sync.js` | Faturon sync: ingest, classify, process, retry, reconcile |
| `core/money.js` | Exact money (integer cents, NUMERIC in the database) |
| `core/faturon-mock.js`, `core/scenario.js` | Stand-in Faturon API and the demo story |
| `test/` | Database rules, tenancy, sync, reports and audit, money, randomized property test |
| `site/`, `scripts/` | Technical document with the live ledger; site build and local server |
| `docs/` | Technical notes, estimate workbook and its data |

## What is assumed

Faturon's API is not public, so `core/faturon-mock.js` uses shapes assumed
around the Albanian fiscal identifiers (NSLF, NIVF, EIC, NUIS). The chart of
accounts is an illustrative PCG-style template. Discovery replaces both.

## Deploy the site (Vercel)

Import the repository in Vercel. `vercel.json` installs dependencies, runs
`node scripts/build-site.mjs` (which also builds the pre-seeded database
snapshot the demo loads) and serves `public/`.
