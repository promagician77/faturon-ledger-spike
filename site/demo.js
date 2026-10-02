// Live ledger: the repository's own core modules on PostgreSQL (PGlite) in the browser.
import { PGlite } from './vendor/pglite/index.js';
import { migrate, seed, asUser, lockPeriod, postEntry, trialBalance, balanceSheet, profitAndLoss, receivables, journal, USERS, BUSINESSES } from './core/ledger.js';
import { createFaturon } from './core/faturon-mock.js';
import { SCENARIO } from './core/scenario.js';
import { syncBusiness, reconcile } from './core/sync.js';
import { DEFAULT_RULES } from './core/posting.js';
import { toCents, formatAll } from './core/money.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else n.setAttribute(k, v); }
  for (const k of kids) if (k !== null && k !== undefined) n.append(k);
  return n;
};
const money = (v) => (v === null || v === undefined || toCents(v) === 0n ? '' : formatAll(v));
const NAMES = { 1: 'Elira', 2: 'Dritan', 3: 'Besa' };
const BIZ = { 1: 'Arbri Trade', 2: 'Kreativ Studio' };
const SALE_DATES = ['2026-09-03', '2026-09-12', '2026-09-20', '2026-10-02', '2026-10-04', '2026-10-05', '2026-10-09'];

let db; let api; let stage = 0; let view = 'journal'; let busy = false;
const session = () => ({ userId: Number($('#who').value), businessId: Number($('#biz').value) });

function say(kind, what, detail = '') {
  const c = $('#console');
  c.className = 'console ' + (kind === 'refused' ? 'refused' : kind === 'ok' ? 'ok' : '');
  c.replaceChildren(el('div', { class: 'what', text: what }), detail ? el('div', { class: 'pg' + (kind === 'refused' ? ' err' : ''), text: detail }) : null);
}

async function start() {
  try {
    const blob = await (await fetch('demo/seed.tar.gz')).blob();
    db = await PGlite.create({ loadDataDir: blob });
  } catch (_) {
    db = await PGlite.create();
    await migrate(db);
    await seed(db);
  }
  api = createFaturon(SCENARIO);
  stage = 0;
}

const syncAll = async () => {
  const a = await syncBusiness(db, api, { userId: USERS.sync, businessId: BUSINESSES.arbri }, { pageSize: 3, retry: { baseMs: 150 } });
  await syncBusiness(db, api, { userId: USERS.sync, businessId: BUSINESSES.kreativ }, { pageSize: 3, retry: { baseMs: 150 } });
  return a;
};
const describeRun = (r) => {
  const s = r.stats;
  const parts = [`fetched ${s.fetched}`, `new ${s.new_docs}`, `duplicates absorbed ${s.duplicates}`];
  if (s.retries) parts.push(`retried after a 503: ${s.retries}`);
  if (s.identifier_updates) parts.push(`identifiers updated ${s.identifier_updates}`);
  parts.push(`posted ${s.posted}`);
  if (s.reversed) parts.push(`reversed ${s.reversed}`);
  if (s.held) parts.push(`held for review ${s.held}`);
  if (s.failed) parts.push(`failed ${s.failed}`);
  return 'Arbri Trade: ' + parts.join(', ') + '.';
};

