-- users and accounts: who signs in, and the brokerage accounts they trade.
-- One login can connect several accounts. Every trade rule belongs to an
-- account, never to the login.
--
-- The end state of the accounts chain in supabase/migrations/, minus its
-- history (settings on users, broker_connections, the SnapTrade adapter).
-- users is here because accounts and trades belong to one.
--
-- ACCESS MODEL, every table in this directory: RLS on, zero policies. The
-- worker and the trader connect as the table owner; nothing is exposed through
-- a public data API.

create function public.set_updated_at()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table public.users (
  id uuid primary key default gen_random_uuid(),
  -- The email is the sign-in credential, so two casings must not be two users.
  email text not null unique check (email = lower(email)),
  -- The account the dashboard and Settings show. Foreign key added below.
  selected_account_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,

  -- How we reach the account: BrokerId in server/src/trader/broker/types.ts.
  adapter text not null check (adapter in ('robinhood', 'alpaca')),
  expansion text not null default 'options' check (expansion in ('options', 'futures')),
  -- Which broker holds it ('robinhood', 'alpaca-paper', ...).
  institution text not null,
  -- The broker's own account id. A direct Robinhood grant names its account, so
  -- it can be null there; a user's second account at a broker needs it.
  external_account_id text,
  label text not null,
  is_paper boolean not null default false,
  needs_reconnect boolean not null default false,
  -- When the connection was removed; the row, its settings and trades stay.
  disconnected_at timestamptz,
  -- Ciphertext only (AES-256-GCM under RH_TOKENS_VAULT_KEY).
  credentials text,
  -- Shape depends on adapter; validated on read.
  adapter_data jsonb not null default '{}'::jsonb,

  -- Trade settings. Defaults and bounds mirror TradeSettingsSchema in
  -- server/src/shared/types.ts; percentages are of buying power.
  execution_mode text not null default 'approval'
    check (execution_mode in ('immediate', 'approval')),
  equity_small_pct numeric not null default 1.25
    check (equity_small_pct > 0 and equity_small_pct <= 100),
  equity_medium_pct numeric not null default 2.5
    check (equity_medium_pct > 0 and equity_medium_pct <= 100),
  equity_full_pct numeric not null default 5
    check (equity_full_pct > 0 and equity_full_pct <= 100),
  options_small_pct numeric not null default 0.5
    check (options_small_pct > 0 and options_small_pct <= 100),
  options_medium_pct numeric not null default 1
    check (options_medium_pct > 0 and options_medium_pct <= 100),
  options_full_pct numeric not null default 2
    check (options_full_pct > 0 and options_full_pct <= 100),
  options_lotto_pct numeric not null default 0.25
    check (options_lotto_pct > 0 and options_lotto_pct <= 100),
  max_single_contract_pct numeric not null default 5
    check (max_single_contract_pct > 0 and max_single_contract_pct <= 100),
  max_trades_per_day integer not null default 10 check (max_trades_per_day >= 0),
  -- NaN and Infinity pass a plain >= 0 and would switch a limit off unseen.
  cooldown_seconds numeric not null default 300
    check (cooldown_seconds >= 0 and cooldown_seconds < 'Infinity'),
  -- Empty = allow every ticker.
  allowed_tickers text[] not null default '{}',
  blocked_tickers text[] not null default '{}',
  min_confidence numeric not null default 0.7
    check (min_confidence >= 0 and min_confidence <= 1),
  regular_hours_only boolean not null default true,
  allow_lotto_trades boolean not null default false,
  -- A callout that states no price: skipped, or bought at the live price with a
  -- limit at most slippage_pct percent above it.
  buy_unpriced_callouts boolean not null default false,
  slippage_pct numeric not null default 5 check (slippage_pct >= 0 and slippage_pct <= 10),
  -- Following: the callers.id values whose ENTRIES this account copies; empty =
  -- nobody. Removing one stops new trades only: positions already bought from
  -- that Caller still close by exit_mode (README, "Who trades"). NOT NULL on
  -- purpose. The old schema read NULL as "everyone, including future
  -- Callers", and there are no old rows here that need that meaning.
  followed_caller_ids uuid[] not null default '{}'
    check (array_position(followed_caller_ids, null) is null),
  -- Null or 0 = that side of the limit is off.
  max_loss_pct numeric check (max_loss_pct >= 0 and max_loss_pct <= 100),
  max_loss_usd numeric check (max_loss_usd >= 0 and max_loss_usd < 'Infinity'),
  max_daily_loss_pct numeric check (max_daily_loss_pct >= 0 and max_daily_loss_pct <= 100),
  max_daily_loss_usd numeric check (max_daily_loss_usd >= 0 and max_daily_loss_usd < 'Infinity'),
  -- 'caller' copies a Caller's trims and sells. 'ladder' ignores all of them,
  -- full closes included, and sells at trim_levels. Max Loss runs with either.
  exit_mode text not null default 'caller' check (exit_mode in ('caller', 'ladder')),
  trim_levels jsonb not null default
    '[{"gainPct":25,"portionPct":25},{"gainPct":50,"portionPct":25},{"gainPct":75,"portionPct":25},{"gainPct":100,"portionPct":25}]'
    check (jsonb_typeof(trim_levels) = 'array'),

  -- Goes up with every change to a rule of this account, caller_settings
  -- included, so that a comparison made earlier can be refused as out of date.
  -- updated_at cannot do that: a broker login refresh changes it too. Kept by
  -- trigger.
  settings_version integer not null default 1,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- A user can connect several accounts, each with its own rules, but never the
  -- same one twice. NULLS NOT DISTINCT: two rows without a broker id cannot be
  -- told apart, so only one may exist.
  constraint accounts_user_adapter_external_key
    unique nulls not distinct (user_id, adapter, external_account_id),
  -- Target of the two foreign keys that prove an account belongs to a user.
  constraint accounts_id_user_key unique (id, user_id)
);

-- Both columns, so a user can only ever select an account of their own.
alter table public.users
  add constraint users_selected_account_fkey
    foreign key (selected_account_id, id) references public.accounts (id, user_id)
    on delete set null (selected_account_id);

create trigger users_updated_at
  before update on public.users
  for each row execute function public.set_updated_at();

-- A column added later counts as a rule unless it is listed here. Counting one
-- too many only asks the user to compare again; missing one would let a copy
-- overwrite a change nobody saw.
create function public.accounts_bump_settings_version()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  not_rules constant text[] := array[
    'id', 'user_id', 'adapter', 'institution', 'external_account_id', 'label', 'is_paper',
    'needs_reconnect', 'disconnected_at', 'credentials', 'adapter_data',
    'settings_version', 'created_at', 'updated_at'];
begin
  if new.settings_version <> old.settings_version
     or to_jsonb(new) - not_rules <> to_jsonb(old) - not_rules then
    new.settings_version := old.settings_version + 1;
  end if;
  return new;
end;
$$;

create trigger accounts_bump_settings_version
  before update on public.accounts
  for each row execute function public.accounts_bump_settings_version();

create trigger accounts_updated_at
  before update on public.accounts
  for each row execute function public.set_updated_at();

alter table public.users enable row level security;
alter table public.accounts enable row level security;
