-- trades: one decision per Callout per account, plus the exits we start ourselves.
-- exit_lots: which purchases each sell closes.
-- caller_positions: what a Caller's trims carry over, for each contract.
-- caller_trims: what each of a Caller's trims did to each position.
--
-- MAX LOSS COMES FIRST. Nothing below may refuse or hold up a Max Loss sale:
-- the checks on sells leave it out (sale_is_checked), a bad Max Loss link is
-- dropped instead of refused, and saving one never waits for a purchase another
-- sale has locked. Its sales are counted, never judged.
--
-- Nothing here looks at Following, on purpose: an account that unfollowed a
-- Caller must still be able to close what it bought from them. That entries are
-- for followers only is a fan-out rule (README, "Who trades").

create table public.trades (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  account_id uuid not null,

  -- What caused the row: exactly one of these. system_key is for decisions no
  -- event caused, and the same key can never be used for a second sale:
  --   max-loss:<purchase id>:<trading day in New York>:<number>, with the
  --     contract when no purchase is recorded
  --   exit-rest:<event id>:<purchase id>, for what a copied exit left behind
  --   <exit>:<purchase id>:<trading day>:<number>, for each own exit. A
  --     target is named by its gain, target-50, so that each has its own key
  --   manual:<request id>, for a Close or Trim button
  -- A further try of an exit-rest or manual sale, once the one before it has
  -- ended, is a new row with the same key and ':2' at the end, then ':3'.
  -- 'max-loss' is read by sale_is_checked and its purchase id by
  -- max_loss_purchase, so that format must not change, and a key must never
  -- start with text that came from the browser.
  ingest_event_id uuid,
  system_key text,
  -- Whose Callout it was: always the event's own Caller, null exactly when no
  -- event caused the row. On a buy, this is whose purchase it is.
  caller_id uuid,

  -- DecisionKind in server/src/shared/types.ts, plus 'sending': saved, and the
  -- broker's answer not known yet. The order MAY exist, so it counts as working
  -- and is looked up by client_order_id. It is sent again only under that same
  -- id, by Max Loss or once the user approves (not_found_at).
  kind text not null check (kind in (
    'not_callout', 'parser_error', 'risk_rejected', 'pending_approval', 'rejected',
    'sending', 'submitted', 'execution_failed', 'missed', 'max_loss_exit'
  )),
  -- RejectionCode in server/src/shared/types.ts. No fixed list, so that a new
  -- code cannot lose a decision. With kind 'risk_rejected': 'no_stated_price'
  -- (the account skips callouts with no price), 'no_quote' (it buys them, but
  -- no usable live price, or no price step within the slippage; without a live
  -- price an account that asks first waits instead), 'trading_off',
  -- 'risky_blocked', 'risky_over_limit' and 'max_loss_required'. A waiting buy
  -- ended for the user says why: 'unfollowed', 'caller_exited' or 'trading_off'.
  -- 'replaced' is a waiting trim whose shares moved to a newer sale.
  -- 'blocked_by_user_buy' is the latest try of a closing sale, Max Loss included,
  -- that is blocked by a buy the user placed at the broker themselves. Once that
  -- is over it becomes 'was_blocked_by_user_buy'. The sale can have been refused
  -- or still be working, so neither says anything about what was sold.
  code text,
  reason text not null,
  ticker text,
  action text check (action in ('buy', 'sell')),
  -- SubmittedOrder in server/src/shared/types.ts, kept current by the fill
  -- monitor. budgetUsd in it caps what an approval may spend. createdAt is when
  -- the broker created the order and firstFilledAt when it first filled, both
  -- only ever the broker's times. filledAt is when it last filled, also when it
  -- filled only in part (README, "The times of an order"). cancelledFor, on a
  -- buy, is why we cancelled it (README, "Who trades"). countedPurchaseIds, on a
  -- sale, are purchases it took no contracts from (README, "Linking sales to a buy").
  order_payload jsonb,
  -- OUR id for the order, given to the broker when sending. Known before the
  -- order exists, so a send with no answer can be looked up. Max Loss supplies
  -- one it can work out again without this database.
  client_order_id text default gen_random_uuid(),
  -- When it was FIRST sent. "The broker does not know it" proves nothing until
  -- some time after the last send, which is resent_at once that is set.
  sent_at timestamptz,
  -- Set when repeated lookups found no trace of a 'sending' order. It may still
  -- arrive, so the row stays 'sending' and a sale keeps its contracts. On a
  -- sale it means: ask the user whether to send it again, unless they declined.
  -- Cleared by whoever sends it again, so only one request can. A buy is never
  -- sent again: the trader keeps looking until the order turns up or the
  -- contract has expired, and until then the buy is nothing to sell.
  not_found_at timestamptz,
  -- Buys only: broker order ids that could have been this buy, and that the user
  -- said are not ours. They are not offered again.
  orders_not_ours text[] not null default '{}',
  -- Buys only: the Caller's last Sell from the time this buy was "not found". It
  -- is still to be made up for, by a sale that cannot be sized until the buy's
  -- order has ended. Cleared in the transaction that saves that sale.
  missed_sell_event_id uuid references public.ingest_events (id),
  -- When the same order was last sent again. While set, a refusal by the broker
  -- frees nothing: it says nothing about the earlier send.
  resent_at timestamptz,
  -- When the user declined to send it again. The contracts stay taken.
  resend_declined_at timestamptz,
  -- Set when the broker could not settle a 'sending' order: the user must check.
  needs_review_at timestamptz,
  -- Buys only, and set by trigger alone: what is still held of this purchase,
  -- by our records. NULL while the broker has not told us what filled, which
  -- must never be read as "nothing to sell".
  open_quantity numeric,
  -- Buys only: the highest price seen since the fill, saved BEFORE a stop is
  -- worked out from it, so that a restart cannot loosen a stop.
  peak_price numeric,
  -- Buys only: the exit rules this purchase keeps, whatever the settings say
  -- now. Null, the normal case, means the current settings. When set it is
  -- complete. Off is written as 0; a null inside it also means off, not "look
  -- further".
  exit_rules jsonb,
  -- Sells only: which exit sold. Null for a sale made outside this app.
  exit_reason text,
  -- When the user approved or rejected a pending trade.
  approved_at timestamptz,
  "timestamp" timestamptz not null default now(),

  -- No ON DELETE action: an account that has trades cannot be deleted, because
  -- its filled buys are the lots a later sell is sized from. Deleting the user
  -- still removes both.
  constraint trades_account_owner_fkey
    foreign key (account_id, user_id) references public.accounts (id, user_id),
  constraint trades_event_caller_fkey
    foreign key (ingest_event_id, caller_id) references public.ingest_events (id, caller_id)
    -- For moving a signal (caller_signals_move_events). Not ON UPDATE CASCADE:
    -- that writes ingest_event_id too, a key column, and so locks purchases in a
    -- way that a Max Loss sale has to wait for.
    deferrable initially immediate,
  constraint trades_caller_iff_event
    check ((ingest_event_id is null) = (caller_id is null)),
  constraint trades_one_cause check (num_nonnulls(ingest_event_id, system_key) = 1),
  -- One decision per account per cause. The order is sent only by whoever
  -- inserted the row, so this is also what stops a second order.
  constraint trades_account_event_key unique (account_id, ingest_event_id),
  constraint trades_account_system_key unique (account_id, system_key),
  constraint trades_account_client_order_key unique (account_id, client_order_id),
  constraint trades_copied_order_has_id
    check (ingest_event_id is null or kind <> 'sending' or client_order_id is not null),
  constraint trades_exit_rules_on_buys_complete check (
    exit_rules is null or coalesce(
      action = 'buy' and jsonb_typeof(exit_rules) = 'object'
        and exit_rules ?& array[
          'exitMode', 'closeOrTrimPct', 'trimLevels', 'maxLossPct', 'maxLossUsd',
          'breakevenAfterTarget', 'progressiveStop', 'trailingStopPct', 'trailingStart',
          'timeStopMinutes', 'timeStopAtMinute', 'endOfDayCloseMinutes'],
      false)
  ),
  constraint trades_peak_price_on_buys check (
    peak_price is null
      or coalesce(action = 'buy' and peak_price >= 0 and peak_price < 'Infinity', false)
  ),
  constraint trades_orders_not_ours_on_buys check (
    orders_not_ours = '{}'
      or coalesce(action = 'buy' and array_position(orders_not_ours, null) is null, false)
  ),
  constraint trades_missed_sell_on_buys check (
    missed_sell_event_id is null or coalesce(action = 'buy', false)
  ),
  -- Leaves Max Loss out, by the same test as sale_is_checked: a wrong label
  -- must not cost its record.
  constraint trades_exit_reason_on_sells check (
    exit_reason is null
      or kind = 'max_loss_exit'
      or coalesce(system_key like 'max-loss%', false)
      or coalesce(action = 'sell' and exit_reason in (
           'caller', 'target', 'max_loss', 'breakeven', 'progressive', 'trailing',
           'time', 'end_of_day', 'manual', 'expired', 'exercised'), false)
  ),
  -- The last guard against buying at any price. The row is saved before the
  -- order is sent, so a refusal here means nothing is sent. A missing action
  -- counts as a buy.
  constraint trades_copied_buy_has_limit check (
    case when ingest_event_id is not null and action is distinct from 'sell'
          and kind in ('pending_approval', 'sending', 'submitted')
      then coalesce(
        order_payload ->> 'orderType' = 'limit'
          and ((jsonb_typeof(order_payload -> 'limitPrice') = 'number'
                and order_payload -> 'limitPrice' > '0'::jsonb)
            -- Neither the Caller nor the broker gave a price: it waits for a live
            -- one, and cannot be sent without it.
            or (kind = 'pending_approval'
                and order_payload -> 'limitFromQuote' = 'true'::jsonb
                and order_payload -> 'limitPrice' = 'null'::jsonb)),
        false)
      else true
    end
  ),
  -- A buy that waits without a price has no size yet either.
  constraint trades_copied_buy_has_size check (
    case when ingest_event_id is not null and action is distinct from 'sell'
          and kind in ('sending', 'submitted')
      then coalesce(
        jsonb_typeof(order_payload -> 'quantity') = 'number'
          and order_payload -> 'quantity' > '0'::jsonb,
        false)
      else true
    end
  )
);

