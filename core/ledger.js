// Ledger service layer. Every call runs inside asUser(), which opens a
// transaction, sets the user and business, and drops to the ledger_app role,
// so row-level security applies to the app and the sync service alike.
import { SCHEMA } from './schema.js';
import { DEFAULT_RULES } from './posting.js';
import { fromCents, toCents } from './money.js';

export async function migrate(db) { await db.exec(SCHEMA); }

export async function asUser(db, { userId, businessId }, fn) {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('app.user_id', $1, true), set_config('app.business_id', $2, true)",
      [String(userId), businessId == null ? '' : String(businessId)]);
    await tx.exec('set local role ledger_app');
    return fn(tx);
  });
}

// ------------------------------------------------------------ seed (runs as the migration owner)
export const USERS = Object.freeze({ elira: 1, dritan: 2, besa: 3, sync: 9 });
export const BUSINESSES = Object.freeze({ arbri: 1, kreativ: 2 });

const CHART = [
  ['101', 'equity', null, 'Kapitali', 'Share capital'],
  ['401', 'liability', 'payable', 'Furnitorë', 'Suppliers'],
  ['411', 'asset', 'receivable', 'Klientë', 'Customers'],
  ['4456', 'asset', null, 'TVSH e zbritshme', 'VAT on purchases'],
  ['4457', 'liability', null, 'TVSH e pagueshme', 'VAT on sales'],
  ['512', 'asset', null, 'Banka', 'Bank'],
  ['531', 'asset', null, 'Arka', 'Cash'],
  ['601', 'expense', null, 'Blerje mallrash', 'Purchases of goods'],
  ['611', 'expense', null, 'Shërbime të blera', 'Purchased services'],
  ['658', 'expense', null, 'Diferenca rrumbullakimi', 'Rounding differences'],
  ['666', 'expense', null, 'Humbje nga kursi i këmbimit', 'Exchange losses'],
  ['701', 'income', null, 'Shitje mallrash', 'Sales of goods'],
  ['706', 'income', null, 'Shitje shërbimesh', 'Sales of services'],
  ['766', 'income', null, 'Fitime nga kursi i këmbimit', 'Exchange gains'],
];

export const FX_RATES = [
  ['EUR', '2026-09-01', '97.900000'], ['EUR', '2026-09-20', '97.800000'],
  ['EUR', '2026-10-01', '97.100000'], ['EUR', '2026-10-06', '96.950000'],
];

export async function seed(db) {
  await db.exec(`
    insert into firm values (1, 'Studio Kontabël Tirana');
    insert into business (id, firm_id, name, nuis) values (1, 1, 'Arbri Trade shpk', 'L91234567A'), (2, 1, 'Kreativ Studio shpk', 'K81234567B');
    insert into app_user values (1, 'Elira (partner)', 1), (2, 'Dritan (accountant)', 1), (3, 'Besa (accountant)', 1), (9, 'Faturon sync service', null);
    insert into membership values (1, 1, 'partner'), (1, 2, 'partner'), (2, 1, 'accountant'), (3, 2, 'accountant'), (9, 1, 'accountant'), (9, 2, 'accountant');
  `);
  for (const b of [1, 2]) {
    for (const [code, type, control, sq, en] of CHART) {
      await db.query('insert into account values ($1, $2, $3, $4, $5, $6)', [b, code, sq, en, type, control]);
    }
    for (const m of [9, 10, 11]) await db.query('insert into period (business_id, year, month) values ($1, 2026, $2)', [b, m]);
    await db.query('insert into posting_rule (business_id, version, config, created_by) values ($1, 1, $2, 1)', [b, JSON.stringify(DEFAULT_RULES)]);
  }
  for (const [c, d, r] of FX_RATES) await db.query('insert into fx_rate values ($1, $2, $3)', [c, d, r]);
  // Opening balances, posted by the partner like any other entry.
  for (const [b, amount] of [[1, '500000.00'], [2, '120000.00']]) {
    await asUser(db, { userId: USERS.elira, businessId: b }, (tx) => postEntry(tx, {
      date: '2026-09-01', kind: 'opening', memo: 'Opening balances',
      lines: [{ side: 'debit', account: '512', cents: toCents(amount) }, { side: 'credit', account: '101', cents: toCents(amount) }],
    }));
  }
}

