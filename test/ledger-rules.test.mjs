// Rules the database enforces on its own: if application code has a bug,
// PostgreSQL still refuses the bad write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, asUser, A_ELIRA, A_DRITAN, rejects, q } from './helpers.mjs';
import { postEntry, lockPeriod, trialBalance } from '../core/ledger.js';
import { toCents } from '../core/money.js';

const L = (side, account, amount) => ({ side, account, cents: toCents(amount) });

test('a balanced entry posts and the trial balance balances', async () => {
  const db = await freshDb();
  await asUser(db, A_DRITAN, (tx) => postEntry(tx, { date: '2026-10-10', kind: 'manual', memo: 'Bank fee', lines: [L('debit', '611', '250.00'), L('credit', '512', '250.00')] }));
  const tb = await asUser(db, A_DRITAN, (tx) => trialBalance(tx));
  assert.equal(tb.balanced, true);
  assert.equal(tb.totalDebit, '500250.00');
});

test('an unbalanced entry is refused at commit, and nothing is kept', async () => {
  const db = await freshDb();
  const msg = await rejects(asUser(db, A_DRITAN, (tx) => postEntry(tx, { date: '2026-10-10', kind: 'manual', memo: 'Typo', lines: [L('debit', '611', '250.00'), L('credit', '512', '205.00')] })), /not balanced/);
  assert.match(msg, /debits 250\.00 <> credits 205\.00/);
  const rows = await q(db, A_DRITAN, "select count(*)::int n from journal_entry where memo = 'Typo'");
  assert.equal(rows[0].n, 0);
});

test('a one-line entry is refused', async () => {
  const db = await freshDb();
  await rejects(asUser(db, A_DRITAN, async (tx) => {
    await tx.query("insert into journal_entry (business_id, entry_date, kind, memo, created_by) values (1, '2026-10-10', 'manual', 'x', 2)");
  }), /needs at least two/);
});

test('a line cannot be both debit and credit, or negative', async () => {
  const db = await freshDb();
  await rejects(asUser(db, A_DRITAN, (tx) => postEntry(tx, { date: '2026-10-10', kind: 'manual', memo: 'x', lines: [L('debit', '611', '-5.00'), L('credit', '512', '-5.00')] })), /violates check constraint/);
});

test('posted entries cannot be edited or deleted, not even by the database owner', async () => {
  const db = await freshDb();
  await rejects(q(db, A_ELIRA, "update journal_line set debit = 1 where line_no = 1"), /permission denied|immutable/);
  await rejects(db.query("update journal_line set debit = 999 where entry_id = 1 and line_no = 1"), /immutable once posted/);
  await rejects(db.query("delete from journal_entry where id = 1"), /immutable once posted/);
});

test('a balanced pair cannot be slipped into an existing entry later', async () => {
  const db = await freshDb();
  await rejects(asUser(db, A_ELIRA, async (tx) => {
    await tx.query("insert into journal_line (business_id, entry_id, line_no, account_code, debit) values (1, 1, 3, '611', 100)");
    await tx.query("insert into journal_line (business_id, entry_id, line_no, account_code, credit) values (1, 1, 4, '512', 100)");
  }), /only be added in the transaction that created entry/);
});

test('locked periods: only a partner locks, in order, and nothing posts into them', async () => {
  const db = await freshDb();
  await rejects(asUser(db, A_DRITAN, (tx) => lockPeriod(tx, 2026, 9)), /only a partner/);
  await rejects(asUser(db, A_ELIRA, (tx) => lockPeriod(tx, 2026, 10)), /earlier periods must be locked first/);
  await asUser(db, A_ELIRA, (tx) => lockPeriod(tx, 2026, 9));
  await rejects(asUser(db, A_ELIRA, (tx) => postEntry(tx, { date: '2026-09-30', kind: 'manual', memo: 'late', lines: [L('debit', '611', '1.00'), L('credit', '512', '1.00')] })), /period 2026-09 is locked/);
  await rejects(asUser(db, A_ELIRA, (tx) => postEntry(tx, { date: '2027-01-05', kind: 'manual', memo: 'x', lines: [L('debit', '611', '1.00'), L('credit', '512', '1.00')] })), /no accounting period 2027-01/);
});

test('reopening a locked period needs a second person', async () => {
  const db = await freshDb();
  await asUser(db, A_ELIRA, (tx) => lockPeriod(tx, 2026, 9));
  const id = await asUser(db, A_ELIRA, async (tx) => (await tx.query("select request_reopen(2026, 9, 'Supplier invoice arrived late') as id")).rows[0].id);
  await rejects(asUser(db, A_ELIRA, (tx) => tx.query('select approve_reopen($1)', [id])), /needs a second person/);
  await rejects(asUser(db, A_DRITAN, (tx) => tx.query('select approve_reopen($1)', [id])), /only a partner/);
  const id2 = await asUser(db, A_DRITAN, async (tx) => (await tx.query("select request_reopen(2026, 9, 'Bank statement correction') as id")).rows[0].id);
  await asUser(db, A_ELIRA, (tx) => tx.query('select approve_reopen($1)', [id2]));
  const [p] = await q(db, A_ELIRA, 'select status from period where year = 2026 and month = 9');
  assert.equal(p.status, 'open');
  const actions = (await q(db, A_ELIRA, 'select action from audit_log order by seq')).map((r) => r.action);
  assert.ok(actions.includes('period.reopen_requested') && actions.includes('period.reopened'));
});

test("an entry cannot use another business's account", async () => {
  const db = await freshDb();
  await rejects(db.query("insert into journal_line (business_id, entry_id, line_no, account_code, debit) values (2, 1, 9, '611', 1)"), /violates foreign key|only be added/);
});
