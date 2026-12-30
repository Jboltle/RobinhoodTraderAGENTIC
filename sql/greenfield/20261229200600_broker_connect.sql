-- broker_connect_attempts: broker logins in progress.
--
-- Kept apart from accounts.credentials, so that an abandoned login is never
-- taken for a connected account, a failed reconnect leaves a working login
-- alone, and a restart does not lose a login the user is in the middle of.
create table public.broker_connect_attempts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  -- Hash of the session that started it; only that session may finish it.
  -- Otherwise someone could send a user their own link and have their broker
  -- attached to that user's login.
  session_hash text not null check (session_hash <> ''),
  -- The account to reconnect. Null for a new one, until it is connected.
  account_id uuid,
  broker text not null check (broker in ('robinhood', 'alpaca')),
  -- What the user asked for. accounts.is_paper comes from the broker's answer.
  environment text not null check (environment in ('paper', 'live')),
  -- Hash of the OAuth state. The state itself is never stored.
  state_hash text not null unique check (state_hash <> ''),
  -- Ciphertext only: the PKCE verifier and the client's registration, with this
  -- row's id bound into the encryption. Null when the broker needs neither.
  -- Cleared when the attempt ends.
  secrets text,
  status text not null default 'waiting'
    check (status in ('waiting', 'finishing', 'connected', 'failed', 'cancelled')),
  -- 'denied', 'timed_out', 'wrong_account', ... No fixed list: a code missing
  -- from one would block saving the failure.
  error_code text check (error_code <> ''),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  -- When the callback used it. An attempt is used once (README, "Connecting a broker").
  used_at timestamptz,

  -- Both columns, so that a user can only reconnect an account of their own.
  constraint broker_connect_attempts_account_owner_fkey
    foreign key (account_id, user_id) references public.accounts (id, user_id) on delete cascade,
  constraint broker_connect_attempts_finishing_is_used
    check (status not in ('finishing', 'connected') or used_at is not null),
  constraint broker_connect_attempts_connected_has_account
    check (status <> 'connected' or account_id is not null),
  constraint broker_connect_attempts_failed_has_code
    check ((status = 'failed') = (error_code is not null))
);

create index broker_connect_attempts_user_idx on public.broker_connect_attempts (user_id);
create index broker_connect_attempts_account_idx on public.broker_connect_attempts (account_id);

alter table public.broker_connect_attempts enable row level security;
