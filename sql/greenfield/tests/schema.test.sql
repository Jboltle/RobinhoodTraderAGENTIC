-- Behaviour the greenfield schema promises. Run against a throwaway database
-- that has the migrations applied (see ../README.md). Any broken promise raises
-- and stops psql; everything is rolled back at the end.

begin;

create function pg_temp.assert(ok boolean, what text) returns void
  language plpgsql as $$
begin
  if ok is not true then raise exception 'FAILED: %', what; end if;
end $$;

-- Passes only when `statement` fails with the constraint or error named.
create function pg_temp.assert_refused(statement text, expected text) returns void
  language plpgsql as $$
declare
  refused_by text;
begin
  begin
    execute statement;
  exception when others then
    get stacked diagnostics refused_by = constraint_name;
    if refused_by <> expected then
      raise exception 'FAILED: refused by "%" (%), expected "%": %', refused_by, sqlerrm, expected, statement;
    end if;
    return;
  end;
  raise exception 'FAILED: accepted, expected % to refuse: %', expected, statement;
end $$;

insert into public.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1', 'owner@example.test'),
  ('00000000-0000-0000-0000-0000000000a2', 'other@example.test');
insert into public.accounts (id, user_id, adapter, institution, external_account_id, label) values
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1', 'robinhood', 'robinhood', null, 'Robinhood'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a1', 'alpaca', 'alpaca-paper', 'ext-1', 'Paper'),
  ('00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000a2', 'robinhood', 'robinhood', null, 'Robinhood');
insert into public.callers (id, relaydesk_caller_id, display_name, last_seen_at) values
  ('00000000-0000-0000-0000-0000000000c1', 'rd-1', 'Demon', now());

-- No messages table.
select pg_temp.assert(to_regclass('public.messages') is null, 'there is no messages table');

-- Accounts and users ----------------------------------------------------------

select pg_temp.assert(
  (select followed_caller_ids = '{}' and execution_mode = 'approval'
     from public.accounts where id = '00000000-0000-0000-0000-0000000000b1'),
  'a new account follows nobody and needs approval');
select pg_temp.assert_refused(
  $$update public.accounts set options_full_pct = 101$$, 'accounts_options_full_pct_check');
select pg_temp.assert_refused(
  $$insert into public.accounts (user_id, adapter, institution, label)
    values ('00000000-0000-0000-0000-0000000000a1', 'robinhood', 'robinhood', 'Second')$$,
  'accounts_one_direct_robinhood_uidx');
select pg_temp.assert_refused(
  $$insert into public.users (email) values ('Owner@example.test')$$, 'users_email_check');
select pg_temp.assert_refused(
  $$update public.users set selected_account_id = '00000000-0000-0000-0000-0000000000b3'
     where id = '00000000-0000-0000-0000-0000000000a1'$$,
  'users_selected_account_fkey');

update public.users set selected_account_id = '00000000-0000-0000-0000-0000000000b2'
 where id = '00000000-0000-0000-0000-0000000000a1';
delete from public.accounts where id = '00000000-0000-0000-0000-0000000000b2';
select pg_temp.assert(
  (select selected_account_id is null from public.users where id = '00000000-0000-0000-0000-0000000000a1'),
  'deleting the selected account clears the selection and keeps the user');

-- Callers ---------------------------------------------------------------------

select pg_temp.assert_refused(
  $$insert into public.callers (display_name, last_seen_at) values ('Nameless', now())$$,
  'callers_has_identity');
update public.callers set discord_author_id = '123' where relaydesk_caller_id = 'rd-1';
select pg_temp.assert(
  (select id = '00000000-0000-0000-0000-0000000000c1' from public.callers where discord_author_id = '123'),
  'a Caller keeps its id when its Discord id becomes known');

-- Ingest ----------------------------------------------------------------------

