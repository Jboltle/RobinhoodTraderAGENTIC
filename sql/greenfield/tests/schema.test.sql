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

-- Short ids for fixtures: pg_temp.id('b1') is 00000000-0000-0000-0000-0000000000b1.
create function pg_temp.id(suffix text) returns uuid
  language sql immutable as $$ select ('00000000-0000-0000-0000-' || lpad(suffix, 12, '0'))::uuid $$;

insert into public.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1', 'owner@example.test'),
  ('00000000-0000-0000-0000-0000000000a2', 'other@example.test');
insert into public.accounts (id, user_id, adapter, institution, external_account_id, label) values
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a1', 'robinhood', 'robinhood', null, 'Robinhood'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a1', 'alpaca', 'alpaca-paper', 'ext-1', 'Paper'),
  ('00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000a2', 'robinhood', 'robinhood', null, 'Robinhood');
insert into public.callers (id, name_key, display_name) values (pg_temp.id('c1'), 'demon', 'Demon');
insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at) values
  ('signal-c1', 'Demon', pg_temp.id('c1'), now());

-- No messages table.
select pg_temp.assert(to_regclass('public.messages') is null, 'there is no messages table');

-- Accounts and users ----------------------------------------------------------

select pg_temp.assert(
  (select followed_caller_ids = '{}' and execution_mode = 'approval'
     from public.accounts where id = '00000000-0000-0000-0000-0000000000b1'),
  'a new account follows nobody and needs approval');
select pg_temp.assert(
  (select not buy_unpriced_callouts and slippage_pct = 5 from public.accounts where id = pg_temp.id('b1')),
  'a new account skips callouts with no price');
select pg_temp.assert_refused(
  $$update public.accounts set slippage_pct = 10.5$$, 'accounts_slippage_pct_check');
select pg_temp.assert_refused(
  $$update public.accounts set max_loss_usd = 'NaN'$$, 'accounts_max_loss_usd_check');
select pg_temp.assert_refused(
  $$update public.accounts set max_daily_loss_usd = 'Infinity'$$, 'accounts_max_daily_loss_usd_check');
select pg_temp.assert_refused(
  $$update public.accounts set cooldown_seconds = 'NaN'$$, 'accounts_cooldown_seconds_check');
select pg_temp.assert_refused(
  $$update public.accounts set followed_caller_ids = array[null]::uuid[]$$, 'accounts_followed_caller_ids_check');
select pg_temp.assert_refused(
  $$update public.accounts set followed_caller_ids = null$$, '');

-- What a new account may do, and the settings that need another one with them.
select pg_temp.assert(
  (select not trading_enabled and exit_mode = 'caller' and not allow_risky_trades and not progressive_stop
          and trailing_start = 'entry'
          and num_nonnulls(max_loss_pct, max_loss_usd, risky_max_pct, risky_max_usd, breakeven_after_target,
                           trailing_stop_pct, time_stop_minutes, time_stop_at_minute, end_of_day_close_minutes) = 0
          and num_nonnulls(entry_pct, close_or_trim_pct) = 0
     from public.accounts where id = pg_temp.id('b1')),
  'a new account does not trade, skips risky callouts and has every close setting off');
select pg_temp.assert_refused(
  format('update public.accounts set exit_mode = %L, max_loss_pct = %s, max_loss_usd = %s', mode, pct, usd),
  'accounts_own_exits_need_max_loss')
  from unnest(array['ladder', 'both']) mode, (values ('null', 'null'), ('0', 'null'), ('0', '0')) off (pct, usd);
update public.accounts set exit_mode = 'both', max_loss_usd = 200 where id = pg_temp.id('b2');
select pg_temp.assert_refused(
  $$update public.accounts set max_loss_usd = null where id = pg_temp.id('b2')$$, 'accounts_own_exits_need_max_loss');
update public.accounts set exit_mode = 'ladder', max_loss_usd = 0, max_loss_pct = 30 where id = pg_temp.id('b2');
select pg_temp.assert_refused(
  $$update public.accounts set exit_mode = 'merged', max_loss_pct = 30$$, 'accounts_exit_mode_check');
select pg_temp.assert_refused(
  $$update public.accounts set allow_risky_trades = true$$, 'accounts_risky_needs_limit');
update public.accounts set allow_risky_trades = true, risky_max_usd = 250 where id = pg_temp.id('b2');

-- Trading needs an entry amount, and a trim size where a Caller's exits are copied.
select pg_temp.assert_refused(
  $$update public.accounts set trading_enabled = true, max_loss_pct = 30, close_or_trim_pct = 25$$, 'accounts_trading_needs_entry');
select pg_temp.assert_refused(
  format('update public.accounts set trading_enabled = true, entry_pct = 1, max_loss_pct = 30, exit_mode = %L', mode),
  'accounts_trading_needs_close_or_trim')
  from unnest(array['caller', 'both']) mode;
update public.accounts set trading_enabled = true, entry_pct = 1 where id = pg_temp.id('b2');
-- Real money needs a Max Loss, also when it only copies a Caller's exits. Paper does not.
create temporary table live_account as select id from public.accounts where not is_paper and id <> pg_temp.id('b2') limit 1;
select pg_temp.assert_refused(
  format('update public.accounts set trading_enabled = true, entry_pct = 1, close_or_trim_pct = 25,
            max_loss_pct = %s, max_loss_usd = %s where id = (select id from live_account)', pct, usd),
  'accounts_live_needs_max_loss')
  from (values ('null', 'null'), ('0', '0')) off (pct, usd);
update public.accounts set trading_enabled = true, entry_pct = 1, close_or_trim_pct = 25, is_paper = true
 where id = (select id from live_account);
select pg_temp.assert_refused(
  $$update public.accounts set is_paper = false where id = (select id from live_account)$$, 'accounts_live_needs_max_loss');
update public.accounts set is_paper = false, max_loss_usd = 100 where id = (select id from live_account);
update public.accounts set trading_enabled = false, entry_pct = null, close_or_trim_pct = null, max_loss_usd = null
 where id = (select id from live_account);
select pg_temp.assert_refused(
  $$update public.accounts set exit_mode = 'caller' where id = pg_temp.id('b2')$$,
  'accounts_trading_needs_close_or_trim');
update public.accounts set exit_mode = 'caller', close_or_trim_pct = 25 where id = pg_temp.id('b2');
select pg_temp.assert_refused(
  format('update public.accounts set %I = null where id = pg_temp.id(''b2'')', setting), refused_by)
  from (values ('entry_pct', 'accounts_trading_needs_entry'),
               ('close_or_trim_pct', 'accounts_trading_needs_close_or_trim')) needed (setting, refused_by);
select pg_temp.assert_refused(
  $$update public.accounts set credentials = 'ciphertext'$$, 'accounts_credentials_have_key_version');
update public.accounts set credentials = 'ciphertext', credentials_key_version = 1 where id = pg_temp.id('b2');

-- The same bounds on an account and on its settings for one Caller.
create function pg_temp.assert_bounds(target text) returns void
  language plpgsql as $$
declare
  setting record;
  allowed_value text;
begin
  for setting in
    select * from (values
      ('entry_pct', '{0.5,100}', '{0,101,NaN}'),
      ('close_or_trim_pct', '{0.5,100}', '{0,101,NaN}'),
      ('breakeven_after_target', '{0,1,8}', '{-1,9}'),
      ('trailing_stop_pct', '{0,99.9}', '{-1,100,NaN}'),
      ('trailing_start', '{entry,last_target}', '{peak}'),
      ('time_stop_minutes', '{0,1}', '{-1}'),
      ('time_stop_at_minute', '{0,570,959}', '{1,569,960}'),
      ('end_of_day_close_minutes', '{0,5,390}', '{4,391}'),
      ('risky_max_pct', '{0.5,100}', '{-1,101,NaN}'),
      ('risky_max_usd', '{0.5,250}', '{-1,NaN,Infinity}')
    ) settings (name, allowed, refused)
  loop
    foreach allowed_value in array setting.allowed::text[] loop
      execute format('update public.%I set %I = %L', target, setting.name, allowed_value);
    end loop;
    perform pg_temp.assert_refused(
      format('update public.%I set %I = %L', target, setting.name, value),
      format('%s_%s_check', target, setting.name))
      from unnest(setting.refused::text[]) value;
    execute format('update public.%I set %I = default', target, setting.name);
  end loop;
end $$;
update public.accounts set allow_risky_trades = false, trading_enabled = false;
select pg_temp.assert_bounds('accounts');
select pg_temp.assert_refused(
  $$update public.accounts set risky_max_pct = 0$$, 'accounts_risky_max_pct_check');
select pg_temp.assert_refused(
  $$update public.accounts set risky_max_usd = 0$$, 'accounts_risky_max_usd_check');
update public.accounts set entry_pct = 1 where id = pg_temp.id('b2');

-- One login, several accounts at either broker, each with its own rules.
insert into public.accounts (id, user_id, adapter, institution, external_account_id, label, buy_unpriced_callouts, entry_pct) values
  (pg_temp.id('b4'), pg_temp.id('a1'), 'robinhood', 'robinhood', 'rh-2', 'Second Robinhood', true, 3),
  (pg_temp.id('b5'), pg_temp.id('a1'), 'alpaca', 'alpaca', 'ext-2', 'Alpaca live', false, 2);
select pg_temp.assert(
  (select count(*) = 4 and count(distinct entry_pct) = 3 from public.accounts where user_id = pg_temp.id('a1')),
  'one login holds several accounts with different rules');
select pg_temp.assert_refused(
  $$insert into public.accounts (user_id, adapter, institution, label)
    values (pg_temp.id('a1'), 'robinhood', 'robinhood', 'Same one again')$$,
  'accounts_user_adapter_external_key');
select pg_temp.assert_refused(
  $$insert into public.accounts (user_id, adapter, institution, external_account_id, label)
    values (pg_temp.id('a1'), 'alpaca', 'alpaca', 'ext-2', 'Same one again')$$,
  'accounts_user_adapter_external_key');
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
  $$insert into public.callers (display_name) values ('Nameless')$$, 'callers_has_identity');
select pg_temp.assert_refused(
  $$insert into public.callers (name_key, display_name) values ('demon', 'Twin')$$, 'callers_name_key_key');
select pg_temp.assert_refused(
  $$insert into public.callers (name_key, display_name) values ('Demon', 'Same name, other key')$$, 'callers_name_key_check');
update public.callers set discord_author_id = '123' where name_key = 'demon';
select pg_temp.assert_refused(
  $$insert into public.callers (discord_author_id, display_name) values ('123', 'Twin')$$,
  'callers_discord_author_id_key');
insert into public.caller_signals (signal_id, signal_name, risk_label, caller_id, last_seen_at) values
  ('signal-risky', 'Demon — High Risk', 'High Risk', pg_temp.id('c1'), now()),
  ('signal-spec', 'Demon — Speculative', 'Speculative', pg_temp.id('c1'), now());
insert into public.callers (name_key, display_name) values ('examplealerts', 'Example Alerts');
select pg_temp.assert(
  (select last_seen_at is not null from public.callers where name_key = 'examplealerts'),
  'a Caller needs no more than a name');
insert into public.caller_signals (signal_id, signal_name, is_test, last_seen_at) values
  ('signal-test', 'Demon (Testing)', true, now());
select pg_temp.assert_refused(
  $$insert into public.caller_signals (signal_id, signal_name, last_seen_at) values ('signal-x', 'X', now())$$,
  'caller_signals_caller_unless_test');
select pg_temp.assert_refused(
  $$update public.caller_signals set is_test = false where signal_id = 'signal-test'$$,
  'caller_signals_caller_unless_test');
select pg_temp.assert_refused(
  $$update public.caller_signals set risk_label = 'high risk'$$, 'caller_signals_risk_label_check');
select pg_temp.assert(
  (select id = '00000000-0000-0000-0000-0000000000c1' from public.callers where discord_author_id = '123'),
  'a Caller keeps its id when its Discord id becomes known');

-- Ingest ----------------------------------------------------------------------

insert into public.ingest_events (id, external_id, occurred_at, signal_id, caller_label, raw) values
  ('00000000-0000-0000-0000-0000000000e1', 'evt-1', now(), 'signal-c1', 'Demon', '{"n":1}');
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
  (select occurred_at is null and listed_at = captured_at from public.ingest_events where external_id = 'evt-2'),
  'an event with no readable time or Caller is kept, and listed by when we got it');

-- "Sold X of Y" outlives the message it came from.
select pg_temp.assert_refused(
  format('update public.ingest_events set sold_count = %s, position_count = %s', sold, bought), refused_by)
  from (values ('2', 'null', 'ingest_events_counts_together'), ('null', '10', 'ingest_events_counts_together'),
               ('-1', '10', 'ingest_events_sold_count_check'),
               ('2', '''NaN''', 'ingest_events_position_count_check')) counts (sold, bought, refused_by);
update public.ingest_events set sold_count = 12, position_count = 10, raw = null where external_id = 'evt-1';
select pg_temp.assert(
  (select sold_count > position_count from public.ingest_events where external_id = 'evt-1'),
  'a card that makes no sense is still stored, for judging to flag');

-- The Caller comes from the signal, whatever the worker sends.
insert into public.ingest_events (external_id, signal_id, caller_id, raw) values
  ('evt-risky', 'signal-risky', null, '{}'), ('evt-test', 'signal-test', pg_temp.id('c1'), '{}'),
  ('evt-new', 'signal-new', pg_temp.id('c1'), '{}');
select pg_temp.assert(
  (select array_agg(caller_id order by external_id) = array[null, pg_temp.id('c1'), null]
     from public.ingest_events where external_id in ('evt-new', 'evt-risky', 'evt-test')),
  'every signal of a Caller leads to them, and a test or unknown signal to nobody');
delete from public.ingest_events where external_id in ('evt-new', 'evt-risky', 'evt-test');

select pg_temp.assert_refused(
  $$insert into public.ingest_events (external_id, raw) values ('bad', '"text"')$$, 'ingest_events_raw_check');
select pg_temp.assert_refused(
  $$insert into public.ingest_events (external_id, raw) values ('bad', 'null')$$, 'ingest_events_raw_check');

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

-- A buy without a price must be marked, and is never a market order.
select pg_temp.assert_refused(
  format('update public.ingest_verdicts set disposition = ''callout'', parse = %L', parse),
  'ingest_verdicts_unpriced_buy_is_marked')
  from unnest(array[
    '{"action":"buy","orderType":"limit"}',
    '{"action":"buy","orderType":"limit","limitPrice":null}',
    '{"action":"buy","orderType":"limit","limitPrice":null,"unpriced":false}',
    '{"action":"buy","orderType":"market","limitPrice":null,"unpriced":true}',
    '{"action":"buy","limitPrice":null,"unpriced":true}']) parse;
update public.ingest_verdicts
   set disposition = 'callout', parse = '{"action":"buy","orderType":"limit","limitPrice":null,"unpriced":true}'
 where ingest_event_id = pg_temp.id('e1');
select pg_temp.assert(
  (select code is null from public.ingest_verdicts where ingest_event_id = pg_temp.id('e1')),
  'a buy marked unpriced is a callout with no code');
update public.ingest_verdicts
   set parse = '{"action":"sell","orderType":"market","limitPrice":null}' where ingest_event_id = pg_temp.id('e1');
update public.ingest_verdicts set disposition = null, parse = null where ingest_event_id = pg_temp.id('e1');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set disposition = 'recap'$$, 'ingest_verdicts_disposition_check');
-- An entry without a name on a signal we know: it has a Caller, and still fails.
update public.ingest_verdicts
   set disposition = 'failed', code = 'missing_caller', reason = 'the entry does not name its signal', ticker = 'XYZ'
 where ingest_event_id = pg_temp.id('e1');
