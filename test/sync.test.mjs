// Faturon synchronization: idempotency, identifiers, corrections,
// cancellations, payments, FX, closed periods, errors, reconciliation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, fullScenario, asUser, q, A_SYNC, A_ELIRA, NO_RETRY_WAIT } from './helpers.mjs';
import { createFaturon } from '../core/faturon-mock.js';
import { SCENARIO } from '../core/scenario.js';
import { syncBusiness, reconcile, withRetry } from '../core/sync.js';
import { lockPeriod, receivables } from '../core/ledger.js';
import { DEFAULT_RULES } from '../core/posting.js';

const docStatus = async (db, key) => (await q(db, A_ELIRA, 'select * from faturon_document where doc_key = $1', [key]))[0];

test('transient 503 is retried, boundary duplicates are absorbed, everything posts once', async () => {
  const { db, runs } = await fullScenario();
  assert.equal(runs[0].stats.retries, 1);
  assert.ok(runs[0].stats.duplicates >= 1);
  assert.equal(runs[0].stats.posted, 5);
  const [{ n }] = await q(db, A_ELIRA, "select count(*)::int n from (select source_doc from journal_entry where kind <> 'reversal' and source_doc is not null group by source_doc having count(*) > 1) x");
  assert.equal(n, 0, 'no document posted twice');
});

test('running the sync again changes nothing', async () => {
  const { db, api } = await fullScenario();
  const before = await q(db, A_ELIRA, 'select count(*)::int n from journal_entry');
  const again = await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  const after = await q(db, A_ELIRA, 'select count(*)::int n from journal_entry');
  assert.equal(after[0].n, before[0].n);
  assert.equal(again.stats.new_docs, 0);
  assert.equal(again.stats.posted, 0);
});

test('a re-issued document with a new Faturon id but the same NSLF is a duplicate', async () => {
  const db = await freshDb();
  const original = SCENARIO.find((d) => d.doc.id === 'FAT-A-0101');
  const api = createFaturon([original, { ...original, doc: { ...original.doc, id: 'FAT-A-0101-REISSUED' } }]);
  api.publish(1);
  const r = await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  assert.equal(r.stats.posted, 1);
  assert.equal(r.stats.duplicates, 1);
});

test('an NIVF arriving later updates the identifier without re-posting', async () => {
  const { db } = await fullScenario();
  const d = await docStatus(db, 'FAT-A-0105');
  assert.ok(d.nivf, 'NIVF stored');
  assert.equal(d.status, 'posted');
  const [{ n }] = await q(db, A_ELIRA, "select count(*)::int n from journal_entry where source_doc = 'FAT-A-0105'");
  assert.equal(n, 1);
});

test('a cancellation after posting posts a linked reversal; the customer balance returns to zero', async () => {
  const { db } = await fullScenario();
  const d = await docStatus(db, 'FAT-A-0104');
  assert.equal(d.status, 'reversed');
  const [rev] = await q(db, A_ELIRA, 'select reverses_entry_id, entry_date::text d from journal_entry where id = $1', [d.reversal_entry_id]);
  assert.equal(Number(rev.reverses_entry_id), Number(d.entry_id));
  assert.equal(rev.d, '2026-10-09');
  const ar = await asUser(db, A_ELIRA, (tx) => receivables(tx));
  assert.equal(ar.rows.find((r) => r.name.startsWith('Hotel')).balance, '0.00');
});

test('a corrective invoice waits for its original, then posts the mirror image', async () => {
  const db = await freshDb();
  const corr = SCENARIO.find((d) => d.doc.id === 'FAT-A-0102C');
  const orig = SCENARIO.find((d) => d.doc.id === 'FAT-A-0102');
  const api = createFaturon([{ ...corr, stage: 1 }, { ...orig, stage: 2 }]);
  api.publish(1);
  await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  assert.equal((await docStatus(db, 'FAT-A-0102C')).status, 'waiting');
  api.publish(2);
  await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  assert.equal((await docStatus(db, 'FAT-A-0102C')).status, 'posted');
  const lines = await q(db, A_ELIRA, "select l.account_code a, l.debit, l.credit from journal_line l join journal_entry e on e.id = l.entry_id where e.source_doc = 'FAT-A-0102C' order by l.line_no");
  assert.deepEqual(lines.map((l) => [l.a, l.debit, l.credit]), [['411', '0.00', '6000.00'], ['706', '5000.00', '0.00'], ['4457', '1000.00', '0.00']]);
});

test('a late supplier invoice for a locked month posts into the open month, flagged for review', async () => {
  const { db } = await fullScenario();
  const d = await docStatus(db, 'FAT-A-0202');
  const [e] = await q(db, A_ELIRA, 'select entry_date::text d, needs_review, memo from journal_entry where id = $1', [d.entry_id]);
  assert.equal(e.d, '2026-10-01');
  assert.equal(e.needs_review, true);
  assert.match(e.memo, /dated 2026-09-29, locked period 2026-09/);
});