insert into public.ingest_events (id, external_id, occurred_at, caller_id, caller_label, raw) values
  ('00000000-0000-0000-0000-0000000000e1', 'evt-1', now(), '00000000-0000-0000-0000-0000000000c1', 'Demon', '{"n":1}');
insert into public.ingest_events (external_id, occurred_at, raw) values ('evt-1', now(), '{"n":2}')
  on conflict (external_id) do nothing;
select pg_temp.assert(
  (select count(*) = 1 and bool_and(raw = '{"n":1}') from public.ingest_events),
  'a redelivered event is a no-op');
select pg_temp.assert(
  (select count(*) = 1 from public.ingest_verdicts where processed_at is null),
  'an event opens exactly one pending verdict');

insert into public.ingest_events (id, external_id, raw) values
  ('00000000-0000-0000-0000-0000000000e2', 'evt-2', '{"unknown":"shape"}');
select pg_temp.assert(
  (select array_agg(external_id order by occurred_at desc nulls last) = '{evt-1,evt-2}' from public.ingest_events),
  'an event with no readable time or Caller is kept');

-- The claim the trader runs: the first instance wins, a live rival does not.
with claim as (
  update public.ingest_verdicts set claimed_at = now(), claimed_by = 'one'
   where ingest_event_id = '00000000-0000-0000-0000-0000000000e1' and processed_at is null
     and (claimed_at is null or claimed_by = 'one' or claimed_at < now() - interval '5 minutes')
  returning 1
) select pg_temp.assert(count(*) = 1, 'an unclaimed event can be claimed') from claim;
with claim as (
  update public.ingest_verdicts set claimed_at = now(), claimed_by = 'two'
   where ingest_event_id = '00000000-0000-0000-0000-0000000000e1' and processed_at is null
     and (claimed_at is null or claimed_by = 'two' or claimed_at < now() - interval '5 minutes')
  returning 1
) select pg_temp.assert(count(*) = 0, 'a claimed event cannot be claimed by a rival') from claim;

select pg_temp.assert_refused(
  $$update public.ingest_verdicts set disposition = 'callout'$$, 'ingest_verdicts_parse_iff_callout');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set disposition = 'callout', parse = 'null'$$, 'ingest_verdicts_parse_iff_callout');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set parse = '{}'$$, 'ingest_verdicts_parse_iff_callout');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set disposition = 'failed', code = 'invalid_alert'$$,
  'ingest_verdicts_reason_when_not_traded');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set disposition = 'failed', reason = 'no code'$$,
  'ingest_verdicts_code_when_failed');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set disposition = 'failed', reason = 'blank code', code = ''$$,
  'ingest_verdicts_code_check');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set processed_at = now()$$, 'ingest_verdicts_processed_is_judged');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set disposition = 'recap'$$, 'ingest_verdicts_disposition_check');

update public.ingest_verdicts
   set disposition = 'callout', parse = '{"ticker":"SPY"}', processed_at = now(), claimed_at = null
 where ingest_event_id = '00000000-0000-0000-0000-0000000000e1';
update public.ingest_verdicts
   set disposition = 'failed', code = 'a_code_added_later', reason = 'no event time', processed_at = now()
 where ingest_event_id = '00000000-0000-0000-0000-0000000000e2';
select pg_temp.assert(
  (select count(*) = 1 from public.ingest_verdicts where disposition = 'failed' and code = 'a_code_added_later'),
  'failures can be counted by any code');
select pg_temp.assert(
  (select code is null from public.ingest_verdicts where disposition = 'callout'),
  'only a failure needs a code');
select pg_temp.assert(
  not exists (select from public.ingest_verdicts where processed_at is null),
  'judged events leave the queue');

-- Trades ----------------------------------------------------------------------

insert into public.trades (id, user_id, account_id, ingest_event_id, caller_id, kind, reason, action, order_payload) values
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000c1', 'submitted', 'first', 'buy', '{"quantity":3}'),
  ('00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000c1', 'submitted', 'first', 'buy', '{"quantity":3}');
