/**
 * Callout-trader's database has two caller tables. `callers` is the trader's
 * Discord roster (one row per author id). The RelayDesk people were moved to
 * `relaydesk_callers` so the two shapes could coexist. A database built from
 * the greenfield scripts still keeps those people in `callers`, which then has
 * `name_key`. Nothing here renames a table.
 */

export type ProfileSource = 'callers' | 'relaydesk_callers' | 'discord';

export interface CallerRosterProbeRow {
  callers_has_name_key: boolean | null;
  renamed_roster_exists: boolean | null;
}

/** Which table holds the people an account can follow. */
export function profileSource(row: CallerRosterProbeRow | undefined): ProfileSource {
  if (row?.callers_has_name_key === true) return 'callers';
  if (row?.renamed_roster_exists === true) return 'relaydesk_callers';
  return 'discord';
}

export const CALLER_ROSTER_PROBE_SQL = `select
  exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'callers' and column_name = 'name_key'
  ) as callers_has_name_key,
  to_regclass('public.relaydesk_callers') is not null as renamed_roster_exists`;

/**
 * Traders on callout-trader: people in `relaydesk_callers`, not every feed the
 * worker auto-grouped into its own row (strategies like Dogwalker are signals).
 * Include someone with several feeds, anyone already followed, or a lone feed
 * whose name is not exactly the card title (e.g. "Shaymal Alerts" → Shaymal).
 */
export function relaydeskTradingCallersSql(): string {
  return `select c.id::text as id, c.display_name, c.last_seen_at
from public.relaydesk_callers c
where exists (
  select 1 from public.caller_signals cs where cs.caller_id = c.id and not cs.is_test
)
and (
  (select count(*) from public.caller_signals cs where cs.caller_id = c.id and not cs.is_test) > 1
  or exists (select 1 from public.accounts a where c.id = any(a.followed_caller_ids))
  or not (
    (select count(*) from public.caller_signals cs where cs.caller_id = c.id and not cs.is_test) = 1
    and lower(trim((select cs.signal_name from public.caller_signals cs
                     where cs.caller_id = c.id and not cs.is_test limit 1)))
        = lower(trim(c.display_name))
  )
)
order by c.display_name`;
}

/** Columns the Callers page needs. RelayDesk rename tables may lack Discord columns. */
export function profileListSql(source: Exclude<ProfileSource, 'discord'>): string {
  if (source === 'relaydesk_callers') return relaydeskTradingCallersSql();
  return `select id::text as id, discord_author_id, display_name, avatar_url, last_seen_at
from public.callers order by display_name`;
}

export interface ProfileListRow {
  id: string;
  discord_author_id?: string | null;
  display_name: string;
  avatar_url?: string | null;
  last_seen_at: Date | string;
}

export function callerFromProfile(row: ProfileListRow): {
  id: string;
  authorId: string | null;
  displayName: string;
  avatarUrl: string | null;
  lastSeenAt: string;
} {
  const seen = row.last_seen_at instanceof Date ? row.last_seen_at : new Date(row.last_seen_at);
  return {
    id: row.id,
    authorId: row.discord_author_id ?? null,
    displayName: row.display_name,
    avatarUrl: row.avatar_url ?? null,
    lastSeenAt: seen.toISOString(),
  };
}