select pg_temp.assert_refused(
  format('update public.ingest_verdicts set ticker = %L', ticker), 'ingest_verdicts_ticker_check')
  from unnest(array['', ' ', 'xyz', 'XYZ ']) ticker;
-- The query from the README, "Flow", for one Caller.
create function pg_temp.flags_exit(
  named text, exit_listed_at timestamptz default 'infinity', from_caller uuid default null
) returns boolean language sql as $$
  select exists (
    select from public.ingest_verdicts v join public.ingest_events e on e.id = v.ingest_event_id
     where v.disposition = 'failed' and v.acknowledged_at is null
       and v.code in ('missing_caller', 'missing_contract', 'invalid_time', 'refused_by_database')
       and (v.ticker = named or v.ticker is null)
       and (from_caller is null or e.caller_id = from_caller or (e.caller_id is null and v.code = 'missing_caller'))
       and (e.listed_at <= exit_listed_at
            or v.code = 'invalid_time' or e.occurred_at is null
            or e.occurred_at > e.captured_at + interval '1 minute')) $$;
-- The ticker is still known once raw is gone.
update public.ingest_events set raw = null where id = pg_temp.id('e1');
select pg_temp.assert(
  pg_temp.flags_exit('XYZ') and not pg_temp.flags_exit('SPY'), 'an unread entry flags exits in its own ticker');
-- Only a date we can trust shows that an entry came after the exit.
insert into public.ingest_events (id, external_id, occurred_at, captured_at, raw)
select pg_temp.id(event), 'evt-' || event, now() + dated, now() + received, '{}'
  from (values ('a21', interval '50 minutes', interval '-10 minutes'), ('a22', null, interval '-1 minute'),
               ('a23', interval '-5 minutes', interval '-5 minutes')) entries (event, dated, received);
update public.ingest_verdicts
   set disposition = 'failed', code = 'missing_contract', reason = 'no contract', ticker = 'DATED'
 where ingest_event_id = any (array[pg_temp.id('a21'), pg_temp.id('a22'), pg_temp.id('a23')]);
select pg_temp.assert(pg_temp.flags_exit('DATED', now()), 'an entry flags a later exit');
delete from public.ingest_events where id = pg_temp.id('a22');
select pg_temp.assert(pg_temp.flags_exit('DATED', now() - interval '9 minutes'), 'an entry dated ahead flags every exit');
delete from public.ingest_events where id = pg_temp.id('a21');
select pg_temp.assert(not pg_temp.flags_exit('DATED', now() - interval '9 minutes'), 'an entry posted later flags none');
insert into public.ingest_events (id, external_id, captured_at, raw) values (pg_temp.id('a22'), 'evt-a22', now(), '{}');
update public.ingest_verdicts set disposition = 'failed', code = 'missing_contract', reason = 'no contract', ticker = 'DATED'
 where ingest_event_id = pg_temp.id('a22');
select pg_temp.assert(pg_temp.flags_exit('DATED', now() - interval '9 minutes'), 'an entry without a time flags every exit');
delete from public.ingest_events where id in (pg_temp.id('a22'), pg_temp.id('a23'));
update public.ingest_verdicts set ticker = null where ingest_event_id = pg_temp.id('e1');
select pg_temp.assert(pg_temp.flags_exit('SPY'), 'without a ticker it flags them in any');
update public.ingest_verdicts set acknowledged_at = now() where ingest_event_id = pg_temp.id('e1');
select pg_temp.assert(not pg_temp.flags_exit('SPY'), 'until the operator acknowledges it');
-- An event Postgres could not store, as the ingest worker saves it.
insert into public.ingest_events (id, external_id, signal_id, raw)
values (pg_temp.id('a24'), 'evt-a24', 'signal-c1', '{"refused_by_database":"22P05","fields":["body"]}');
update public.ingest_verdicts
   set disposition = 'failed', code = 'refused_by_database', reason = 'could not be stored', processed_at = now()
 where ingest_event_id = pg_temp.id('a24');
select pg_temp.assert(
  pg_temp.flags_exit(ticker, exit_listed_at, pg_temp.id('c1'))
    and not pg_temp.flags_exit(ticker, exit_listed_at, (select id from public.callers where name_key = 'examplealerts')),
  'a refused event flags every exit of its own Caller, and no other')
  from unnest(array['SPY', 'XYZ']) ticker, unnest(array[now() + interval '1 day', now() - interval '1 day']) exit_listed_at;
update public.ingest_verdicts set acknowledged_at = now() where ingest_event_id = pg_temp.id('a24');
select pg_temp.assert(not pg_temp.flags_exit('SPY'), 'a refused event flags none once acknowledged');
delete from public.ingest_events where id = pg_temp.id('a24');
select pg_temp.assert(
  (select caller_id is not null from public.ingest_events where id = pg_temp.id('e1')),
  'the verdict decides that an unnamed entry is not traded, not its Caller');
update public.ingest_verdicts
   set disposition = null, code = null, reason = null, acknowledged_at = null where ingest_event_id = pg_temp.id('e1');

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

-- Ingest health ---------------------------------------------------------------

select pg_temp.assert(
  (select count(*) = 1 and bool_and(last_checked_at is null) from public.ingest_status),
  'ingest status starts as one row that never read RelayDesk');
select pg_temp.assert_refused(
  $$insert into public.ingest_status default values$$, 'ingest_status_pkey');
select pg_temp.assert_refused(
  $$insert into public.ingest_status (only_row) values (false)$$, 'ingest_status_only_row_check');
insert into public.ingest_gaps (id, started_at, ended_at, reason) values
  (pg_temp.id('91'), now() - interval '2 days', now() - interval '1 day', 'limit_reached');
update public.ingest_status set last_checked_at = now() - interval '1 minute';
update public.ingest_status set last_checked_at = checked_at
  from unnest(array[now() - interval '1 hour', '-infinity', null]) checked_at;
select pg_temp.assert(
  (select last_checked_at = now() - interval '1 minute' from public.ingest_status), 'the last check never goes back');
update public.ingest_status set last_checked_at = 'infinity';
select pg_temp.assert(
  (select last_checked_at = now() from public.ingest_status), 'the last check is never in the future');
-- README, "Flow": the same gap again, after a restart, then a longer one.
update public.ingest_gaps set acknowledged_at = now();
create function pg_temp.save_gap(gap_start timestamptz, gap_end timestamptz) returns void
  language sql as $$
  insert into public.ingest_gaps (started_at, ended_at, reason) values (gap_start, gap_end, 'limit_reached')
  on conflict (started_at) do update
    set ended_at = greatest(ingest_gaps.ended_at, excluded.ended_at),
        acknowledged_at = case when excluded.ended_at <= ingest_gaps.ended_at then ingest_gaps.acknowledged_at end;
$$;
select pg_temp.save_gap(now() - interval '2 days', now() - interval '1 day');
select pg_temp.assert(
  (select count(*) = 1 and bool_and(acknowledged_at is not null) from public.ingest_gaps),
  'the same gap saved twice is one gap, and stays acknowledged');
select pg_temp.save_gap(now() - interval '2 days', now() - interval '20 hours');
select pg_temp.assert(
  (select count(*) = 1 and bool_and(acknowledged_at is null and ended_at = now() - interval '20 hours') from public.ingest_gaps),
  'a gap that grew alerts again');
select pg_temp.assert_refused(
  $$insert into public.ingest_gaps (started_at, ended_at, reason) values (now(), now(), 'tired')$$,
  'ingest_gaps_reason_check');
select pg_temp.assert_refused(
  $$insert into public.ingest_gaps (started_at, ended_at, reason) values (now(), now() - interval '1 hour', 'history_ended')$$,
  'ingest_gaps_ends_after_start');

-- Trades ----------------------------------------------------------------------

-- Fixtures. b1 belongs to a1, b3 to a2; c1 is Demon.
create function pg_temp.add_event(event text, caller text) returns void
  language sql as $$
  insert into public.ingest_events (id, external_id, occurred_at, signal_id, raw)
  values (pg_temp.id(event), 'evt-' || event, now(), 'signal-' || caller, '{}');
$$;
create function pg_temp.add_buy(
  trade text, event text, caller text, payload jsonb, kind text default 'submitted', account text default 'b1')
  returns void language sql as $$
  insert into public.trades (id, user_id, account_id, ingest_event_id, caller_id, kind, reason, action, order_payload)
  select pg_temp.id(trade), a.user_id, a.id, pg_temp.id(event), pg_temp.id(caller), kind, 'buy', 'buy',
         '{"orderType":"limit","limitPrice":1.5}'::jsonb || payload
    from public.accounts a where a.id = pg_temp.id(account);
$$;
-- Caused by an event of `caller`, or by `cause` as a system key when caller is null.
create function pg_temp.add_sale(trade text, cause text, caller text, kind text, payload jsonb) returns void
  language sql as $$
  insert into public.trades (id, user_id, account_id, ingest_event_id, system_key, caller_id, kind, reason, action, order_payload)
  values (pg_temp.id(trade), pg_temp.id('a1'), pg_temp.id('b1'),
          case when caller is not null then pg_temp.id(cause) end, case when caller is null then cause end,
          pg_temp.id(caller), kind, 'sale', 'sell', payload);
$$;
create function pg_temp.link(sale text, purchase text, quantity numeric) returns void
  language sql as $$
  insert into public.exit_lots (exit_trade_id, entry_trade_id, quantity)
  values (pg_temp.id(sale), pg_temp.id(purchase), quantity);
$$;
create function pg_temp.open_quantity(trade text) returns numeric
  language sql as $$ select open_quantity from public.trades where id = pg_temp.id(trade) $$;
create function pg_temp.check_now() returns void
  language plpgsql as $$ begin set constraints all immediate; set constraints all deferred; end $$;

select pg_temp.add_buy('d1', 'e1', 'c1', '{"quantity":3,"filledQuantity":3,"status":"filled","orderId":"o1"}');
select pg_temp.add_buy('d2', 'e1', 'c1', '{"quantity":3,"filledQuantity":3,"status":"filled","orderId":"o2"}', account => 'b3');
insert into public.trades (user_id, account_id, system_key, kind, reason) values
  (pg_temp.id('a1'), pg_temp.id('b1'), 'stop:1', 'max_loss_exit', 'first'),
  (pg_temp.id('a1'), pg_temp.id('b1'), 'stop:2', 'max_loss_exit', 'first');
insert into public.trades (user_id, account_id, ingest_event_id, caller_id, system_key, kind, reason) values
  (pg_temp.id('a1'), pg_temp.id('b1'), pg_temp.id('e1'), pg_temp.id('c1'), null, 'risk_rejected', 'again'),
  (pg_temp.id('a1'), pg_temp.id('b1'), null, null, 'stop:1', 'max_loss_exit', 'again')
  on conflict do nothing;
select pg_temp.assert(
  (select count(*) = 4 and bool_and(reason <> 'again') from public.trades),
  'one decision per account per event or system key');
select pg_temp.assert(
  (select count(distinct client_order_id) = 4 from public.trades),
  'every row has its own order id before anything is sent');
select pg_temp.assert_refused(
  $$update public.trades set client_order_id = 'same' where account_id = pg_temp.id('b1')$$,
  'trades_account_client_order_key');
select pg_temp.assert_refused(
  $$update public.trades set kind = 'sending', client_order_id = null where id = pg_temp.id('d1')$$,
  'trades_copied_order_has_id');

select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b1'), 'risk_rejected', 'no cause')$$,
  'trades_one_cause');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, caller_id, system_key, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b1'), pg_temp.id('e1'), pg_temp.id('c1'), 'stop:3', 'risk_rejected', 'two causes')$$,
  'trades_one_cause');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b1'), pg_temp.id('e2'), 'risk_rejected', 'event without a Caller')$$,
  'trades_caller_iff_event');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, caller_id, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b1'), pg_temp.id('e2'), pg_temp.id('c1'), 'risk_rejected', 'not that event''s Caller')$$,
  'trades_event_caller_fkey');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, system_key, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b3'), 'stop:4', 'submitted', 'not theirs')$$,
  'trades_account_owner_fkey');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, system_key, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b1'), 'stop:4', 'sold_maybe', 'unknown kind')$$,
  'trades_kind_check');

-- No order may buy at any price, whatever state it is saved in.
select pg_temp.add_event('10', 'c1');
select pg_temp.assert_refused(
  format('select pg_temp.add_buy(''d0'', ''10'', ''c1'', %L, %L)', payload, kind), 'trades_copied_buy_has_limit')
  from unnest(array['pending_approval', 'sending', 'submitted']) kind,
       unnest(array['{"orderType":"market"}', '{"limitPrice":null}', '{"limitPrice":0}', '{"limitPrice":"1.5"}']) payload;
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, ingest_event_id, caller_id, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b1'), pg_temp.id('10'), pg_temp.id('c1'), 'sending', 'no action, no order')$$,
  'trades_copied_buy_has_limit');
insert into public.trades (user_id, account_id, ingest_event_id, caller_id, kind, code, reason, action) values
  (pg_temp.id('a1'), pg_temp.id('b1'), pg_temp.id('10'), pg_temp.id('c1'), 'risk_rejected', 'no_stated_price', 'no price', 'buy');

-- With no price from the Caller or the broker, a buy waits without a size or a
-- limit. Approving sets both. It is never sent with only one of them.
select pg_temp.add_event('19', 'c1');
select pg_temp.add_buy('d5', '19', 'c1',
  '{"orderType":"limit","limitPrice":null,"quantity":null,"limitFromQuote":true,"budgetUsd":250}', 'pending_approval');
select pg_temp.assert(pg_temp.open_quantity('d5') = 0, 'a buy can wait for a live price');
create function pg_temp.set_order(next_kind text, changes jsonb) returns void
  language sql as $$
  update public.trades set kind = next_kind, order_payload = order_payload || changes where id = pg_temp.id('d5');
$$;
select pg_temp.assert_refused(format('select pg_temp.set_order(%L, %L)', kind, changes), refused_by)
  from unnest(array['sending', 'submitted']) kind,
       (values ('{}', 'trades_copied_buy_has_limit'),
               ('{"quantity":2}', 'trades_copied_buy_has_limit'),
               ('{"limitPrice":0,"quantity":2}', 'trades_copied_buy_has_limit'),
               ('{"limitPrice":1.5}', 'trades_copied_buy_has_size'),
               ('{"limitPrice":1.5,"quantity":0}', 'trades_copied_buy_has_size'),
               ('{"limitPrice":1.5,"quantity":-2}', 'trades_copied_buy_has_size'),
               ('{"limitPrice":1.5,"quantity":"2"}', 'trades_copied_buy_has_size')) orders (changes, refused_by);
select pg_temp.assert_refused(
  format('select pg_temp.set_order(''pending_approval'', %L)', changes), 'trades_copied_buy_has_limit')
  from unnest(array['{"limitFromQuote":false}', '{"orderType":"market"}', '{"limitPrice":0}']) changes;
select pg_temp.set_order('sending', '{"limitPrice":1.5,"quantity":2}');
select pg_temp.assert(
  (select kind = 'sending' and open_quantity is null from public.trades where id = pg_temp.id('d5')),
  'approving a buy at a live price gives it its size and limit');
-- README, "Selling": an answer may not overwrite the size or limit, and a failed buy keeps both.
select pg_temp.assert_refused(
  format('select pg_temp.set_order(''submitted'', %L)', '{"orderId":"o5","status":"filled","filledQuantity":2}'::jsonb || overwritten),
  refused_by)
  from (values ('{"limitPrice":null}'::jsonb, 'trades_copied_buy_has_limit'),
               ('{"quantity":0}', 'trades_copied_buy_has_size')) answers (overwritten, refused_by);
