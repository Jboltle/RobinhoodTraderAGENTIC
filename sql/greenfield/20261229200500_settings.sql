-- caller_settings: an account's exceptions for one Caller.
-- settings_copies: what "Copy settings" changed, and when.

-- Every setting but always_risky may be null, which means "use the account's". Off is a value,
-- not null: an account's empty Max Loss is off, so here off is stored as 0.
-- Bounds mirror accounts. Following is not here; it stays on accounts, and
-- these settings still apply to an unfollowed Caller's open purchases.
create table public.caller_settings (
  account_id uuid not null references public.accounts (id) on delete cascade,
  caller_id uuid not null references public.callers (id),
  options_small_pct numeric check (options_small_pct > 0 and options_small_pct <= 100),
  options_medium_pct numeric check (options_medium_pct > 0 and options_medium_pct <= 100),
  options_full_pct numeric check (options_full_pct > 0 and options_full_pct <= 100),
  max_single_contract_pct numeric
    check (max_single_contract_pct > 0 and max_single_contract_pct <= 100),
  exit_mode text check (exit_mode in ('caller', 'ladder', 'both')),
  -- Replaced as a whole list, never level by level.
  trim_levels jsonb check (jsonb_typeof(trim_levels) = 'array'),
  max_loss_pct numeric check (max_loss_pct >= 0 and max_loss_pct <= 100),
  max_loss_usd numeric check (max_loss_usd >= 0 and max_loss_usd < 'Infinity'),
  cooldown_seconds numeric check (cooldown_seconds >= 0 and cooldown_seconds < 'Infinity'),
  breakeven_after_target smallint check (breakeven_after_target between 0 and 8),
  progressive_stop boolean,
  trailing_stop_pct numeric check (trailing_stop_pct >= 0 and trailing_stop_pct < 100),
  trailing_start text check (trailing_start in ('entry', 'last_target')),
  time_stop_minutes integer check (time_stop_minutes >= 0),
  time_stop_at_minute smallint
    check (time_stop_at_minute = 0 or time_stop_at_minute between 570 and 959),
  end_of_day_close_minutes smallint
    check (end_of_day_close_minutes = 0 or end_of_day_close_minutes between 5 and 390),
  allow_risky_trades boolean,
  risky_max_pct numeric check (risky_max_pct >= 0 and risky_max_pct <= 100),
  risky_max_usd numeric check (risky_max_usd >= 0 and risky_max_usd < 'Infinity'),
  -- Not inherited: the account has no such setting. True treats every callout
  -- from this Caller as risky.
  always_risky boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (account_id, caller_id)
);

create trigger caller_settings_updated_at
  before update on public.caller_settings
  for each row execute function public.set_updated_at();

create function public.caller_settings_bump_version()
  returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  update public.accounts set settings_version = settings_version + 1
   where id in (old.account_id, new.account_id);
  return null;
end;
$$;

create trigger caller_settings_bump_version
  after insert or update or delete on public.caller_settings
  for each row execute function public.caller_settings_bump_version();

create table public.settings_copies (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  source_account_id uuid not null,
  destination_account_id uuid not null,
  -- The versions the user compared, which the copy found unchanged.
  source_version integer not null,
  destination_version integer not null,
  -- One entry per change, with its old and new value.
  changes jsonb not null check (jsonb_typeof(changes) = 'array'),
  created_at timestamptz not null default now(),

  -- Both columns, so that both accounts belong to the user who copied.
  constraint settings_copies_source_owner_fkey
    foreign key (source_account_id, user_id) references public.accounts (id, user_id) on delete cascade,
  constraint settings_copies_destination_owner_fkey
    foreign key (destination_account_id, user_id) references public.accounts (id, user_id) on delete cascade,
  constraint settings_copies_two_accounts check (source_account_id <> destination_account_id)
);

create index settings_copies_destination_idx
  on public.settings_copies (destination_account_id, created_at desc);

alter table public.caller_settings enable row level security;
alter table public.settings_copies enable row level security;
