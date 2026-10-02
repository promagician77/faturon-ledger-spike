# Technical notes

## Enforcement map

| Rule | Where | Test |
| --- | --- | --- |
| Debits = credits, at least two lines | Deferred constraint triggers on `journal_line` and `journal_entry` | `ledger-rules`: unbalanced, one-line |
| One side per line, no negatives | Check constraints | `ledger-rules`: negative |
| Posted rows immutable | Update/delete/truncate triggers (apply to the owner too) | `ledger-rules`: owner edit |
| No lines added to an old entry | `created_txid` must equal the current transaction | `ledger-rules`: slipped pair |
| No posting into locked or missing periods | Before-insert trigger on `journal_entry` | `ledger-rules`: locked September |
| Locks in order, partner only | `lock_period()` security-definer function | `ledger-rules`: lock rules |
| Four-eyes reopen | `request_reopen()` / `approve_reopen()`, requester cannot approve | `ledger-rules`: reopen |
| Same-business accounts and partners | Composite foreign keys | `ledger-rules`: cross-business line |
| Tenant isolation | Forced row-level security, `ledger_app` role, tenant guard trigger | `tenancy`: seven tests |
| Audit chain | `audit()` with SHA-256 over the previous hash; `verify_audit_chain()` | `reports-audit`: tamper detected |

## Sync design

1. Ingest a page and save the cursor in the same transaction.
2. Key: Faturon document id (primary) and NSLF (unique). A new id with a known
   NSLF is a duplicate.
3. Classify changes to known documents: exact duplicate; identifier update
   (NIVF/EIC arrived) with no re-posting; cancellation (reversal if posted);
   amounts changed (held for review with the new payload kept separately).
4. Process each document in its own transaction. Corrective invoices wait
   for the original they reference by NIVF; payments wait for their invoice
   and are checked against the open balance; FX payments clear the receivable
   at the invoice rate and book the realized difference.
5. Locked-period policy per business: post in the next open month flagged for
   review (default), or hold for review.
6. Failures are recorded with the reason and retried once per run, up to five
   times. 429/5xx API responses are retried with backoff; 4xx are not.
7. Reconcile per day: Faturon's totals vs received vs posted.

## Known limits of the spike

- The Faturon API is a stand-in. Discovery maps the real one.
- Period-end revaluation of open foreign-currency balances is not built yet
  (realized differences are).
- Bank statements, firm dashboards and exports are part of the core build,
  not the spike.
