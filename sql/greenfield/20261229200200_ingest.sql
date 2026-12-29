-- ingest_events and ingest_verdicts: what RelayDesk sent, and what we made of it.
-- ingest_status and ingest_gaps: whether we are still hearing from RelayDesk,
-- and the periods we never read.
--
-- The RelayDesk worker inserts events and writes status and gaps. The trader
-- updates verdicts, and an event's two "Sold X of Y" counts. Every event gets a pending verdict in the same
-- transaction, and the pending verdicts are the trader's work queue. There is
-- no messages table.

create table public.ingest_events (
  id uuid primary key default gen_random_uuid(),
  -- One id per EVENT, and the idempotency guard: the worker reads the same
  -- events again and again, and inserts with ON CONFLICT (external_id) DO
  -- NOTHING. If RelayDesk reuses an alert's id for its later updates, the
  -- worker must add what tells them apart, or the updates are lost.
  external_id text not null unique check (external_id <> ''),
  -- RelayDesk's own time for the event, never ours: staleness is judged on it.
  -- Null when the payload had no readable time. Such an event is kept but must
  -- be judged 'failed', because its age is unknown.
  occurred_at timestamptz,
  captured_at timestamptz not null default now(),
  -- What Activity is ordered by: an event with no time of its own is listed by
  -- when we got it, not last, where nobody would see it.
  listed_at timestamptz not null generated always as (coalesce(occurred_at, captured_at)) stored,
  -- RelayDesk's signalId, as sent. No foreign key: an event is stored even when
  -- its signal has no caller_signals row. Kept here because raw can be cleared
  -- while a purchase is still held, and "the same contract again" goes by signal.
  signal_id text,
  -- Filled in from caller_signals by trigger; a value sent with the event is
  -- ignored. Null for a signal without a Caller, or one we have no row for.
  -- Nobody can follow a null, so such an event never trades. Set does not mean
  -- it may be bought: the signal can be a test signal.
  caller_id uuid references public.callers (id),
  -- The signal's name as sent, risk label included. It identifies no one.
  caller_label text,
  -- The whole payload, untouched. The other RelayDesk fields get columns once
  -- a real capture confirms their names; they can be backfilled from here.
  -- Always set on insert. Nullable so that the payload behind a trade, whose
  -- event cannot be deleted, can still be cleared later.
  raw jsonb check (jsonb_typeof(raw) = 'object'),
  -- X and Y of a "Sold X of Y" card, null for anything else. X is the Caller's
  -- running total, so whether they sold more is only known by comparing it with
  -- their earlier cards, and raw may be cleared before the next one. The trader
  -- saves them with the verdict. X above Y is kept: it is flagged, not refused.
  sold_count numeric check (sold_count >= 0 and sold_count < 'Infinity'),
  position_count numeric check (position_count >= 0 and position_count < 'Infinity'),

  constraint ingest_events_counts_together
    check ((sold_count is null) = (position_count is null)),
  -- Target of the foreign keys that keep a row's Caller the event's Caller.
  constraint ingest_events_id_caller_key unique (id, caller_id)
);

-- For the worker, which resumes from the newest event RelayDesk dated.
create index ingest_events_occurred_at_idx
  on public.ingest_events (occurred_at desc nulls last);
-- Activity pages, for everyone and per Caller. The id settles equal times, so
-- that paging never skips or repeats a row.
create index ingest_events_listed_at_idx on public.ingest_events (listed_at, id);
create index ingest_events_caller_listed_at_idx on public.ingest_events (caller_id, listed_at, id);
-- For moving a signal to another Caller.
create index ingest_events_signal_idx
  on public.ingest_events (signal_id) where signal_id is not null;
-- The stale-ingest alert reads the newest capture once a minute. It cannot use
-- occurred_at: an event with no readable time still proves ingest is alive.
create index ingest_events_captured_at_idx
  on public.ingest_events (captured_at desc);

