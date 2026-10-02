// Faturon sync engine.
//
// 1. Ingest: read the change feed page by page. Each page and the cursor are
//    saved in one transaction, so a crash never skips or double-counts a page.
//    Documents are keyed by Faturon's id AND the NSLF (the issuer code that
//    exists from the moment of issue); the NIVF can arrive later.
// 2. Classify changes to known documents: exact duplicate, identifier update
//    (NIVF/EIC arrived), cancellation, or a change to amounts after posting
//    (never silently re-posted: held for review).
// 3. Process: each document posts in its own transaction. Corrective invoices
//    follow the NIVF they reference; payments clear the invoice they reference;
//    cancellations post a reversal. Documents dated in a locked period follow
//    the business policy. Failures are logged and retried on the next run.
// 4. Reconcile: Faturon's own daily totals vs what we received vs what we posted.
import { asUser, postEntry, reverseEntry, postingDate, rateOn } from './ledger.js';
import { buildDocumentEntry, buildPaymentEntry, PostingError } from './posting.js';
import { toCents, convert, fromCents } from './money.js';
import { grossAll } from './faturon-mock.js';

const IDENTIFIER_FIELDS = ['nivf', 'eic', 'status', 'status_date'];
const MAX_ATTEMPTS = 5;

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
async function sha256(text) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
export const contentHash = (doc) => sha256(canonical(doc));
export const financialHash = (doc) => sha256(canonical(Object.fromEntries(Object.entries(doc).filter(([k]) => !IDENTIFIER_FIELDS.includes(k)))));

const retryable = (e) => e && (e.status === 429 || (e.status >= 500 && e.status < 600) || e.code === 'ETIMEDOUT');