-- One broker order is one row, or two purchases would both count its contracts.
-- Max Loss is left out, as everywhere: its answer is saved whatever it says.
create unique index trades_account_broker_order_uidx
  on public.trades (account_id, (order_payload ->> 'orderId'))
  where order_payload ->> 'orderId' <> ''
    and kind <> 'max_loss_exit' and (system_key is null or system_key not like 'max-loss%');
-- Newest-first history, and the daily trade count.
create index trades_account_timestamp_idx
  on public.trades (account_id, "timestamp" desc);
-- The per-ticker cooldown.
create index trades_account_ticker_timestamp_idx
  on public.trades (account_id, ticker, "timestamp" desc);
-- All outcomes of one event, and deleting old events: without it every deleted
-- event scans the whole table.
create index trades_ingest_event_idx on public.trades (ingest_event_id);
-- Who still holds something from a Caller, and what an account holds by Caller.
create index trades_open_by_caller_idx
  on public.trades (caller_id, account_id) where open_quantity > 0;
create index trades_open_by_account_idx
  on public.trades (account_id, caller_id) where open_quantity > 0;
-- Purchases whose fill is unknown: they may be held, so an exit includes them.
create index trades_unknown_fill_idx
  on public.trades (caller_id, account_id) where action = 'buy' and open_quantity is null;
