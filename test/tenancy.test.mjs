// Data separation: enforced by PostgreSQL row-level security under a role
// that does not own the tables, for the web app and the sync service alike.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fullScenario, asUser, q, rejects, A_DRITAN, A_ELIRA, B_ELIRA, USERS, BUSINESSES } from './helpers.mjs';
import { postEntry } from '../core/ledger.js';
import { toCents } from '../core/money.js';

const tables = ['journal_entry', 'journal_line', 'account', 'partner', 'faturon_document', 'audit_log', 'sync_run'];

test("an accountant assigned to one business sees none of another business's rows", async () => {
  const { db } = await fullScenario();
  const dritanInB = { userId: USERS.dritan, businessId: BUSINESSES.kreativ };
  for (const t of tables) {
    const [{ n }] = await q(db, dritanInB, `select count(*)::int n from ${t}`);
    assert.equal(n, 0, `${t} leaked`);
  }
  const [{ n }] = await q(db, B_ELIRA, 'select count(*)::int n from faturon_document');
  assert.ok(n > 0, 'the data exists; Dritan just cannot see it');
});

test('a partner sees only the business selected for the session', async () => {
  const { db } = await fullScenario();
  const inA = await q(db, A_ELIRA, 'select distinct business_id from journal_entry');
  const inB = await q(db, B_ELIRA, 'select distinct business_id from journal_entry');
  assert.deepEqual(inA.map((r) => r.business_id), [1]);
  assert.deepEqual(inB.map((r) => r.business_id), [2]);
});

test('the firm workspace lists only the businesses a user is assigned to', async () => {
  const { db } = await fullScenario();
  assert.deepEqual((await q(db, { userId: USERS.dritan }, 'select name from business order by id')).map((r) => r.name), ['Arbri Trade shpk']);
  assert.equal((await q(db, { userId: USERS.elira }, 'select name from business')).length, 2);
});

test('writing into another business is refused', async () => {
  const { db } = await fullScenario();
  await rejects(asUser(db, { userId: USERS.dritan, businessId: BUSINESSES.kreativ }, (tx) => postEntry(tx, {
    date: '2026-10-10', kind: 'manual', memo: 'x', lines: [{ side: 'debit', account: '611', cents: toCents('1.00') }, { side: 'credit', account: '512', cents: toCents('1.00') }],
  })), /row-level security/);
  await rejects(q(db, A_DRITAN, "insert into partner (business_id, id, kind, name) values (2, 99, 'customer', 'x')"), /row-level security/);
});

test('a session without a user sees nothing at all', async () => {
  const { db } = await fullScenario();
  for (const t of [...tables, 'business']) {
    const [{ n }] = await asUser(db, { userId: '' }, async (tx) => (await tx.query(`select count(*)::int n from ${t}`)).rows);
    assert.equal(n, 0, `${t} visible without a user`);
  }
});

test('a viewer can read but not post', async () => {
  const { db } = await fullScenario();
  await db.exec("insert into app_user values (5, 'Auditor (viewer)', 1); insert into membership values (5, 1, 'viewer')");
  const viewer = { userId: 5, businessId: 1 };
  assert.ok((await q(db, viewer, 'select count(*)::int n from journal_entry'))[0].n > 0);
  await rejects(asUser(db, viewer, (tx) => postEntry(tx, { date: '2026-10-10', kind: 'manual', memo: 'x',
    lines: [{ side: 'debit', account: '611', cents: 100n }, { side: 'credit', account: '512', cents: 100n }] })), /row-level security/);
});

test('the app role cannot write the audit log or change periods directly', async () => {
  const { db } = await fullScenario();
  await rejects(q(db, A_ELIRA, "insert into audit_log values (1, 999, now(), 1, 'fake', '{}', 'x', 'y')"), /permission denied/);
  await rejects(q(db, A_ELIRA, "update period set status = 'open' where month = 9"), /permission denied/);
  await rejects(q(db, A_ELIRA, "select audit('fake', '{}'::jsonb)"), /permission denied/);
});