export async function withRetry(fn, { retries = 4, baseMs = 200, onRetry = () => {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (e) {
      if (!retryable(e) || attempt >= retries) throw e;
      onRetry(e, attempt + 1);
      await new Promise((r) => setTimeout(r, baseMs * 2 ** attempt));
    }
  }
}

// ------------------------------------------------------------ ingestion
async function ingestDoc(tx, doc, stats) {
  const ch = await contentHash(doc);
  const fh = await financialHash(doc);
  const { rows: [known] } = await tx.query('select * from faturon_document where doc_key = $1', [doc.id]);
  if (!known) {
    const { rows: [sameNslf] } = await tx.query('select doc_key from faturon_document where nslf = $1', [doc.nslf]);
    if (sameNslf) { stats.duplicates += 1; return 'duplicate-nslf'; }
    await tx.query(
      `insert into faturon_document (business_id, doc_key, nslf, nivf, eic, kind, faturon_status, issue_date, payload, content_hash, financial_hash)
       values (current_business_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [doc.id, doc.nslf, doc.nivf, doc.eic, doc.kind, doc.status, doc.issue_date, doc, ch, fh]);
    stats.new_docs += 1;
    return 'new';
  }
  if (known.content_hash === ch) { stats.duplicates += 1; return 'duplicate'; }
  if (known.financial_hash !== fh) {
    // A fiscalized document's amounts must not change; Albania requires a corrective invoice.
    await tx.query(`update faturon_document set status = case when status = 'posted' then 'review' else status end,
                    conflict_payload = $2, last_error = 'amounts changed after the document was received; expected a corrective invoice', updated_at = now()
                    where doc_key = $1`, [doc.id, doc]);
    stats.held += 1;
    return 'conflict';
  }
  const cancelled = doc.status === 'cancelled' && known.faturon_status !== 'cancelled';
  await tx.query(
    `update faturon_document set nivf = $2, eic = $3, faturon_status = $4, payload = $5, content_hash = $6, updated_at = now(),
            status = case when $7 and status = 'posted' then 'cancel_pending' when $7 and status in ('received', 'waiting', 'failed') then 'cancelled' else status end
      where doc_key = $1`,
    [doc.id, doc.nivf, doc.eic, doc.status, doc, ch, cancelled]);
  if (!cancelled) stats.identifier_updates += 1;
  return cancelled ? 'cancelled' : 'identifiers';
}

// ------------------------------------------------------------ processing
async function partnerFor(tx, kind, cp) {
  const { rows: [p] } = await tx.query('select id from partner where kind = $1 and nuis = $2', [kind, cp.nuis]);
  if (p) return p.id;
  const { rows: [{ next }] } = await tx.query('select coalesce(max(id), 0) + 1 as next from partner');
  await tx.query('insert into partner (business_id, id, kind, name, nuis) values (current_business_id(), $1, $2, $3, $4)', [next, kind, cp.name, cp.nuis]);
  return next;
}

async function latestRule(tx) {
  const { rows: [r] } = await tx.query('select version, config from posting_rule order by version desc limit 1');
  return r;
}

async function postedEntryFor(tx, docKey) {
  const { rows: [d] } = await tx.query('select * from faturon_document where doc_key = $1', [docKey]);
  return d;
}

async function processOne(tx, d) {
  const doc = d.payload;
  if (d.status === 'cancel_pending') {
    const when = await postingDate(tx, doc.status_date || doc.issue_date);
    if (when.hold) return { status: 'review', error: `cancellation dated in locked period ${when.lockedPeriod}; held for review` };
    const rev = await reverseEntry(tx, d.entry_id, { date: when.date, needsReview: when.late, sourceDoc: d.doc_key,
      memo: `Reversal: ${doc.number} cancelled in Faturon${when.late ? ` (late, for locked ${when.lockedPeriod})` : ''}` });
    return { status: 'reversed', reversal: rev, counter: 'reversed' };
  }
  const rule = await latestRule(tx);
  if (doc.kind === 'sale' || doc.kind === 'purchase' || doc.kind === 'sale_correction') {
    let partner; let memo;
    if (doc.kind === 'sale_correction') {
      const { rows: [orig] } = await tx.query("select * from faturon_document where nivf = $1 and kind = 'sale'", [doc.corrects.nivf]);
      if (!orig || orig.status !== 'posted') return { status: 'waiting', error: `waiting for original invoice ${doc.corrects.number}` };
      partner = await partnerFor(tx, 'customer', orig.payload.counterparty);
      memo = `Correction ${doc.number} of ${doc.corrects.number}`;
    } else {
      partner = await partnerFor(tx, doc.kind === 'sale' ? 'customer' : 'supplier', doc.counterparty);
      memo = `${doc.kind === 'sale' ? 'Sales invoice' : 'Supplier invoice'} ${doc.number}`;
    }
    const when = await postingDate(tx, doc.issue_date);
    if (when.hold) return { status: 'review', error: `dated in locked period ${when.lockedPeriod}; held for review` };
    const lines = buildDocumentEntry(doc, rule.config);
    const id = await postEntry(tx, { date: when.date, kind: 'faturon', sourceDoc: d.doc_key, ruleVersion: rule.version, needsReview: when.late, partnerId: partner,
      memo: when.late ? `${memo} (dated ${doc.issue_date}, locked period ${when.lockedPeriod})` : memo, lines });
    return { status: 'posted', entry: id, counter: 'posted' };
  }
  if (doc.kind === 'payment_in') {
    const inv = await postedEntryFor(tx, doc.invoice_id);
    if (!inv || inv.status !== 'posted') return { status: 'waiting', error: `waiting for invoice ${doc.invoice_id}` };
    const invoice = inv.payload;
    // Open balance in the invoice currency: total - corrections - earlier payments.
    const { rows: corr } = await tx.query("select payload from faturon_document where kind = 'sale_correction' and status = 'posted' and payload->'corrects'->>'nivf' = $1", [inv.nivf || '']);
    const { rows: paid } = await tx.query("select payload from faturon_document where kind = 'payment_in' and status = 'posted' and payload->>'invoice_id' = $1", [doc.invoice_id]);
    const open = toCents(invoice.total) + corr.reduce((s, r) => s + toCents(r.payload.total), 0n) - paid.reduce((s, r) => s + toCents(r.payload.amount), 0n);
    if (toCents(doc.amount) > open) return { status: 'review', error: `payment ${fromCents(toCents(doc.amount))} exceeds the open balance ${fromCents(open)} of ${invoice.number}` };
    const when = await postingDate(tx, doc.issue_date);
    if (when.hold) return { status: 'review', error: `dated in locked period ${when.lockedPeriod}; held for review` };
    const payment = { ...doc, rate: doc.currency === 'ALL' ? null : (doc.rate || await rateOn(tx, doc.currency, doc.issue_date)) };
    const partner = await partnerFor(tx, 'customer', invoice.counterparty);
    const lines = buildPaymentEntry(payment, invoice, rule.config);
    const id = await postEntry(tx, { date: when.date, kind: 'payment', sourceDoc: d.doc_key, ruleVersion: rule.version, needsReview: when.late, partnerId: partner,
      memo: `Payment ${doc.number} for ${invoice.number}${when.late ? ` (late, for locked ${when.lockedPeriod})` : ''}`, lines });
    return { status: 'posted', entry: id, counter: 'posted' };
  }
  return { status: 'failed', error: `unknown document kind ${doc.kind}` };
}

// ------------------------------------------------------------ one sync run
export async function syncBusiness(db, api, { userId, businessId }, { pageSize = 3, retry = {} } = {}) {
  const ctx = { userId, businessId };
  const stats = { fetched: 0, new_docs: 0, duplicates: 0, identifier_updates: 0, posted: 0, reversed: 0, held: 0, failed: 0, retries: 0 };
  const log = [];
  const { nuis, runId } = await asUser(db, ctx, async (tx) => {
    const { rows: [b] } = await tx.query('select nuis from business where id = current_business_id()');
    const { rows: [r] } = await tx.query('insert into sync_run (business_id) values (current_business_id()) returning id');
    return { nuis: b.nuis, runId: r.id };
  });

  // 1-2. ingest
  for (let guard = 0; guard < 1000; guard++) {
    const cursor = await asUser(db, ctx, async (tx) => (await tx.query('select cursor from sync_state')).rows[0]?.cursor || '0');
    const page = await withRetry(() => api.listChanges({ nuis, cursor, limit: pageSize }), {
      ...retry, onRetry: (e, n) => { stats.retries += 1; log.push(`retry ${n} after: ${e.message}`); },
    });
    await asUser(db, ctx, async (tx) => {
      for (const doc of page.items) {
        stats.fetched += 1;
        const what = await ingestDoc(tx, doc, stats);
        log.push(`${doc.id}: ${what}`);
      }
      await tx.query(`insert into sync_state (business_id, cursor, updated_at) values (current_business_id(), $1, now())
                      on conflict (business_id) do update set cursor = excluded.cursor, updated_at = now()`, [page.nextCursor]);
    });
    if (!page.hasMore) break;
  }

  // 3. process, repeating while progress is made (a correction may wait for
  //    its invoice). A document that fails is tried once per run, not per pass.
  const failedThisRun = new Set();
  for (let pass = 0; pass < 4; pass++) {
    const pending = (await asUser(db, ctx, async (tx) => (await tx.query(
      `select doc_key from faturon_document where status in ('received', 'waiting', 'cancel_pending') or (status = 'failed' and attempts < $1)
       order by issue_date, doc_key`, [MAX_ATTEMPTS])).rows.map((r) => r.doc_key))).filter((k) => !failedThisRun.has(k));
    if (!pending.length) break;
    let progressed = false;
    for (const key of pending) {
      let outcome;
      try {
        outcome = await asUser(db, ctx, async (tx) => {
          const { rows: [d] } = await tx.query('select * from faturon_document where doc_key = $1', [key]);
          const res = await processOne(tx, d);
          if (res.status === 'posted' || res.status === 'reversed') {
            await tx.query(`update faturon_document set status = $2, entry_id = coalesce($3, entry_id), reversal_entry_id = coalesce($4, reversal_entry_id),
                            last_error = null, updated_at = now() where doc_key = $1`, [key, res.status, res.entry ?? null, res.reversal ?? null]);
          }
          return res;
        });
      } catch (e) {
        outcome = { status: 'failed', error: e instanceof PostingError ? `${e.code}: ${e.message}` : e.message };
      }
      if (outcome.status === 'posted' || outcome.status === 'reversed') {
        stats[outcome.counter] += 1; progressed = true; log.push(`${key}: ${outcome.status}`);
      } else {
        // Record why, outside the failed transaction, so nothing is half-posted.
        await asUser(db, ctx, async (tx) => {
          await tx.query(`update faturon_document set status = $2, last_error = $3, attempts = attempts + case when $2 = 'failed' then 1 else 0 end, updated_at = now()
                          where doc_key = $1`, [key, outcome.status, outcome.error]);
          if (outcome.status === 'failed') {
            await tx.query('insert into sync_error (business_id, run_id, doc_key, error) values (current_business_id(), $1, $2, $3)', [runId, key, outcome.error]);
          }
        });
        if (outcome.status === 'failed') { stats.failed += 1; failedThisRun.add(key); }
        if (outcome.status === 'review') stats.held += 1;
        log.push(`${key}: ${outcome.status} (${outcome.error})`);
      }
    }
    if (!progressed) break;
  }

  await asUser(db, ctx, async (tx) => {
    await tx.query(`update sync_run set finished_at = now(), fetched = $2, new_docs = $3, duplicates = $4, identifier_updates = $5,
                    posted = $6, reversed = $7, held = $8, failed = $9, retries = $10 where id = $1`,
    [runId, stats.fetched, stats.new_docs, stats.duplicates, stats.identifier_updates, stats.posted, stats.reversed, stats.held, stats.failed, stats.retries]);
  });
  return { runId, stats, log };
}

// ------------------------------------------------------------ reconciliation
// Three columns per day: what Faturon says it issued, what we received, what
// is posted. The first gap tells you where to look.
export async function reconcile(db, api, ctx, dates) {
  const nuis = await asUser(db, ctx, async (tx) => (await tx.query('select nuis from business where id = current_business_id()')).rows[0].nuis);
  const out = [];
  for (const date of dates) {
    const f = await withRetry(() => api.dailyTotals({ nuis, date }), { baseMs: 0 });
    const docs = await asUser(db, ctx, async (tx) => (await tx.query(
      "select status, payload from faturon_document where kind = 'sale' and issue_date = $1 and faturon_status <> 'cancelled'", [date])).rows);
    const received = { count: docs.length, grossAll: docs.reduce((s, d) => s + grossAll(d.payload), 0n) };
    const postedDocs = docs.filter((d) => d.status === 'posted');
    const posted = { count: postedDocs.length, grossAll: postedDocs.reduce((s, d) => s + grossAll(d.payload), 0n) };
    const verdict = f.count !== received.count || f.grossAll !== received.grossAll ? 'missing from the Faturon feed'
      : received.count !== posted.count ? 'received but not posted' : 'match';
    out.push({ date, faturon: { count: f.count, gross: fromCents(f.grossAll) }, received: { count: received.count, gross: fromCents(received.grossAll) },
      posted: { count: posted.count, gross: fromCents(posted.grossAll) }, verdict });
  }
  return out;
}

export { convert };
