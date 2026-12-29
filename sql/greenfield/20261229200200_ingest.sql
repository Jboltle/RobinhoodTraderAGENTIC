-- ingest_events and ingest_verdicts: what RelayDesk sent, and what we made of it.
--
-- The RelayDesk worker only inserts events. The trader only updates verdicts.
-- Every event gets a pending verdict in the same transaction, and the pending
-- verdicts are the trader's work queue. There is no messages table.

create table public.ingest_events (
  id uuid primary key default gen_random_uuid(),
  -- One id per EVENT, and the idempotency guard: the WebSocket and the REST
  -- backup deliver the same events, and the worker inserts with ON CONFLICT
  -- (external_id) DO NOTHING. If RelayDesk reuses an alert's id for its later
  -- updates, the worker must add what tells them apart, or the updates are lost.
  external_id text not null unique check (external_id <> ''),
  -- RelayDesk's own time for the event, never ours: staleness is judged on it.
  -- Null when the payload had no readable time. Such an event is kept but must
  -- be judged 'failed', because its age is unknown.
  occurred_at timestamptz,
  captured_at timestamptz not null default now(),
  -- Null when the payload named no Caller we could identify. Nobody can follow
  -- a null, so such an event never trades.
  caller_id uuid references public.callers (id),
  -- The author's name as sent, for the feed. Display only.
  caller_label text,
  -- The whole payload, untouched. The other RelayDesk fields get columns once
  -- a real capture confirms their names; they can be backfilled from here.
  raw jsonb not null,

  -- Target of the foreign key that keeps a trade's Caller the event's Caller.
  constraint ingest_events_id_caller_key unique (id, caller_id)
);

-- NULLS LAST: descending order would otherwise put events with no time first.
create index ingest_events_occurred_at_idx
  on public.ingest_events (occurred_at desc nulls last);
create index ingest_events_caller_occurred_at_idx
  on public.ingest_events (caller_id, occurred_at desc nulls last);
-- The stale-ingest alert reads the newest capture once a minute. It cannot use
-- occurred_at: an event with no readable time still proves ingest is alive.
create index ingest_events_captured_at_idx
  on public.ingest_events (captured_at desc);

create table public.ingest_verdicts (
  ingest_event_id uuid primary key references public.ingest_events (id) on delete cascade,
  -- Null until judged.
  disposition text check (disposition in ('callout', 'not_callout', 'failed', 'missed')),
  -- Why, as a stable code from the mapper ('invalid_alert', ...), for counting
  -- and filtering. No fixed list: a code missing from one would block the
  -- verdict, and new ones are expected.
  code text check (code <> ''),
  -- Why, in words an operator can act on.
  reason text,
  -- Shape of Callout in server/src/shared/types.ts.
  parse jsonb,
  -- Claim: taken atomically by the trader instance handling the event, so two
  -- instances never both fan it out. claimed_by stays as a record afterwards.
  claimed_at timestamptz,
  claimed_by text,
  -- Set only after fan-out finished. A disposition without processed_at marks
  -- a crash mid fan-out: finish the mark, never fan out again.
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

alter table public.ingest_events enable row level security;
alter table public.ingest_verdicts enable row level security;
