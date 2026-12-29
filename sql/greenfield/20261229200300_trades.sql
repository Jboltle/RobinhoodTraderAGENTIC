-- trades: one decision per Callout per account, plus the exits we start ourselves.
-- exit_lots: which purchases each sell closes.
--
-- Nothing here looks at Following, on purpose: an account that unfollowed a
-- Caller must still be able to close what it bought from them. That entries are
-- for followers only is a fan-out rule (README, "Who trades").

create table public.trades (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  account_id uuid not null,

  -- What caused the row: exactly one of these. system_key is for decisions no
  -- event caused: Max Loss closes ('max-loss:...'), own-target sells
  -- ('ladder:...') and broker stop fills ('stop:<order id>').
  ingest_event_id uuid,
  system_key text,
  -- Whose Callout it was: always the event's own Caller, null exactly when no
  -- event caused the row. On a buy, this is whose purchase it is.
  caller_id uuid,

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
  constraint trades_event_caller_fkey
    foreign key (ingest_event_id, caller_id) references public.ingest_events (id, caller_id),
  constraint trades_caller_iff_event
    check ((ingest_event_id is null) = (caller_id is null)),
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
-- Fan-out of an exit: every account that bought from this Caller.
create index trades_caller_entries_idx
  on public.trades (caller_id, account_id) where action = 'buy';

-- One row per purchase a sell closes. A purchase is a buy row in trades, for
-- options and stocks alike. What is still open of one is its filled quantity
-- minus the links from sells whose order is alive or filled.
create table public.exit_lots (
  exit_trade_id uuid not null references public.trades (id) on delete cascade,
  entry_trade_id uuid not null references public.trades (id) on delete cascade,
  quantity numeric not null check (quantity > 0),
  -- The trim_levels gain that triggered the sale, when an own target did.
  gain_pct numeric,
  primary key (exit_trade_id, entry_trade_id)
);

create index exit_lots_entry_trade_idx on public.exit_lots (entry_trade_id);

-- A sell may only close purchases of its own account, and a copied sell only
-- purchases made from the same Caller. Exits we start ourselves (caller_id
-- null) may close any Caller's purchases.
create function public.exit_lots_check_link()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  exit_trade public.trades;
  entry_trade public.trades;
begin
  select * into exit_trade from public.trades where id = new.exit_trade_id;
  select * into entry_trade from public.trades where id = new.entry_trade_id;
  -- A missing trade is the foreign keys' to refuse.
  if exit_trade.id is null or entry_trade.id is null then
    return new;
  end if;

  if exit_trade.action is distinct from 'sell' or entry_trade.action is distinct from 'buy' then
    raise exception 'an exit lot must link a sell to a buy'
      using errcode = 'check_violation', constraint = 'exit_lots_sell_closes_buy';
  end if;
  if exit_trade.account_id <> entry_trade.account_id then
    raise exception 'an exit cannot close another account''s purchase'
      using errcode = 'check_violation', constraint = 'exit_lots_same_account';
  end if;
  if exit_trade.caller_id is not null and exit_trade.caller_id <> entry_trade.caller_id then
    raise exception 'a copied exit cannot close a purchase from another Caller'
      using errcode = 'check_violation', constraint = 'exit_lots_same_caller';
  end if;
  if new.quantity > coalesce((entry_trade.order_payload ->> 'quantity')::numeric, 0) then
    raise exception 'an exit cannot close more than the purchase'
      using errcode = 'check_violation', constraint = 'exit_lots_within_entry';
  end if;
  return new;
end;
$$;

create trigger exit_lots_check_link
  before insert or update on public.exit_lots
  for each row execute function public.exit_lots_check_link();

-- A copied sell is sized from its linked purchases, never from the position: a
-- waiting or sent order must be covered by its links exactly. Checked at
-- commit, so the row and its links go in one transaction. That transaction must
-- commit BEFORE the order is sent, or a refusal here would lose the record of a
-- sale that already happened.
create function public.trades_check_copied_exit()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  checked_id uuid;
  copied_exit public.trades;
  linked numeric;
begin
  if tg_table_name = 'trades' then
    checked_id := new.id;
  elsif tg_op = 'DELETE' then
    checked_id := old.exit_trade_id;
  else
    checked_id := new.exit_trade_id;
  end if;

  select * into copied_exit from public.trades
   where id = checked_id and action = 'sell' and caller_id is not null
     and kind in ('pending_approval', 'submitted');
  if not found then
    return null;
  end if;

  select coalesce(sum(quantity), 0) into linked
    from public.exit_lots where exit_trade_id = checked_id;
  if linked is distinct from (copied_exit.order_payload ->> 'quantity')::numeric then
    raise exception 'copied exit % sells %, but its linked purchases cover %',
      checked_id, coalesce(copied_exit.order_payload ->> 'quantity', 'an unknown quantity'), linked
      using errcode = 'check_violation', constraint = 'trades_copied_exit_covered';
  end if;
  return null;
end;
$$;

create constraint trigger trades_check_copied_exit
  after insert or update on public.trades
  deferrable initially deferred
  for each row execute function public.trades_check_copied_exit();

create constraint trigger exit_lots_check_copied_exit
  after insert or update or delete on public.exit_lots
  deferrable initially deferred
  for each row execute function public.trades_check_copied_exit();

alter table public.trades enable row level security;
alter table public.exit_lots enable row level security;
