-- Sign-in needs a password (server/src/trader/auth.ts). A user's password is
-- set by an operator (server/src/scripts/setPassword.ts); a user with no row
-- here cannot sign in.
--
--   user_passwords         a table of its own rather than a column on users, so
--                          a copy of users never carries a password with it
--   sessions.password_id   the password a session was started with: replacing
--                          the password deletes the sessions with it
--
-- Every session that already exists is deleted. It happens once: with the
-- table in place the block does nothing, so the trader runs it at every boot
-- (server/src/trader/db/startupSchema.ts). password_id is required, so a
-- version from before this change can no longer start a session.
do $password$
begin
  if to_regclass('public.user_passwords') is not null then
    return;
  end if;

  set local lock_timeout = '5s';
  lock table public.sessions in access exclusive mode;

  create table public.user_passwords (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null unique references public.users (id) on delete cascade,
    password_hash text not null,
    set_at timestamptz not null default now()
  );
  alter table public.user_passwords enable row level security;

  delete from public.sessions;
  alter table public.sessions
    add column password_id uuid not null references public.user_passwords (id) on delete cascade;
  create index sessions_password_id_idx on public.sessions (password_id);
end
$password$;
