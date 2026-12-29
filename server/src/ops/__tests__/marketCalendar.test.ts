import { describe, expect, it } from 'vitest';

import { marketMsBetween } from '../marketCalendar.js';

const minutesOpen = (from: string, to: string): number =>
  marketMsBetween(new Date(from), new Date(to)) / 60_000;

const FULL_SESSION = 390;
const EARLY_SESSION = 210;

describe('marketMsBetween', () => {
  it.each([
    ['inside a session', '2027-01-04T15:00:00Z', '2027-01-04T15:45:00Z', 45],
    ['only the part after the open', '2027-01-04T10:00:00Z', '2027-01-04T14:40:00Z', 10],
    ['only the part before the close', '2027-01-04T20:50:00Z', '2027-01-05T02:00:00Z', 10],
    ['across a night', '2027-01-04T20:50:00Z', '2027-01-05T14:40:00Z', 20],
    ['nothing over a weekend', '2027-01-08T21:00:00Z', '2027-01-11T14:30:00Z', 0],
    ['nothing when the row is newer than the clock', '2027-01-04T16:00:00Z', '2027-01-04T15:00:00Z', 0],
  ])('counts %s', (_what, from, to, minutes) => {
    expect(minutesOpen(from, to)).toBe(minutes);
  });

  it('follows daylight saving time', () => {
    expect(minutesOpen('2027-03-12T00:00:00Z', '2027-03-12T14:31:00Z')).toBe(1);
    expect(minutesOpen('2027-03-15T00:00:00Z', '2027-03-15T13:31:00Z')).toBe(1);
  });

  it.each(['2027-12-24', '2028-04-14', '2029-07-04'])('skips the holiday %s', (day) => {
    expect(minutesOpen(`${day}T05:00:00Z`, `${day}T23:00:00Z`)).toBe(0);
  });

  it.each(['2027-11-26', '2028-07-03', '2029-12-24'])('stops at 13:00 on %s', (day) => {
    expect(minutesOpen(`${day}T05:00:00Z`, `${day}T23:00:00Z`)).toBe(EARLY_SESSION);
  });

  it('counts New Year 2028, which the NYSE does not observe', () => {
    expect(minutesOpen('2027-12-31T05:00:00Z', '2028-01-01T23:00:00Z')).toBe(FULL_SESSION);
  });
});