create table public.ingest_verdicts (
  ingest_event_id uuid primary key references public.ingest_events (id) on delete cascade,
  -- Null until judged.
  disposition text check (disposition in ('callout', 'not_callout', 'failed', 'missed')),
  -- Why, as a stable code from the mapper ('invalid_alert', 'missing_contract',
  -- 'missing_caller' for an entry that does not name its signal,
  -- 'renamed_to_test' for one on a test signal that has a Caller, ...), for
  -- counting and filtering. No fixed list: a code missing from one would block
  -- the verdict, and new ones are expected.
  code text check (code <> ''),
  -- Why, in words an operator can act on.
  reason text,
  -- The ticker of an entry we could not trade, in capitals. The trader fills it
  -- with the verdict, from the item's symbol: a later exit that names only this
  -- ticker may mean the trade we missed, and raw can be cleared by then. Null
  -- when the item has none we can read, for a callout, where parse has it, and
  -- for an exit: that is not a trade we missed, and must not flag others.
  ticker text check (ticker = upper(btrim(ticker)) and ticker <> ''),
  -- The contract a flagged exit names, saved by the trader with the verdict: the
  -- missed-exit notice shows it, and raw can be cleared by then. symbol and
  -- option as in trades.order_payload; what could not be read is left out.
  exit_contract jsonb check (jsonb_typeof(exit_contract) = 'object'),
  -- When the operator cleared a failed entry, or an exit without a Caller, by
  -- hand. Ends its alert, and the flagging of later exits that name only the
  -- entry's ticker (README, "Flow").
  acknowledged_at timestamptz,
  -- Shape of Callout in server/src/shared/types.ts.
  parse jsonb,
  -- Claim: taken atomically by the trader instance judging the event, so two
  -- instances never both plan its work. claimed_by stays as a record afterwards.
  claimed_at timestamptz,
  claimed_by text,
  -- Set in the transaction that saves the verdict and every account's work row:
  -- it means "planned", not "traded". An event is untouched or fully planned.
  processed_at timestamptz,

  -- CASE, because a CHECK passes on null: with `disposition = 'callout' and ...`
  -- a pending row (disposition null) could carry a parse. jsonb_typeof refuses
  -- a JSON null, which IS NOT NULL lets through.
  constraint ingest_verdicts_parse_iff_callout check (
    case when disposition = 'callout'
      then coalesce(jsonb_typeof(parse) = 'object', false)
      else parse is null
    end
  ),
  -- A buy may lack a price only when the mapper says so on purpose, and never
  -- as a market order. ->> reads a JSON null as null, so it counts as no price.
  constraint ingest_verdicts_unpriced_buy_is_marked check (
    case when parse ->> 'action' = 'buy' and parse ->> 'limitPrice' is null
      then coalesce(parse -> 'unpriced' = 'true'::jsonb and parse ->> 'orderType' = 'limit', false)
      else true
    end
  ),
  constraint ingest_verdicts_reason_when_not_traded
    check (disposition is null or disposition not in ('failed', 'missed') or reason is not null),
  constraint ingest_verdicts_code_when_failed
    check (disposition is distinct from 'failed' or code is not null),
  constraint ingest_verdicts_processed_is_judged
    check (processed_at is null or disposition is not null),
  constraint ingest_verdicts_claim_has_owner
    check (claimed_at is null or claimed_by is not null)
);

create index ingest_verdicts_pending_idx
  on public.ingest_verdicts (ingest_event_id) where processed_at is null;
-- The alerts that wait for the operator, and the entries that flag a ticker-only exit.
create index ingest_verdicts_unacknowledged_idx
  on public.ingest_verdicts (code, ticker) where disposition = 'failed' and acknowledged_at is null;

-- Keeps the queue a small partial index instead of an anti-join over every
-- event ever captured. Does not fire for a duplicate skipped by ON CONFLICT.
create function public.ingest_events_open_verdict()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  insert into public.ingest_verdicts (ingest_event_id) values (new.id);
  return null;
end;
$$;

create trigger ingest_events_open_verdict
  after insert on public.ingest_events
  for each row execute function public.ingest_events_open_verdict();

create function public.ingest_events_set_caller()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.caller_id := (select caller_id from public.caller_signals where signal_id = new.signal_id);
  return new;
end;
$$;

