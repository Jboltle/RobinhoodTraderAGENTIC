/** When silence counts as stale: only inside a session, measured over the whole window. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb } from '../../trader/__tests__/fakeDb.js';
import { judgeIngestFreshness, startIngestMonitor } from '../ingestHealth.js';

const STALE_AFTER_MS = 60 * 60 * 1000;

const judge = (now: string, latestIngestAt: string | null, alreadyStale = false) =>
  judgeIngestFreshness({
    now: new Date(now),
    latestIngestAt: latestIngestAt === null ? null : new Date(latestIngestAt),
    staleAfterMs: STALE_AFTER_MS,
    alreadyStale,
  });

// Monday 2027-01-04. New York is UTC-5, so the session is 14:30 to 21:00 UTC.
const FRIDAY_EVENT = '2026-12-31T20:00:00Z';

describe('judgeIngestFreshness', () => {
  it('is healthy when a row landed inside the window', () => {
    expect(judge('2027-01-04T17:00:00Z', '2027-01-04T16:01:00Z').healthy).toBe(true);
  });

  it('is stale when the newest row is older than the window', () => {
    const verdict = judge('2027-01-04T17:00:00Z', '2027-01-04T15:59:00Z');
    expect(verdict.healthy).toBe(false);
    expect(verdict.summary).toContain('60 minutes');
    expect(verdict.summary).toContain('2027-01-04T15:59:00.000Z');
  });

  it('is stale when nothing was ever ingested', () => {
    expect(judge('2027-01-04T17:00:00Z', null).healthy).toBe(false);
  });

  it('does not count the night before against the open', () => {
    expect(judge('2027-01-04T14:31:00Z', FRIDAY_EVENT).healthy).toBe(true);
    expect(judge('2027-01-04T15:29:00Z', FRIDAY_EVENT).healthy).toBe(true);
    expect(judge('2027-01-04T15:30:00Z', FRIDAY_EVENT).healthy).toBe(false);
  });

  it('judges the summer session in daylight time', () => {
    expect(judge('2027-07-06T14:29:00Z', FRIDAY_EVENT).healthy).toBe(true);
    expect(judge('2027-07-06T14:30:00Z', FRIDAY_EVENT).healthy).toBe(false);
  });

  it.each([
    ['after the close', '2027-01-04T21:00:00Z'],
    ['on a weekend', '2027-01-09T17:00:00Z'],
    ['on a market holiday', '2027-01-01T17:00:00Z'],
  ])('stays quiet %s', (_when, now) => {
    expect(judge(now, null).healthy).toBe(true);
  });
});

describe('an outage still open at the close', () => {
  it('stays stale until a row arrives', () => {
    expect(judge('2027-01-04T21:30:00Z', '2027-01-04T15:00:00Z', true).healthy).toBe(false);
    expect(judge('2027-01-04T21:30:00Z', '2027-01-04T21:29:00Z', true).healthy).toBe(true);
  });
});

describe('startIngestMonitor', () => {
  let stop: () => void = () => {};

  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reports the newest stored row', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-04T17:00:00Z') });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('OK'));
    vi.stubGlobal('fetch', fetchMock);
    const db = createFakeDb();
    db.seedMessage({ messageId: 'old', sentAt: '2027-01-04T15:00:00.000Z' });

    stop = startIngestMonitor({ db, pingUrl: 'https://hc-ping.com/uuid', staleAfterMs: STALE_AFTER_MS });
    await vi.advanceTimersByTimeAsync(0);
    expect(String(fetchMock.mock.lastCall![0])).toBe('https://hc-ping.com/uuid/fail');

    db.seedMessage({ messageId: 'new', sentAt: '2027-01-04T17:00:30.000Z' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(String(fetchMock.mock.lastCall![0])).toBe('https://hc-ping.com/uuid');
  });

  it('does not report a recovery when the market closes on an outage', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-04T20:59:30Z') });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('OK'));
    vi.stubGlobal('fetch', fetchMock);

    stop = startIngestMonitor({
      db: createFakeDb(),
      pingUrl: 'https://hc-ping.com/uuid',
      staleAfterMs: STALE_AFTER_MS,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'https://hc-ping.com/uuid/fail',
      'https://hc-ping.com/uuid/fail',
    ]);
  });

  it('does nothing without a ping URL', () => {
    const latestIngestAt = vi.fn(async () => null);
    stop = startIngestMonitor({ db: { latestIngestAt }, pingUrl: null, staleAfterMs: STALE_AFTER_MS });
    expect(latestIngestAt).not.toHaveBeenCalled();
  });
});