select pg_temp.set_order('execution_failed', '{"status":"rejected"}');
select pg_temp.assert_refused(format($$
  update public.trades set order_payload = order_payload - %L where id = pg_temp.id('d5');
  select pg_temp.set_order('submitted', '{"orderId":"o5","status":"filled","filledQuantity":2}')$$, lost), refused_by)
  from (values ('limitPrice', 'trades_copied_buy_has_limit'), ('quantity', 'trades_copied_buy_has_size')) fields (lost, refused_by);
select pg_temp.set_order('submitted', '{"orderId":"o5","status":"filled","filledQuantity":2}');
select pg_temp.assert(pg_temp.open_quantity('d5') = 2, 'a failed buy that went through after all gets its fill');
delete from public.trades where id = pg_temp.id('d5');

-- Open quantity ---------------------------------------------------------------

select pg_temp.add_event(event, 'c1') from unnest(array['11', '12', '13', '14', '15', '16', '17', '18']) event;
select pg_temp.add_buy('f1', '11', 'c1', '{"quantity":4}', 'sending');
select pg_temp.assert(pg_temp.open_quantity('f1') is null, 'a buy with no answer yet has an unknown open quantity, not zero');
update public.trades set kind = 'submitted', order_payload = order_payload || '{"orderId":"x","status":"queued"}' where id = pg_temp.id('f1');
select pg_temp.assert(pg_temp.open_quantity('f1') is null, 'a working buy with nothing filled is still unknown');
update public.trades set order_payload = order_payload || '{"status":"partially_filled","filledQuantity":1}' where id = pg_temp.id('f1');
select pg_temp.assert(pg_temp.open_quantity('f1') = 1, 'a partial fill is open');
update public.trades set order_payload = order_payload || '{"status":"cancelled"}' where id = pg_temp.id('f1');
select pg_temp.assert(pg_temp.open_quantity('f1') = 1, 'what filled before a cancel is still open');
update public.trades set order_payload = order_payload || '{"filledQuantity":0}', open_quantity = 99 where id = pg_temp.id('f1');
select pg_temp.assert(pg_temp.open_quantity('f1') = 0, 'a buy that ended unfilled holds nothing, whatever is written');
select pg_temp.add_buy('f2', '12', 'c1', '{"quantity":4}', 'pending_approval');
select pg_temp.assert(pg_temp.open_quantity('f2') = 0, 'a buy waiting for approval holds nothing');
select pg_temp.assert(
  not exists (select from public.trades where action is distinct from 'buy' and open_quantity is not null),
  'only buys have an open quantity');

-- Exits -----------------------------------------------------------------------
-- b1 bought 3 from Demon (d1), and now also 5 from Bishop (d3). It follows
-- nobody: followed_caller_ids is still empty.

insert into public.callers (id, name_key, display_name) values (pg_temp.id('c2'), 'bishop', 'Bishop');
insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at) values
  ('signal-c2', 'Bishop', pg_temp.id('c2'), now());
select pg_temp.add_event('e3', 'c2');
select pg_temp.add_event('e4', 'c1');
select pg_temp.add_buy('d3', 'e3', 'c2', '{"quantity":5,"filledQuantity":5,"status":"filled"}');

-- README, "Who trades". b4 only had a buy refused; b5 has one with no answer yet.
-- b6 had 1 of 3 filled and sold it: nothing is open, and 2 may still fill.
insert into public.accounts (id, user_id, adapter, institution, external_account_id, label) values
  (pg_temp.id('b6'), pg_temp.id('a1'), 'alpaca', 'alpaca', 'ext-6', 'Part filled');
select pg_temp.add_buy('f3', '13', 'c1', '{"quantity":1}', 'execution_failed', 'b4');
select pg_temp.add_buy('f4', '13', 'c1', '{"quantity":1}', 'sending', 'b5');
select pg_temp.add_buy('fa', '13', 'c1', '{"quantity":3,"filledQuantity":1,"status":"partially_filled"}', 'submitted', 'b6');
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload) values
  (pg_temp.id('fb'), pg_temp.id('a1'), pg_temp.id('b6'), 'target-25:fa', 'sending', 'sale', 'sell', '{"quantity":1}');
select pg_temp.link('fb', 'fa', 1);
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('fa') = 0, 'what filled of a working buy can be sold');
select pg_temp.assert(
  (select array_agg(id order by id) = array[pg_temp.id('b1'), pg_temp.id('b3'), pg_temp.id('b5'), pg_temp.id('b6')]
     from public.accounts a
    where pg_temp.id('c1') = any (a.followed_caller_ids)
       or exists (select from public.trades t
                   where t.account_id = a.id and t.caller_id = pg_temp.id('c1') and t.open_quantity > 0)
       or exists (select from public.trades t
                   where t.account_id = a.id and t.caller_id = pg_temp.id('c1')
                     and t.action = 'buy' and t.open_quantity is null)
       or exists (select from public.trades t
                   where t.account_id = a.id and t.caller_id = pg_temp.id('c1')
                     and t.action = 'buy' and t.kind in ('sending', 'submitted')
                     and lower(t.order_payload ->> 'status') is distinct from 'filled'
                     and not public.order_is_dead(t))),
  'an exit reaches unfollowed holders and buys that may still fill, not accounts that never bought');

-- The whole position (8) instead of what came from Demon (3), or no link at all.
select pg_temp.assert_refused(
  $$select pg_temp.add_sale('d4', 'e4', 'c1', 'sending', '{"quantity":8}'); select pg_temp.check_now()$$,
  'trades_sale_covered');
select pg_temp.assert_refused(
  $$select pg_temp.add_sale('d4', 'e4', 'c1', 'sending', null); select pg_temp.check_now()$$,
  'trades_sale_covered');
select pg_temp.assert_refused(
  format('select pg_temp.add_sale(''d4'', %L, null, ''sending'', ''{"quantity":3}''); select pg_temp.check_now()', key),
  'trades_sale_covered')
  from unnest(array['ladder:1', 'exit-rest:e4:d1', 'an-exit-added-later:d1:2026-12-29:1', 'a-button-request-id']) key;

select pg_temp.add_sale('d4', 'e4', 'c1', 'pending_approval', null);
select pg_temp.check_now();
update public.trades set order_payload = '{"quantity":3}' where id = pg_temp.id('d4');
select pg_temp.assert_refused($$select pg_temp.link('d4', 'd3', 3)$$, 'exit_lots_same_caller');
select pg_temp.assert_refused($$select pg_temp.link('d4', 'd2', 3)$$, 'exit_lots_same_account');
select pg_temp.assert_refused($$select pg_temp.link('d1', 'd3', 1)$$, 'exit_lots_sell_closes_buy');
select pg_temp.assert_refused($$select pg_temp.link('d4', 'd1', 0)$$, 'exit_lots_quantity_check');
select pg_temp.assert_refused($$select pg_temp.link('d4', 'd1', 'NaN')$$, 'exit_lots_quantity_check');
select pg_temp.assert_refused($$select pg_temp.link('d4', '99', 1)$$, 'exit_lots_entry_trade_id_fkey');
select pg_temp.link('d4', 'd1', 3);
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d1') = 3, 'a sale waiting for approval reserves nothing');

-- An own target sells one meanwhile. The approval must shrink: order and link.
select pg_temp.add_sale('d5', 'ladder:2', null, 'sending', '{"quantity":1}');
select pg_temp.link('d5', 'd1', 1);
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d1') = 2, 'a sale counts before the broker has answered');
update public.exit_lots set gain_pcts = '{25,50}' where exit_trade_id = pg_temp.id('d5');
select pg_temp.assert(
  (select array_agg(target order by target) = array[30, 75]::numeric[]
     from unnest(array[25, 30, 50.0, 75]) target
    where not exists (select from public.exit_lots
                       where entry_trade_id = pg_temp.id('d1') and target = any (gain_pcts))),
  'one sale covers several targets, and one added below them later can still sell');
select pg_temp.assert_refused(
  $$update public.trades set kind = 'sending' where id = pg_temp.id('d4'); select pg_temp.check_now()$$,
  'trades_sale_not_oversold');
select pg_temp.assert_refused(
  $$update public.trades set kind = 'sending', order_payload = '{"quantity":2}' where id = pg_temp.id('d4');
    select pg_temp.check_now()$$,
  'trades_sale_covered');
update public.trades set kind = 'sending', order_payload = '{"quantity":2}' where id = pg_temp.id('d4');
update public.exit_lots set quantity = 2 where exit_trade_id = pg_temp.id('d4');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d1') = 0, 'an account that follows nobody can close what it bought');
select pg_temp.assert_refused(
  $$delete from public.exit_lots where exit_trade_id = pg_temp.id('d4'); select pg_temp.check_now()$$,
  'trades_sale_covered');

-- A sale that dies gives back what it did not sell.
update public.trades set kind = 'submitted', order_payload = '{"quantity":2,"orderId":"s","status":"cancelled","filledQuantity":1}'
 where id = pg_temp.id('d4');
select pg_temp.assert(pg_temp.open_quantity('d1') = 1, 'a cancelled sale counts only what it filled');
update public.exit_lots set quantity = 1 where exit_trade_id = pg_temp.id('d4');
select pg_temp.check_now();
update public.trades set kind = 'execution_failed' where id = pg_temp.id('d5');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d1') = 2, 'a sale the broker refused gives everything back');

-- A dead sale of several purchases: what filled came from the oldest first.
select pg_temp.add_buy('f5', '14', 'c1', '{"quantity":2,"filledQuantity":2,"status":"filled"}');
select pg_temp.add_buy('f6', '15', 'c1', '{"quantity":2,"filledQuantity":2,"status":"filled"}');
update public.trades set "timestamp" = now() - interval '1 hour' where id = pg_temp.id('f6');
select pg_temp.add_sale('f7', '16', 'c1', 'sending', '{"quantity":4}');
select pg_temp.link('f7', 'f5', 2), pg_temp.link('f7', 'f6', 2);
select pg_temp.check_now();
update public.trades set kind = 'submitted', order_payload = '{"quantity":4,"status":"expired","filledQuantity":3}'
 where id = pg_temp.id('f7');
select pg_temp.assert(
  pg_temp.open_quantity('f6') = 0 and pg_temp.open_quantity('f5') = 1, 'a partly filled sale closes the oldest purchase first');

-- An unknown fill counts as nothing filled, not as what was ordered.
select pg_temp.add_buy('f8', '17', 'c1', '{"quantity":4,"status":"unconfirmed"}');
create function pg_temp.sell_f8(contracts integer) returns void
  language sql as $$
  select pg_temp.add_sale('f9', '18', 'c1', 'sending', jsonb_build_object('quantity', contracts));
  select pg_temp.link('f9', 'f8', contracts);
  select pg_temp.check_now();
$$;
select pg_temp.assert_refused('select pg_temp.sell_f8(1)', 'trades_sale_not_oversold');
update public.trades set order_payload = order_payload || '{"filledQuantity":null}' where id = pg_temp.id('f8');
select pg_temp.assert_refused('select pg_temp.sell_f8(1)', 'trades_sale_not_oversold');
update public.trades set order_payload = order_payload || '{"filledQuantity":0}' where id = pg_temp.id('f8');
select pg_temp.assert_refused('select pg_temp.sell_f8(1)', 'trades_sale_not_oversold');
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload) values
  (pg_temp.id('fc'), pg_temp.id('a1'), pg_temp.id('b1'), 'max-loss:f8', 'sending', 'sale', 'sell', '{"quantity":4}');
select pg_temp.link('fc', 'f8', 4);
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('f8') = 0, 'Max Loss sells whatever the record says has filled');
delete from public.trades where id = pg_temp.id('fc');
update public.trades set order_payload = order_payload || '{"filledQuantity":2}' where id = pg_temp.id('f8');
select pg_temp.assert_refused('select pg_temp.sell_f8(3)', 'trades_sale_not_oversold');
select pg_temp.sell_f8(2);
select pg_temp.assert(pg_temp.open_quantity('f8') = 0, 'what filled can be sold while the rest still works');

-- A closing sale blocked by the user's own buy, refused or still working. Each
-- further try is a new row with a numbered key.
select pg_temp.add_buy('f0', '17', 'c1', '{"quantity":4,"filledQuantity":4,"status":"filled"}', account => 'b4');
create function pg_temp.try_to_close(sale text, cause text, sale_kind text, status text) returns void
  language sql as $$
  insert into public.trades (id, user_id, account_id, system_key, kind, code, reason, action, order_payload)
  values (pg_temp.id(sale), pg_temp.id('a1'), pg_temp.id('b4'), cause, sale_kind, 'blocked_by_user_buy', 'sale', 'sell',
          jsonb_build_object('quantity', 4, 'status', status, 'orderId', sale));
  select pg_temp.link(sale, 'f0', 4);
  select pg_temp.check_now();
$$;
create function pg_temp.end_try(sale text) returns void
  language sql as $$
  update public.trades set order_payload = order_payload || '{"status":"cancelled","filledQuantity":0}' where id = pg_temp.id(sale);
  update public.trades set code = 'was_blocked_by_user_buy' where id = pg_temp.id(sale);
  select pg_temp.check_now();
$$;
do $$
declare
  first_key text;
  attempt integer;
  sale text;
begin
  foreach first_key in array array['manual:77', 'exit-rest:' || pg_temp.id('18') || ':' || pg_temp.id('f0'),
                                   'max-loss:' || pg_temp.id('f0') || ':2027-01-05'] loop
    for attempt in 1..3 loop
      sale := right(md5(first_key || attempt), 12);
      -- The first two are refused at once; the last one works beside the buy.
      perform pg_temp.try_to_close(sale,
        first_key || case when attempt > 1 or first_key like 'max-loss%' then ':' || attempt else '' end,
        case when attempt < 3 then 'execution_failed' else 'submitted' end,
        case when attempt < 3 then 'rejected' else 'working' end);
      perform pg_temp.assert(
        pg_temp.open_quantity('f0') = case when attempt < 3 then 4 else 0 end,
        'a blocked sale counts by its order, not by its code');
      perform pg_temp.assert(
        (select count(*) = 1 from public.trades where account_id = pg_temp.id('b4') and code = 'blocked_by_user_buy'),
        'only the latest try is blocked');
      perform pg_temp.end_try(sale);
      perform pg_temp.assert(pg_temp.open_quantity('f0') = 4, 'a try that ended gives its contracts back');
    end loop;
  end loop;
end $$;
select pg_temp.assert(
  (select count(*) = 9 from public.trades where code = 'was_blocked_by_user_buy'), 'every try keeps its row');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, system_key, kind, reason) values
    (pg_temp.id('a1'), pg_temp.id('b4'), 'manual:77:2', 'sending', 'again')$$, 'trades_account_system_key');

-- JavaScript's 0.1 + 0.2.
select pg_temp.add_event(event, 'c1') from unnest(array['21', '22', '23']) event;
select pg_temp.add_buy('81', '21', 'c1', '{"quantity":0.1,"filledQuantity":0.1,"status":"filled"}');
select pg_temp.add_buy('82', '22', 'c1', '{"quantity":0.2,"filledQuantity":0.2,"status":"filled"}');
select pg_temp.add_sale('83', '23', 'c1', 'sending', '{"quantity":0.30000000000000004}');
select pg_temp.link('83', '81', 0.1), pg_temp.link('83', '82', 0.2);
select pg_temp.check_now();

-- Exit rules a purchase keeps ---------------------------------------------------

select pg_temp.assert(
  not exists (select from public.trades where exit_rules is not null), 'a purchase follows the current settings by default');
select pg_temp.assert_refused(
  $$update public.trades set exit_rules = '{"exitMode":"caller","trimLevels":[],"maxLossPct":null,"maxLossUsd":null}'
     where id = pg_temp.id('d1')$$,
  'trades_exit_rules_on_buys_complete');
create function pg_temp.exit_rules(changes jsonb default '{}') returns jsonb
  language sql as $$
  select '{"exitMode":"caller","closeOrTrimPct":25,"trimLevels":[],"maxLossPct":0,"maxLossUsd":0,"breakevenAfterTarget":0,
           "progressiveStop":false,"trailingStopPct":0,"trailingStart":"entry","timeStopMinutes":0,
           "timeStopAtMinute":0,"endOfDayCloseMinutes":0}'::jsonb || changes $$;
