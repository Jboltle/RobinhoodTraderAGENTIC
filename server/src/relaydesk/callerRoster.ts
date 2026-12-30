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

/** Which table holds the profiles the Callers page shows. */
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

/** Columns the Callers page already reads. The id is what Following stores. */
export function profileListSql(source: Exclude<ProfileSource, 'discord'>): string {
  const table = source === 'callers' ? 'public.callers' : 'public.relaydesk_callers';
  return `select id::text as author_id, display_name, avatar_url, last_seen_at from ${table} order by display_name`;
}

export interface ProfileListRow {
  author_id: string;
  display_name: string;
  avatar_url: string | null;
  last_seen_at: Date | string;
}

export function callerFromProfile(row: ProfileListRow): {
  authorId: string;
  displayName: string;
  avatarUrl: string | null;
  lastSeenAt: string;
} {
  const seen = row.last_seen_at instanceof Date ? row.last_seen_at : new Date(row.last_seen_at);
  return {
    authorId: row.author_id,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    lastSeenAt: seen.toISOString(),
  };
}