const ACTIONS = {
  async sync1() {
    if (stage >= 1) return say('info', 'September is already synced.', 'Use "Run the sync again" to see that repeating changes nothing.');
    api.publish(1);
    api.faults.failNext = $('#f503').checked ? 1 : 0;
    api.faults.duplicateBoundary = $('#fdup').checked;
    const r = await syncAll(); stage = 1;
    say('ok', 'September synced from Faturon.', describeRun(r));
  },
  async lock9() {
    const s = session();
    await asUser(db, s, (tx) => lockPeriod(tx, 2026, 9));
    say('ok', `${NAMES[s.userId]} locked September for ${BIZ[s.businessId]}.`, 'From now on PostgreSQL refuses any entry dated in September.');
  },
  async sync2() {
    if (stage < 1) return say('info', 'Sync September first.', 'Step 1 brings in the invoices that October corrects and pays.');
    if (stage >= 2) return say('info', 'October is already synced.');
    api.publish(2); const r = await syncAll(); stage = 2;
    say('ok', 'October synced.', describeRun(r) + ' The EUR payment booked a 340.00 exchange loss. INV-2026-0105 posted without an NIVF; it arrives later.');
  },
  async sync3() {
    if (stage < 2) return say('info', 'Sync October first.');
    if (stage >= 3) return say('info', 'Later events are already synced.');
    api.publish(3); const r = await syncAll(); stage = 3;
    say('ok', 'Later events synced.', describeRun(r) + ' The rejected invoice was reversed; the late September supplier invoice went into October, flagged; the rental invoice failed because no rule covers "rental". See the Faturon inbox.');
  },
  async rule2() {
    const s = session();
    const v2 = { ...DEFAULT_RULES, sale: { ...DEFAULT_RULES.sale, revenue: { ...DEFAULT_RULES.sale.revenue, rental: '706' } } };
    await asUser(db, s, async (tx) => {
      const { rows: [r] } = await tx.query('select max(version) v from posting_rule');
      if (r.v >= 2) throw new Error('rule version 2 already exists for this business');
      await tx.query('insert into posting_rule (business_id, version, config, created_by) values (current_business_id(), 2, $1, current_user_id())', [JSON.stringify(v2)]);
    });
    const r = await syncAll();
    say('ok', `Rule version 2 added for ${BIZ[s.businessId]}: rentals post to 706.`, describeRun(r) + ' The rental invoice posted, and its entry records rule version 2.');
  },
  async unbalanced() {
    const s = session();
    await asUser(db, s, (tx) => postEntry(tx, { date: '2026-10-15', kind: 'manual', memo: 'Typo in an amount',
      lines: [{ side: 'debit', account: '611', cents: toCents('250.00') }, { side: 'credit', account: '512', cents: toCents('205.00') }] }));
    say('ok', 'Posted.', 'This should not happen.');
  },
  async edit() {
    await db.query('update journal_line set debit = 999 where entry_id = (select min(id) from journal_entry) and line_no = 1');
    say('ok', 'Edited.', 'This should not happen.');
  },
  async lockedpost() {
    const s = session();
    const st = await asUser(db, s, async (tx) => (await tx.query('select status from period where year = 2026 and month = 9')).rows[0]);
    if (!st) return say('info', `${NAMES[s.userId]} cannot see ${BIZ[s.businessId]}'s periods.`, 'Pick a business this user is assigned to.');
    if (st.status === 'open') return say('info', 'September is still open.', 'Lock it first (step 2), then try again.');
    await asUser(db, s, (tx) => postEntry(tx, { date: '2026-09-30', kind: 'manual', memo: 'Backdated adjustment',
      lines: [{ side: 'debit', account: '611', cents: toCents('100.00') }, { side: 'credit', account: '512', cents: toCents('100.00') }] }));
    say('ok', 'Posted.', 'This should not happen.');
  },
  async peek() {
    const q = (ctx, sql) => asUser(db, ctx, async (tx) => (await tx.query(sql)).rows[0].n);
    const dritan = { userId: USERS.dritan, businessId: BUSINESSES.kreativ };
    const elira = { userId: USERS.elira, businessId: BUSINESSES.kreativ };
    const dE = await q(dritan, 'select count(*)::int n from journal_entry');
    const dD = await q(dritan, 'select count(*)::int n from faturon_document');
    const eE = await q(elira, 'select count(*)::int n from journal_entry');
    say('ok', `Dritan sees ${dE} journal entries and ${dD} Faturon documents in Kreativ Studio.`,
      `Elira, who is assigned to Kreativ Studio, sees ${eE} entries. Same query, same database: PostgreSQL row-level security filtered the rows because Dritan is only assigned to Arbri Trade.`);
  },
  async selfapprove() {
    const s = { userId: USERS.elira, businessId: Number($('#biz').value) };
    const id = await asUser(db, s, async (tx) => (await tx.query("select request_reopen(2026, 9, 'Correct a supplier invoice') as id")).rows[0].id);
    await asUser(db, s, (tx) => tx.query('select approve_reopen($1)', [id]));
    say('ok', 'Approved.', 'This should not happen.');
  },
  async tamper() {
    const b = Number($('#biz').value);
    const { rows: [m] } = await db.query('select max(seq) as n from audit_log where business_id = $1', [b]);
    const target = Math.max(1, Math.floor(m.n / 2));
    await db.exec('alter table audit_log disable trigger audit_log_immutable');
    await db.query("update audit_log set detail = jsonb_set(detail, '{note}', '\"edited directly\"') where business_id = $1 and seq = $2", [b, target]);
    await db.exec('alter table audit_log enable trigger audit_log_immutable');
    const broken = await asUser(db, { userId: USERS.elira, businessId: b }, async (tx) => (await tx.query('select verify_audit_chain() as s')).rows[0].s);
    view = 'audit';
    say('refused', `Audit row ${target} was edited with full database access. The chain check caught it.`, `verify_audit_chain() returns ${broken}: the first row whose hash no longer matches. "Start over" restores a clean chain.`);
  },
  async resync() {
    if (stage < 1) return say('info', 'Sync September first.');
    const before = (await db.query('select count(*)::int n from journal_entry')).rows[0].n;
    const r = await syncAll();
    const after = (await db.query('select count(*)::int n from journal_entry')).rows[0].n;
    say('ok', `Sync ran again. Journal entries before: ${before}, after: ${after}.`, describeRun(r) + ' Nothing new was posted; documents already in the books were recognized.');
  },
  async reset() {
    await db.close().catch(() => {});
    $('#view').replaceChildren(el('div', { class: 'loading', text: 'Restoring a clean database' }));
    await start();
    $('#f503').checked = true; $('#fdup').checked = true;
    say('info', 'Started over.', 'A clean database with opening balances. Start with step 1.');
  },
};

