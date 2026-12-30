import { describe, expect, it } from 'vitest';

import { profileSource } from '../callerRoster.js';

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