test('with the hold policy, a document for a locked month waits for an accountant', async () => {
  const db = await freshDb();
  await db.query("update business set locked_period_policy = 'hold_for_review' where id = 1");
  await asUser(db, A_ELIRA, (tx) => lockPeriod(tx, 2026, 9));
  const api = createFaturon([{ ...SCENARIO.find((d) => d.doc.id === 'FAT-A-0202'), stage: 1 }]);
  api.publish(1);
  const r = await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  const d = await docStatus(db, 'FAT-A-0202');
  assert.equal(d.status, 'review');
  assert.equal(d.entry_id, null);
  assert.equal(r.stats.held, 1);
});

test('a document no rule covers fails with a logged reason, and posts after the rule is added', async () => {
  const { db, api } = await fullScenario();
  const d = await docStatus(db, 'FAT-A-0108');
  assert.equal(d.status, 'failed');
  assert.match(d.last_error, /no sale account for category "rental"/);
  const errs = await q(db, A_ELIRA, "select error from sync_error where doc_key = 'FAT-A-0108'");
  assert.equal(errs.length, 1, 'tried once per run, logged once');
  const v2 = { ...DEFAULT_RULES, sale: { ...DEFAULT_RULES.sale, revenue: { ...DEFAULT_RULES.sale.revenue, rental: '706' } } };
  await q(db, A_ELIRA, 'insert into posting_rule (business_id, version, config, created_by) values (1, 2, $1, 1)', [JSON.stringify(v2)]);
  await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  const after = await docStatus(db, 'FAT-A-0108');
  assert.equal(after.status, 'posted');
  const [e] = await q(db, A_ELIRA, 'select rule_version from journal_entry where id = $1', [after.entry_id]);
  assert.equal(e.rule_version, 2, 'the entry records which rule version produced it');
});

test('amounts changing after posting are held for review, never silently re-posted', async () => {
  const db = await freshDb();
  const orig = SCENARIO.find((d) => d.doc.id === 'FAT-A-0101');
  const changed = { ...orig, stage: 2, doc: { ...orig.doc, total: '66000.00', lines: [{ ...orig.doc.lines[0], net: '55000.00', vat: '11000.00' }] } };
  const api = createFaturon([orig, changed]);
  api.publish(1); await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  api.publish(2); const r = await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  const d = await docStatus(db, 'FAT-A-0101');
  assert.equal(d.status, 'review');
  assert.equal(d.payload.total, '60000.00', 'posted payload kept');
  assert.equal(d.conflict_payload.total, '66000.00', 'new version kept for the accountant');
  assert.equal(r.stats.posted, 0);
});

test('a payment larger than the open balance is held', async () => {
  const db = await freshDb();
  const inv = SCENARIO.find((d) => d.doc.id === 'FAT-A-0102');
  const pay = { stage: 1, business: inv.business, doc: { id: 'FAT-A-0399', kind: 'payment_in', number: 'PAY-X', issue_date: '2026-09-20', status: 'issued', nslf: 'F'.repeat(32), nivf: null, eic: null, invoice_id: 'FAT-A-0102', amount: '30000.01', currency: 'ALL', method: 'bank' } };
  const api = createFaturon([inv, pay]); api.publish(1);
  await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT);
  const d = await docStatus(db, 'FAT-A-0399');
  assert.equal(d.status, 'review');
  assert.match(d.last_error, /exceeds the open balance 30000\.00/);
});

test('FX: a partial EUR payment books the exact realized loss and leaves EUR 600 open at the invoice rate', async () => {
  const { db } = await fullScenario();
  const lines = await q(db, A_ELIRA, "select l.account_code a, l.debit, l.credit, l.amount_fx, l.rate from journal_line l join journal_entry e on e.id = l.entry_id where e.source_doc = 'FAT-A-0302' order by l.line_no");
  assert.deepEqual(lines.map((l) => [l.a, l.debit, l.credit]), [['512', '38780.00', '0.00'], ['411', '0.00', '39120.00'], ['666', '340.00', '0.00']]);
  assert.equal(lines[0].rate, '96.950000');
  assert.equal(lines[1].rate, '97.800000');
  const ar = await asUser(db, A_ELIRA, (tx) => receivables(tx));
  assert.equal(ar.rows.find((r) => r.name === 'Euromed GmbH').balance, '58680.00');
});

test('reconciliation shows where a gap is: missing from the feed, or received but not posted', async () => {
  const { db, api } = await fullScenario();
  const r = await reconcile(db, api, A_SYNC, ['2026-09-03', '2026-10-05', '2026-10-09']);
  assert.deepEqual(r.map((x) => x.verdict), ['match', 'missing from the Faturon feed', 'received but not posted']);
  assert.equal(r[1].faturon.gross, '7200.00');
});

test('retry policy: 503 is retried up to the limit, a 4xx is not retried', async () => {
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw Object.assign(new Error('bad request'), { status: 400 }); }, { baseMs: 0 }), /bad request/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw Object.assign(new Error('down'), { status: 503 }); }, { retries: 3, baseMs: 0 }), /down/);
  assert.equal(calls, 4);
});
