-- callers: the people whose Callouts can be followed.
-- caller_signals: the RelayDesk signals each of them posts on.
--
-- One person can post on several signals, up to three seen: one with no label,
-- one for High Risk and one for Speculative. Their messages, exits included,
-- all arrive under one of these, whichever signal the entry came from. So
-- Following, exits and settings go by Caller, never by signal.
--
-- RelayDesk does not say which signals belong together. We group them by name,
-- which can be wrong, so the grouping is data: correct it by updating
-- caller_signals.caller_id (README, "Callers and their signals").

create table public.callers (
  -- Ours, not Discord's or RelayDesk's. Accounts store who they follow by this
  -- id, so nothing learned later about a Caller may change it.
  id uuid primary key default gen_random_uuid(),
  -- How a new signal finds its Caller: the signal's name without its risk label,
  -- in lower case, without spaces and dashes. "Example Alerts — High Risk" gives
  -- 'examplealerts'. Unique, so that two workers that see a new signal together
  -- make one Caller.
  name_key text unique check (name_key <> '' and name_key = lower(name_key)),
  discord_author_id text unique,
  -- The same name in its normal spelling.
  display_name text not null,
  avatar_url text,
  -- When any of their signals was last heard from.
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),

  constraint callers_has_identity
    check (discord_author_id is not null or name_key is not null)
);

-- A signal gets its row, and its name, from its first ENTRY only: messages can
-- carry another name for the same signal. Until then its events have no Caller,
-- and a signal whose entries have no name never gets a row.
create table public.caller_signals (
  -- RelayDesk's signalId.
  signal_id text primary key check (signal_id <> ''),
  -- The full name, risk label included.
  signal_name text not null,
  -- The label in the name; null when it has none.
  risk_label text check (risk_label in ('High Risk', 'Speculative')),
  -- A test signal repeats real calls, so nothing is bought from it
  -- (trades_refuse_test_buy). One that was a test signal from the start has no
  -- Caller. One that is renamed to a test name later keeps its Caller, and their
  -- exits on it still count: it may be the signal that carries all of them.
  is_test boolean not null default false,
  caller_id uuid references public.callers (id),
  last_seen_at timestamptz not null,

  constraint caller_signals_caller_unless_test check (is_test or caller_id is not null)
);

create index caller_signals_caller_idx on public.caller_signals (caller_id);

alter table public.callers enable row level security;
alter table public.caller_signals enable row level security;