insert into public.trades (user_id, account_id, system_key, kind, reason) values
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', 'stop:1', 'max_loss_exit', 'first'),
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', 'stop:2', 'max_loss_exit', 'first');
insert into public.trades (user_id, account_id, ingest_event_id, caller_id, system_key, kind, reason) values
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000c1', null, 'submitted', 'again'),
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', null, null, 'stop:1', 'max_loss_exit', 'again')
  on conflict do nothing;
select pg_temp.assert(
  (select count(*) = 4 and bool_and(reason = 'first') from public.trades),
  'one decision per account per event or system key');

select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, kind, reason) values
    ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1', 'submitted', 'no cause')$$,
  'trades_one_cause');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, caller_id, system_key, kind, reason) values
    ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
     '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000c1', 'stop:3', 'submitted', 'two causes')$$,
  'trades_one_cause');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, kind, reason) values
    ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
     '00000000-0000-0000-0000-0000000000e2', 'submitted', 'event without a Caller')$$,
  'trades_caller_iff_event');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, caller_id, kind, reason) values
    ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
     '00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000c1', 'submitted', 'not that event''s Caller')$$,
  'trades_event_caller_fkey');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, system_key, kind, reason) values
    ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b3', 'stop:4', 'submitted', 'not theirs')$$,
  'trades_account_owner_fkey');

-- Exits -----------------------------------------------------------------------
-- b1 bought 3 from Demon (d1), and now also 5 from Bishop (d3). It follows
-- nobody: followed_caller_ids is still empty.

insert into public.callers (id, relaydesk_caller_id, display_name, last_seen_at) values
  ('00000000-0000-0000-0000-0000000000c2', 'rd-2', 'Bishop', now());
insert into public.ingest_events (id, external_id, occurred_at, caller_id, raw) values
  ('00000000-0000-0000-0000-0000000000e3', 'evt-3', now(), '00000000-0000-0000-0000-0000000000c2', '{}'),
  ('00000000-0000-0000-0000-0000000000e4', 'evt-4', now(), '00000000-0000-0000-0000-0000000000c1', '{}');
insert into public.trades (id, user_id, account_id, ingest_event_id, caller_id, kind, reason, action, order_payload) values
  ('00000000-0000-0000-0000-0000000000d3', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
   '00000000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-0000000000c2', 'submitted', 'buy', 'buy', '{"quantity":5}');

select pg_temp.assert(
  (select array_agg(id order by id) = '{00000000-0000-0000-0000-0000000000b1,00000000-0000-0000-0000-0000000000b3}'
     from public.accounts a
    where '00000000-0000-0000-0000-0000000000c1' = any (a.followed_caller_ids)
       or exists (select from public.trades t
                   where t.account_id = a.id and t.action = 'buy'
                     and t.caller_id = '00000000-0000-0000-0000-0000000000c1')),
  'the exit fan-out finds accounts that bought from a Caller they no longer follow');

-- The whole position (8) instead of what came from Demon (3), or no link at all.
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, caller_id, kind, reason, action, order_payload) values
    ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
     '00000000-0000-0000-0000-0000000000e4', '00000000-0000-0000-0000-0000000000c1', 'submitted', 'x', 'sell', '{"quantity":8}');
    set constraints all immediate$$,
  'trades_copied_exit_covered');

insert into public.trades (id, user_id, account_id, ingest_event_id, caller_id, kind, reason, action, order_payload) values
  ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
   '00000000-0000-0000-0000-0000000000e4', '00000000-0000-0000-0000-0000000000c1', 'pending_approval', 'exit', 'sell', '{"quantity":3}');
select pg_temp.assert_refused(
  $$insert into public.exit_lots values ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-0000000000d3', 3)$$,
  'exit_lots_same_caller');
select pg_temp.assert_refused(
  $$insert into public.exit_lots values ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-0000000000d2', 3)$$,
  'exit_lots_same_account');