create trigger ingest_events_set_caller
  before insert on public.ingest_events
  for each row execute function public.ingest_events_set_caller();

-- Correcting which Caller a signal belongs to is one update of caller_signals.
-- Its stored events follow, and their trades and notices with them, or an exit posted from now on would miss what was bought before.
-- The same happens when a signal gets its Caller after its first events. No trade
-- starts from this: verdicts stay as they are, and an event still waiting for
-- one is judged by its age like any other (README, "Callers and their signals").
-- But the holders are told of the exits that had no Caller when judged.
create function public.caller_signals_move_events()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  exits_without_caller uuid[];
  exit_event_id uuid;
begin
  -- Waits for events being stored or judged right now, which may have read the
  -- old Caller, and holds back new ones until this commits.
  lock table public.ingest_events in share row exclusive mode;
  exits_without_caller := array(
    select event.id
      from public.ingest_events event
      join public.ingest_verdicts verdict on verdict.ingest_event_id = event.id
     where event.signal_id = new.signal_id and event.caller_id is null
       and verdict.disposition = 'failed' and verdict.code = 'exit_unmatched'
     order by event.listed_at, event.id);
  -- In id order and before the events, as sales do, so the two cannot deadlock.
  perform 1 from public.trades
    where ingest_event_id in (select id from public.ingest_events where signal_id = new.signal_id)
    order by id for no key update;
  set constraints public.trades_event_caller_fkey deferred;
  update public.ingest_events set caller_id = new.caller_id
   where signal_id = new.signal_id and caller_id is distinct from new.caller_id;
  update public.trades set caller_id = new.caller_id
   where ingest_event_id in (select id from public.ingest_events where signal_id = new.signal_id)
     and caller_id is distinct from new.caller_id;
  set constraints public.trades_event_caller_fkey immediate;
  foreach exit_event_id in array exits_without_caller loop
    perform public.open_missed_exit_notices(exit_event_id);
  end loop;
  return null;
end;
$$;

create trigger caller_signals_new_row
  after insert on public.caller_signals
  for each row when (new.caller_id is not null)
  execute function public.caller_signals_move_events();
-- Not when a signal loses its Caller: what was bought from it keeps them, so
-- that their exits still close it.
create trigger caller_signals_moved
  after update of caller_id on public.caller_signals
  for each row when (new.caller_id is not null and new.caller_id is distinct from old.caller_id)
  execute function public.caller_signals_move_events();

-- Exactly one row, which the worker updates.
create table public.ingest_status (
  only_row boolean primary key default true check (only_row),
  -- The last successful READ of RelayDesk's activity; null before the first. A
  -- connected socket does not count: only reads store events. Never goes back,
  -- and is never later than now, which would hide a dead worker.
  last_checked_at timestamptz,
  -- While catching up after an outage: the time being read back to, and how far
  -- back the reading has got. Both null otherwise.
  catch_up_from timestamptz,
  catch_up_reached timestamptz
);

create function public.ingest_status_keep_newest_check()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.last_checked_at := greatest(
    old.last_checked_at,
    case when new.last_checked_at is not null then least(new.last_checked_at, now()) end);
  return new;
end;
$$;

create trigger ingest_status_keep_newest_check
  before insert or update on public.ingest_status
  for each row execute function public.ingest_status_keep_newest_check();

insert into public.ingest_status default values;

-- A period whose events were never read, exits included. The worker saves the
-- gap BEFORE the events that follow it: a restart resumes from the newest
-- stored event, so in the other order a crash would hide the gap. A restart
-- saves the same gap again, so it upserts on started_at (README, "Flow").
create table public.ingest_gaps (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null unique,
  ended_at timestamptz not null,
  reason text not null check (reason in ('limit_reached', 'history_ended')),
  created_at timestamptz not null default now(),
  -- The operator is alerted until this is set.
  acknowledged_at timestamptz,
  constraint ingest_gaps_ends_after_start check (ended_at >= started_at)
);

alter table public.ingest_events enable row level security;
alter table public.ingest_verdicts enable row level security;
alter table public.ingest_status enable row level security;
alter table public.ingest_gaps enable row level security;
