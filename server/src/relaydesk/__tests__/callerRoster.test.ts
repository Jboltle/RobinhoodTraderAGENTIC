import { describe, expect, it } from 'vitest';

import {
  callerFromProfile,
  profileListSql,
  profileSource,
  relaydeskTradingCallersSql,
} from '../callerRoster.js';

describe('profileSource', () => {
  it('reads the greenfield callers table when that table has name_key', () => {
    expect(profileSource({ callers_has_name_key: true, renamed_roster_exists: true })).toBe('callers');
  });

  it('reads the renamed roster when callers is the Discord table', () => {
    expect(profileSource({ callers_has_name_key: false, renamed_roster_exists: true })).toBe('relaydesk_callers');
  });

  it('leaves a Discord-only database on the Discord roster', () => {
    expect(profileSource(undefined)).toBe('discord');
    expect(profileSource({ callers_has_name_key: false, renamed_roster_exists: false })).toBe('discord');
  });
});

describe('profileListSql', () => {
  it('reads relaydesk_callers without Discord-only columns', () => {
    expect(profileListSql('relaydesk_callers')).toContain('relaydesk_callers');
    expect(profileListSql('relaydesk_callers')).not.toContain('discord_author_id');
  });

  it('omits lone signal-only rows from the Callers page', () => {
    expect(relaydeskTradingCallersSql()).toContain('caller_signals');
    expect(relaydeskTradingCallersSql()).toContain('followed_caller_ids');
    expect(relaydeskTradingCallersSql()).toMatch(/signal_name[\s\S]*display_name/);
  });
});

describe('callerFromProfile', () => {
  it('returns roster ids for Following and null authorId for RelayDesk-only rows', () => {
    expect(
      callerFromProfile({
        id: '550e8400-e29b-41d4-a716-446655440000',
        display_name: 'Shaymal',
        last_seen_at: '2026-12-30T12:00:00.000Z',
      })
    ).toEqual({
      id: '550e8400-e29b-41d4-a716-446655440000',
      authorId: null,
      displayName: 'Shaymal',
      avatarUrl: null,
      lastSeenAt: '2026-12-30T12:00:00.000Z',
    });
  });
});