-- Purchases whose order may still fill, even if nothing of them is open now.
create index trades_unsettled_idx
  on public.trades (caller_id, account_id)
  where action = 'buy' and kind in ('sending', 'submitted')
    and lower(order_payload ->> 'status') is distinct from 'filled';
-- Late buys with a Sell still to be made up for. Also for deleting old events.
create index trades_missed_sell_idx
  on public.trades (missed_sell_event_id) where missed_sell_event_id is not null;
-- Approvals waiting, for Needs attention.
create index trades_waiting_approval_idx
  on public.trades (account_id, "timestamp" desc) where kind = 'pending_approval';
-- Closing sales that the user's own buy blocks, for Needs attention.
create index trades_blocked_by_user_buy_idx
  on public.trades (account_id, "timestamp" desc) where code = 'blocked_by_user_buy';
-- Orders to look up at the broker after a crash or a timeout.
create index trades_sending_idx
  on public.trades (account_id) where kind = 'sending';

-- One row per purchase a sell closes. A purchase is a buy row in trades, for
-- options and stocks alike.
create table public.exit_lots (
  exit_trade_id uuid not null references public.trades (id) on delete cascade,
  entry_trade_id uuid not null references public.trades (id) on delete cascade,
  quantity numeric not null check (quantity > 0 and quantity < 'Infinity'),
  -- The gain of every own target this sale covers; one sale can cover several.
  -- A target listed here has sold, on later days too. All are listed, not only
  -- the highest, because a target the user adds below it later may still sell.
  gain_pcts numeric[],
  primary key (exit_trade_id, entry_trade_id)
);

create index exit_lots_entry_trade_idx on public.exit_lots (entry_trade_id);