select pg_temp.assert_refused(
  format('update public.trades set exit_rules = pg_temp.exit_rules() - %L where id = pg_temp.id(''d1'')', key),
  'trades_exit_rules_on_buys_complete')
  from jsonb_object_keys(pg_temp.exit_rules()) key;
select pg_temp.assert_refused(
  $$update public.trades set exit_rules = pg_temp.exit_rules() where id = pg_temp.id('d4')$$,
  'trades_exit_rules_on_buys_complete');

-- The highest price of a purchase, and why a sale was made.
update public.trades set peak_price = 0 where id = pg_temp.id('d1');
select pg_temp.assert_refused(
  $$update public.trades set peak_price = 'NaN' where id = pg_temp.id('d1')$$, 'trades_peak_price_on_buys');
select pg_temp.assert_refused(
  $$update public.trades set peak_price = 1 where id = pg_temp.id('d4')$$, 'trades_peak_price_on_buys');
update public.trades set exit_reason = 'expired' where id = pg_temp.id('d4');
update public.trades set exit_reason = 'exercised' where id = pg_temp.id('d4');
select pg_temp.assert_refused(
  $$update public.trades set exit_reason = 'expired' where id = pg_temp.id('d1')$$, 'trades_exit_reason_on_sells');
update public.trades set exit_reason = 'caller' where id = pg_temp.id('d4');
select pg_temp.assert_refused(
  $$update public.trades set exit_reason = 'stop' where id = pg_temp.id('d4')$$, 'trades_exit_reason_on_sells');
select pg_temp.assert_refused(
  $$update public.trades set exit_reason = 'target' where id = pg_temp.id('d1')$$, 'trades_exit_reason_on_sells');

-- README, "Max Loss in dollars": one contract, one Caller, one set of rules.
select pg_temp.add_event(event, 'c1') from unnest(array['51', '52', '53']) event;
select pg_temp.add_event('54', 'c2');
select pg_temp.add_buy(trade, event, caller, jsonb_build_object(
         'quantity', 1, 'filledQuantity', 1, 'status', 'filled', 'averageFillPrice', 2, 'symbol', 'NVDA',
         'option', '{"optionType":"call","strike":150,"expiration":"2099-01-15"}'::jsonb))
  from (values ('41', '51', 'c1'), ('42', '52', 'c1'), ('43', '53', 'c1'), ('44', '54', 'c2')) buys (trade, event, caller);
update public.trades set exit_rules = pg_temp.exit_rules('{"maxLossPct":20}') where id = pg_temp.id('43');
select pg_temp.assert(
  (select array_agg(purchases order by purchases) = array[1, 1, 2]
     from (select count(*)::int as purchases from public.trades
            where account_id = pg_temp.id('b1') and open_quantity > 0 and order_payload ->> 'symbol' = 'NVDA'
            group by caller_id, order_payload ->> 'symbol', order_payload -> 'option', exit_rules) grouped),
  'dollar Max Loss can add up one Caller''s purchases of a contract under the same rules');

-- Max Loss --------------------------------------------------------------------
-- d1 has 2 of 3 left. Nothing refuses the sale's record; it is counted after.

select pg_temp.add_sale('71', 'max-loss:1', null, 'sending', '{"quantity":9}');
select pg_temp.link('71', 'd1', 6), pg_temp.link('71', 'd3', 5);
select pg_temp.link('71', 'd2', 1), pg_temp.link('71', '99', 1), pg_temp.link('71', 'd4', 1), pg_temp.link('71', 'f5', 'NaN');
select pg_temp.check_now();
select pg_temp.assert(
  (select count(*) = 2 from public.exit_lots where exit_trade_id = pg_temp.id('71')),
  'Max Loss keeps its good links and drops the bad ones instead of failing');
select pg_temp.assert(
  pg_temp.open_quantity('d1') = 0 and pg_temp.open_quantity('d3') = 0, 'a Max Loss sale is counted');
-- Max Loss takes over a sale nobody got an answer for: same row, same id.
update public.trades set order_payload = order_payload || '{"orderType":"market"}', sent_at = now()
 where id = pg_temp.id('f9');
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, system_key, kind, reason, client_order_id)
    select user_id, account_id, 'max-loss:0', 'sending', 'a second row for one order', client_order_id
      from public.trades where id = pg_temp.id('f9')$$,
  'trades_account_client_order_key');
select pg_temp.add_sale('72', 'max-loss:2', null, 'max_loss_exit', '{"quantity":1}');
update public.trades set exit_reason = 'a label nobody listed' where id in (pg_temp.id('71'), pg_temp.id('72'));
select pg_temp.add_sale('73', 'max-loss:3', null, 'max_loss_exit', null);
select pg_temp.add_sale('74', 'stop:9', null, 'max_loss_exit', '{"quantity":"damaged"}');
select pg_temp.link('74', 'd1', 1);
select pg_temp.check_now();

-- With more sold than bought, a new copied sale is refused, and what the broker
-- did about an earlier one can still be saved.
select pg_temp.add_event('24', 'c1');
select pg_temp.assert_refused(
  $$select pg_temp.add_sale('84', '24', 'c1', 'sending', '{"quantity":1}'); select pg_temp.link('84', 'd1', 1);
    select pg_temp.check_now()$$,
  'trades_sale_not_oversold');
update public.trades set order_payload = '{"quantity":1,"orderId":"s","status":"filled","filledQuantity":1}'
 where id = pg_temp.id('d4');
-- Reported as refused, then found at the broker after all.
update public.trades set kind = 'submitted', needs_review_at = now() where id = pg_temp.id('d5');
select pg_temp.check_now();

-- A sale the broker has no trace of ---------------------------------------------
-- d6 has 5 open. Its sale of 4 was sent, and lookups found nothing.

select pg_temp.add_event(event, 'c2') from unnest(array['61', '62', '63', '64']) event;
select pg_temp.add_buy('d6', '61', 'c2', '{"quantity":5,"filledQuantity":5,"status":"filled"}');
select pg_temp.add_sale('d7', '62', 'c2', 'sending', '{"quantity":4,"limitPrice":2}');
select pg_temp.link('d7', 'd6', 4);
select pg_temp.check_now();
update public.trades set sent_at = now(), not_found_at = now() where id = pg_temp.id('d7');
select pg_temp.assert(
  (select kind = 'sending' from public.trades where id = pg_temp.id('d7')) and pg_temp.open_quantity('d6') = 1,
  'a sale the broker does not know keeps its contracts while it waits for the user');

-- README, "A sale that seems never to have arrived".
create function pg_temp.send_again(sale text, asked numeric) returns bigint
  language sql as $$
  with claimed as (
    update public.trades
       set not_found_at = null, needs_review_at = null, approved_at = now(), resent_at = now(),
           order_payload = order_payload || jsonb_build_object('quantity', asked, 'limitPrice', 1.8)
     where id = pg_temp.id(sale) and action = 'sell' and kind = 'sending'
       and not_found_at is not null and resend_declined_at is null
       and asked <= greatest((order_payload ->> 'quantity')::numeric,
                             (select sum(quantity) from public.exit_lots where exit_trade_id = pg_temp.id(sale)))
    returning 1
  ) select count(*) from claimed $$;
create function pg_temp.order_id(trade text) returns text
  language sql as $$ select client_order_id from public.trades where id = pg_temp.id(trade) $$;
create temporary table first_order_id as select pg_temp.order_id('d7') as id;
select pg_temp.assert(pg_temp.send_again('d7', 5) = 0, 'a sale is never sent again for more than the first time');
select pg_temp.assert(pg_temp.send_again('d7', 3) = 1, 'the user can send it again for less');
select pg_temp.assert(pg_temp.send_again('d7', 3) = 0, 'a second click sends nothing');
select pg_temp.check_now();
select pg_temp.assert(
  pg_temp.order_id('d7') = (select id from first_order_id) and pg_temp.open_quantity('d6') = 1,
  'it keeps its order id, and all contracts of the first attempt');
select pg_temp.assert_refused(
  $$select pg_temp.add_sale('d8', '63', 'c2', 'sending', '{"quantity":2}'); select pg_temp.link('d8', 'd6', 2);
    select pg_temp.check_now()$$,
  'trades_sale_not_oversold');
update public.trades set not_found_at = now(), resend_declined_at = now() where id = pg_temp.id('d7');
select pg_temp.assert(
  pg_temp.send_again('d7', 3) = 0 and pg_temp.open_quantity('d6') = 1, 'declining sends nothing and frees nothing');
-- Max Loss takes it over all the same. Then the order for 3 turns out to have filled.
update public.trades
   set not_found_at = null, resent_at = now(), order_payload = order_payload || '{"orderType":"market"}'
 where id = pg_temp.id('d7');
update public.trades
   set kind = 'submitted', order_payload = order_payload || '{"orderId":"r","status":"filled","filledQuantity":3}'
 where id = pg_temp.id('d7');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d6') = 2, 'once it is known what filled, the rest is open again');
-- A buy that is not found stays as it is, and its order may turn up any day.
select pg_temp.add_buy('d9', '64', 'c2', '{"quantity":1}', 'sending');
update public.trades set not_found_at = now() where id = pg_temp.id('d9');
select pg_temp.assert(
  pg_temp.open_quantity('d9') is null, 'a buy that is not found may still fill');
update public.trades set orders_not_ours = '{someone-elses}' where id = pg_temp.id('d9');
select pg_temp.assert_refused(
  $$update public.trades set orders_not_ours = '{x}' where id = pg_temp.id('d7')$$, 'trades_orders_not_ours_on_buys');
select pg_temp.assert_refused(
  $$update public.trades set orders_not_ours = '{null}' where id = pg_temp.id('d9')$$, 'trades_orders_not_ours_on_buys');
-- Meanwhile Max Loss and a Close button each sell one of its contracts.
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload)
select pg_temp.id(sale), pg_temp.id('a1'), pg_temp.id('b1'), cause, 'submitted', 'sale', 'sell',
       jsonb_build_object('quantity', 1, 'orderId', sale, 'status', 'filled', 'filledQuantity', 1)
  from (values ('da', 'max-loss:unknown'), ('db', 'manual:1')) sales (sale, cause);
select pg_temp.check_now();
select pg_temp.assert_refused(
  $$insert into public.trades (user_id, account_id, system_key, kind, reason, action, order_payload)
    values (pg_temp.id('a1'), pg_temp.id('b1'), 'stop:d9', 'sending', 'stop', 'sell', '{"quantity":1}');
    select pg_temp.check_now()$$, 'trades_sale_covered');
update public.trades
   set kind = 'submitted', not_found_at = null,
       order_payload = order_payload || '{"quantity":3,"orderId":"late","status":"filled","filledQuantity":3}',
       missed_sell_event_id = pg_temp.id('24')
 where id = pg_temp.id('d9');
select pg_temp.assert_refused(
  $$update public.trades set missed_sell_event_id = pg_temp.id('24') where id = pg_temp.id('db')$$,
  'trades_missed_sell_on_buys');
select pg_temp.assert_refused(
  $$delete from public.ingest_events where id = pg_temp.id('24')$$, 'trades_missed_sell_event_id_fkey');
select pg_temp.link('da', 'd9', 1);
select pg_temp.link('db', 'd9', 1);
select pg_temp.check_now();
select pg_temp.assert(
  pg_temp.open_quantity('d9') = 1, 'a buy found late can still be linked to the sales that took its contracts');
select pg_temp.assert_refused(
  $$update public.exit_lots set quantity = 2 where exit_trade_id = pg_temp.id('db'); select pg_temp.check_now()$$,
  'trades_sale_covered');
-- The broker shows that the Max Loss sale's order is older than this buy's fill. Its link
-- goes and another sale is linked instead, in one step.
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload)
values (pg_temp.id('dc'), pg_temp.id('a1'), pg_temp.id('b1'), 'manual:2', 'sending', 'sale', 'sell', '{"quantity":2}');
select pg_temp.check_now();
delete from public.exit_lots where entry_trade_id = pg_temp.id('d9');
select pg_temp.link('db', 'd9', 1), pg_temp.link('dc', 'd9', 2);
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d9') = 0, 'sales can be unlinked and linked again in one transaction');
delete from public.exit_lots where exit_trade_id = pg_temp.id('db');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d9') = 1, 'a sale that is no longer linked frees its contracts');
-- README, "Linking sales to a buy": a sale that subtracted this buy when it was sized is
-- left out, also once the broker's answer is saved.
create function pg_temp.may_be_linked(counted jsonb) returns boolean language sql as $$
  select not coalesce(order_payload -> 'countedPurchaseIds' ? pg_temp.id('d9')::text, false)
    from (select '{"quantity":2}'::jsonb || counted || '{"status":"filled","filledQuantity":2}') sale (order_payload);
$$;
select pg_temp.assert(pg_temp.may_be_linked(counted) = expected, 'a sale is left out only if it lists the buy: ' || counted::text)
  from (values (jsonb_build_object('countedPurchaseIds', jsonb_build_array(pg_temp.id('d1'), pg_temp.id('d9'))), false),
               (jsonb_build_object('countedPurchaseIds', jsonb_build_array(pg_temp.id('d1'))), true),
               ('{"countedPurchaseIds":[]}'::jsonb, true), ('{}'::jsonb, true)) sales (counted, expected);
-- What is left for a Sell in between waits for approval, once.
insert into public.trades (user_id, account_id, system_key, kind, reason, action, order_payload, id)
values (pg_temp.id('a1'), pg_temp.id('b1'), 'exit-rest:e:d9', 'pending_approval', 'late buy', 'sell', '{"quantity":1}', pg_temp.id('dd'));
select pg_temp.link('dd', 'd9', 1);
update public.trades set missed_sell_event_id = null where id = pg_temp.id('d9');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('d9') = 1, 'the sale for a late buy reserves nothing while it waits');

-- A Max Loss sale without links -------------------------------------------------
-- Saved that way when its purchase was locked. It counts by its key until linked.

select pg_temp.add_event(event, 'c2') from unnest(array['65', '66']) event;
select pg_temp.add_buy(buy, event, 'c2', '{"quantity":3,"status":"filled","filledQuantity":3}')
  from (values ('e1', '65'), ('e2', '66')) buys (buy, event);
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload)
values (pg_temp.id('e3'), pg_temp.id('a1'), pg_temp.id('b1'), 'max-loss:' || pg_temp.id('e1') || ':2026-12-29:1',
        'sending', 'stop', 'sell', '{"quantity":2}');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('e1') = 1, 'an unlinked Max Loss sale counts against the purchase in its key');
select pg_temp.assert_refused(
  $$insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload)
    values (pg_temp.id('e4'), pg_temp.id('a1'), pg_temp.id('b1'), 'stop:e1', 'sending', 'stop', 'sell', '{"quantity":3}');
    select pg_temp.link('e4', 'e1', 3); select pg_temp.check_now()$$, 'trades_sale_not_oversold');
-- Another account's sale that names this purchase takes nothing from it.
insert into public.trades (user_id, account_id, system_key, kind, reason, action, order_payload)
select user_id, id, 'max-loss:' || pg_temp.id('e1') || ':2026-12-29:1', 'sending', 'stop', 'sell', '{"quantity":1}'
  from public.accounts where id = pg_temp.id('b3');
update public.trades set open_quantity = open_quantity where id = pg_temp.id('e1');
select pg_temp.assert(pg_temp.open_quantity('e1') = 1, 'a Max Loss sale counts only in its own account');
delete from public.trades where account_id = pg_temp.id('b3') and system_key like 'max-loss:%';
select pg_temp.link('e3', 'e1', 2);
select pg_temp.assert(pg_temp.open_quantity('e1') = 1, 'once linked it is not counted twice');
update public.exit_lots set entry_trade_id = pg_temp.id('e2') where exit_trade_id = pg_temp.id('e3');
select pg_temp.assert(
  pg_temp.open_quantity('e1') = 3 and pg_temp.open_quantity('e2') = 1, 'its links count, not its key');
