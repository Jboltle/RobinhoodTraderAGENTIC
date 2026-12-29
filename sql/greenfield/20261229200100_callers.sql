-- callers: the people whose Callouts can be followed.
--
-- The key is ours, not Discord's or RelayDesk's. A Caller may first be seen
-- with only a RelayDesk id and gain a Discord id later; accounts store the
-- Callers they follow by callers.id, so that change must not alter the key or
-- every follower would silently stop copying them.

create table public.callers (
  id uuid primary key default gen_random_uuid(),
  -- Preferred identity when the payload carries it.
  discord_author_id text unique,
  -- RelayDesk's stable id for the author. Which payload field holds it is
  -- unconfirmed until a real capture is reviewed. A person with two of them is
  -- two Callers, followed separately (README, "To confirm").
  relaydesk_caller_id text unique,
  display_name text not null,
  avatar_url text,
  last_seen_at timestamptz not null,
  created_at timestamptz not null default now(),

  -- A display name alone can change or collide, so it never identifies anyone.
  constraint callers_has_identity
    check (discord_author_id is not null or relaydesk_caller_id is not null)
);

alter table public.callers enable row level security;
