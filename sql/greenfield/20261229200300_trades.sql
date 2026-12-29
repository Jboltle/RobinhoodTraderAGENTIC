-- trades: one decision per Callout per account, plus the exits we start ourselves.
-- exit_lots: which purchases each sell closes.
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
  -- 'max-loss' is read by sale_is_checked, so that prefix must not change, and
  -- a key must never start with text that came from the browser.
  ingest_event_id uuid,
  system_key text,
  -- Whose Callout it was: always the event's own Caller, null exactly when no
  -- event caused the row. On a buy, this is whose purchase it is.
  caller_id uuid,

  -- DecisionKind in server/src/shared/types.ts, plus 'sending': saved, and the
  -- broker's answer not known yet. The order MAY exist, so it counts as working
  -- and is looked up by client_order_id, never sent again.
  kind text not null check (kind in (
    'not_callout', 'parser_error', 'risk_rejected', 'pending_approval', 'rejected',
    'sending', 'submitted', 'execution_failed', 'missed', 'max_loss_exit'
  )),
  -- RejectionCode in server/src/shared/types.ts. No fixed list, so that a new
  -- code cannot lose a decision. With kind 'risk_rejected': 'no_stated_price'
  -- (the account skips callouts with no price), 'no_quote' (it buys them, but
  -- no usable live price, or no price step within the slippage), 'trading_off',
  -- 'risky_blocked', 'risky_over_limit' and 'max_loss_required'. A waiting buy
  -- ended for the user says why: 'unfollowed', 'caller_exited' or 'trading_off'.
  code text,
  reason text not null,
  ticker text,
  action text check (action in ('buy', 'sell')),
  -- SubmittedOrder in server/src/shared/types.ts, kept current by the fill
  -- monitor. budgetUsd in it caps what an approval may spend.
  order_payload jsonb,
  -- OUR id for the order, given to the broker when sending. Known before the
  -- order exists, so a send with no answer can be looked up. Max Loss supplies
  -- one it can work out again without this database.
  client_order_id text default gen_random_uuid(),
  -- When it was FIRST sent. "The broker does not know it" proves nothing until
  -- some time after this.
  sent_at timestamptz,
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
    foreign key (ingest_event_id, caller_id) references public.ingest_events (id, caller_id),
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
          'exitMode', 'trimLevels', 'maxLossPct', 'maxLossUsd',
          'breakevenAfterTarget', 'progressiveStop', 'trailingStopPct', 'trailingStart',
          'timeStopMinutes', 'timeStopAtMinute', 'endOfDayCloseMinutes'],
      false)
  ),
  constraint trades_peak_price_on_buys check (
    peak_price is null
      or coalesce(action = 'buy' and peak_price >= 0 and peak_price < 'Infinity', false)
  ),
  -- Leaves Max Loss out, by the same test as sale_is_checked: a wrong label
  -- must not cost its record.
  constraint trades_exit_reason_on_sells check (
    exit_reason is null
      or kind = 'max_loss_exit'
      or coalesce(system_key like 'max-loss%', false)
      or coalesce(action = 'sell' and exit_reason in (
           'caller', 'target', 'max_loss', 'breakeven', 'progressive', 'trailing',
           'time', 'end_of_day', 'manual'), false)
  ),
  -- The last guard against buying at any price. The row is saved before the
  -- order is sent, so a refusal here means nothing is sent. A missing action
  -- counts as a buy.
  constraint trades_copied_buy_has_limit check (
    case when ingest_event_id is not null and action is distinct from 'sell'
          and kind in ('pending_approval', 'sending', 'submitted')
      then coalesce(
        order_payload ->> 'orderType' = 'limit'
          and jsonb_typeof(order_payload -> 'limitPrice') = 'number'
          and order_payload -> 'limitPrice' > '0'::jsonb,
        false)
      else true
    end
  )
);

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
-- Approvals waiting, for Needs attention.
create index trades_waiting_approval_idx
  on public.trades (account_id, "timestamp" desc) where kind = 'pending_approval';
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

-- What sells have taken from a purchase. Every saved sell counts, including one
-- the broker has not answered: leaving those out is what lets two sells take
-- the same contracts. One waiting for approval takes nothing. A dead one counts
-- what it filled, given to its purchases oldest first.
create function public.sold_from_purchase(purchase_id uuid)
  returns numeric
  language sql
  stable
  set search_path = ''
as $$
  select coalesce(sum(
    case when public.order_is_dead(sale)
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
     and sale.kind in ('sending', 'submitted', 'execution_failed', 'max_loss_exit');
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
begin
  if tg_op = 'DELETE' then
    perform public.recalculate_purchase(old.entry_trade_id, may_wait);
    return null;
  end if;
  select * into sale from public.trades where id = new.exit_trade_id;
  may_wait := public.sale_is_checked(sale) or sale.order_payload ->> 'orderId' is not null;
  perform public.recalculate_purchase(new.entry_trade_id, may_wait);
  if tg_op = 'UPDATE' and old.entry_trade_id <> new.entry_trade_id then
    perform public.recalculate_purchase(old.entry_trade_id, may_wait);
  end if;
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
  for purchase_id in
    select entry_trade_id from public.exit_lots where exit_trade_id = new.id order by 1
  loop
    perform public.recalculate_purchase(purchase_id, true);
  end loop;
  return null;
end;
$$;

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
--   Covered: a sell is sized from its linked purchases, never the position.
--   Not oversold: live sells never take more from a purchase than it filled, or
--   than it ordered while the fill is unknown.
-- They judge a sale when it is inserted, waits for approval or is approved.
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
  takes_more boolean := true;
  sale public.trades;
  linked numeric;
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
  if (abs(linked - public.order_number(sale.order_payload, 'quantity')) <= quantity_tolerance) is not true then
    raise exception 'sale % sells %, but its linked purchases cover %',
      checked_id, coalesce(sale.order_payload ->> 'quantity', 'an unknown quantity'), linked
      using errcode = 'check_violation', constraint = 'trades_sale_covered';
  end if;

  if sale.kind = 'pending_approval' or not takes_more then
    return null;
  end if;
  for purchase_id in
    select entry_trade_id from public.exit_lots where exit_trade_id = checked_id order by 1
  loop
    -- The total must be read by a SECOND statement: one that locks and adds up
    -- together misses a sale that committed while it waited for the lock.
    perform 1 from public.trades where id = purchase_id for no key update;
    select coalesce(public.purchase_filled(purchase), public.order_number(purchase.order_payload, 'quantity'), 0),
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

alter table public.trades enable row level security;
alter table public.exit_lots enable row level security;