delete from public.exit_lots where exit_trade_id = pg_temp.id('e3');
select pg_temp.assert(
  pg_temp.open_quantity('e1') = 1 and pg_temp.open_quantity('e2') = 3, 'without links its key counts again');
update public.trades
   set kind = 'submitted', order_payload = order_payload || '{"orderId":"ml","status":"cancelled","filledQuantity":1}'
 where id = pg_temp.id('e3');
select pg_temp.assert(pg_temp.open_quantity('e1') = 2, 'one that ended counts what it filled');
select pg_temp.assert(
  public.max_loss_purchase(key) is null, 'a key without a purchase id names none and raises nothing: ' || key)
  from unnest(array['max-loss:SPY 500C:2026-12-29:1', 'max-loss:', 'max-loss', 'stop:' || pg_temp.id('e1') || ':1']) key;

-- A Close button sold 3 of one purchase and 2 of nobody's. Max Loss then sold the
-- same 3, so that purchase is oversold. The fill of a later buy is saved anyway.
select pg_temp.add_event(event, 'c2') from unnest(array['67', '68']) event;
select pg_temp.add_buy('e5', '67', 'c2', '{"quantity":3,"status":"filled","filledQuantity":3}');
select pg_temp.add_buy('e6', '68', 'c2', '{"quantity":2}', 'sending');
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload) values
  (pg_temp.id('e7'), pg_temp.id('a1'), pg_temp.id('b1'), 'manual:3', 'sending', 'sale', 'sell', '{"quantity":5}');
select pg_temp.link('e7', 'e5', 3);
select pg_temp.check_now();
insert into public.trades (user_id, account_id, system_key, kind, reason, action, order_payload) values
  (pg_temp.id('a1'), pg_temp.id('b1'), 'max-loss:' || pg_temp.id('e5') || ':2026-12-29:1', 'sending', 'stop', 'sell', '{"quantity":3}');
update public.trades
   set kind = 'submitted', order_payload = order_payload || '{"orderId":"e6","status":"partially_filled","filledQuantity":1}'
 where id = pg_temp.id('e6');
select pg_temp.assert_refused(
  $$select pg_temp.link('e7', 'e6', 2); select pg_temp.check_now()$$, 'trades_sale_not_oversold');
select pg_temp.link('e7', 'e6', 1);
select pg_temp.check_now();
select pg_temp.assert(
  pg_temp.open_quantity('e6') = 0, 'a link is judged for its own purchase, not for the others of its sale');

-- One broker order is one row in an account -------------------------------------

select pg_temp.add_event(event, 'c2') from unnest(array['71', '72', '73']) event;
select pg_temp.add_buy('91', '71', 'c2', '{"quantity":1,"orderId":"same","status":"filled","filledQuantity":1}');
select pg_temp.add_buy('92', '72', 'c2', '{"quantity":1}', 'sending');
select pg_temp.assert_refused(
  $$update public.trades set kind = 'submitted', order_payload = order_payload || '{"orderId":"same"}'
     where id = pg_temp.id('92')$$, 'trades_account_broker_order_uidx');
select pg_temp.assert_refused(
  $$select pg_temp.add_sale('93', '73', 'c2', 'submitted', '{"quantity":1,"orderId":"same"}')$$,
  'trades_account_broker_order_uidx');
select pg_temp.assert(pg_temp.open_quantity('92') is null, 'a purchase that claimed a taken order stays unknown');
select pg_temp.add_buy('94', '71', 'c2', '{"quantity":1,"orderId":"same"}', 'submitted', 'b5');
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload)
select pg_temp.id(sale), user_id, account_id, 'max-loss:' || sale, sale_kind, 'stop', 'sell', '{"quantity":1,"orderId":"same"}'
  from public.trades, (values ('95', 'submitted'), ('96', 'max_loss_exit')) sales (sale, sale_kind)
 where id = pg_temp.id('91');
select pg_temp.assert(
  (select count(*) = 2 from public.trades where id in (pg_temp.id('95'), pg_temp.id('96'))),
  'an order id already taken never costs a Max Loss its record');
update public.trades set kind = 'execution_failed' where id in (pg_temp.id('92'), pg_temp.id('94'));

-- Trims -------------------------------------------------------------------------
-- README, "Trims". Works out one trim of a position the way the trader has to.

create function pg_temp.position_id(ticker text) returns uuid
  language sql as $$
  select id from public.caller_positions where symbol = ticker and caller_id = pg_temp.id('c2') $$;
create function pg_temp.carried(ticker text) returns numeric
  language sql as $$ select trim_fraction from public.caller_positions where id = pg_temp.position_id(ticker) $$;
create function pg_temp.buy_call(trade text, event text, contracts integer, ticker text default 'SPY') returns void
  language sql as $$
  select pg_temp.add_event(event, 'c2');
  select pg_temp.add_buy(trade, event, 'c2', jsonb_build_object('symbol', ticker, 'quantity', contracts,
    'filledQuantity', contracts, 'status', 'filled',
    'option', '{"optionType":"call","strike":500,"expiration":"2027-01-15"}'::jsonb));
$$;
create function pg_temp.trim(event text, traded text, pct numeric) returns numeric
  language plpgsql as $$
declare
  held public.caller_positions;
  bought public.trades;
  share numeric;
  sold numeric;
  still_open numeric;
  to_link numeric;
  sale uuid;
  kept numeric;
begin
  perform pg_temp.add_event(event, 'c2');
  perform 1 from public.trades where order_payload ->> 'symbol' = traded and open_quantity > 0 order by id for no key update;
  insert into public.caller_positions (account_id, caller_id, symbol, option)
  select distinct account_id, caller_id, traded, order_payload -> 'option'
    from public.trades where order_payload ->> 'symbol' = traded and action = 'buy'
  on conflict (account_id, caller_id, symbol, option) do update set trim_fraction = caller_positions.trim_fraction
  returning * into held;
  select coalesce(sum(open_quantity), 0) into still_open from public.trades where order_payload ->> 'symbol' = traded;
  share := still_open * pct / 100 + held.trim_fraction;
  sold := greatest(least(floor(share), still_open - 1), 0);
  kept := case when still_open = 0 then held.trim_fraction when still_open - sold <= 1 then 0 else share - sold end;
  if sold > 0 then
    sale := gen_random_uuid();
    insert into public.trades (id, user_id, account_id, ingest_event_id, caller_id, kind, reason, action, order_payload)
    values (sale, pg_temp.id('a1'), held.account_id, pg_temp.id(event), held.caller_id, 'sending', 'trim', 'sell',
            jsonb_build_object('quantity', sold));
    to_link := sold;
    for bought in
      select * from public.trades where order_payload ->> 'symbol' = traded and open_quantity > 0 order by "timestamp", id
    loop
      exit when to_link = 0;
      insert into public.exit_lots (exit_trade_id, entry_trade_id, quantity)
      values (sale, bought.id, least(to_link, bought.open_quantity));
      to_link := to_link - least(to_link, bought.open_quantity);
    end loop;
  end if;
  insert into public.caller_trims (ingest_event_id, account_id, position_id, share_pct, held_before, quantity, fraction_kept, sale_id)
  values (pg_temp.id(event), held.account_id, held.id, pct, still_open, sold, kept, sale);
  update public.caller_positions set trim_fraction = kept where id = held.id;
  return sold;
end $$;

select pg_temp.buy_call('ba', 'a0', 10);
select pg_temp.assert(
  (select array_agg(pg_temp.trim(event, 'SPY', 25) order by event) = array[2, 2, 2, 1, 0, 1, 1, 0]::numeric[]
     from (select unnest(array['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']) as event order by 1) events),
  'trims take their share of what is left, carry the fraction and leave one contract');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('ba') = 1, 'the last contract stays');
select pg_temp.assert(
  (select count(*) = 1 from public.caller_trims where quantity = 0 and sale_id is null and ingest_event_id = pg_temp.id('a5')),
  'a trim that sold nothing is recorded too');
select pg_temp.assert(
  (select array_agg(held_before order by ingest_event_id) = array[10, 8, 6, 4, 3, 3, 2, 1]::numeric[] from public.caller_trims),
  'each trim keeps what was held before it');

-- Two buys of 1 are one position of 2: 25% of it is half a contract each time.
select pg_temp.buy_call('a9', 'a9', 1, 'QQQ');
select pg_temp.buy_call('aa', 'aa', 1, 'QQQ');
select pg_temp.assert(pg_temp.trim('ab', 'QQQ', 25) = 0 and pg_temp.carried('QQQ') = 0.5, 'two buys share one fraction');
-- A message sold nothing the first time, so no sale stops it: only its record does.
select pg_temp.assert_refused(
  $$insert into public.caller_trims (ingest_event_id, account_id, position_id, share_pct, held_before, quantity, fraction_kept)
    values (pg_temp.id('ab'), pg_temp.id('b1'), pg_temp.position_id('QQQ'), 25, 2, 0, 0)$$, 'caller_trims_pkey');
select pg_temp.buy_call('ac', 'ac', 1, 'QQQ');
select pg_temp.assert(pg_temp.carried('QQQ') = 0.5, 'adding to a position keeps what it carries');
select pg_temp.assert(pg_temp.trim('ad', 'QQQ', 25) = 1 and pg_temp.carried('QQQ') = 0.25, 'the fraction counts for all buys');
select pg_temp.check_now();
select pg_temp.assert(
  (select count(*) = 1 and sum(quantity) = 1 from public.exit_lots
    where exit_trade_id = (select sale_id from public.caller_trims where ingest_event_id = pg_temp.id('ad'))),
  'the sale links the purchase it sells from');
select pg_temp.assert(
  (select count(*) = 2 from public.caller_positions), 'each contract is a position of its own');

-- The position closes, and nothing touches its row. The next buy starts over.
insert into public.trades (id, user_id, account_id, system_key, kind, reason, action, order_payload) values
  (pg_temp.id('ae'), pg_temp.id('a1'), pg_temp.id('b1'), 'max-loss:QQQ', 'sending', 'stop', 'sell', '{"quantity":2}');
insert into public.exit_lots (exit_trade_id, entry_trade_id, quantity)
select pg_temp.id('ae'), id, open_quantity from public.trades where order_payload ->> 'symbol' = 'QQQ' and open_quantity > 0;
select pg_temp.assert(pg_temp.carried('QQQ') = 0.25, 'a Max Loss sale leaves the position''s row alone');
select pg_temp.add_event('af', 'c2');
select pg_temp.add_buy('af', 'af', 'c2',
  '{"symbol":"QQQ","quantity":4,"option":{"strike":500.0,"expiration":"2027-01-15","optionType":"call"}}', 'pending_approval');
select pg_temp.assert(pg_temp.carried('QQQ') = 0.25, 'a buy nobody approved starts nothing');
update public.trades set kind = 'sending' where id = pg_temp.id('af');
select pg_temp.assert(pg_temp.carried('QQQ') = 0, 'a new position in the same contract carries nothing over');
-- While that buy may fill, a second one adds to its position.
update public.caller_positions set trim_fraction = 0.75 where id = pg_temp.position_id('QQQ');
select pg_temp.buy_call('b4', 'b4', 1, 'QQQ');
select pg_temp.assert(pg_temp.carried('QQQ') = 0.75, 'a buy still on its way counts as held');
-- A purchase on own exits, or one the broker has no trace of, is no part of it.
update public.trades set not_found_at = now() where id = pg_temp.id('af');
update public.trades set exit_rules = pg_temp.exit_rules('{"exitMode":"ladder"}') where id = pg_temp.id('b4');
select pg_temp.buy_call('b5', 'b5', 1, 'QQQ');
select pg_temp.assert(pg_temp.carried('QQQ') = 0, 'only purchases that copy the Caller''s exits keep a position open');
update public.trades set kind = 'execution_failed' where id = pg_temp.id('af');

select pg_temp.assert_refused(
  format($$insert into public.caller_trims (ingest_event_id, account_id, position_id, share_pct, held_before, quantity, fraction_kept)
    values (pg_temp.id('a0'), pg_temp.id(%L), pg_temp.position_id('SPY'), 25, %s, %s, %s)$$, account, held, sold, kept), refused_by)
  from (values ('b1', '4', '1', '0', 'caller_trims_quantity_needs_sale'),
               ('b1', '4', 'null', 'null', 'caller_trims_quantity_needs_sale'),
               ('b1', '4', '0', 'null', 'caller_trims_worked_out_together'),
               ('b5', '4', '0', '0', 'caller_trims_position_account_fkey')) trims (account, held, sold, kept, refused_by);
select pg_temp.assert_refused(
  'update public.caller_trims set held_before = quantity - 1 where quantity > 0', 'caller_trims_within_held');
select pg_temp.assert_refused(
  format('update public.caller_trims set %I = %s where quantity > 0', col, bad), 'caller_trims_' || col || '_check')
  from (values ('share_pct', '0'), ('share_pct', '101'), ('quantity', '-1'), ('held_before', '''Infinity'''),
               ('fraction_kept', '1'), ('fraction_kept', '-0.1')) bounds (col, bad);
select pg_temp.assert_refused(
  format('update public.caller_positions set trim_fraction = %L', fraction), 'caller_positions_trim_fraction_check')
  from unnest(array['1', '-0.1', 'NaN']) fraction;
insert into public.caller_positions (account_id, caller_id, symbol) values (pg_temp.id('b1'), pg_temp.id('c2'), 'AMD');

select pg_temp.assert_refused(
  $$insert into public.caller_positions (account_id, caller_id, symbol) values (pg_temp.id('b1'), pg_temp.id('c2'), 'AMD')$$,
  'caller_positions_contract_key');

-- A "Close or trim" update sells from what has filled of a buy that keeps working.
select pg_temp.buy_call('b41', 'b41', 8, 'DIA');
update public.trades set order_payload = order_payload || '{"filledQuantity":0,"status":"confirmed"}' where id = pg_temp.id('b41');
select pg_temp.assert(pg_temp.trim('b42', 'DIA', 25) = 0, 'with nothing filled, nothing is trimmed');
update public.trades set order_payload = order_payload || '{"filledQuantity":4}' where id = pg_temp.id('b41');
select pg_temp.assert(pg_temp.trim('b43', 'DIA', 25) = 1, '25% of the 4 filled so far');
update public.trades set order_payload = order_payload || '{"filledQuantity":8,"status":"filled"}' where id = pg_temp.id('b41');
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('b41') = 7, 'the rest of the buy can still fill after the trim');
select pg_temp.assert(
  (select array_agg(held_before order by ingest_event_id) = array[0, 4]::numeric[]
     from public.caller_trims where position_id = pg_temp.position_id('DIA')),
  'a trim keeps what had filled by then');
select pg_temp.assert_refused(
  'update public.caller_trims set held_before = null', ''); -- not null has no constraint name

-- One waiting sale from copied trims per position; a newer trim replaces it.
select pg_temp.buy_call('bb', 'b0', 10, 'IWM');
insert into public.caller_positions (account_id, caller_id, symbol, option)
select account_id, caller_id, 'IWM', order_payload -> 'option' from public.trades where id = pg_temp.id('bb');
create function pg_temp.wait(sale text, asked numeric, held numeric) returns void
  language sql as $$
  select pg_temp.add_event(sale, 'c2');
  select pg_temp.add_sale(sale, sale, 'c2', 'pending_approval', jsonb_build_object('quantity', asked));
  select pg_temp.link(sale, 'bb', asked);
  insert into public.caller_trims (ingest_event_id, account_id, position_id, share_pct, held_before, sale_id)
  values (pg_temp.id(sale), pg_temp.id('b1'), pg_temp.position_id('IWM'), 25, held, pg_temp.id(sale));