// ------------------------------------------------------------ posting
export async function postEntry(tx, { date, kind, memo, sourceDoc = null, ruleVersion = null, reverses = null, needsReview = false, lines, partnerId = null }) {
  const { rows } = await tx.query(
    `insert into journal_entry (business_id, entry_date, kind, memo, source_doc, rule_version, reverses_entry_id, needs_review, created_by)
     values (current_business_id(), $1, $2, $3, $4, $5, $6, $7, current_user_id()) returning id`,
    [date, kind, memo, sourceDoc, ruleVersion, reverses, needsReview]);
  const id = rows[0].id;
  let n = 0;
  for (const l of lines) {
    n += 1;
    const amount = fromCents(l.cents);
    const fx = l.fx && l.fx.currency && l.fx.currency !== 'ALL' ? l.fx : null;
    await tx.query(
      `insert into journal_line (business_id, entry_id, line_no, account_code, partner_id, debit, credit, currency, amount_fx, rate, memo)
       values (current_business_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, n, l.account, l.partner ? partnerId : (l.partnerId ?? null), l.side === 'debit' ? amount : '0', l.side === 'credit' ? amount : '0',
        fx ? fx.currency : 'ALL', fx ? fromCents(fx.fxCents < 0n ? -fx.fxCents : fx.fxCents) : null, fx ? fx.rate : null, l.memo ?? null]);
  }
  return Number(id);
}

export async function entryLines(tx, entryId) {
  const { rows } = await tx.query(
    'select account_code, partner_id, debit, credit, currency, amount_fx, rate, memo from journal_line where entry_id = $1 order by line_no', [entryId]);
  return rows.map((r) => {
    const debit = toCents(r.debit);
    return {
      side: debit > 0n ? 'debit' : 'credit', account: r.account_code, partnerId: r.partner_id, memo: r.memo,
      cents: debit > 0n ? debit : toCents(r.credit),
      fx: r.currency === 'ALL' ? null : { currency: r.currency, fxCents: toCents(r.amount_fx), rate: r.rate },
    };
  });
}

export async function reverseEntry(tx, entryId, { date, memo, needsReview = false, sourceDoc = null }) {
  const lines = (await entryLines(tx, entryId)).map((l) => ({ ...l, side: l.side === 'debit' ? 'credit' : 'debit' }));
  return postEntry(tx, { date, kind: 'reversal', memo, reverses: entryId, needsReview, sourceDoc, lines });
}

// Where does a document dated `date` get posted? Its own period if open;
// otherwise the business policy decides: next open period (flagged for
// review), or hold the document for an accountant.
export async function postingDate(tx, date) {
  const [y, m] = date.split('-').map(Number);
  const { rows: [p] } = await tx.query('select status from period where business_id = current_business_id() and year = $1 and month = $2', [y, m]);
  if (p && p.status === 'open') return { date, late: false };
  const { rows: [b] } = await tx.query('select locked_period_policy from business where id = current_business_id()');
  if (b.locked_period_policy === 'hold_for_review') return { hold: true, lockedPeriod: date.slice(0, 7) };
  const { rows: [next] } = await tx.query(
    "select year, month from period where business_id = current_business_id() and status = 'open' and (year, month) > ($1, $2) order by year, month limit 1", [y, m]);
  if (!next) throw new Error(`no open period after ${date.slice(0, 7)}`);
  return { date: `${next.year}-${String(next.month).padStart(2, '0')}-01`, late: true, lockedPeriod: date.slice(0, 7) };
}

export async function lockPeriod(tx, year, month) { await tx.query('select lock_period($1, $2)', [year, month]); }

export async function rateOn(tx, currency, date) {
  const { rows } = await tx.query('select rate from fx_rate where currency = $1 and rate_date <= $2 order by rate_date desc limit 1', [currency, date]);
  if (!rows.length) throw new Error(`no ${currency} rate on or before ${date}`);
  return rows[0].rate;
}

// ------------------------------------------------------------ reports
export async function trialBalance(tx, { asOf = '2999-12-31' } = {}) {
  const { rows } = await tx.query(`
    select a.code, a.name_sq, a.name_en, a.type,
           coalesce(sum(l.debit), 0)::numeric(18,2) as debit, coalesce(sum(l.credit), 0)::numeric(18,2) as credit
      from account a
      join journal_line l on l.business_id = a.business_id and l.account_code = a.code
      join journal_entry e on e.business_id = l.business_id and e.id = l.entry_id
     where e.entry_date <= $1
     group by a.code, a.name_sq, a.name_en, a.type order by a.code`, [asOf]);
  const total = (k) => fromCents(rows.reduce((s, r) => s + toCents(r[k]), 0n));
  return { rows, totalDebit: total('debit'), totalCredit: total('credit'), balanced: total('debit') === total('credit') };
}

export async function profitAndLoss(tx, { from = '1900-01-01', to = '2999-12-31' } = {}) {
  const { rows } = await tx.query(`
    select a.code, a.name_en, a.type,
           (case when a.type = 'income' then sum(l.credit) - sum(l.debit) else sum(l.debit) - sum(l.credit) end)::numeric(18,2) as amount
      from journal_line l
      join journal_entry e on e.business_id = l.business_id and e.id = l.entry_id
      join account a on a.business_id = l.business_id and a.code = l.account_code
     where a.type in ('income', 'expense') and e.entry_date between $1 and $2
     group by a.code, a.name_en, a.type order by a.code`, [from, to]);
  const s = (t) => rows.filter((r) => r.type === t).reduce((a, r) => a + toCents(r.amount), 0n);
  return { rows, income: fromCents(s('income')), expense: fromCents(s('expense')), result: fromCents(s('income') - s('expense')) };
}

export async function balanceSheet(tx, { asOf = '2999-12-31' } = {}) {
  const { rows } = await tx.query(`
    select a.type, (sum(l.debit) - sum(l.credit))::numeric(18,2) as net
      from journal_line l
      join journal_entry e on e.business_id = l.business_id and e.id = l.entry_id
      join account a on a.business_id = l.business_id and a.code = l.account_code
     where e.entry_date <= $1 group by a.type`, [asOf]);
  const net = (t) => toCents((rows.find((r) => r.type === t) || { net: '0' }).net);
  const assets = net('asset'); const liabilities = -net('liability'); const equity = -net('equity');
  const result = -net('income') - net('expense');
  return {
    assets: fromCents(assets), liabilities: fromCents(liabilities), equity: fromCents(equity), currentResult: fromCents(result),
    balanced: assets === liabilities + equity + result,
  };
}

// Customer subledger. Its total must equal the receivable control account.
export async function receivables(tx, { asOf = '2999-12-31' } = {}) {
  const { rows } = await tx.query(`
    select p.id, p.name, p.nuis, (sum(l.debit) - sum(l.credit))::numeric(18,2) as balance
      from journal_line l
      join journal_entry e on e.business_id = l.business_id and e.id = l.entry_id
      join account a on a.business_id = l.business_id and a.code = l.account_code and a.control = 'receivable'
      join partner p on p.business_id = l.business_id and p.id = l.partner_id
     where e.entry_date <= $1 group by p.id, p.name, p.nuis order by p.name`, [asOf]);
  const { rows: [ctl] } = await tx.query(`
    select coalesce(sum(l.debit) - sum(l.credit), 0)::numeric(18,2) as balance
      from journal_line l join journal_entry e on e.business_id = l.business_id and e.id = l.entry_id
      join account a on a.business_id = l.business_id and a.code = l.account_code and a.control = 'receivable'
     where e.entry_date <= $1`, [asOf]);
  const subTotal = rows.reduce((s, r) => s + toCents(r.balance), 0n);
  return { rows, subledgerTotal: fromCents(subTotal), controlBalance: ctl.balance, matches: fromCents(subTotal) === ctl.balance };
}

export async function journal(tx, { limit = 200 } = {}) {
  const { rows } = await tx.query(`
    select e.id, e.entry_date::text as date, e.kind, e.memo, e.source_doc, e.reverses_entry_id, e.needs_review, e.rule_version,
           -- amounts as text: JSON numbers would turn exact decimals into floats
           json_agg(json_build_object('account', l.account_code, 'debit', l.debit::text, 'credit', l.credit::text, 'currency', l.currency,
                    'amount_fx', l.amount_fx::text, 'rate', l.rate::text, 'partner', l.partner_id, 'memo', l.memo) order by l.line_no) as lines
      from journal_entry e join journal_line l on l.business_id = e.business_id and l.entry_id = e.id
     group by e.id order by e.id desc limit $1`, [limit]);
  return rows;
}
