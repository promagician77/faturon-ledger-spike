// Randomized: many seeds, each a random month of invoices in ALL and EUR,
// purchases, partial payments, corrections and cancellations, delivered in
// random page sizes with random 503s and duplicates, synced several times.
// After every seed the invariants must hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, asUser, q, A_SYNC, A_ELIRA } from './helpers.mjs';
import { createFaturon } from '../core/faturon-mock.js';
import { syncBusiness } from '../core/sync.js';
import { trialBalance, balanceSheet, receivables } from '../core/ledger.js';
import { toCents, fromCents } from '../core/money.js';

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

function randomStory(seed) {
  const r = rng(seed); const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const customers = [{ nuis: 'L11111111A', name: 'Klient Një' }, { nuis: 'L22222222B', name: 'Klient Dy' }, { nuis: 'DE999999999', name: 'Foreign GmbH' }];
  const docs = []; let n = 0;
  const day = () => `2026-10-${String(1 + Math.floor(r() * 25)).padStart(2, '0')}`;
  const amount = () => (100 + Math.floor(r() * 90000)) / 100;
  const invoices = [];
  for (let i = 0; i < 12; i++) {
    n++; const eur = r() < 0.3; const net = toCents(amount().toFixed(2)); const vat = eur ? 0n : (net * 20n + 50n) / 100n;
    const doc = { id: `R-${seed}-${n}`, kind: r() < 0.8 ? 'sale' : 'purchase', number: `N-${n}`, issue_date: day(), status: 'issued', nslf: `${seed}-${n}`.padStart(32, '0'),
      nivf: `nivf-${seed}-${n}`, eic: null, counterparty: pick(customers), currency: eur ? 'EUR' : 'ALL', rate: eur ? pick(['97.100000', '96.950000', '97.333333']) : null,
      lines: [{ description: 'x', category: pick(['goods', 'services']), net: fromCents(net), vat_rate: eur ? 0 : 20, vat: fromCents(vat) }], total: fromCents(net + vat) };
    docs.push({ stage: 1 + Math.floor(r() * 2), business: 'L91234567A', doc });
    if (doc.kind === 'sale') invoices.push({ doc, stage: docs[docs.length - 1].stage });
  }
  for (const { doc, stage } of invoices) {
    const roll = r();
    if (roll < 0.25) docs.push({ stage: 3, business: 'L91234567A', doc: { ...doc, status: 'cancelled', status_date: '2026-10-28' } });
    else if (roll < 0.6) {
      n++; const part = (toCents(doc.total) * BigInt(1 + Math.floor(r() * 10))) / 10n;
      docs.push({ stage: Math.max(stage, 2), business: 'L91234567A', doc: { id: `P-${seed}-${n}`, kind: 'payment_in', number: `P-${n}`, issue_date: '2026-10-27', status: 'issued',
        nslf: `p${seed}-${n}`.padStart(32, '0'), nivf: null, eic: null, invoice_id: doc.id, amount: fromCents(part), currency: doc.currency, method: pick(['bank', 'cash']) } });
    } else if (roll < 0.75 && doc.currency === 'ALL') {
      n++; const net = -toCents(doc.lines[0].net) / 4n; const vat = (net * 20n) / 100n;
      docs.push({ stage: 3, business: 'L91234567A', doc: { id: `C-${seed}-${n}`, kind: 'sale_correction', number: `C-${n}`, issue_date: '2026-10-28', status: 'issued',
        nslf: `c${seed}-${n}`.padStart(32, '0'), nivf: `nivf-c-${seed}-${n}`, eic: null, counterparty: doc.counterparty, currency: 'ALL', rate: null,
        corrects: { nivf: doc.nivf, number: doc.number }, lines: [{ ...doc.lines[0], net: fromCents(net), vat: fromCents(vat) }], total: fromCents(net + vat) } });
    }
  }
  return { docs, r };
}

test('invariants hold across 20 random stories with random faults', async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const db = await freshDb();
    const { docs, r } = randomStory(seed);
    const api = createFaturon(docs);
    for (const stage of [1, 2, 3]) {
      api.publish(stage);
      api.faults.failNext = Math.floor(r() * 3);
      api.faults.duplicateBoundary = r() < 0.5;
      await syncBusiness(db, api, A_SYNC, { pageSize: 1 + Math.floor(r() * 4), retry: { baseMs: 0, retries: 4 } });
    }
    const entriesBefore = (await q(db, A_ELIRA, 'select count(*)::int n from journal_entry'))[0].n;
    await syncBusiness(db, api, A_SYNC, { retry: { baseMs: 0 } });
    const entriesAfter = (await q(db, A_ELIRA, 'select count(*)::int n from journal_entry'))[0].n;
    await asUser(db, A_ELIRA, async (tx) => {
      assert.equal((await trialBalance(tx)).balanced, true, `seed ${seed}: trial balance`);
      assert.equal((await balanceSheet(tx)).balanced, true, `seed ${seed}: balance sheet`);
      assert.equal((await receivables(tx)).matches, true, `seed ${seed}: subledger = control`);
    });
    const dup = await q(db, A_ELIRA, "select source_doc from journal_entry where kind <> 'reversal' and source_doc is not null group by source_doc having count(*) > 1");
    assert.equal(dup.length, 0, `seed ${seed}: a document posted twice`);
    assert.equal(entriesAfter, entriesBefore, `seed ${seed}: re-sync was not a no-op`);
    const stuck = await q(db, A_ELIRA, "select doc_key, status, last_error from faturon_document where status in ('received', 'cancel_pending', 'failed')");
    assert.deepEqual(stuck, [], `seed ${seed}: documents left unprocessed`);
  }
});