async function run(act) {
  if (busy) return;
  busy = true;
  $$('[data-act]').forEach((b) => { b.disabled = true; });
  try { await ACTIONS[act](); } catch (e) { say('refused', 'PostgreSQL refused it.', e.message); }
  finally { busy = false; $$('[data-act]').forEach((b) => { b.disabled = false; }); await render(); }
}

// ------------------------------------------------------------ views
const table = (head, rows, opts = {}) => el('div', { class: 'tablewrap' }, el('table', { style: opts.compact ? 'min-width:0' : '' },
  el('thead', {}, el('tr', {}, ...head.map((h) => el('th', { class: /Debit|Credit|Balance|count|Gross|ALL|Hash|#/.test(h) ? 'num' : '', text: h })))),
  el('tbody', {}, ...rows)));
const td = (text, cls = '') => el('td', { class: cls, text: text ?? '' });
const pill = (status) => el('span', { class: 'pill ' + status, text: status });

async function accountNames(tx) {
  const { rows } = await tx.query('select code, name_sq, name_en from account');
  return Object.fromEntries(rows.map((r) => [r.code, `${r.code} ${r.name_sq}`]));
}

const VIEWS = {
  async journal(tx) {
    const names = await accountNames(tx);
    const entries = await journal(tx, { limit: 60 });
    return el('div', {}, ...entries.map((e) => el('div', { class: 'entry' },
      el('header', {}, el('b', { text: `#${e.id}` }), el('span', { text: e.date }), el('span', { class: 'muted', text: e.kind }), el('span', { text: e.memo }),
        e.needs_review ? pill('review') : null, e.reverses_entry_id ? el('span', { class: 'pill reversed', text: `reverses #${e.reverses_entry_id}` }) : null,
        e.source_doc ? el('span', { class: 'muted small', text: `${e.source_doc}${e.rule_version ? `, rule v${e.rule_version}` : ''}` }) : null),
      el('table', {}, el('colgroup', {}, el('col', { class: 'acct' }), el('col', { class: 'fx' }), el('col', { class: 'amt' }), el('col', { class: 'amt' })),
        el('thead', {}, el('tr', {}, el('th', { text: 'Account' }), el('th', { text: 'Currency' }), el('th', { class: 'num', text: 'Debit' }), el('th', { class: 'num', text: 'Credit' }))),
        el('tbody', {}, ...e.lines.map((l) => el('tr', {}, td(names[l.account] || l.account),
        td(l.currency !== 'ALL' ? `${l.currency} ${formatAll(l.amount_fx)} at ${l.rate.replace(/0{1,4}$/, '')}` : '', 'muted small'),
        td(money(l.debit), 'num'), td(money(l.credit), 'num'))))))));
  },
  async tb(tx) {
    const names = await accountNames(tx);
    const t = await trialBalance(tx);
    return el('div', {}, table(['Account', 'Debit', 'Credit', 'Balance'], [
      ...t.rows.map((r) => el('tr', {}, td(names[r.code]), td(money(r.debit), 'num'), td(money(r.credit), 'num'), td(formatAll(toCents(r.debit) - toCents(r.credit)), 'num'))),
      el('tr', { class: 'total' }, td('Total'), td(formatAll(t.totalDebit), 'num'), td(formatAll(t.totalCredit), 'num'), td('')),
    ]), el('p', { class: t.balanced ? 'balanced' : 'unbalanced', style: 'margin-top:10px', text: t.balanced ? 'Balanced: total debits equal total credits.' : 'Not balanced.' }));
  },
  async statements(tx) {
    const bs = await balanceSheet(tx); const pl = await profitAndLoss(tx);
    return el('div', { class: 'two' },
      el('div', {}, el('h3', { text: 'Balance sheet' }), table(['Line', 'ALL'], [
        el('tr', {}, td('Assets'), td(formatAll(bs.assets), 'num')), el('tr', {}, td('Liabilities'), td(formatAll(bs.liabilities), 'num')),
        el('tr', {}, td('Equity'), td(formatAll(bs.equity), 'num')), el('tr', {}, td('Result for the year'), td(formatAll(bs.currentResult), 'num')),
        el('tr', { class: 'total' }, td('Liabilities + equity + result'), td(formatAll(toCents(bs.liabilities) + toCents(bs.equity) + toCents(bs.currentResult)), 'num')),
      ], { compact: true }), el('p', { class: bs.balanced ? 'balanced' : 'unbalanced', style: 'margin-top:10px', text: bs.balanced ? 'Assets equal liabilities, equity and the result.' : 'Does not balance.' })),
      el('div', {}, el('h3', { text: 'Profit and loss' }), table(['Account', 'ALL'], [
        ...pl.rows.map((r) => el('tr', {}, td(`${r.code} ${r.name_en}`), td(formatAll(r.type === 'income' ? r.amount : toCents(r.amount) * -1n), 'num'))),
        el('tr', { class: 'total' }, td('Result'), td(formatAll(pl.result), 'num')),
      ], { compact: true })));
  },
  async customers(tx) {
    const ar = await receivables(tx);
    return el('div', {}, table(['Customer', 'NUIS', 'Balance'], [
      ...ar.rows.map((r) => el('tr', {}, td(r.name), td(r.nuis, 'muted'), td(formatAll(r.balance), 'num'))),
      el('tr', { class: 'total' }, td('Subledger total'), td(''), td(formatAll(ar.subledgerTotal), 'num')),
    ], { compact: true }), el('p', { class: ar.matches ? 'balanced' : 'unbalanced', style: 'margin-top:10px',
      text: ar.matches ? `Matches the receivable control account (411): ${formatAll(ar.controlBalance)}.` : 'Does not match the control account.' }));
  },
  async inbox(tx) {
    const { rows } = await tx.query(`select doc_key, kind, payload->>'number' as number, issue_date::text d, status, nivf, attempts, last_error from faturon_document order by issue_date, doc_key`);
    const { rows: runs } = await tx.query('select id, fetched, new_docs, duplicates, posted, reversed, held, failed, retries from sync_run order by id desc limit 1');
    if (!rows.length) return el('p', { class: 'muted', text: 'No Faturon documents yet. Run step 1.' });
    return el('div', {}, runs[0] ? el('p', { class: 'small muted', text: `Last sync run #${runs[0].id}: fetched ${runs[0].fetched}, new ${runs[0].new_docs}, duplicates ${runs[0].duplicates}, posted ${runs[0].posted}, reversed ${runs[0].reversed}, held ${runs[0].held}, failed ${runs[0].failed}, retries ${runs[0].retries}.` }) : null,
      table(['Document', 'Kind', 'Date', 'Status', 'NIVF', 'Note'], rows.map((r) => el('tr', {}, td(`${r.number} (${r.doc_key})`), td(r.kind.replace('_', ' ')), td(r.d), el('td', {}, pill(r.status)),
        td(r.nivf ? r.nivf.slice(0, 8) + '…' : 'not yet', r.nivf ? 'mono small' : 'muted small'), td(r.last_error || '', 'small')))));
  },
  // reconcile() opens its own transactions, so it runs before the view's
  // transaction starts (PGlite has one connection; nesting would wait forever).
  async recon(tx, r) {
    if (Number($('#biz').value) !== BUSINESSES.arbri) return el('p', { class: 'muted', text: 'The reconciliation story is on Arbri Trade. Switch the business above.' });
    return el('div', {}, el('p', { class: 'small', text: 'Per day: what Faturon reports it issued, what the sync received, and what is posted. The first column that differs shows where the gap starts.' }),
      table(['Date', 'Faturon count', 'Faturon Gross ALL', 'Received count', 'Posted count', 'Result'], r.map((x) => el('tr', {}, td(x.date), td(String(x.faturon.count), 'num'),
        td(formatAll(x.faturon.gross), 'num'), td(String(x.received.count), 'num'), td(String(x.posted.count), 'num'),
        el('td', {}, el('span', { class: 'pill ' + (x.verdict === 'match' ? 'posted' : x.verdict.startsWith('missing') ? 'refused' : 'review'), text: x.verdict }))))));
  },
  async audit(tx) {
    const { rows: [v] } = await tx.query('select verify_audit_chain() as broken');
    const { rows } = await tx.query('select seq, at, actor, action, detail, hash from audit_log order by seq desc limit 40');
    return el('div', {}, el('p', { class: v.broken ? 'unbalanced' : 'balanced', text: v.broken ? `Chain broken at row ${v.broken}: that row was changed after it was written.` : `Chain verified: ${rows.length ? rows[0].seq : 0} rows, each hash covers the one before.` }),
      table(['#', 'Action', 'Who', 'Detail', 'Hash'], rows.map((r) => el('tr', { style: v.broken && Number(r.seq) === Number(v.broken) ? 'background:#FBE9E7' : '' },
        td(String(r.seq), 'num'), td(r.action), td(NAMES[r.actor] || (r.actor === 9 ? 'Sync service' : String(r.actor ?? ''))),
        td(JSON.stringify(r.detail).slice(0, 90), 'mono small'), td(r.hash.slice(0, 12) + '…', 'mono small num')))));
  },
};

const isMember = (s) => asUser(db, s, async (tx) => (await tx.query('select exists (select 1 from membership where business_id = $1) as ok', [s.businessId])).rows[0].ok);

async function render() {
  $$('.views button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === view)));
  const s = session();
  try {
    const pre = view === 'recon' && s.businessId === BUSINESSES.arbri && (await isMember(s)) ? await reconcile(db, api, s, SALE_DATES) : null;
    const node = await asUser(db, s, async (tx) => {
      const { rows: [m] } = await tx.query('select exists (select 1 from membership where business_id = $1) as ok', [s.businessId]);
      if (!m.ok) return el('div', { class: 'callout' }, el('p', { text: `${NAMES[s.userId]} is not assigned to ${BIZ[s.businessId]}, so PostgreSQL returns no rows from its books: no entries, no accounts, no Faturon documents. Switch the user or the business.` }));
      return VIEWS[view](tx, pre);
    });
    $('#view').replaceChildren(node);
  } catch (e) {
    $('#view').replaceChildren(el('p', { class: 'unbalanced', text: e.message }));
  }
}

await start();
$('#demo-loading').hidden = true;
$('#demo').hidden = false;
$$('[data-act]').forEach((b) => b.addEventListener('click', () => run(b.dataset.act)));
$$('.views button').forEach((b) => b.addEventListener('click', () => { view = b.dataset.view; render(); }));
$('#who').addEventListener('change', render);
$('#biz').addEventListener('change', render);
render();
