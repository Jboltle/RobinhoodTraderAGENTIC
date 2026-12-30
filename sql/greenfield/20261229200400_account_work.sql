-- account_work: what each brokerage account still has to do about an event.
-- missed_exit_notices: "this may have been an exit, check it". An exit we cannot
-- match to one trade is never sold by itself and never dropped: it lands here.
-- missing_prices: contracts Max Loss cannot judge, because no price comes in.

-- One row per account in scope, saved with the verdict (README, "Flow"). Two
-- accounts of one login are two rows. Accounts never wait for each other; one
-- account's rows run one at a time, in event order.
create table public.account_work (
  ingest_event_id uuid not null references public.ingest_events (id) on delete cascade,
  account_id uuid not null references public.accounts (id) on delete cascade,
  -- 'waiting' covers claimed and retrying work. The other three are final:
  -- 'cancelled' is a buy that its Caller's own Trim or Sell overtook before it
  -- was sent (a "Close or trim" update does not cancel one), and
  -- 'needs_review' could not be settled and the user must check.
  state text not null default 'waiting'
    check (state in ('waiting', 'done', 'cancelled', 'needs_review')),
  -- Taken atomically. An expired claim can be taken over: what the last holder
  -- did is told by whether a trades row exists for the same account and event.
  claimed_by text,
  claim_expires_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),

  primary key (ingest_event_id, account_id),
  constraint account_work_claim_expires
    check ((claimed_by is null) = (claim_expires_at is null))
);

create index account_work_waiting_idx
  on public.account_work (account_id, ingest_event_id) where state = 'waiting';
-- One at a time: a second trader cannot claim another row of the same account.
create unique index account_work_one_claim_uidx
  on public.account_work (account_id) where state = 'waiting' and claimed_by is not null;

create table public.missed_exit_notices (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts (id) on delete cascade,
  caller_id uuid not null references public.callers (id),
  -- The newest message it is about. Null when only a gap opened it.
  latest_event_id uuid,
  -- The gap that opened it, or joined it: events in it were never read.
  ingest_gap_id uuid references public.ingest_gaps (id),
  message_count integer not null default 0 check (message_count >= 0),
  opened_at timestamptz not null default now(),
  -- Set by "Mark as checked", or when nothing from that Caller is held any more.
  closed_at timestamptz,

  -- An open notice keeps its event: deleting the event clears the link, and the
  -- check below refuses that. A closed one lets old events go.
  constraint missed_exit_notices_event_caller_fkey
    foreign key (latest_event_id, caller_id) references public.ingest_events (id, caller_id)
    on update cascade on delete set null (latest_event_id),
  constraint missed_exit_notices_open_has_cause
    check (closed_at is not null or num_nonnulls(latest_event_id, ingest_gap_id) > 0)
);

-- At most one open per account and Caller. Also what Needs attention counts.
create unique index missed_exit_notices_one_open_uidx
  on public.missed_exit_notices (account_id, caller_id) where closed_at is null;
create index missed_exit_notices_event_idx
  on public.missed_exit_notices (latest_event_id);

-- Tells every account that holds a purchase in the ticker an exit names, which
-- copies its Caller's exits and was called before it. An exit without a readable
-- ticker may mean any of them. For possible exits we could not match, each once:
-- by the trader with the verdict, or by caller_signals_move_events when the
-- signal gets its Caller after the verdicts.
create function public.open_missed_exit_notices(variadic exit_event_ids uuid[])
  returns void
  language plpgsql
  set search_path = ''
as $$
begin
  -- A signal that is getting its Caller right now does not see an uncommitted
  -- verdict, nor the verdict its Caller. This makes one wait for the other, and
  -- the statement below reads after that, so whichever is second opens them.
  lock table public.ingest_events in row exclusive mode;
  insert into public.missed_exit_notices (account_id, caller_id, latest_event_id, message_count)
  select purchase.account_id, exit_event.caller_id,
         -- An exit dated ahead counts from when we got it, or it would hide newer ones.
         (array_agg(exit_event.id
            order by least(exit_event.listed_at, exit_event.captured_at) desc, exit_event.id desc))[1],
         count(distinct exit_event.id)
    from public.ingest_events exit_event
    join public.ingest_verdicts verdict on verdict.ingest_event_id = exit_event.id
    join public.trades purchase on purchase.caller_id = exit_event.caller_id and purchase.action = 'buy'
    join public.ingest_events entry on entry.id = purchase.ingest_event_id
   where exit_event.id = any (exit_event_ids)
     and verdict.disposition = 'failed'
     and coalesce(upper(btrim(purchase.ticker)) = upper(btrim(verdict.exit_contract ->> 'symbol')), true)
     -- An entry dated ahead counts from when we got it too, or an exit posted
     -- before that date would tell nobody.
     and least(entry.listed_at, entry.captured_at) < exit_event.listed_at
     -- Unknown counts as held, and so does an order that may still fill.
     and (purchase.open_quantity > 0 or purchase.open_quantity is null or public.purchase_may_still_fill(purchase))
     -- Compared as text: a damaged date must not stop a signal from being saved.
     and coalesce(purchase.order_payload -> 'option' ->> 'expiration'
                    >= to_char(now() at time zone 'America/New_York', 'YYYY-MM-DD'), true)
     and public.purchase_copies_exits(purchase)
   group by purchase.account_id, exit_event.caller_id
   order by purchase.account_id
  on conflict (account_id, caller_id) where closed_at is null do update
    set message_count = missed_exit_notices.message_count + excluded.message_count,
        latest_event_id = case
          when (select least(listed_at, captured_at) from public.ingest_events where id = missed_exit_notices.latest_event_id)
             > (select least(listed_at, captured_at) from public.ingest_events where id = excluded.latest_event_id)
          then missed_exit_notices.latest_event_id
          else excluded.latest_event_id
        end;
end;
$$;

-- Contracts that Max Loss watches and gets no price for. By account and contract,
-- not by purchase: it also watches contracts with no recorded purchase.
create table public.missing_prices (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts (id) on delete cascade,
  -- As in the purchases' order_payload. option is null for stock.
  symbol text not null check (symbol <> ''),
  option jsonb check (jsonb_typeof(option) = 'object'),
  -- The first check without a price, in market hours.
  since timestamptz not null default now(),
  -- When the user was told: after 2 minutes. Needs attention lists these.
  told_at timestamptz,
  constraint missing_prices_told_after_since check (told_at >= since),
  constraint missing_prices_contract_key unique nulls not distinct (account_id, symbol, option)
);

create index missing_prices_told_idx
  on public.missing_prices (account_id) where told_at is not null;

alter table public.missing_prices enable row level security;
alter table public.account_work enable row level security;
alter table public.missed_exit_notices enable row level security;
