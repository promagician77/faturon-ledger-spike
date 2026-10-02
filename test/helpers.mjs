import { after } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { migrate, seed, asUser, lockPeriod, USERS, BUSINESSES } from '../core/ledger.js';
import { createFaturon } from '../core/faturon-mock.js';
import { SCENARIO } from '../core/scenario.js';
import { syncBusiness } from '../core/sync.js';

export { USERS, BUSINESSES, asUser };
export const A_SYNC = { userId: USERS.sync, businessId: BUSINESSES.arbri };
export const A_ELIRA = { userId: USERS.elira, businessId: BUSINESSES.arbri };
export const A_DRITAN = { userId: USERS.dritan, businessId: BUSINESSES.arbri };
export const B_ELIRA = { userId: USERS.elira, businessId: BUSINESSES.kreativ };
export const B_SYNC = { userId: USERS.sync, businessId: BUSINESSES.kreativ };
export const NO_RETRY_WAIT = { retry: { baseMs: 0 } };

// Starting PGlite cold runs initdb (about 4 s). Instead, build one migrated
// and seeded database per test file, snapshot its data directory, and restore
// the snapshot for every test (about 0.6 s). Tests in a file run one at a
// time, so the previous instance is closed before the next one starts.
let template = null;
let previous = null;
export async function freshDb() {
  if (!template) {
    template = (async () => {
      const db = await PGlite.create();
      await migrate(db);
      await seed(db);
      const dump = await db.dumpDataDir('none');
      await db.close();
      return dump;
    })();
  }
  const dump = await template;
  if (previous) { await previous.close().catch(() => {}); }
  previous = await PGlite.create({ loadDataDir: dump });
  return previous;
}
// A restored instance keeps the event loop alive; close the last one so each
// test file exits as soon as its tests finish.
after(async () => { if (previous) await previous.close().catch(() => {}); });

// The full demo story: September synced with faults, September locked,
// October synced, later events synced.
export async function fullScenario({ faults = true } = {}) {
  const db = await freshDb();
  const api = createFaturon(SCENARIO);
  const runs = [];
  api.publish(1);
  if (faults) { api.faults.failNext = 1; api.faults.duplicateBoundary = true; }
  runs.push(await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT));
  runs.push(await syncBusiness(db, api, B_SYNC, NO_RETRY_WAIT));
  await asUser(db, A_ELIRA, (tx) => lockPeriod(tx, 2026, 9));
  api.publish(2);
  runs.push(await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT));
  api.publish(3);
  runs.push(await syncBusiness(db, api, A_SYNC, NO_RETRY_WAIT));
  return { db, api, runs };
}

export const q = (db, ctx, sql, params = []) => asUser(db, ctx, async (tx) => (await tx.query(sql, params)).rows);

export async function rejects(promise, pattern) {
  try { await promise; } catch (e) { if (pattern.test(e.message)) return e.message; throw new Error(`rejected with unexpected message: ${e.message}`); }
  throw new Error(`expected rejection matching ${pattern}`);
}
