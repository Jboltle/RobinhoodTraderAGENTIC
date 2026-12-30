-- callouts: what each Callout made, from the prices its Caller posted.
-- callout_steps: the messages behind it, with the prices each one states.
-- viewer_closing_prices: closing prices from a user's own broker, for that user.
--
-- callouts and callout_steps are the same for everyone. They hold posted prices
-- only: no broker's price, and no result made with one. Both brokers forbid
-- passing their prices on, so a result that uses one is worked out when its
-- viewer opens the page, and is never saved (README, "Caller results").
--
-- Results never delay or decide a trade. Nothing here is read by a sale.

-- One trade of a Caller in one contract, whatever its risk label. The same
-- contract again while it is open belongs to it; after a close it is a new row.
create table public.callouts (
  id uuid primary key default gen_random_uuid(),
  -- The event's own Caller. Follows the signal when that is moved to another one.
  caller_id uuid not null references public.callers (id),
  -- The signal its first entry came from. Exits can come from another.
  signal_id text not null references public.caller_signals (signal_id),
  -- The label at the time of that entry; null when it had none.
  risk_label text check (risk_label in ('High Risk', 'Speculative')),

  symbol text not null check (symbol = upper(btrim(symbol)) and symbol <> ''),
  option_type text not null check (option_type in ('call', 'put')),
  strike numeric not null check (strike > 0 and strike < 'Infinity'),
  expiration date not null,
  -- What the contract settles on, as a closing price names it: SPX for SPXW.
  underlying text not null check (underlying = upper(btrim(underlying)) and underlying <> ''),
  underlying_kind text not null check (underlying_kind in ('stock', 'index')),

  opened_at timestamptz not null,
  -- When the Caller closed it, or 16:00 in New York on the day it expired.
  finished_at timestamptz,
  -- The New York day it counts for.
  finished_on date generated always as ((finished_at at time zone 'America/New_York')::date) stored,

  -- CalloutResult, worked out from the steps. 'expired_unsold' still needs a
  -- closing price, which differs per viewer. 'not_counted' can also be a Callout
  -- that is still open: an unclear exit may have been its close.
  state text not null default 'open' check (state in ('open', 'posted', 'expired_unsold', 'not_counted')),
  not_counted_reason text check (not_counted_reason in (
    'no_entry_price', 'exit_without_price', 'trim_amount_unknown', 'average_unknown',
    'exit_unclear', 'settlement_unclear', 'gap_in_our_data'
  )),
  -- Whether the Caller posted any sale or close of it, priced or not. Decides
  -- who gets a win rate.
  sale_posted boolean not null default false,
  -- Per share, averaged over contracts.
  entry numeric check (entry > 0 and entry < 'Infinity'),
  posted_exit numeric check (posted_exit >= 0 and posted_exit < 'Infinity'),
  posted_return_pct numeric generated always as ((posted_exit / entry - 1) * 100) stored,
  -- What the posted sales add to the average exit, and the share of all contracts
  -- that was never sold. Exit = posted_exit_part + unsold_share * closing value.
  posted_exit_part numeric check (posted_exit_part >= 0 and posted_exit_part < 'Infinity'),
  unsold_share numeric check (unsold_share > 0 and unsold_share <= 1),

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint callouts_state_has_its_values check (
    case state
      when 'open' then
        num_nonnulls(finished_at, not_counted_reason, posted_exit, posted_exit_part, unsold_share) = 0
      when 'posted' then
        num_nulls(finished_at, entry, posted_exit) = 0
          and num_nonnulls(not_counted_reason, posted_exit_part, unsold_share) = 0
      when 'expired_unsold' then
        num_nulls(finished_at, entry, posted_exit_part, unsold_share) = 0
          and num_nonnulls(not_counted_reason, posted_exit) = 0
      else
        not_counted_reason is not null and num_nonnulls(posted_exit, posted_exit_part, unsold_share) = 0
    end
  ),
  -- The closing price is looked up by the day of expiration.
  constraint callouts_expired_on_its_expiration
    check (state <> 'expired_unsold' or finished_on = expiration),
  constraint callouts_unsold_share_fits_sales check (
    case when unsold_share = 1 then posted_exit_part = 0
         when unsold_share < 1 or state = 'posted' then sale_posted
         else true
    end
  )
);

-- Two traders that see one entry together make one Callout. By signal, not by
-- Caller: moving a signal could otherwise give its new Caller the same contract
-- twice, and correcting the grouping must never be refused for a result.
create unique index callouts_one_open_uidx
  on public.callouts (signal_id, symbol, option_type, strike, expiration) where finished_at is null;
-- A Caller's results, all of them for the rate and by day for a period.
create index callouts_caller_finished_idx on public.callouts (caller_id, finished_on);
-- The Callouts that expire today, and those a Caller's next message may mean.
create index callouts_unfinished_idx
  on public.callouts (expiration, caller_id) where finished_at is null;
-- The closing prices to read, one per underlying and day.
create index callouts_unsold_idx
  on public.callouts (expiration, underlying_kind, underlying) where state = 'expired_unsold';
-- For moving a signal to another Caller.
create index callouts_signal_idx on public.callouts (signal_id);

create trigger callouts_updated_at
  before update on public.callouts
  for each row execute function public.set_updated_at();

