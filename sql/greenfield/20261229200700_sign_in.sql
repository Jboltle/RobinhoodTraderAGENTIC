-- Password sign-in, as in server/src/trader/auth.ts: an email and its password
-- start a session. The same tables, names and rules as the end state of
-- supabase/migrations/, so the trader's startup step for them
-- (server/src/trader/db/startupSchema.ts) finds user_passwords and does nothing.
-- Only hashes are stored: a copy of these tables lets nobody sign in.

-- Who may get a users row. An operator adds the email; the row is made when
-- their password is first set (server/src/scripts/setPassword.ts).
create table public.allowed_emails (
  -- Lower case, as users.email, so that looking one up is a plain comparison.
  email text primary key check (email = lower(email)),
  added_at timestamptz not null default now()
);

-- Not a column on users, so that a copy of users never carries a password. No
-- row means the user cannot sign in. A new password is a new row, never an
-- update: the sessions hang off the old row and go with it.
create table public.user_passwords (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.users (id) on delete cascade,
  -- Salted scrypt.
  password_hash text not null,
  set_at timestamptz not null default now()
);

-- One row per signed-in browser.
create table public.sessions (
  -- SHA-256 of the bearer token. Only the browser has the token itself.
  token_hash text primary key,
  user_id uuid not null references public.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- The password it was started with.
  password_id uuid not null references public.user_passwords (id) on delete cascade
);

create index sessions_user_id_idx on public.sessions (user_id);
create index sessions_password_id_idx on public.sessions (password_id);

alter table public.allowed_emails enable row level security;
alter table public.user_passwords enable row level security;
alter table public.sessions enable row level security;