-- A position is everything an account bought of one contract from one Caller and
-- that copies their exits. A trim sells its share of the whole position. The row
-- is made by the first trim and then stays: a new position in the same contract
-- starts at 0 again (trades_start_position). What is open is only in trades.
create table public.caller_positions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts (id) on delete cascade,
  caller_id uuid not null references public.callers (id),
  -- As in the purchases' order_payload. option is null for stock.
  symbol text not null check (symbol <> ''),
  option jsonb check (jsonb_typeof(option) = 'object'),
  -- The part of a contract the last trim could not sell, added to the next one.
  -- Without it, 25% of 3 contracts would never sell anything.
  trim_fraction numeric not null default 0 check (trim_fraction >= 0 and trim_fraction < 1),
  constraint caller_positions_contract_key unique nulls not distinct (account_id, caller_id, symbol, option),
  -- Target of the foreign key that keeps a trim on its own account's position.
  constraint caller_positions_id_account_key unique (id, account_id)
);

-- One row per message and account, saved with the sale, and also when the trim
-- sold nothing. A message names one contract, so the primary key is what stops it
-- from trimming a position twice. Which purchases a sale takes from is in
-- exit_lots.
create table public.caller_trims (
  ingest_event_id uuid not null references public.ingest_events (id) on delete cascade,
  account_id uuid not null,
  position_id uuid not null,
  -- close_or_trim_pct as it was then, a percentage of what was left.
  share_pct numeric not null check (share_pct > 0 and share_pct <= 100),
  -- What the position held when this trim was worked out: open in all purchases
  -- it reaches and, if this trim waits for approval, less what the waiting trims
  -- before it ask for. One that sells at once leaves those out of it: its share
  -- is of everything open. An unfilled rest does not count, so 0 means nothing
  -- was held and 1 that only the last contract was left. It may only go down:
  -- worked out again, a waiting trim must not count contracts that filled after it.
  held_before numeric not null check (held_before >= 0 and held_before < 'Infinity'),
  -- Its part of the sale; 0 when it was too small, or when at most one contract
  -- was held.
  -- Null while the sale waits for approval, which works it out again, and after
  -- the user rejected it.
  quantity numeric check (quantity >= 0 and quantity < 'Infinity'),
  -- What caller_positions.trim_fraction became, for showing. That column is what counts.
  -- Null together with quantity.
  fraction_kept numeric check (fraction_kept >= 0 and fraction_kept < 1),
  -- Null when nothing was sold. Changes when a newer trim replaces a waiting
  -- sale and takes over its trims.
  sale_id uuid references public.trades (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (ingest_event_id, account_id),
  constraint caller_trims_position_account_fkey
    foreign key (position_id, account_id) references public.caller_positions (id, account_id) on delete cascade,
  constraint caller_trims_worked_out_together check ((quantity is null) = (fraction_kept is null)),
  constraint caller_trims_within_held check (quantity <= held_before),
  constraint caller_trims_quantity_needs_sale
    check (sale_id is not null or coalesce(quantity = 0, false))
);

create index caller_trims_position_idx on public.caller_trims (position_id);
create index caller_trims_sale_idx on public.caller_trims (sale_id);

-- What the records say ---------------------------------------------------------

-- A number in an order, or null when it is missing or not a number. A plain cast
-- would raise on a damaged payload and take a Max Loss row down with it.
create function public.order_number(order_payload jsonb, field text)
  returns numeric
  language sql
  immutable
  set search_path = ''
as $$
  select case when jsonb_typeof(order_payload -> field) = 'number'
    then (order_payload ->> field)::numeric end;
$$;

-- The order ended without filling completely. TERMINAL_ORDER_STATES in
-- server/src/shared/types.ts, minus 'filled'.
create function public.order_is_dead(trade public.trades)
  returns boolean
  language sql
  immutable
  set search_path = ''
as $$
  select trade.kind = 'execution_failed'
      or coalesce(lower(trade.order_payload ->> 'status')
           in ('cancelled', 'canceled', 'rejected', 'failed', 'expired'), false);
$$;

-- The order of a purchase has not ended, so more may be held than is recorded.
create function public.purchase_may_still_fill(purchase public.trades)
  returns boolean
  language sql
  immutable
  set search_path = ''
as $$
  select purchase.kind in ('sending', 'submitted')
     and lower(purchase.order_payload ->> 'status') is distinct from 'filled'
     and not public.order_is_dead(purchase);
$$;

-- The sells the checks below apply to: all of them, except Max Loss. An exit
-- added later is then checked without touching this function.
create function public.sale_is_checked(sale public.trades)
  returns boolean
  language sql
  immutable
  set search_path = ''
as $$
  select sale.kind <> 'max_loss_exit' and coalesce(sale.system_key not like 'max-loss%', true);
$$;

-- What a purchase bought, or null while the broker has not said.
create function public.purchase_filled(purchase public.trades)
  returns numeric
  language sql
  immutable
  set search_path = ''
as $$
  select case
    when purchase.kind not in ('sending', 'submitted') then 0
    when public.order_number(purchase.order_payload, 'filledQuantity') > 0
      then public.order_number(purchase.order_payload, 'filledQuantity')
    when lower(purchase.order_payload ->> 'status') = 'filled'
      then public.order_number(purchase.order_payload, 'quantity')
    when public.order_is_dead(purchase) then 0
  end;
$$;

-- The purchase that a Max Loss key names, or null. Never raises: a key can hold
-- a contract instead, and a cast that fails would cost the sale its record.
create function public.max_loss_purchase(system_key text)
  returns uuid
  language sql
  immutable
  set search_path = ''
as $$
  select case
    when system_key like 'max-loss:%'
      and split_part(system_key, ':', 2) ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      then split_part(system_key, ':', 2)::uuid
  end;
$$;

-- Max Loss sales by the purchase they name, for sold_from_purchase.
create index trades_max_loss_purchase_idx
  on public.trades (public.max_loss_purchase(system_key)) where system_key like 'max-loss:%';

-- What sells have taken from a purchase. Every saved sell counts, including one
-- the broker has not answered: leaving those out is what lets two sells take
-- the same contracts. One waiting for approval takes nothing. One that ended
-- counts what it filled, given to its purchases oldest first. That can be less
-- than its links even when it filled completely: a sale sent again for fewer
-- contracts keeps the links of its first attempt until it is known which filled.
-- A Max Loss sale saved without links, because the purchase was locked, counts
-- against the purchase in its key. Otherwise another exit sells those contracts
-- again. From its first link on, only its links count.
create function public.sold_from_purchase(purchase_id uuid)
  returns numeric
  language sql
  stable
  set search_path = ''
as $$
  select (select coalesce(sum(
    case when public.order_is_dead(sale)
           or (lower(sale.order_payload ->> 'status') = 'filled'
               and public.order_number(sale.order_payload, 'filledQuantity') > 0)
      then least(link.quantity, greatest(
        coalesce(public.order_number(sale.order_payload, 'filledQuantity'), 0) - (
          select coalesce(sum(older_link.quantity), 0)
            from public.exit_lots older_link
            join public.trades older on older.id = older_link.entry_trade_id
           where older_link.exit_trade_id = link.exit_trade_id
             and (older."timestamp", older.id) < (purchase."timestamp", purchase.id)
        ), 0))
      else link.quantity
    end), 0)
    from public.exit_lots link
    join public.trades sale on sale.id = link.exit_trade_id
    join public.trades purchase on purchase.id = link.entry_trade_id
   where link.entry_trade_id = purchase_id
     and sale.kind in ('sending', 'submitted', 'execution_failed', 'max_loss_exit'))
  + (select coalesce(sum(
    case when public.order_is_dead(sale)
           or (lower(sale.order_payload ->> 'status') = 'filled'
               and public.order_number(sale.order_payload, 'filledQuantity') > 0)
      then public.order_number(sale.order_payload, 'filledQuantity')
      else public.order_number(sale.order_payload, 'quantity')
    end), 0)
    from public.trades sale
    join public.trades purchase on purchase.id = purchase_id and purchase.account_id = sale.account_id
   where sale.system_key like 'max-loss:%'
     and public.max_loss_purchase(sale.system_key) = purchase_id
     and sale.action = 'sell'
     and sale.kind in ('sending', 'submitted', 'execution_failed', 'max_loss_exit')
     and not exists (select from public.exit_lots link where link.exit_trade_id = sale.id));
$$;

-- open_quantity ----------------------------------------------------------------

create function public.trades_set_open_quantity()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  filled numeric;
  sold numeric;
begin
  if new.action is distinct from 'buy' then
    new.open_quantity := null;
    return new;
  end if;
  filled := public.purchase_filled(new);
  sold := public.sold_from_purchase(new.id);
  if filled is null then
    new.open_quantity := case
      when public.order_number(new.order_payload, 'quantity') <= sold then 0 end;
  else
    new.open_quantity := greatest(filled - sold, 0);
  end if;
  return new;
end;
$$;

create trigger trades_set_open_quantity
  before insert or update on public.trades
  for each row execute function public.trades_set_open_quantity();

-- Any update of a purchase recalculates it, under that row's lock.
create function public.recalculate_purchase(purchase_id uuid, may_wait boolean)
  returns void
  language plpgsql
  set search_path = ''
as $$
begin
  if not may_wait then
    perform 1 from public.trades where id = purchase_id for no key update skip locked;
    if not found then
      return;
    end if;
  end if;
  update public.trades set open_quantity = open_quantity where id = purchase_id;
end;
$$;

-- A Max Loss row saved before its order went out must not wait for a purchase
-- another sale has locked. open_quantity is then briefly too high, and put
-- right when the broker's answer is saved (trades_recalculate_purchases).
create function public.exit_lots_recalculate_purchase()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  sale public.trades;
  may_wait boolean := true;
  purchase_id uuid;
begin
  select * into sale from public.trades
   where id = case when tg_op = 'DELETE' then old.exit_trade_id else new.exit_trade_id end;
  if tg_op <> 'DELETE' then
    may_wait := public.sale_is_checked(sale) or sale.order_payload ->> 'orderId' is not null;
  end if;
  -- The purchase in a Max Loss key too: its count ends with the first link, and
  -- starts again when the last one is removed.
  for purchase_id in
    select distinct affected.id
      from unnest(array[
        case when tg_op <> 'INSERT' then old.entry_trade_id end,
        case when tg_op <> 'DELETE' then new.entry_trade_id end,
        public.max_loss_purchase(sale.system_key)]) affected (id)
     where affected.id is not null
     order by 1
  loop
    perform public.recalculate_purchase(purchase_id, may_wait);
  end loop;
  return null;
end;
$$;

create trigger exit_lots_recalculate_purchase
  after insert or update or delete on public.exit_lots
  for each row execute function public.exit_lots_recalculate_purchase();

create function public.trades_recalculate_purchases()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  purchase_id uuid;
begin
  -- As in exit_lots_recalculate_purchase: the insert of a Max Loss row comes
  -- before its order goes out.
  for purchase_id in
    select entry_trade_id from public.exit_lots where exit_trade_id = new.id
    union
    select public.max_loss_purchase(new.system_key) where public.max_loss_purchase(new.system_key) is not null
    order by 1
  loop
    perform public.recalculate_purchase(purchase_id, tg_op = 'UPDATE');
  end loop;
  return null;
end;
$$;

create trigger trades_count_max_loss_sale
  after insert on public.trades
  for each row
  when (new.action = 'sell' and new.system_key like 'max-loss:%')
  execute function public.trades_recalculate_purchases();

-- Only for changes that move the count. Max Loss may take over another exit's
-- unanswered sale by turning its order into a market order, and that update
-- comes before a send, so it must not wait here.
create trigger trades_recalculate_purchases
  after update on public.trades
  for each row
  when (new.action = 'sell' and (
    new.kind is distinct from old.kind
    or new.order_payload -> 'status' is distinct from old.order_payload -> 'status'
    or new.order_payload -> 'filledQuantity' is distinct from old.order_payload -> 'filledQuantity'
    or new.order_payload -> 'orderId' is distinct from old.order_payload -> 'orderId'))
  execute function public.trades_recalculate_purchases();

-- Whether the Caller's exits sell this purchase: by its own saved rules, else the
-- account's settings for that Caller, else the account's.
create function public.purchase_copies_exits(purchase public.trades)
  returns boolean
  language plpgsql
  stable
  set search_path = ''
as $$
begin
  return coalesce(
    purchase.exit_rules ->> 'exitMode',
    (select exit_mode from public.caller_settings
      where account_id = purchase.account_id and caller_id = purchase.caller_id),
    (select exit_mode from public.accounts where id = purchase.account_id)) <> 'ladder';
end;
$$;

-- A buy of a contract the account no longer holds from that Caller starts a new
-- position, so what the last one carried over is dropped. Done here and not when
-- the last contract is sold, because that sale can be Max Loss, which must not
-- wait for this row, or can fail, which leaves the old position open after all.
create function public.trades_start_position()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.kind in ('sending', 'submitted') then
    return null;
  end if;
  update public.caller_positions closed set trim_fraction = 0
   where closed.account_id = new.account_id and closed.caller_id = new.caller_id
     and closed.symbol = new.order_payload ->> 'symbol'
     and closed.option is not distinct from nullif(new.order_payload -> 'option', 'null')
     and closed.trim_fraction > 0
     and not exists (
       select from public.trades held
        where held.account_id = new.account_id and held.caller_id = new.caller_id and held.id <> new.id
          and held.action = 'buy' and held.not_found_at is null
          and held.order_payload ->> 'symbol' = closed.symbol
          and nullif(held.order_payload -> 'option', 'null') is not distinct from closed.option
          and public.purchase_copies_exits(held)
          and (held.open_quantity > 0 or held.open_quantity is null or public.purchase_may_still_fill(held)));
  return null;
end;
$$;

create trigger trades_start_position
  after insert or update of kind on public.trades
  for each row
  when (new.action = 'buy' and new.caller_id is not null and new.kind in ('sending', 'submitted'))
  execute function public.trades_start_position();

-- Nothing is bought from a test signal, whatever its Caller and whoever follows
-- them. Judged when a buy is saved, waits or is approved. An order that may be
-- out already can always be updated, also one recorded as failed that the broker
-- then shows after all.
create function public.trades_refuse_test_buy()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (old.kind in ('sending', 'submitted')
      or old.kind = 'execution_failed' and new.kind = 'submitted') then
    return new;
  end if;
  if exists (select from public.ingest_events event
               join public.caller_signals signal on signal.signal_id = event.signal_id
              where event.id = new.ingest_event_id and signal.is_test) then
    raise exception 'event % is from a test signal, which nobody may buy from', new.ingest_event_id
      using errcode = 'check_violation', constraint = 'trades_no_buy_from_test_signal';
  end if;
  return new;
end;
$$;

-- A missing action counts as a buy, as in trades_copied_buy_has_limit.
create trigger trades_refuse_test_buy
  before insert or update of kind, action, ingest_event_id on public.trades
  for each row
  when (new.ingest_event_id is not null and new.action is distinct from 'sell'
    and new.kind in ('pending_approval', 'sending', 'submitted'))
  execute function public.trades_refuse_test_buy();

-- Checks on sells --------------------------------------------------------------

-- A sell may only close purchases of its own account, and a copied sell only
-- purchases made from the same Caller. Exits we start ourselves (caller_id
-- null) may close any Caller's purchases. A bad link on a sell that is not
-- checked is dropped: the sale and its record matter more than the link.
create function public.exit_lots_check_link()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  sale public.trades;
  purchase public.trades;
  problem text;
  broken_rule text;
begin
  select * into sale from public.trades where id = new.exit_trade_id;
  -- A missing sale is the foreign key's to refuse.
  if sale.id is null then
    return new;
  end if;
  select * into purchase from public.trades where id = new.entry_trade_id;

  if purchase.id is null then
    problem := 'the purchase does not exist';
    broken_rule := 'exit_lots_entry_trade_id_fkey';
  elsif sale.action is distinct from 'sell' or purchase.action is distinct from 'buy' then
    problem := 'an exit lot must link a sell to a buy';
    broken_rule := 'exit_lots_sell_closes_buy';
  elsif sale.account_id <> purchase.account_id then
    problem := 'an exit cannot close another account''s purchase';
    broken_rule := 'exit_lots_same_account';
  elsif sale.caller_id <> purchase.caller_id then
    problem := 'a copied exit cannot close a purchase from another Caller';
    broken_rule := 'exit_lots_same_caller';
  elsif (new.quantity > 0 and new.quantity < 'Infinity') is not true then
    problem := 'an exit lot needs a quantity above zero';
    broken_rule := 'exit_lots_quantity_check';
  else
    return new;
  end if;

  if sale.action = 'sell' and not public.sale_is_checked(sale) then
    raise warning 'dropped a link from sale % to purchase %: %', new.exit_trade_id, new.entry_trade_id, problem;
    return null;
  end if;
  raise exception '%', problem using errcode = 'check_violation', constraint = broken_rule;
end;
$$;

create trigger exit_lots_check_link
  before insert or update on public.exit_lots
  for each row execute function public.exit_lots_check_link();

-- Two rules, both checked at commit, so a sell and its links go in one
-- transaction. That transaction commits BEFORE the order is sent, so a refusal
-- means nothing was sold.
--   Covered: a sell is sized from its linked purchases, never the position. A
--     Close or Trim button may sell more than that: contracts whose purchase we
--     do not know. They are linked later, if that purchase is found.
--   Not oversold: live sells never take more from a purchase than it filled. An
--   unknown fill counts as nothing filled, never as the quantity ordered: a
--   buy can keep working while its first contracts are sold.
-- They judge a sale when it is inserted, waits for approval or is approved. A
-- link added to a sale later is judged for its own purchase only: another
-- purchase of that sale must not stop a buy's fill from being saved.
-- Later updates carry what the broker did, and refusing those would lose the
-- record of a real sale.
create function public.trades_check_sale()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  -- Links are summed in SQL and the order's quantity in JavaScript, where
  -- 0.1 + 0.2 is not 0.3.
  quantity_tolerance constant numeric := 0.000000001;
  checked_id uuid;
  only_purchase uuid;
  takes_more boolean := true;
  sale public.trades;
  linked numeric;
  ordered numeric;
  purchase_id uuid;
  available numeric;
  sold numeric;
begin
  if tg_table_name = 'trades' then
    checked_id := new.id;
  elsif tg_op = 'DELETE' then
    checked_id := old.exit_trade_id;
    takes_more := false;
  else
    checked_id := new.exit_trade_id;
    only_purchase := new.entry_trade_id;
    takes_more := tg_op = 'INSERT'
      or new.quantity > old.quantity or new.entry_trade_id <> old.entry_trade_id;
  end if;

  select * into sale from public.trades
   where id = checked_id and action = 'sell' and kind in ('pending_approval', 'sending', 'submitted');
  if not found or not public.sale_is_checked(sale) or public.order_is_dead(sale) then
    return null;
  end if;
  -- Parked for the user to work out: there is no order to cover yet.
  if sale.kind = 'pending_approval' and jsonb_typeof(sale.order_payload) is distinct from 'object' then
    return null;
  end if;

  select coalesce(sum(quantity), 0) into linked
    from public.exit_lots where exit_trade_id = checked_id;
  ordered := public.order_number(sale.order_payload, 'quantity');
  if (linked <= ordered + quantity_tolerance
      and (linked >= ordered - quantity_tolerance or sale.system_key like 'manual:%')) is not true then
    raise exception 'sale % sells %, but its linked purchases cover %',
      checked_id, coalesce(sale.order_payload ->> 'quantity', 'an unknown quantity'), linked
      using errcode = 'check_violation', constraint = 'trades_sale_covered';
  end if;

  if sale.kind = 'pending_approval' or not takes_more then
    return null;
  end if;
  for purchase_id in
    select entry_trade_id from public.exit_lots
     where exit_trade_id = checked_id and (only_purchase is null or entry_trade_id = only_purchase)
     order by 1
  loop
    -- The total must be read by a SECOND statement: one that locks and adds up
    -- together misses a sale that committed while it waited for the lock.
    perform 1 from public.trades where id = purchase_id for no key update;
    select coalesce(public.purchase_filled(purchase), 0),
           public.sold_from_purchase(purchase_id)
      into available, sold
      from public.trades purchase where purchase.id = purchase_id;
    if sold > available + quantity_tolerance then
      raise exception 'purchase % has % to sell, but its sales take %', purchase_id, available, sold
        using errcode = 'check_violation', constraint = 'trades_sale_not_oversold';
    end if;
  end loop;
  return null;
end;
$$;

create constraint trigger trades_check_new_sale
  after insert on public.trades
  deferrable initially deferred
  for each row when (new.action = 'sell')
  execute function public.trades_check_sale();

create constraint trigger trades_check_changed_sale
  after update on public.trades
  deferrable initially deferred
  for each row
  when (new.action = 'sell' and 'pending_approval' in (old.kind, new.kind))
  execute function public.trades_check_sale();

create constraint trigger exit_lots_check_sale
  after insert or update or delete on public.exit_lots
  deferrable initially deferred
  for each row execute function public.trades_check_sale();

-- At most one waiting sale from copied trims per position, or one trade could
-- ask the user dozens of times. A newer trim has to replace it.
create function public.caller_trims_check_one_waiting()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  -- Two statements, for the same reason as in trades_check_sale.
  perform 1 from public.caller_positions where id = new.position_id for no key update;
  if (select count(distinct sale.id) > 1
        from public.caller_trims trim_record
        join public.trades sale on sale.id = trim_record.sale_id
       where trim_record.position_id = new.position_id
         and sale.kind = 'pending_approval') then
    raise exception 'position % already has a copied trim waiting for approval', new.position_id
      using errcode = 'check_violation', constraint = 'caller_trims_one_waiting_sale';
  end if;
  return null;
end;
$$;

create constraint trigger caller_trims_check_one_waiting
  after insert or update of sale_id on public.caller_trims
  deferrable initially deferred
  for each row when (new.sale_id is not null)
  execute function public.caller_trims_check_one_waiting();

alter table public.caller_positions enable row level security;
alter table public.caller_trims enable row level security;
alter table public.trades enable row level security;
alter table public.exit_lots enable row level security;