-- What one message says about one Callout. Events are deleted after 90 days and
-- their raw is cleared, so everything a result needs is copied here. An exit that
-- could mean several Callouts has a row for each.
create table public.callout_steps (
  callout_id uuid not null references public.callouts (id) on delete cascade,
  -- ingest_events.external_id. No foreign key: the step outlives its event.
  external_id text not null check (external_id <> ''),
  kind text not null check (kind in ('entry', 'average', 'sale', 'unclear_exit')),
  stated_at timestamptz not null,

  -- Null wherever the message gives no price we can read. An entry's own price,
  -- or the price of this sale alone.
  price numeric check (price >= 0 and price < 'Infinity'),
  -- The Caller's average entry after an 'average'.
  new_average numeric check (new_average >= 0 and new_average < 'Infinity'),
  -- X and Y of "Sold X of Y". X is a running total. X above Y is kept, as in
  -- ingest_events.
  sold_total numeric check (sold_total >= 0 and sold_total < 'Infinity'),
  position_size numeric check (position_size >= 0 and position_size < 'Infinity'),
  -- The average of everything sold so far, and the entry a "sold all" card states.
  average_of_all_sold numeric check (average_of_all_sold >= 0 and average_of_all_sold < 'Infinity'),
  stated_entry numeric check (stated_entry >= 0 and stated_entry < 'Infinity'),
  -- The gain of an exit that states only a percentage. A trim's is never saved:
  -- it can be the gain or the amount sold.
  gain_pct numeric check (gain_pct >= -100 and gain_pct < 'Infinity'),
  closes_position boolean,

  created_at timestamptz not null default now(),

  primary key (callout_id, external_id),
  constraint callout_steps_counts_together
    check ((sold_total is null) = (position_size is null)),
  constraint callout_steps_only_sales_close check ((kind = 'sale') = (closes_position is not null)),
  constraint callout_steps_gain_closes check (gain_pct is null or coalesce(closes_position, false)),
  constraint callout_steps_values_fit_kind check (
    (price is null or kind in ('entry', 'sale'))
      and (new_average is null or kind = 'average')
      and (kind = 'sale' or num_nonnulls(sold_total, average_of_all_sold, stated_entry) = 0)
  )
);

-- An entry opens or joins one Callout, also when it is loaded or judged twice.
create unique index callout_steps_one_entry_uidx
  on public.callout_steps (external_id) where kind = 'entry';

-- Closing prices, read with the user's own broker login. PRIVATE: a query on this
-- table always names one user, taken from the session. RLS cannot do that here,
-- because the server connects as the owner.
create table public.viewer_closing_prices (
  user_id uuid not null references public.users (id) on delete cascade,
  -- Whose login gave it. Disconnecting keeps the account's row, and so its prices.
  account_id uuid not null,
  -- As in callouts.underlying and underlying_kind.
  symbol text not null check (symbol = upper(btrim(symbol)) and symbol <> ''),
  kind text not null check (kind in ('stock', 'index')),
  -- The day in New York.
  trading_day date not null,
  -- Never adjusted for later splits: the strike isn't.
  price numeric not null check (price > 0 and price < 'Infinity'),
  -- Only 'official_close' is exact. The page marks the others "approximate".
  basis text not null check (basis in ('official_close', 'last_regular_trade', 'index_value')),
  -- 'robinhood', 'alpaca:sip', ...
  source_id text not null check (source_id <> ''),
  read_at timestamptz not null default now(),

  -- One price per user, so that two Callouts on it always agree.
  primary key (user_id, kind, symbol, trading_day),
  -- Both columns, so a price can only come from an account of that same user.
  constraint viewer_closing_prices_account_owner_fkey
    foreign key (account_id, user_id) references public.accounts (id, user_id) on delete cascade,
  constraint viewer_closing_prices_index_value_is_index
    check ((kind = 'index') = (basis = 'index_value')),
  -- A price read before the close is a live price.
  constraint viewer_closing_prices_read_after_close
    check (read_at >= (trading_day + time '16:00') at time zone 'America/New_York')
);

-- For deleting an account.
create index viewer_closing_prices_account_idx on public.viewer_closing_prices (account_id);

-- When saving an event's steps failed. The trade goes on without them, and the
-- event is kept until they are saved (README, "Caller results").
alter table public.ingest_verdicts add column results_failed_at timestamptz;

create index ingest_verdicts_results_failed_idx
  on public.ingest_verdicts (results_failed_at) where results_failed_at is not null;

-- A signal's Callouts follow it to another Caller, like its events and trades.
-- caller_signals_moved runs first, by name, and its lock on ingest_events holds
-- back every transaction that saves steps.
create function public.callouts_move_with_signal()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  update public.callouts set caller_id = new.caller_id
   where signal_id = new.signal_id and caller_id is distinct from new.caller_id;
  return null;
end;
$$;

-- Not when a signal loses its Caller, as in caller_signals_moved.
create trigger caller_signals_moved_callouts
  after update of caller_id on public.caller_signals
  for each row when (new.caller_id is not null and new.caller_id is distinct from old.caller_id)
  execute function public.callouts_move_with_signal();

alter table public.callouts enable row level security;
alter table public.callout_steps enable row level security;
alter table public.viewer_closing_prices enable row level security;
