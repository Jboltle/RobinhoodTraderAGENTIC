import { describe, expect, it } from 'vitest';

import { callerFromProfile, profileListSql, profileSource } from '../callerRoster.js';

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
  it('selects the renamed table only when that is the roster', () => {
    expect(profileListSql('relaydesk_callers')).toContain('public.relaydesk_callers');
    expect(profileListSql('callers')).not.toContain('relaydesk_callers');
  });
});

it('maps a roster row onto the Caller the page already renders', () => {
  expect(
    callerFromProfile({
      author_id: '11111111-1111-1111-1111-111111111111',
      display_name: 'Demon',
      avatar_url: null,
      last_seen_at: new Date('2026-12-29T18:00:00.000Z'),
    })
  ).toEqual({
    authorId: '11111111-1111-1111-1111-111111111111',
    displayName: 'Demon',
    avatarUrl: null,
    lastSeenAt: '2026-12-29T18:00:00.000Z',
  });
});
