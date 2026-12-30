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