select pg_temp.assert_refused(
  $$insert into public.exit_lots values ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-0000000000d1', 8)$$,
  'exit_lots_within_entry');
select pg_temp.assert_refused(
  $$insert into public.exit_lots values ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000d3', 1)$$,
  'exit_lots_sell_closes_buy');

insert into public.exit_lots values ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-0000000000d1', 3);
set constraints all immediate;
set constraints all deferred;
select pg_temp.assert(
  (select followed_caller_ids = '{}' from public.accounts where id = '00000000-0000-0000-0000-0000000000b1'),
  'an account that follows nobody can still close what it bought from a Caller');

-- Approving later, when an own target already sold one: order and link shrink together.
select pg_temp.assert_refused(
  $$update public.trades set kind = 'submitted', order_payload = '{"quantity":2}'
     where id = '00000000-0000-0000-0000-0000000000d4';
    set constraints all immediate$$,
  'trades_copied_exit_covered');
update public.trades set kind = 'submitted', order_payload = '{"quantity":2}' where id = '00000000-0000-0000-0000-0000000000d4';
update public.exit_lots set quantity = 2 where exit_trade_id = '00000000-0000-0000-0000-0000000000d4';
set constraints all immediate;
set constraints all deferred;
select pg_temp.assert_refused(
  $$delete from public.exit_lots; set constraints all immediate$$, 'trades_copied_exit_covered');

-- Our own exits may span Callers, or have no recorded purchase at all.
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload) values
  ('00000000-0000-0000-0000-0000000000d5', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
   'max-loss:1', 'max_loss_exit', 'exit', 'sell', '{"quantity":6}'),
  ('00000000-0000-0000-0000-0000000000d6', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000b1',
   'max-loss:2', 'max_loss_exit', 'bought outside the app', 'sell', '{"quantity":1}');
insert into public.exit_lots values
  ('00000000-0000-0000-0000-0000000000d5', '00000000-0000-0000-0000-0000000000d1', 1),
  ('00000000-0000-0000-0000-0000000000d5', '00000000-0000-0000-0000-0000000000d3', 5);
set constraints all immediate;
set constraints all deferred;

-- Deletes ---------------------------------------------------------------------

select pg_temp.assert_refused(
  $$delete from public.accounts where id = '00000000-0000-0000-0000-0000000000b1'$$, 'trades_account_owner_fkey');
select pg_temp.assert_refused(
  $$delete from public.ingest_events where external_id = 'evt-1'$$, 'trades_event_caller_fkey');
select pg_temp.assert_refused(
  $$delete from public.callers$$, 'ingest_events_caller_id_fkey');

update public.users set selected_account_id = '00000000-0000-0000-0000-0000000000b1'
 where id = '00000000-0000-0000-0000-0000000000a1';
delete from public.users where id = '00000000-0000-0000-0000-0000000000a1';
select pg_temp.assert(
  (select count(*) = 1 from public.accounts) and (select count(*) = 1 from public.trades)
  and not exists (select from public.exit_lots),
  'deleting a user removes their accounts, trades and exit lots, and no one else''s');
set constraints all immediate;
set constraints all deferred;

-- Access ----------------------------------------------------------------------

-- Granted everything, as a hosted Supabase project does by default.
create role greenfield_test_reader;
grant usage on schema public to greenfield_test_reader;
grant select on all tables in schema public to greenfield_test_reader;
grant execute on function pg_temp.assert(boolean, text) to greenfield_test_reader;
set local role greenfield_test_reader;
select pg_temp.assert(
  not exists (select from public.users) and not exists (select from public.accounts)
  and not exists (select from public.callers) and not exists (select from public.ingest_events)
  and not exists (select from public.ingest_verdicts) and not exists (select from public.trades)
  and not exists (select from public.exit_lots),
  'a role that is not the owner reads no rows');
reset role;

rollback;

\echo 'greenfield schema: all checks passed'
