import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fullScenario, asUser, q, A_ELIRA } from './helpers.mjs';
import { trialBalance, balanceSheet, profitAndLoss, receivables } from '../core/ledger.js';

test('after the full story every report agrees, to the cent (figures checked by hand)', async () => {
  const { db } = await fullScenario();
  await asUser(db, A_ELIRA, async (tx) => {
    const tb = await trialBalance(tx);
    assert.equal(tb.balanced, true);
    assert.equal(tb.totalDebit, '883320.00');
    const bs = await balanceSheet(tx);
    assert.deepEqual(bs, { assets: '698060.00', liabilities: '57600.00', equity: '500000.00', currentResult: '140460.00', balanced: true });
    const pl = await profitAndLoss(tx);
    assert.equal(pl.result, bs.currentResult, 'P&L result = balance sheet current result');
    const ar = await receivables(tx);
    assert.equal(ar.matches, true, 'customer subledger = control account');
    assert.equal(ar.controlBalance, '82280.00');
  });
});

test('a September trial balance is unaffected by October activity', async () => {
  const { db } = await fullScenario();
  const tb = await asUser(db, A_ELIRA, (tx) => trialBalance(tx, { asOf: '2026-09-30' }));
  assert.equal(tb.balanced, true);
  assert.equal(tb.rows.find((r) => r.code === '411').debit, '187800.00');
});

test('the audit chain verifies, and covers postings, locks and sync runs', async () => {
  const { db } = await fullScenario();
  const [{ broken }] = await q(db, A_ELIRA, 'select verify_audit_chain() as broken');
  assert.equal(broken, null);
  const actions = new Set((await q(db, A_ELIRA, 'select action from audit_log')).map((r) => r.action));
  for (const a of ['entry.posted', 'period.locked', 'sync.run']) assert.ok(actions.has(a), a);
});

test('editing the audit log, even with full database access, is detected', async () => {
  const { db } = await fullScenario();
  await db.exec('alter table audit_log disable trigger audit_log_immutable');
  await db.query("update audit_log set detail = jsonb_set(detail, '{review}', 'false') where business_id = 1 and seq = 8");
  await db.exec('alter table audit_log enable trigger audit_log_immutable');
  const [{ broken }] = await q(db, A_ELIRA, 'select verify_audit_chain() as broken');
  assert.equal(Number(broken), 8);
});
