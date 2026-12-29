-- ingest_events and ingest_verdicts: what RelayDesk sent, and what we made of it.
-- ingest_status and ingest_gaps: whether we are still hearing from RelayDesk,
-- and the periods we never read.
--
-- The RelayDesk worker inserts events and writes status and gaps. The trader
-- only updates verdicts. Every event gets a pending verdict in the same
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
  -- Null when the payload named no Caller we could identify. Nobody can follow
  -- a null, so such an event never trades.
  caller_id uuid references public.callers (id),
  -- The author's name as sent, for the feed. Display only.
  caller_label text,
  -- The whole payload, untouched. The other RelayDesk fields get columns once
  -- a real capture confirms their names; they can be backfilled from here.
  -- Always set on insert. Nullable so that the payload behind a trade, whose
  -- event cannot be deleted, can still be cleared later.
  raw jsonb check (jsonb_typeof(raw) = 'object'),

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
-- The stale-ingest alert reads the newest capture once a minute. It cannot use
-- occurred_at: an event with no readable time still proves ingest is alive.
create index ingest_events_captured_at_idx
  on public.ingest_events (captured_at desc);

create table public.ingest_verdicts (
  ingest_event_id uuid primary key references public.ingest_events (id) on delete cascade,
  -- Null until judged.
  disposition text check (disposition in ('callout', 'not_callout', 'failed', 'missed')),
  -- Why, as a stable code from the mapper ('invalid_alert', 'missing_contract',
  -- ...), for counting and filtering. No fixed list: a code missing from one
  -- would block the verdict, and new ones are expected.
  code text check (code <> ''),
  -- Why, in words an operator can act on.
  reason text,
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

-- Exactly one row, which the worker updates.
create table public.ingest_status (
  only_row boolean primary key default true check (only_row),
  -- The last successful READ of RelayDesk's activity; null before the first. A
  -- connected socket does not count: only reads store events.
  last_checked_at timestamptz,
  -- While catching up after an outage: the time being read back to, and how far
  -- back the reading has got. Both null otherwise.
  catch_up_from timestamptz,
  catch_up_reached timestamptz
);
insert into public.ingest_status default values;

-- A period whose events were never read, exits included. The worker saves the
-- gap BEFORE the events that follow it: a restart resumes from the newest
-- stored event, so in the other order a crash would hide the gap.
create table public.ingest_gaps (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null,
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
