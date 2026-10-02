// PostgreSQL schema for the ledger core. The same SQL runs in the Node tests
// and in the browser demo (PGlite), so the rules you see enforced on the site
// are the rules the tests prove.
//
// Every accounting rule that matters is enforced by the database, not only by
// application code:
//   - entries balance (debits = credits) and have at least two lines
//   - posted entries and lines can never be updated or deleted
//   - lines can only be added in the transaction that created their entry
//   - nothing can be posted into a locked or missing period
//   - each business only ever sees its own rows (row-level security)
//   - periods change only through functions that check roles (four-eyes reopen)
//   - every posting, lock and sync run is written to a hash-chained audit log
export const SCHEMA = String.raw`
create role ledger_app nologin;

-- ------------------------------------------------------------ tenancy
create table firm (id int primary key, name text not null);

create table business (
  id int primary key,
  firm_id int references firm(id),
  name text not null,
  nuis text not null unique check (nuis ~ '^[A-Z][0-9]{8}[A-Z]$'),
  functional_currency char(3) not null default 'ALL',
  locked_period_policy text not null default 'post_in_open_period'
    check (locked_period_policy in ('post_in_open_period', 'hold_for_review'))
);

create table app_user (id int primary key, name text not null, firm_id int references firm(id));

create table membership (
  user_id int not null references app_user(id),
  business_id int not null references business(id),
  role text not null check (role in ('partner', 'accountant', 'viewer')),
  primary key (user_id, business_id)
);

create function current_user_id() returns int language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::int $$;
create function current_business_id() returns int language sql stable
  as $$ select nullif(current_setting('app.business_id', true), '')::int $$;
create function current_member_role() returns text language sql stable security definer set search_path = public
  as $$ select role from membership where user_id = current_user_id() and business_id = current_business_id() $$;
create function is_member_of(b int) returns boolean language sql stable security definer set search_path = public
  as $$ select exists (select 1 from membership where user_id = current_user_id() and business_id = b) $$;

-- ------------------------------------------------------------ chart, periods, partners, rates, rules
create table account (
  business_id int not null references business(id),
  code text not null check (code ~ '^[0-9]{2,8}$'),
  name_sq text not null,
  name_en text not null,
  type text not null check (type in ('asset', 'liability', 'equity', 'income', 'expense')),
  control text check (control in ('receivable', 'payable')),
  primary key (business_id, code)
);

create table period (
  business_id int not null references business(id),
  year int not null,
  month int not null check (month between 1 and 12),
  status text not null default 'open' check (status in ('open', 'locked')),
  locked_by int,
  locked_at timestamptz,
  primary key (business_id, year, month)
);

create table partner (
  business_id int not null references business(id),
  id int not null,
  kind text not null check (kind in ('customer', 'supplier')),
  name text not null,
  nuis text,
  primary key (business_id, id),
  unique (business_id, kind, nuis)
);

-- Official rates (ALL per unit), e.g. Bank of Albania. Shared, read-only for the app.
create table fx_rate (
  currency char(3) not null,
  rate_date date not null,
  rate numeric(18, 6) not null check (rate > 0),
  primary key (currency, rate_date)
);

-- Posting rules are versioned data, not code. Every entry records the version that produced it.
create table posting_rule (
  business_id int not null references business(id),
  version int not null,
  config jsonb not null,
  created_by int,
  created_at timestamptz not null default now(),
  primary key (business_id, version)
);

-- ------------------------------------------------------------ journal
create table journal_entry (
  business_id int not null references business(id),
  id bigint generated always as identity primary key,
  entry_date date not null,
  kind text not null check (kind in ('opening', 'manual', 'faturon', 'payment', 'reversal')),
  memo text not null,
  source_doc text,
  rule_version int,
  reverses_entry_id bigint,
  needs_review boolean not null default false,
  created_by int not null,
  created_at timestamptz not null default now(),
  created_txid bigint not null default txid_current(),
  unique (business_id, id),
  foreign key (business_id, reverses_entry_id) references journal_entry (business_id, id)
);
create unique index one_reversal_per_entry on journal_entry (business_id, reverses_entry_id) where reverses_entry_id is not null;

create table journal_line (
  business_id int not null,
  entry_id bigint not null,
  line_no int not null,
  account_code text not null,
  partner_id int,
  debit numeric(18, 2) not null default 0 check (debit >= 0),
  credit numeric(18, 2) not null default 0 check (credit >= 0),
  currency char(3) not null default 'ALL',
  amount_fx numeric(18, 2),
  rate numeric(18, 6),
  memo text,
  primary key (business_id, entry_id, line_no),
  check ((debit > 0 and credit = 0) or (credit > 0 and debit = 0)),
  check ((currency = 'ALL' and amount_fx is null and rate is null) or (currency <> 'ALL' and amount_fx > 0 and rate > 0)),
  foreign key (business_id, entry_id) references journal_entry (business_id, id),
  foreign key (business_id, account_code) references account (business_id, code),
  foreign key (business_id, partner_id) references partner (business_id, id)
);

-- Debits equal credits, and at least two lines: checked at commit, so an
-- entry is built line by line inside one transaction and judged as a whole.
create function check_entry_balanced() returns trigger language plpgsql as $$
declare d numeric; c numeric; n int; eid bigint; bid int;
begin
  if tg_table_name = 'journal_entry' then eid := new.id; bid := new.business_id;
  else eid := new.entry_id; bid := new.business_id; end if;
  select coalesce(sum(debit), 0), coalesce(sum(credit), 0), count(*) into d, c, n
    from journal_line where business_id = bid and entry_id = eid;
  if n < 2 then
    raise exception 'entry % has % line(s); a journal entry needs at least two', eid, n using errcode = 'check_violation';
  end if;
  if d <> c then
    raise exception 'entry % is not balanced: debits % <> credits %', eid, d, c using errcode = 'check_violation';
  end if;
  return null;
end $$;
create constraint trigger entry_balanced_lines after insert on journal_line
  deferrable initially deferred for each row execute function check_entry_balanced();
create constraint trigger entry_balanced_header after insert on journal_entry
  deferrable initially deferred for each row execute function check_entry_balanced();

-- Lines can only join an entry inside the transaction that created it. Without
-- this, a balanced pair could be slipped into an old entry in a locked month.
create function check_line_same_txn() returns trigger language plpgsql as $$
begin
  if (select created_txid from journal_entry where business_id = new.business_id and id = new.entry_id) <> txid_current() then
    raise exception 'lines can only be added in the transaction that created entry %', new.entry_id using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger journal_line_same_txn before insert on journal_line for each row execute function check_line_same_txn();

-- Runs before every other journal trigger (names fire alphabetically), so a
-- write into a business the user does not belong to is refused for that
-- reason first. Row-level security would refuse it too, at the end.
create function guard_tenant_write() returns trigger language plpgsql as $$
begin
  if current_user = 'ledger_app' and (new.business_id is distinct from current_business_id()
      or coalesce(current_member_role(), '') not in ('partner', 'accountant')) then
    raise exception 'not allowed to write to business % (row-level security)', new.business_id using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger journal_entry_0_tenant before insert on journal_entry for each row execute function guard_tenant_write();

create function check_period_open() returns trigger language plpgsql as $$
declare s text;
begin
  select status into s from period
   where business_id = new.business_id and year = extract(year from new.entry_date)::int and month = extract(month from new.entry_date)::int;
  if s is null then
    raise exception 'no accounting period % exists for this business', to_char(new.entry_date, 'YYYY-MM') using errcode = 'check_violation';
  end if;
  if s = 'locked' then
    raise exception 'period % is locked; post the correction in an open period', to_char(new.entry_date, 'YYYY-MM') using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger journal_entry_period before insert on journal_entry for each row execute function check_period_open();

create function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% rows are immutable once posted; post a reversal instead', tg_table_name using errcode = 'insufficient_privilege';
end $$;
create trigger journal_entry_immutable before update or delete on journal_entry for each row execute function forbid_change();
create trigger journal_line_immutable before update or delete on journal_line for each row execute function forbid_change();
create trigger journal_entry_no_truncate before truncate on journal_entry for each statement execute function forbid_change();
create trigger journal_line_no_truncate before truncate on journal_line for each statement execute function forbid_change();

-- ------------------------------------------------------------ audit trail (hash chain per business)
create table audit_log (
  business_id int not null references business(id),
  seq bigint not null,
  at timestamptz not null,
  actor int,
  action text not null,
  detail jsonb not null,
  prev_hash text not null,
  hash text not null,
  primary key (business_id, seq)
);

create function audit_hash(b int, s bigint, t timestamptz, a int, act text, d jsonb, prev text) returns text
  language sql immutable as $$
  select encode(sha256(convert_to(concat_ws('|', b, s, to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), coalesce(a::text, '-'), act, d::text, prev), 'UTF8')), 'hex')
$$;

create function audit(p_action text, p_detail jsonb, p_business int default null) returns void
  language plpgsql security definer set search_path = public as $$
declare b int := coalesce(p_business, current_business_id()); last record; nseq bigint; ph text; ts timestamptz := clock_timestamp();
begin
  perform pg_advisory_xact_lock(b);
  select seq, hash into last from audit_log where business_id = b order by seq desc limit 1;
  nseq := coalesce(last.seq, 0) + 1;
  ph := coalesce(last.hash, repeat('0', 64));
  insert into audit_log values (b, nseq, ts, current_user_id(), p_action, p_detail, ph,
    audit_hash(b, nseq, ts, current_user_id(), p_action, p_detail, ph));
end $$;

-- Returns the first sequence number whose hash does not verify, or null.
create function verify_audit_chain() returns bigint language plpgsql stable as $$
declare r record; prev text := repeat('0', 64);
begin
  for r in select * from audit_log where business_id = current_business_id() order by seq loop
    if r.prev_hash <> prev or r.hash <> audit_hash(r.business_id, r.seq, r.at, r.actor, r.action, r.detail, r.prev_hash) then
      return r.seq;
    end if;
    prev := r.hash;
  end loop;
  return null;
end $$;

create trigger audit_log_immutable before update or delete on audit_log for each row execute function forbid_change();

create function audit_entry() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform audit('entry.posted', jsonb_build_object('entry', new.id, 'kind', new.kind, 'date', new.entry_date,
    'source', new.source_doc, 'reverses', new.reverses_entry_id, 'review', new.needs_review), new.business_id);
  return null;
end $$;
create trigger journal_entry_audit after insert on journal_entry for each row execute function audit_entry();

-- ------------------------------------------------------------ period control (locks and four-eyes reopen)
create function lock_period(p_year int, p_month int) returns void
  language plpgsql security definer set search_path = public as $$
declare b int := current_business_id();
begin
  if coalesce(current_member_role(), '') <> 'partner' then
    raise exception 'only a partner can lock a period' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from period where business_id = b and status = 'open' and (year, month) < (p_year, p_month)) then
    raise exception 'earlier periods must be locked first' using errcode = 'check_violation';
  end if;
  update period set status = 'locked', locked_by = current_user_id(), locked_at = now()
   where business_id = b and year = p_year and month = p_month and status = 'open';
  if not found then raise exception 'period %-% is not open', p_year, lpad(p_month::text, 2, '0'); end if;
  perform audit('period.locked', jsonb_build_object('period', format('%s-%s', p_year, lpad(p_month::text, 2, '0'))));
end $$;

create table reopen_request (
  business_id int not null references business(id),
  id int generated always as identity primary key,
  year int not null,
  month int not null,
  reason text not null check (length(reason) >= 10),
  requested_by int not null,
  requested_at timestamptz not null default now(),
  approved_by int,
  approved_at timestamptz,
  check (approved_by is null or approved_by <> requested_by)
);

create function request_reopen(p_year int, p_month int, p_reason text) returns int
  language plpgsql security definer set search_path = public as $$
declare rid int;
begin
  if coalesce(current_member_role(), '') not in ('partner', 'accountant') then
    raise exception 'not allowed to request a reopen' using errcode = 'insufficient_privilege';
  end if;
  insert into reopen_request (business_id, year, month, reason, requested_by)
    values (current_business_id(), p_year, p_month, p_reason, current_user_id()) returning id into rid;
  perform audit('period.reopen_requested', jsonb_build_object('request', rid, 'period', format('%s-%s', p_year, lpad(p_month::text, 2, '0')), 'reason', p_reason));
  return rid;
end $$;

create function approve_reopen(p_request int) returns void
  language plpgsql security definer set search_path = public as $$
declare r reopen_request; b int := current_business_id();
begin
  if coalesce(current_member_role(), '') <> 'partner' then
    raise exception 'only a partner can approve a reopen' using errcode = 'insufficient_privilege';
  end if;
  select * into r from reopen_request where id = p_request and business_id = b and approved_by is null;
  if r.id is null then raise exception 'no pending reopen request %', p_request; end if;
  if r.requested_by = current_user_id() then
    raise exception 'a reopen needs a second person: the requester cannot approve it' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from period where business_id = b and status = 'locked' and (year, month) > (r.year, r.month)) then
    raise exception 'later periods are locked; reopen them first' using errcode = 'check_violation';
  end if;
  update reopen_request set approved_by = current_user_id(), approved_at = now() where id = r.id;
  update period set status = 'open', locked_by = null, locked_at = null where business_id = b and year = r.year and month = r.month;
  perform audit('period.reopened', jsonb_build_object('request', r.id, 'period', format('%s-%s', r.year, lpad(r.month::text, 2, '0')), 'requested_by', r.requested_by));
end $$;

-- ------------------------------------------------------------ Faturon sync
create table faturon_document (
  business_id int not null references business(id),
  doc_key text not null,
  nslf text not null,
  nivf text,
  eic text,
  kind text not null check (kind in ('sale', 'purchase', 'sale_correction', 'payment_in')),
  faturon_status text not null default 'issued',
  status text not null default 'received'
    check (status in ('received', 'posted', 'waiting', 'review', 'failed', 'cancel_pending', 'reversed', 'cancelled')),
  issue_date date not null,
  payload jsonb not null,
  content_hash text not null,
  financial_hash text not null,
  conflict_payload jsonb,
  entry_id bigint,
  reversal_entry_id bigint,
  attempts int not null default 0,
  last_error text,
  received_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (business_id, doc_key),
  unique (business_id, nslf)
);

create table sync_state (business_id int primary key references business(id), cursor text, updated_at timestamptz);

create table sync_run (
  business_id int not null references business(id),
  id int generated always as identity primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  fetched int not null default 0,
  new_docs int not null default 0,
  duplicates int not null default 0,
  identifier_updates int not null default 0,
  posted int not null default 0,
  reversed int not null default 0,
  held int not null default 0,
  failed int not null default 0,
  retries int not null default 0
);

create table sync_error (
  business_id int not null references business(id),
  id int generated always as identity primary key,
  run_id int,
  doc_key text,
  error text not null,
  at timestamptz not null default now()
);

create function audit_sync_run() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.finished_at is null and new.finished_at is not null then
    perform audit('sync.run', jsonb_build_object('run', new.id, 'fetched', new.fetched, 'new', new.new_docs, 'duplicates', new.duplicates,
      'posted', new.posted, 'reversed', new.reversed, 'held', new.held, 'failed', new.failed, 'retries', new.retries), new.business_id);
  end if;
  return null;
end $$;
create trigger sync_run_audit after update on sync_run for each row execute function audit_sync_run();

-- ------------------------------------------------------------ row-level security
do $$
declare t text;
begin
  foreach t in array array['account', 'period', 'partner', 'posting_rule', 'journal_entry', 'journal_line', 'audit_log',
                           'reopen_request', 'faturon_document', 'sync_state', 'sync_run', 'sync_error'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy tenant_read on %I for select using (business_id = current_business_id() and is_member_of(business_id))', t);
    execute format('create policy tenant_insert on %I for insert with check (business_id = current_business_id() and coalesce(current_member_role(), %L) in (%L, %L))', t, '', 'partner', 'accountant');
  end loop;
  foreach t in array array['faturon_document', 'sync_state', 'sync_run'] loop
    execute format('create policy tenant_update on %I for update using (business_id = current_business_id() and coalesce(current_member_role(), %L) in (%L, %L))', t, '', 'partner', 'accountant');
  end loop;
end $$;

alter table business enable row level security;
alter table business force row level security;
create policy member_businesses on business for select using (is_member_of(id));

alter table membership enable row level security;
alter table membership force row level security;
create policy own_memberships on membership for select using (user_id = current_user_id());

grant usage on schema public to ledger_app;
grant select on firm, business, app_user, membership, fx_rate to ledger_app;
grant select, insert on account, partner, posting_rule, journal_entry, journal_line, sync_error to ledger_app;
grant select on period, audit_log, reopen_request to ledger_app;
grant select, insert, update on faturon_document, sync_state, sync_run to ledger_app;
grant execute on all functions in schema public to ledger_app;
revoke execute on function audit(text, jsonb, int) from public, ledger_app;
`;