$$;
select pg_temp.wait('b1', 2, 10);
select pg_temp.assert_refused(
  $$select pg_temp.wait('b2', 4, 8); select pg_temp.check_now()$$, 'caller_trims_one_waiting_sale');
select pg_temp.wait('b2', 4, 8);
update public.caller_trims set sale_id = pg_temp.id('b2') where sale_id = pg_temp.id('b1');
update public.trades set kind = 'rejected', code = 'replaced' where id = pg_temp.id('b1');
select pg_temp.check_now();
select pg_temp.assert(
  (select count(*) = 2 and count(quantity) = 0 from public.caller_trims where sale_id = pg_temp.id('b2')) and pg_temp.open_quantity('bb') = 10,
  'a waiting sale takes over the trims of the one it replaces, and holds nothing');
update public.trades set kind = 'rejected' where id = pg_temp.id('b2');

-- Account work and notices ----------------------------------------------------

insert into public.account_work (ingest_event_id, account_id) values
  (pg_temp.id('e3'), pg_temp.id('b1')), (pg_temp.id('e4'), pg_temp.id('b1')), (pg_temp.id('e4'), pg_temp.id('b4'));
select pg_temp.assert_refused(
  $$insert into public.account_work (ingest_event_id, account_id) values (pg_temp.id('e4'), pg_temp.id('b4'))$$,
  'account_work_pkey');
update public.account_work set claimed_by = 'one', claim_expires_at = now() + interval '1 minute'
 where account_id in (pg_temp.id('b1'), pg_temp.id('b4')) and ingest_event_id = pg_temp.id('e4');
select pg_temp.assert_refused(
  $$update public.account_work set claimed_by = 'two', claim_expires_at = now() + interval '1 minute'
     where account_id = pg_temp.id('b1') and ingest_event_id = pg_temp.id('e3')$$,
  'account_work_one_claim_uidx');
update public.account_work set state = 'done' where account_id = pg_temp.id('b1') and ingest_event_id = pg_temp.id('e4');
update public.account_work set claimed_by = 'two', claim_expires_at = now() + interval '1 minute'
 where account_id = pg_temp.id('b1') and ingest_event_id = pg_temp.id('e3');
select pg_temp.assert_refused(
  $$update public.account_work set claim_expires_at = null$$, 'account_work_claim_expires');
select pg_temp.assert_refused(
  $$update public.account_work set state = 'lost'$$, 'account_work_state_check');

select pg_temp.add_event('31', 'c1');
insert into public.missed_exit_notices (account_id, caller_id, latest_event_id, message_count) values
  (pg_temp.id('b1'), pg_temp.id('c1'), pg_temp.id('31'), 1), (pg_temp.id('b4'), pg_temp.id('c1'), pg_temp.id('31'), 1);
insert into public.missed_exit_notices (account_id, caller_id, ingest_gap_id) values
  (pg_temp.id('b1'), pg_temp.id('c2'), pg_temp.id('91'));
select pg_temp.assert_refused(
  $$insert into public.missed_exit_notices (account_id, caller_id, ingest_gap_id) values
    (pg_temp.id('b1'), pg_temp.id('c1'), pg_temp.id('91'))$$,
  'missed_exit_notices_one_open_uidx');
select pg_temp.assert_refused(
  $$insert into public.missed_exit_notices (account_id, caller_id) values (pg_temp.id('b5'), pg_temp.id('c1'))$$,
  'missed_exit_notices_open_has_cause');
select pg_temp.assert_refused(
  $$insert into public.missed_exit_notices (account_id, caller_id, latest_event_id) values
    (pg_temp.id('b5'), pg_temp.id('c2'), pg_temp.id('31'))$$,
  'missed_exit_notices_event_caller_fkey');
select pg_temp.assert_refused(
  $$delete from public.ingest_events where id = pg_temp.id('31')$$, 'missed_exit_notices_open_has_cause');
update public.missed_exit_notices set closed_at = now() where caller_id = pg_temp.id('c1');
insert into public.missed_exit_notices (account_id, caller_id, ingest_gap_id) values
  (pg_temp.id('b1'), pg_temp.id('c1'), pg_temp.id('91'));
delete from public.ingest_events where id = pg_temp.id('31');
select pg_temp.assert(
  (select count(*) = 2 from public.missed_exit_notices where closed_at is not null and latest_event_id is null),
  'a closed notice lets its old event be deleted');

-- An exit that matched no single trade: the verdict says so, and every holder is told.
select pg_temp.add_event(event, 'c1') from unnest(array['32', '33']) event;
update public.missed_exit_notices set closed_at = now() where closed_at is null;
create function pg_temp.flag_exit(event text) returns void
  language sql as $$
  update public.ingest_verdicts
     set disposition = 'failed', code = 'exit_unmatched', reason = 'Demon has 2 open SPY trades', processed_at = now()
   where ingest_event_id = pg_temp.id(event);
  insert into public.missed_exit_notices (account_id, caller_id, latest_event_id, message_count)
  values (pg_temp.id('b1'), pg_temp.id('c1'), pg_temp.id(event), 1)
  on conflict (account_id, caller_id) where closed_at is null do update
    set latest_event_id = excluded.latest_event_id, message_count = missed_exit_notices.message_count + 1;
$$;
select pg_temp.flag_exit('32');
select pg_temp.flag_exit('33');
select pg_temp.assert(
  (select count(*) = 1 and bool_and(message_count = 2 and latest_event_id = pg_temp.id('33'))
     from public.missed_exit_notices where closed_at is null),
  'exits that match no single trade share one open notice');

-- Moving a signal to another Caller ---------------------------------------------
-- 'signal-late' has events before it has a row; it then turns out to be Bishop's.

insert into public.ingest_events (id, external_id, occurred_at, signal_id, raw) values
  (pg_temp.id('e8'), 'evt-e8', now() - interval '1 day', 'signal-late', '{}'),
  (pg_temp.id('e9'), 'evt-e9', now() - interval '1 day', 'signal-late', '{}');
update public.ingest_verdicts
   set disposition = 'callout', parse = '{"action":"buy","limitPrice":1}', processed_at = now()
 where ingest_event_id = pg_temp.id('e8');
create temporary table trades_before as select count(*) as total from public.trades;
insert into public.callers (id, name_key, display_name) values (pg_temp.id('c3'), 'late', 'Late');
insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at) values
  ('signal-late', 'Late', pg_temp.id('c3'), now());
select pg_temp.assert(
  (select count(*) = 2 from public.ingest_events where signal_id = 'signal-late' and caller_id = pg_temp.id('c3')),
  'a signal''s earlier events get its Caller when it gets its row');
select pg_temp.assert(
  (select count(*) = 1 from public.ingest_verdicts
    where ingest_event_id in (pg_temp.id('e8'), pg_temp.id('e9')) and processed_at is null)
  and (select total from trades_before) = (select count(*) from public.trades)
  and not exists (select from public.account_work where ingest_event_id in (pg_temp.id('e8'), pg_temp.id('e9'))),
  'getting a Caller late plans nothing and does not judge an event again');

select pg_temp.add_buy('8a', 'e9', 'c3', '{"quantity":2,"filledQuantity":2,"status":"filled"}');
insert into public.missed_exit_notices (account_id, caller_id, latest_event_id, message_count) values
  (pg_temp.id('b1'), pg_temp.id('c3'), pg_temp.id('e9'), 1);
insert into public.ingest_events (id, external_id, occurred_at, signal_id, raw) values
  (pg_temp.id('ea'), 'evt-ea', now(), 'signal-c2', '{}');
update public.caller_signals set caller_id = pg_temp.id('c2') where signal_id = 'signal-late';
select pg_temp.assert(
  (select caller_id = pg_temp.id('c2') and open_quantity = 2 from public.trades where id = pg_temp.id('8a'))
  and (select caller_id = pg_temp.id('c2') from public.missed_exit_notices where latest_event_id = pg_temp.id('e9')),
  'moving a signal takes its events, purchases and notices along');
-- One session cannot wait for itself, so this looks at the rule. ON UPDATE CASCADE
-- would write a key column of the purchase, and a Max Loss link would wait for it.
select pg_temp.assert(
  (select confupdtype = 'a' from pg_constraint where conname = 'trades_event_caller_fkey'),
  'moving a signal takes no lock that a Max Loss sale waits for');
select pg_temp.add_sale('8b', 'ea', 'c2', 'sending', '{"quantity":2}');
select pg_temp.link('8b', '8a', 2);
select pg_temp.check_now();
select pg_temp.assert(
  pg_temp.open_quantity('8a') = 0, 'an exit on one signal of a Caller closes what was bought from another');

-- A signal renamed to a test name keeps its Caller and their exits. Its buys stop.
insert into public.ingest_events (id, external_id, occurred_at, signal_id, raw)
select pg_temp.id(event), 'evt-' || event, now(), 'signal-late', '{}' from unnest(array['a11', 'a12', 'a13', 'a15']) event;
select pg_temp.add_buy('b11', 'a11', 'c2', '{"quantity":1}', 'sending');
select pg_temp.add_buy('b12', 'a12', 'c2', '{"quantity":1}', 'pending_approval');
select pg_temp.add_buy('b15', 'a15', 'c2', '{"quantity":1}', 'execution_failed');
update public.caller_signals set is_test = true where signal_id = 'signal-late';
insert into public.ingest_events (id, external_id, occurred_at, signal_id, raw) values
  (pg_temp.id('a14'), 'evt-a14', now(), 'signal-late', '{}');
select pg_temp.assert(
  (select caller_id = pg_temp.id('c2') from public.ingest_events where id = pg_temp.id('a14')),
  'an event on a renamed signal still gets its Caller');
select pg_temp.assert_refused(
  format($$select pg_temp.add_buy('b13', 'a13', 'c2', '{"quantity":1}', %L)$$, kind), 'trades_no_buy_from_test_signal')
  from unnest(array['pending_approval', 'sending', 'submitted']) kind;
select pg_temp.assert_refused(
  $$update public.trades set kind = 'sending' where id = pg_temp.id('b12')$$, 'trades_no_buy_from_test_signal');
update public.trades set kind = 'rejected', code = 'renamed_to_test' where id = pg_temp.id('b12');
select pg_temp.add_buy('b13', 'a13', 'c2', '{}', 'risk_rejected');
update public.trades
   set kind = 'submitted', order_payload = order_payload || '{"status":"filled","filledQuantity":1}'
 where id = pg_temp.id('b11');
select pg_temp.assert(pg_temp.open_quantity('b11') = 1, 'the answer for an order sent before the rename is saved');
select pg_temp.assert_refused(
  $$update public.trades set kind = 'sending' where id = pg_temp.id('b15')$$, 'trades_no_buy_from_test_signal');
update public.trades
   set kind = 'submitted', order_payload = order_payload || '{"status":"filled","filledQuantity":1}'
 where id = pg_temp.id('b15');
select pg_temp.assert(pg_temp.open_quantity('b15') = 1, 'also when it was recorded as failed');
select pg_temp.add_sale('b14', 'a14', 'c2', 'sending', '{"quantity":1}');
select pg_temp.link('b14', 'b11', 1);
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('b11') = 0, 'an exit posted on a test signal closes what its Caller''s followers hold');
update public.caller_signals set caller_id = null where signal_id = 'signal-late';
select pg_temp.assert(
  (select caller_id = pg_temp.id('c2') from public.trades where id = pg_temp.id('8a')),
  'a signal that loses its Caller leaves what was bought from it with them');

-- An exit judged before its signal had a Caller: its holders are told when it
-- gets one. Only purchases called before the exit that copy exits count.
update public.missed_exit_notices set closed_at = now() where closed_at is null;
insert into public.callers (id, name_key, display_name) values (pg_temp.id('c4'), 'newcomer', 'Newcomer');
insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at) values
  ('signal-c4', 'Newcomer', pg_temp.id('c4'), now());
insert into public.ingest_events (id, external_id, occurred_at, signal_id, raw)
select pg_temp.id(event), 'evt-' || event, now() + minutes * interval '1 minute', signal, '{}'
  from (values ('a01', -9, 'signal-c4'), ('a02', -8, 'signal-c4'), ('a03', 9, 'signal-c4'), ('a04', -7, 'signal-c4'),
               ('a05', -5, 'signal-new'), ('a06', -4, 'signal-new'), ('a07', -3, 'signal-new')) events (event, minutes, signal);
select pg_temp.add_buy('b01', 'a01', 'c4', '{"quantity":1,"filledQuantity":1,"status":"filled"}');
select pg_temp.add_buy('b02', 'a02', 'c4', '{"quantity":1,"filledQuantity":1,"status":"filled"}', 'submitted', 'b4');
update public.trades set exit_rules = pg_temp.exit_rules('{"exitMode":"ladder"}') where id = pg_temp.id('b02');
select pg_temp.add_buy('b03', 'a03', 'c4', '{"quantity":1,"filledQuantity":1,"status":"filled"}', 'submitted', 'b5');
select pg_temp.add_buy('b04', 'a04', 'c4',
  '{"quantity":1,"filledQuantity":1,"status":"filled","option":{"expiration":"2020-01-17"}}', 'submitted', 'b5');
select pg_temp.add_buy('b06', 'a01', 'c4', '{"quantity":1,"filledQuantity":0,"status":"cancelled"}', 'submitted', 'b6');
update public.ingest_verdicts
   set disposition = 'failed', reason = 'no Caller yet', processed_at = now(),
       code = case when ingest_event_id = pg_temp.id('a07') then 'management_message' else 'exit_unmatched' end
 where ingest_event_id in (pg_temp.id('a05'), pg_temp.id('a06'), pg_temp.id('a07'));
select public.open_missed_exit_notices(pg_temp.id('a05'));
select pg_temp.assert(
  not exists (select from public.missed_exit_notices where closed_at is null), 'an exit without a Caller has no holders to tell');
insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at) values
  ('signal-new', 'Newcomer — High Risk', pg_temp.id('c4'), now());
select pg_temp.assert(
  (select count(*) = 1 and bool_and(account_id = pg_temp.id('b1') and caller_id = pg_temp.id('c4')
                                    and latest_event_id = pg_temp.id('a06') and message_count = 2)
     from public.missed_exit_notices where closed_at is null),
  'when a signal gets its Caller, holders are told of the exits they missed');
select public.open_missed_exit_notices(pg_temp.id('a05'));
select pg_temp.assert(
  (select latest_event_id = pg_temp.id('a06') and message_count = 3 from public.missed_exit_notices where closed_at is null),
  'an older exit does not hide a newer one');

-- An exit dated ahead does not hide one that came after it.
insert into public.ingest_events (id, external_id, occurred_at, captured_at, signal_id, raw) values
  (pg_temp.id('a08'), 'evt-a08', now() + interval '1 hour', now() - interval '3 minutes', 'signal-new', '{}'),
  (pg_temp.id('a09'), 'evt-a09', now() - interval '1 minute', now() - interval '1 minute', 'signal-new', '{}');
update public.ingest_verdicts set disposition = 'failed', code = 'exit_unmatched', reason = 'unclear', processed_at = now()
 where ingest_event_id in (pg_temp.id('a08'), pg_temp.id('a09'));
select public.open_missed_exit_notices(pg_temp.id('a08'));
select public.open_missed_exit_notices(pg_temp.id('a09'));
select pg_temp.assert(
  (select latest_event_id = pg_temp.id('a09') from public.missed_exit_notices
    where closed_at is null and account_id = pg_temp.id('b1')),
  'an exit dated ahead does not hide a newer one');

-- Those exits had a Caller, so moving the signal tells nobody again.
update public.missed_exit_notices set closed_at = now() where closed_at is null;
update public.caller_signals set caller_id = pg_temp.id('c2') where signal_id = 'signal-new';
select pg_temp.assert(
  not exists (select from public.missed_exit_notices where closed_at is null),
  'only an exit that had no Caller opens notices when its signal gets one');
