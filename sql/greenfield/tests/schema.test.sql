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

-- The same bounds on an account and on its settings for one Caller.
create function pg_temp.assert_bounds(target text) returns void
  language plpgsql as $$
declare
  setting record;
  allowed_value text;
begin
  for setting in
    select * from (values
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
update public.accounts set allow_risky_trades = false;
select pg_temp.assert_bounds('accounts');
select pg_temp.assert_refused(
  $$update public.accounts set risky_max_pct = 0$$, 'accounts_risky_max_pct_check');
select pg_temp.assert_refused(
  $$update public.accounts set risky_max_usd = 0$$, 'accounts_risky_max_usd_check');

-- One login, several accounts at either broker, each with its own rules.
insert into public.accounts (id, user_id, adapter, institution, external_account_id, label, buy_unpriced_callouts, options_small_pct) values
  (pg_temp.id('b4'), pg_temp.id('a1'), 'robinhood', 'robinhood', 'rh-2', 'Second Robinhood', true, 3),
  (pg_temp.id('b5'), pg_temp.id('a1'), 'alpaca', 'alpaca', 'ext-2', 'Alpaca live', false, 1);
select pg_temp.assert(
  (select count(*) = 4 and count(distinct options_small_pct) = 3 from public.accounts where user_id = pg_temp.id('a1')),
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
  $$insert into public.callers (display_name, last_seen_at) values ('Nameless', now())$$,
  'callers_has_identity');
select pg_temp.assert_refused(
  $$insert into public.callers (relaydesk_caller_id, display_name, last_seen_at) values ('rd-1', 'Twin', now())$$,
  'callers_relaydesk_caller_id_key');
update public.callers set discord_author_id = '123' where relaydesk_caller_id = 'rd-1';
select pg_temp.assert_refused(
  $$insert into public.callers (discord_author_id, display_name, last_seen_at) values ('123', 'Twin', now())$$,
  'callers_discord_author_id_key');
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
  (select occurred_at is null and listed_at = captured_at from public.ingest_events where external_id = 'evt-2'),
  'an event with no readable time or Caller is kept, and listed by when we got it');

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
  insert into public.ingest_events (id, external_id, occurred_at, caller_id, raw)
  values (pg_temp.id(event), 'evt-' || event, now(), pg_temp.id(caller), '{}');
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

insert into public.callers (id, relaydesk_caller_id, display_name, last_seen_at) values
  (pg_temp.id('c2'), 'rd-2', 'Bishop', now());
select pg_temp.add_event('e3', 'c2');
select pg_temp.add_event('e4', 'c1');
select pg_temp.add_buy('d3', 'e3', 'c2', '{"quantity":5,"filledQuantity":5,"status":"filled"}');

-- README, "Who trades". b4 only had a buy refused; b5 has one with no answer yet.
select pg_temp.add_buy('f3', '13', 'c1', '{"quantity":1}', 'execution_failed', 'b4');
select pg_temp.add_buy('f4', '13', 'c1', '{"quantity":1}', 'sending', 'b5');
select pg_temp.assert(
  (select array_agg(id order by id) = array[pg_temp.id('b1'), pg_temp.id('b3'), pg_temp.id('b5')]
     from public.accounts a
    where pg_temp.id('c1') = any (a.followed_caller_ids)
       or exists (select from public.trades t
                   where t.account_id = a.id and t.caller_id = pg_temp.id('c1') and t.open_quantity > 0)
       or exists (select from public.trades t
                   where t.account_id = a.id and t.caller_id = pg_temp.id('c1')
                     and t.action = 'buy' and t.open_quantity is null)),
  'an exit reaches unfollowed holders and unknown fills, not accounts that never bought');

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

-- Fill unknown: judged against what was ordered.
select pg_temp.add_buy('f8', '17', 'c1', '{"quantity":4,"status":"unconfirmed"}');
select pg_temp.assert_refused(
  $$select pg_temp.add_sale('f9', '18', 'c1', 'sending', '{"quantity":5}'); select pg_temp.link('f9', 'f8', 5);
    select pg_temp.check_now()$$,
  'trades_sale_not_oversold');
select pg_temp.add_sale('f9', '18', 'c1', 'sending', '{"quantity":4}');
select pg_temp.link('f9', 'f8', 4);
select pg_temp.check_now();
select pg_temp.assert(pg_temp.open_quantity('f8') = 0, 'a purchase sold up to what was ordered holds nothing');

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
  select '{"exitMode":"caller","trimLevels":[],"maxLossPct":0,"maxLossUsd":0,"breakevenAfterTarget":0,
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

-- Settings per account --------------------------------------------------------

create function pg_temp.version(account text) returns integer
  language sql as $$ select settings_version from public.accounts where id = pg_temp.id(account) $$;
select pg_temp.assert(pg_temp.version('b4') = 1 and pg_temp.version('b5') = 1, 'settings start at version 1');
update public.accounts
   set credentials = 'refreshed', adapter_data = '{"a":1}', needs_reconnect = true, disconnected_at = now(), label = 'New name',
       trading_enabled = true
 where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 1, 'a login refresh or the trading switch does not change the version');
update public.accounts set followed_caller_ids = array[pg_temp.id('c1')] where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 2, 'Following is a setting');
update public.accounts set slippage_pct = 3, max_loss_pct = 20 where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 3, 'one save is one version');
update public.accounts set settings_version = 1 where id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 4, 'a version never goes back');
insert into public.caller_settings (account_id, caller_id) values (pg_temp.id('b4'), pg_temp.id('c1'));
update public.caller_settings set max_loss_pct = 0 where account_id = pg_temp.id('b4');
select pg_temp.assert(
  (select num_nonnulls(options_small_pct, options_medium_pct, options_full_pct, max_single_contract_pct, cooldown_seconds,
                       exit_mode, trim_levels, max_loss_usd, breakeven_after_target, progressive_stop,
                       trailing_stop_pct, trailing_start, time_stop_minutes, time_stop_at_minute,
                       end_of_day_close_minutes, allow_risky_trades, risky_max_pct, risky_max_usd) = 0
          and not always_risky
     from public.caller_settings),
  'a Caller''s settings are inherited until set');
delete from public.caller_settings where account_id = pg_temp.id('b4');
select pg_temp.assert(pg_temp.version('b4') = 7, 'adding, changing and removing a Caller''s settings each count');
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

-- Deletes ---------------------------------------------------------------------

select pg_temp.assert_refused(
  $$delete from public.accounts where id = '00000000-0000-0000-0000-0000000000b1'$$, 'trades_account_owner_fkey');
select pg_temp.assert_refused(
  $$delete from public.ingest_events where external_id = 'evt-1'$$, 'trades_event_caller_fkey');
select pg_temp.assert_refused(
  $$delete from public.callers$$, 'ingest_events_caller_id_fkey');
update public.ingest_events set raw = null where external_id = 'evt-1';

update public.users set selected_account_id = '00000000-0000-0000-0000-0000000000b1'
 where id = '00000000-0000-0000-0000-0000000000a1';
delete from public.users where id = '00000000-0000-0000-0000-0000000000a1';
select pg_temp.assert(
  (select count(*) = 1 from public.accounts) and (select count(*) = 1 from public.trades)
  and not exists (select from public.exit_lots) and not exists (select from public.account_work),
  'deleting a user removes their accounts, trades and exit lots, and no one else''s');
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
  and not exists (select from public.settings_copies),
  'a role that is not the owner reads no rows');
reset role;

rollback;

\echo 'greenfield schema: all checks passed'
