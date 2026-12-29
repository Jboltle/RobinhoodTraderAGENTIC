-- trades: one decision per Callout per account, plus the exits we start ourselves.

create table public.trades (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  account_id uuid not null,

  -- What caused the row: exactly one of these. system_key is for decisions no
  -- event caused, such as Max Loss closes ('max-loss:...') and broker stop
  -- fills ('stop:<order id>').
  ingest_event_id uuid references public.ingest_events (id),
  system_key text,

  -- DecisionKind in server/src/shared/types.ts. Keep the two in step: a kind
  -- missing here fails the insert after the order has reached the broker.
  kind text not null check (kind in (
    'not_callout', 'parser_error', 'risk_rejected', 'pending_approval', 'rejected',
    'submitted', 'execution_failed', 'missed', 'max_loss_exit'
  )),
  -- RejectionCode in server/src/shared/types.ts. Unchecked for the same reason.
  code text,
  reason text not null,
  ticker text,
  action text check (action in ('buy', 'sell')),
  -- SubmittedOrder in server/src/shared/types.ts, kept current by the fill monitor.
  order_payload jsonb,
  -- When the user approved or rejected a pending trade.
  approved_at timestamptz,
  "timestamp" timestamptz not null default now(),

  -- No ON DELETE action: an account that has trades cannot be deleted, because
  -- its filled buys are the lots a later sell is sized from. Deleting the user
  -- still removes both.
  constraint trades_account_owner_fkey
    foreign key (account_id, user_id) references public.accounts (id, user_id),
  constraint trades_one_cause check (num_nonnulls(ingest_event_id, system_key) = 1),
  -- The backstop behind the verdict claim: one decision per account per cause.
  constraint trades_account_event_key unique (account_id, ingest_event_id),
  constraint trades_account_system_key unique (account_id, system_key)
);

-- Newest-first history, and the daily trade count.
create index trades_account_timestamp_idx
  on public.trades (account_id, "timestamp" desc);
-- The per-ticker cooldown.
create index trades_account_ticker_timestamp_idx
  on public.trades (account_id, ticker, "timestamp" desc);

alter table public.trades enable row level security;