update public.caller_signals set caller_id = pg_temp.id('c4') where signal_id = 'signal-new';

-- An entry dated a little ahead, and an exit posted before that date.
insert into public.ingest_events (id, external_id, occurred_at, captured_at, signal_id, raw) values
  (pg_temp.id('a16'), 'evt-a16', now() + interval '40 seconds', now(), 'signal-c4', '{}'),
  (pg_temp.id('a17'), 'evt-a17', now() + interval '20 seconds', now() + interval '20 seconds', 'signal-c4', '{}');
select pg_temp.add_buy('b16', 'a16', 'c4', '{"quantity":1,"filledQuantity":1,"status":"filled"}', 'submitted', 'b6');
update public.ingest_verdicts set disposition = 'failed', code = 'exit_unmatched', reason = 'unclear', processed_at = now()
 where ingest_event_id = pg_temp.id('a17');
select public.open_missed_exit_notices(pg_temp.id('a17'));
select pg_temp.assert(
  (select count(*) = 1 from public.missed_exit_notices where closed_at is null and account_id = pg_temp.id('b6')),
  'an entry dated ahead counts from when we got it');

-- An exit that names a contract tells only the holders of that ticker.
update public.missed_exit_notices set closed_at = now() where closed_at is null;
update public.trades set ticker = 'SPY' where id in (pg_temp.id('b01'), pg_temp.id('b16'));
update public.ingest_verdicts set code = 'unsupported_event', exit_contract = '{"symbol":"XYZ"}' where ingest_event_id = pg_temp.id('a06');
select public.open_missed_exit_notices(pg_temp.id('a06'));
select pg_temp.assert(
  not exists (select from public.missed_exit_notices where closed_at is null), 'holders of another ticker are not told');
update public.ingest_verdicts set exit_contract = '{"symbol":"SPY","option":{"strike":500}}' where ingest_event_id = pg_temp.id('a06');
select public.open_missed_exit_notices(pg_temp.id('a06'));
select pg_temp.assert(
  (select count(*) = 1 and bool_and(account_id = pg_temp.id('b1')) from public.missed_exit_notices where closed_at is null),
  'holders of the named ticker are told, whatever the code');

-- Contracts without a price. b4 has the same stock as b1, which also has an option in it.
insert into public.missing_prices (id, account_id, symbol, option, since) values
  (pg_temp.id('f21'), pg_temp.id('b1'), 'SPY', null, now() - interval '3 minutes'),
  (pg_temp.id('f22'), pg_temp.id('b1'), 'SPY', '{"optionType":"call","strike":500}', now() - interval '1 minute'),
  (pg_temp.id('f23'), pg_temp.id('b4'), 'SPY', null, now());
select pg_temp.assert_refused(
  format('insert into public.missing_prices (account_id, symbol, option) values (pg_temp.id(%L), %L, %L)', 'b1', 'SPY', option),
  'missing_prices_contract_key')
  from unnest(array[null, '{"strike":500,"optionType":"call"}']) option;
create function pg_temp.tell(missing text) returns bigint
  language sql as $$
  with told as (
    update public.missing_prices set told_at = now()
     where id = pg_temp.id(missing) and told_at is null and since <= now() - interval '2 minutes' returning 1)
  select count(*) from told;
$$;
select pg_temp.assert(pg_temp.tell('f22') = 0, 'the user is not told in the first two minutes');
select pg_temp.assert(pg_temp.tell('f21') = 1, 'then the user is told');
select pg_temp.assert(pg_temp.tell('f21') = 0, 'and only once');
select pg_temp.assert_refused(
  $$update public.missing_prices set since = now() + interval '1 minute' where id = pg_temp.id('f21')$$,
  'missing_prices_told_after_since');
select pg_temp.assert_refused(
  $$update public.ingest_verdicts set exit_contract = 'null' where ingest_event_id = pg_temp.id('a06')$$,
  'ingest_verdicts_exit_contract_check');

-- Settings per account --------------------------------------------------------

create function pg_temp.version(account text) returns integer
  language sql as $$ select settings_version from public.accounts where id = pg_temp.id(account) $$;
select pg_temp.assert_refused(
  $$update public.accounts set execution_mode = 'auto'$$, 'accounts_execution_mode_check');
select pg_temp.assert(pg_temp.version('b4') = 1 and pg_temp.version('b5') = 1, 'settings start at version 1');
update public.accounts
   set entry_pct = 3, close_or_trim_pct = 25, max_loss_usd = 100
 where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 2, 'the entry amount and the trim size are settings');
update public.accounts
   set credentials = 'refreshed', credentials_key_version = 2, adapter_data = '{"a":1}', needs_reconnect = true, disconnected_at = now(), label = 'New name',
       trading_enabled = true
 where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 2, 'a login refresh or the trading switch does not change the version');
update public.accounts set followed_caller_ids = array[pg_temp.id('c1')] where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 3, 'Following is a setting');
update public.accounts set slippage_pct = 3, max_loss_pct = 20 where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 4, 'one save is one version');
update public.accounts set settings_version = 1 where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 5, 'a version never goes back');
insert into public.caller_settings (account_id, caller_id) values (pg_temp.id('b4'), pg_temp.id('c1'));
update public.caller_settings set max_loss_pct = 0 where account_id = pg_temp.id('b4');
select pg_temp.assert(
  (select num_nonnulls(entry_pct, close_or_trim_pct, max_single_contract_pct, cooldown_seconds,
                       exit_mode, trim_levels, max_loss_usd, breakeven_after_target, progressive_stop,
                       trailing_stop_pct, trailing_start, time_stop_minutes, time_stop_at_minute,
                       end_of_day_close_minutes, allow_risky_trades, risky_max_pct, risky_max_usd) = 0
          and not always_risky
     from public.caller_settings),
  'a Caller''s settings are inherited until set');
delete from public.caller_settings where account_id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 8, 'adding, changing and removing a Caller''s settings each count');
select pg_temp.assert(pg_temp.version('b5') = 1, 'another account of the same login is untouched');
insert into public.caller_settings (account_id, caller_id, exit_mode) values (pg_temp.id('b4'), pg_temp.id('c1'), 'both');
select pg_temp.assert_bounds('caller_settings');
select pg_temp.assert_refused(
  $$update public.caller_settings set exit_mode = 'merged'$$, 'caller_settings_exit_mode_check');
update public.caller_settings set risky_max_pct = 0, risky_max_usd = 0;
select pg_temp.assert_refused(
  $$insert into public.caller_settings (account_id, caller_id) values (pg_temp.id('b4'), pg_temp.id('c1'))$$,
  'caller_settings_pkey');
select pg_temp.assert_refused(
  $$update public.caller_settings set max_loss_usd = 'NaN'$$, 'caller_settings_max_loss_usd_check');

insert into public.settings_copies (user_id, source_account_id, destination_account_id, source_version, destination_version, changes)
  values (pg_temp.id('a1'), pg_temp.id('b4'), pg_temp.id('b5'), 8, 1, '[{"key":"maxLoss","from":null,"to":20}]');
select pg_temp.assert_refused(
  $$insert into public.settings_copies (user_id, source_account_id, destination_account_id, source_version, destination_version, changes)
    values (pg_temp.id('a1'), pg_temp.id('b4'), pg_temp.id('b3'), 1, 1, '[]')$$,
  'settings_copies_destination_owner_fkey');
select pg_temp.assert_refused(
  $$insert into public.settings_copies (user_id, source_account_id, destination_account_id, source_version, destination_version, changes)
    values (pg_temp.id('a1'), pg_temp.id('b3'), pg_temp.id('b4'), 1, 1, '[]')$$,
  'settings_copies_source_owner_fkey');
select pg_temp.assert_refused(
  $$insert into public.settings_copies (user_id, source_account_id, destination_account_id, source_version, destination_version, changes)
    values (pg_temp.id('a1'), pg_temp.id('b4'), pg_temp.id('b4'), 1, 1, '[]')$$,
  'settings_copies_two_accounts');

-- Broker logins in progress -------------------------------------------------------

insert into public.broker_connect_attempts (id, user_id, session_hash, broker, environment, state_hash, secrets) values
  (pg_temp.id('5a'), pg_temp.id('a1'), 'session-1', 'alpaca', 'paper', 'state-1', 'ciphertext');
select pg_temp.assert(
  (select status = 'waiting' and account_id is null and expires_at = created_at + interval '10 minutes'
     from public.broker_connect_attempts), 'a login in progress waits ten minutes and is not an account');
-- README, "Connecting a broker": what the callback runs.
create function pg_temp.use_attempt(state text, session text) returns bigint
  language sql as $$
  with used as (
    update public.broker_connect_attempts set status = 'finishing', used_at = now()
     where state_hash = state and session_hash = session and status = 'waiting' and expires_at > now()
    returning 1
  ) select count(*) from used $$;
select pg_temp.assert(pg_temp.use_attempt('state-1', 'session-2') = 0, 'another session cannot finish a login');
update public.broker_connect_attempts set expires_at = now();
select pg_temp.assert(pg_temp.use_attempt('state-1', 'session-1') = 0, 'an expired login cannot be finished');
update public.broker_connect_attempts set expires_at = now() + interval '1 minute';
select pg_temp.assert(pg_temp.use_attempt('state-1', 'session-1') = 1, 'its own session can finish it');
select pg_temp.assert(pg_temp.use_attempt('state-1', 'session-1') = 0, 'a login is used once');
select pg_temp.assert_refused(
  $$update public.broker_connect_attempts set status = 'connected'$$, 'broker_connect_attempts_connected_has_account');
select pg_temp.assert_refused(
  $$update public.broker_connect_attempts set status = 'failed'$$, 'broker_connect_attempts_failed_has_code');
select pg_temp.assert_refused(
  $$update public.broker_connect_attempts set used_at = null$$, 'broker_connect_attempts_finishing_is_used');
select pg_temp.assert_refused(
  $$update public.broker_connect_attempts set account_id = pg_temp.id('b3')$$, 'broker_connect_attempts_account_owner_fkey');
select pg_temp.assert_refused(
  $$insert into public.broker_connect_attempts (user_id, session_hash, broker, environment, state_hash)
    values (pg_temp.id('a2'), 'session-3', 'robinhood', 'live', 'state-1')$$, 'broker_connect_attempts_state_hash_key');
update public.broker_connect_attempts set status = 'connected', account_id = pg_temp.id('b5'), secrets = null;

-- Caller results ----------------------------------------------------------------
-- cf1 posts on two signals, cf2 on one. All prices are invented.

insert into public.callers (id, name_key, display_name) values
  (pg_temp.id('cf1'), 'results', 'Results'), (pg_temp.id('cf2'), 'quiet', 'Quiet');
insert into public.caller_signals (signal_id, signal_name, risk_label, caller_id, last_seen_at) values
  ('signal-cf1', 'Results', null, pg_temp.id('cf1'), now()),
  ('signal-cf1-risky', 'Results - High Risk', 'High Risk', pg_temp.id('cf1'), now()),
  ('signal-cf2', 'Quiet', null, pg_temp.id('cf2'), now());

-- README, "Saving a step": opens a callout, or joins the open one.
create function pg_temp.open_callout(signal text, strike numeric, expires date default '2026-12-04',
                                     underlying text default 'SPY', kind text default 'stock') returns uuid
  language sql as $$
  insert into public.callouts (caller_id, signal_id, symbol, option_type, strike, expiration,
                               underlying, underlying_kind, opened_at)
  select caller_id, signal, 'SPY', 'call', strike, expires, underlying, kind, '2026-12-01 15:00Z'
    from public.caller_signals where signal_id = signal
  on conflict (signal_id, symbol, option_type, strike, expiration) where finished_at is null
  do update set updated_at = now()
  returning id
$$;

create temporary table results as
  select pg_temp.open_callout('signal-cf1', 500) as sold, pg_temp.open_callout('signal-cf1', 510) as part_sold,
         pg_temp.open_callout('signal-cf1', 520) as never_sold;
select pg_temp.assert(
  pg_temp.open_callout('signal-cf1', 500) = (select sold from results), 'an entry in an open contract joins its callout');

insert into public.callout_steps (callout_id, external_id, kind, stated_at, price)
  select sold, 'results-entry', 'entry', '2026-12-01 15:00Z', 1 from results;
select pg_temp.assert_refused(
  $$insert into public.callout_steps (callout_id, external_id, kind, stated_at, price)
    select never_sold, 'results-entry', 'entry', now(), 1 from results$$, 'callout_steps_one_entry_uidx');
insert into public.callout_steps (callout_id, external_id, kind, stated_at, sold_total, position_size, average_of_all_sold, closes_position)
  select sold, 'results-sale', 'sale', '2026-12-03 02:00Z', 12, 10, 1.45, true from results;
select pg_temp.assert_refused(
  $$insert into public.callout_steps (callout_id, external_id, kind, stated_at, closes_position)
    select sold, 'results-sale', 'sale', now(), true from results$$, 'callout_steps_pkey');
insert into public.callout_steps (callout_id, external_id, kind, stated_at)
  select unnest(array[part_sold, never_sold]), 'results-unclear', 'unclear_exit', '2026-12-02 15:00Z' from results;
insert into public.callout_steps (callout_id, external_id, kind, stated_at, new_average)
  select part_sold, 'results-average', 'average', '2026-12-02 15:00Z', 1.5 from results;
insert into public.callout_steps (callout_id, external_id, kind, stated_at, gain_pct, closes_position)
  select never_sold, 'results-percent', 'sale', '2026-12-02 15:00Z', -20, true from results;
select pg_temp.assert_refused(
  format($$insert into public.callout_steps (callout_id, external_id, stated_at, kind, %s)
           select sold, 'results-bad', now(), %s from results$$, columns, given), refused_by)
  from (values
    ('price', $$'entry', 'NaN'$$, 'callout_steps_price_check'),
    ('price', $$'average', 1$$, 'callout_steps_values_fit_kind'),
    ('price', $$'unclear_exit', 1$$, 'callout_steps_values_fit_kind'),
    ('new_average, closes_position', $$'sale', 1, true$$, 'callout_steps_values_fit_kind'),
    ('stated_entry', $$'entry', 1$$, 'callout_steps_values_fit_kind'),
    ('price', $$'sale', 1$$, 'callout_steps_only_sales_close'),
    ('closes_position', $$'entry', false$$, 'callout_steps_only_sales_close'),
    ('sold_total, closes_position', $$'sale', 1, false$$, 'callout_steps_counts_together'),
    ('gain_pct, closes_position', $$'sale', 50, false$$, 'callout_steps_gain_closes'),
    ('gain_pct, closes_position', $$'sale', -101, true$$, 'callout_steps_gain_pct_check')
  ) bad (columns, given, refused_by);

-- What each state needs. Posted late in New York's evening, so the UTC day is the next one.
update public.callouts
   set state = 'posted', finished_at = '2026-12-03 02:00Z', sale_posted = true, entry = 1, posted_exit = 1.45
 where id = (select sold from results);
select pg_temp.assert(
  (select posted_return_pct = 45 and finished_on = '2026-12-02' from public.callouts where id = (select sold from results)),
  'a posted result has its return, and counts for the New York day it closed');
-- 1 of 5 sold at 1.25.
update public.callouts
   set state = 'expired_unsold', finished_at = '2026-12-04 16:00 America/New_York', sale_posted = true,
       entry = 1, posted_exit_part = 0.25, unsold_share = 0.8
 where id = (select part_sold from results);
update public.callouts
   set state = 'expired_unsold', finished_at = '2026-12-04 16:00 America/New_York',
       entry = 1, posted_exit_part = 0, unsold_share = 1
 where id = (select never_sold from results);
select pg_temp.assert_refused(
  format('update public.callouts set %s where id = (select %I from results)', change, callout), refused_by)
  from (values
    ('sold', 'posted_exit = null', 'callouts_state_has_its_values'),
    ('sold', 'entry = null', 'callouts_state_has_its_values'),
    ('sold', 'finished_at = null', 'callouts_state_has_its_values'),
    ('sold', $$not_counted_reason = 'exit_unclear'$$, 'callouts_state_has_its_values'),
    ('sold', 'unsold_share = 0.5', 'callouts_state_has_its_values'),
    ('sold', $$state = 'open'$$, 'callouts_state_has_its_values'),
    ('sold', $$state = 'not_counted', posted_exit = null$$, 'callouts_state_has_its_values'),
    ('sold', 'sale_posted = false', 'callouts_unsold_share_fits_sales'),
    ('sold', $$posted_exit = 'NaN'$$, 'callouts_posted_exit_check'),
    ('part_sold', 'unsold_share = null', 'callouts_state_has_its_values'),
    ('part_sold', 'posted_exit = 1', 'callouts_state_has_its_values'),
    ('part_sold', 'unsold_share = 0', 'callouts_unsold_share_check'),
    ('part_sold', 'sale_posted = false', 'callouts_unsold_share_fits_sales'),
    ('part_sold', $$finished_at = '2026-12-05 16:00Z'$$, 'callouts_expired_on_its_expiration'),
    ('never_sold', 'posted_exit_part = 0.1', 'callouts_unsold_share_fits_sales')
  ) bad (callout, change, refused_by);

-- The same contract again after a close is a new callout. An unclear exit can stop
-- one that is still open from being counted, and a later card can settle it.
create temporary table reopened as select pg_temp.open_callout('signal-cf1', 500) as id;
select pg_temp.assert((select id from reopened) <> (select sold from results), 'a contract called again after a close is a new callout');
update public.callouts set state = 'not_counted', not_counted_reason = 'exit_unclear' where id = (select id from reopened);
select pg_temp.assert(
  pg_temp.open_callout('signal-cf1', 500) = (select id from reopened), 'an unclear exit does not end a callout');
update public.callouts
   set state = 'posted', not_counted_reason = null, finished_at = now(), sale_posted = true, entry = 1, posted_exit = 2
 where id = (select id from reopened);

-- Closing prices of two users for one stock and day. a1 has two brokers.
insert into public.accounts (id, user_id, adapter, institution, external_account_id, label, credentials, credentials_key_version) values
  (pg_temp.id('cf8'), pg_temp.id('a1'), 'alpaca', 'alpaca', 'results-account', 'Alpaca', 'ciphertext', 1);
create function pg_temp.save_close(viewer text, account text, price numeric, basis text) returns void
  language sql as $$
  insert into public.viewer_closing_prices (user_id, account_id, symbol, kind, trading_day, price, basis, source_id)
  values (pg_temp.id(viewer), pg_temp.id(account), 'SPY', 'stock', '2026-12-04', price, basis, 'test')
  on conflict (user_id, kind, symbol, trading_day) do update
     set account_id = excluded.account_id, price = excluded.price, basis = excluded.basis,
         source_id = excluded.source_id, read_at = excluded.read_at
   where viewer_closing_prices.basis = 'last_regular_trade' and excluded.basis = 'official_close'
$$;
-- README, "Closing prices".
create function pg_temp.exit_for(viewer uuid, callout uuid) returns numeric
  language sql as $$
  select case when c.state = 'posted' then c.posted_exit
              when p.price is not null then
                c.posted_exit_part + c.unsold_share * greatest(0,
                  case c.option_type when 'call' then p.price - c.strike else c.strike - p.price end)
         end
    from public.callouts c
    left join public.viewer_closing_prices p
           on p.user_id = viewer and c.state = 'expired_unsold'
          and p.kind = c.underlying_kind and p.symbol = c.underlying and p.trading_day = c.expiration
   where c.id = callout
$$;
create function pg_temp.close_of(viewer text) returns numeric
  language sql as $$ select price from public.viewer_closing_prices where user_id = pg_temp.id(viewer) $$;

select pg_temp.save_close('a1', 'b1', 511.4, 'last_regular_trade');
select pg_temp.assert(
  pg_temp.exit_for(pg_temp.id('a1'), (select part_sold from results)) = 1.37
  and pg_temp.exit_for(pg_temp.id('a2'), (select part_sold from results)) is null
  and pg_temp.exit_for(null, (select part_sold from results)) is null
  and pg_temp.exit_for(pg_temp.id('a2'), (select sold from results)) = 1.45,
  'one user''s closing price gives nobody else a result, and a posted result needs none');
select pg_temp.save_close('a1', 'b1', 512, 'last_regular_trade');
select pg_temp.assert(pg_temp.close_of('a1') = 511.4, 'a saved price stays');
select pg_temp.save_close('a1', 'cf8', 511.5, 'official_close');
select pg_temp.save_close('a1', 'b1', 512, 'last_regular_trade');
select pg_temp.save_close('a1', 'b1', 512, 'official_close');
select pg_temp.assert(
  pg_temp.close_of('a1') = 511.5
  and pg_temp.exit_for(pg_temp.id('a1'), (select part_sold from results)) = 1.45
  and pg_temp.exit_for(pg_temp.id('a1'), (select never_sold from results)) = 0,
  'only an official close replaces a last trade, and a contract is never worth less than nothing');
select pg_temp.save_close('a2', 'b3', 509, 'official_close');
select pg_temp.assert(
  pg_temp.exit_for(pg_temp.id('a2'), (select part_sold from results)) = 0.25 and pg_temp.close_of('a1') = 511.5,
  'two users keep their own price for one stock and day');
select pg_temp.assert_refused(
  format('update public.viewer_closing_prices set %s', change), refused_by)
  from (values
    ($$price = 'NaN'$$, 'viewer_closing_prices_price_check'),
    ($$basis = 'index_value'$$, 'viewer_closing_prices_index_value_is_index'),
    ($$read_at = '2026-12-04 15:59 America/New_York'$$, 'viewer_closing_prices_read_after_close'),
    ($$account_id = pg_temp.id('b3') where user_id = pg_temp.id('a1')$$, 'viewer_closing_prices_account_owner_fkey')
  ) bad (change, refused_by);
update public.accounts set disconnected_at = now(), credentials = null, credentials_key_version = null
 where id = pg_temp.id('cf8');
select pg_temp.assert(pg_temp.close_of('a1') = 511.5, 'a disconnect keeps the saved prices');
delete from public.accounts where id = pg_temp.id('cf8');
select pg_temp.assert(pg_temp.close_of('a1') is null, 'deleting an account deletes the prices read with it');
select pg_temp.save_close('a1', 'b1', 511.5, 'official_close');

-- No shared table has room for a broker's price.
select pg_temp.assert(
  not exists (select from pg_attribute
               where attrelid in ('public.callouts'::regclass, 'public.callout_steps'::regclass)
                 and attnum > 0 and attname ~ '(user|account|source|basis|closing|viewer)'),
  'callouts and their steps name no user, account or price source');

-- README, "Who gets a win rate".
create function pg_temp.no_rate_reason(caller text) returns text
  language sql as $$
  select case when finished < 10 then 'too_few_callouts'
              when with_sale_posted * 2 < finished then 'rarely_posts_sales'
              when counted * 2 < finished then 'not_enough_detail'
              when counted < 10 then 'too_few_callouts'
              else 'rated' end
    from (select count(*) as finished,
                 count(*) filter (where sale_posted) as with_sale_posted,
                 count(*) filter (where state in ('posted', 'expired_unsold')) as counted
            from public.callouts
           where caller_id = pg_temp.id(caller) and finished_at is not null
             and not_counted_reason is distinct from 'no_entry_price') totals
$$;
select pg_temp.open_callout('signal-cf2', strike) from generate_series(1, 20) strike;
update public.callouts
   set state = 'expired_unsold', finished_at = '2026-12-04 16:00 America/New_York', entry = 1, posted_exit_part = 0, unsold_share = 1
 where signal_id = 'signal-cf2' and strike <= 9;
select pg_temp.assert(pg_temp.no_rate_reason('cf2') = 'too_few_callouts', 'nine finished callouts are too few');
update public.callouts
   set state = 'expired_unsold', finished_at = '2026-12-04 16:00 America/New_York', entry = 1, posted_exit_part = 0, unsold_share = 1
 where signal_id = 'signal-cf2' and strike = 10;
select pg_temp.assert(pg_temp.no_rate_reason('cf2') = 'rarely_posts_sales', 'a Caller who posts no sales gets no rate');
update public.callouts set sale_posted = true, posted_exit_part = 0.1, unsold_share = 0.5
 where signal_id = 'signal-cf2' and strike <= 5;
select pg_temp.assert(pg_temp.no_rate_reason('cf2') = 'rated', 'half with a sale posted is enough');
update public.callouts set state = 'not_counted', not_counted_reason = 'trim_amount_unknown', sale_posted = true,
       finished_at = '2026-12-04 16:00 America/New_York'
 where signal_id = 'signal-cf2' and strike > 10;
select pg_temp.assert(pg_temp.no_rate_reason('cf2') = 'rated', 'half counted is enough');
update public.callouts set state = 'not_counted', not_counted_reason = 'exit_unclear', posted_exit_part = null, unsold_share = null
 where signal_id = 'signal-cf2' and strike = 1;
select pg_temp.assert(pg_temp.no_rate_reason('cf2') = 'not_enough_detail', 'under half counted is not');
update public.callouts set not_counted_reason = 'no_entry_price' where signal_id = 'signal-cf2' and strike > 10;
select pg_temp.assert(pg_temp.no_rate_reason('cf2') = 'too_few_callouts', 'nine counted ones are too few');

-- Steps outlive their event, and an event waits for steps that could not be saved.
insert into public.ingest_events (id, external_id, occurred_at, signal_id, raw) values
  (pg_temp.id('ef1'), 'results-entry', '2026-12-01 15:00Z', 'signal-cf1', '{}');
update public.ingest_verdicts set results_failed_at = now() where ingest_event_id = pg_temp.id('ef1');
delete from public.ingest_events where id = pg_temp.id('ef1');
select pg_temp.assert(
  (select price = 1 from public.callout_steps where external_id = 'results-entry'), 'deleting an event keeps its steps');

-- Moving a signal takes its callouts along, also when both Callers have the same
-- contract open. One that loses its Caller leaves them.
create temporary table moved as
  select pg_temp.open_callout('signal-cf1-risky', 600) as risky, pg_temp.open_callout('signal-cf2', 600) as same_contract;
update public.caller_signals set caller_id = pg_temp.id('cf2') where signal_id = 'signal-cf1-risky';
select pg_temp.assert(
  (select count(*) = 2 from public.callouts, moved
    where id in (risky, same_contract) and caller_id = pg_temp.id('cf2') and finished_at is null)
  and (select caller_id = pg_temp.id('cf1') from public.callouts where id = (select sold from results)),
  'moving a signal takes its callouts along, and no others');
update public.caller_signals set is_test = true, caller_id = null where signal_id = 'signal-cf1-risky';
select pg_temp.assert(
  (select caller_id = pg_temp.id('cf2') from public.callouts where id = (select risky from moved)),
  'a signal that loses its Caller leaves its callouts with them');

-- Deletes ---------------------------------------------------------------------

select pg_temp.assert_refused(
  $$delete from public.accounts where id = '00000000-0000-0000-0000-0000000000b1'$$, 'trades_account_owner_fkey');
select pg_temp.assert_refused(
  $$delete from public.ingest_events where external_id = 'evt-1'; select pg_temp.check_now()$$, 'trades_event_caller_fkey');
-- A Caller with nothing but a signal. With events or notices too, any of those
-- foreign keys may be the one that refuses first.
insert into public.callers (id, name_key, display_name) values (pg_temp.id('c9'), 'unused', 'Unused');
insert into public.caller_signals (signal_id, signal_name, caller_id, last_seen_at) values
  ('signal-c9', 'Unused', pg_temp.id('c9'), now());
select pg_temp.assert_refused(
  $$delete from public.callers where id = pg_temp.id('c9')$$, 'caller_signals_caller_id_fkey');
update public.ingest_events set raw = null where external_id = 'evt-1';

-- Sign-in: a new password ends the sessions the old one started.
insert into public.user_passwords (id, user_id, password_hash) values (pg_temp.id('f01'), pg_temp.id('a1'), 'salt.hash');
insert into public.sessions (token_hash, user_id, password_id, expires_at) values
  ('hash-1', pg_temp.id('a1'), pg_temp.id('f01'), now() + interval '30 days');
select pg_temp.assert_refused(
  $$insert into public.user_passwords (user_id, password_hash) values (pg_temp.id('a1'), 'other')$$, 'user_passwords_user_id_key');
select pg_temp.assert_refused(
  $$insert into public.allowed_emails (email) values ('New@example.test')$$, 'allowed_emails_email_check');
delete from public.user_passwords where user_id = pg_temp.id('a1');
select pg_temp.assert(not exists (select from public.sessions), 'replacing a password signs the user out everywhere');
insert into public.user_passwords (id, user_id, password_hash) values (pg_temp.id('f02'), pg_temp.id('a1'), 'salt.hash');
insert into public.sessions (token_hash, user_id, password_id, expires_at) values
  ('hash-2', pg_temp.id('a1'), pg_temp.id('f02'), now() + interval '30 days');

update public.users set selected_account_id = '00000000-0000-0000-0000-0000000000b1'
 where id = '00000000-0000-0000-0000-0000000000a1';
delete from public.users where id = '00000000-0000-0000-0000-0000000000a1';
select pg_temp.assert(
  (select count(*) = 1 from public.accounts) and (select count(*) = 1 from public.trades)
  and not exists (select from public.exit_lots) and not exists (select from public.account_work)
  and not exists (select from public.caller_trims) and not exists (select from public.caller_positions)
  and not exists (select from public.broker_connect_attempts)
  and not exists (select from public.user_passwords) and not exists (select from public.sessions)
  and not exists (select from public.missing_prices)
  and pg_temp.close_of('a1') is null and pg_temp.close_of('a2') = 509 and exists (select from public.callouts),
  'deleting a user removes their accounts, trades, exit lots and closing prices, and no one else''s');
set constraints all immediate;
set constraints all deferred;

-- Access ----------------------------------------------------------------------

-- Granted everything, as a hosted Supabase project does by default.
select pg_temp.assert(
  not exists (select from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity),
  'every table has RLS on');
create role greenfield_test_reader;
grant usage on schema public to greenfield_test_reader;
grant select on all tables in schema public to greenfield_test_reader;
grant execute on function pg_temp.assert(boolean, text) to greenfield_test_reader;
set local role greenfield_test_reader;
select pg_temp.assert(
  not exists (select from public.users) and not exists (select from public.accounts)
  and not exists (select from public.callers) and not exists (select from public.ingest_events)
  and not exists (select from public.ingest_verdicts) and not exists (select from public.trades)
  and not exists (select from public.exit_lots) and not exists (select from public.account_work)
  and not exists (select from public.missed_exit_notices) and not exists (select from public.ingest_status)
  and not exists (select from public.ingest_gaps) and not exists (select from public.caller_settings)
  and not exists (select from public.settings_copies) and not exists (select from public.caller_signals)
  and not exists (select from public.caller_positions)
  and not exists (select from public.caller_trims) and not exists (select from public.broker_connect_attempts)
  and not exists (select from public.allowed_emails) and not exists (select from public.user_passwords)
  and not exists (select from public.sessions) and not exists (select from public.missing_prices)
  and not exists (select from public.callouts) and not exists (select from public.callout_steps)
  and not exists (select from public.viewer_closing_prices),
  'a role that is not the owner reads no rows');
reset role;

rollback;

\echo 'greenfield schema: all checks passed'
