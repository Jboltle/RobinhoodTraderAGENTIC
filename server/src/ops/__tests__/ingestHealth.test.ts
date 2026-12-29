/** Replays a session clock against a newest-row time, and checks what gets pinged. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startIngestMonitor } from '../ingestHealth.js';

const PING_URL = 'https://hc-ping.com/uuid';
const STALE_AFTER_MS = 60 * 60 * 1000;
const REPORT_MS = 60 * 1000;

const fetchMock = vi.fn<typeof fetch>();
const sendAlert = vi.fn(async (_summary: string): Promise<void> => {});
let latestRow: Date | null = null;
let stop: () => void = () => {};

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async () => new Response('OK'));
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
});

afterEach(() => {
  stop();
  fetchMock.mockReset();
  sendAlert.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function boot(): void {
  stop = startIngestMonitor({
    latestRowAt: async () => latestRow,
    oneOffAlerts: { send: sendAlert },
    pingUrl: PING_URL,
    staleAfterMs: STALE_AFTER_MS,
  });
}

function bootAt(now: string, newestRow: string | null): void {
  vi.useFakeTimers({ now: new Date(now) });
  latestRow = newestRow === null ? null : new Date(newestRow);
  boot();
}

const runUntil = (at: string) => vi.advanceTimersByTimeAsync(Date.parse(at) - Date.now());
const isGreen = (): boolean => String(fetchMock.mock.lastCall![0]) === PING_URL;
const failedPings = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/fail'));

/** Runs until the first failed ping and returns the time. */
async function firstFailure(): Promise<string> {
  while (failedPings().length === 0) await vi.advanceTimersByTimeAsync(REPORT_MS);
  return new Date().toISOString();
}

// Monday 2027-01-04. New York is UTC-5, so the session is 14:30 to 21:00 UTC.
describe('the stale-ingest check', () => {
  it('turns red past the threshold and green on the next row', async () => {
    bootAt('2027-01-04T16:00:00Z', '2027-01-04T15:30:00Z');
    await runUntil('2027-01-04T16:30:00Z');
    expect(isGreen()).toBe(true);
    await runUntil('2027-01-04T16:31:00Z');
    expect(isGreen()).toBe(false);

    latestRow = new Date();
    await runUntil('2027-01-04T16:32:00Z');
    expect(isGreen()).toBe(true);
  });

  it('is red when nothing was ever ingested', async () => {
    bootAt('2027-01-04T17:00:00Z', null);
    await runUntil('2027-01-04T17:05:00Z');
    expect(isGreen()).toBe(false);
  });

  it('does not count the night against the open', async () => {
    bootAt('2027-01-05T14:00:00Z', '2027-01-04T20:55:00Z');
    await runUntil('2027-01-05T15:25:00Z');
    expect(isGreen()).toBe(true);
  });

  it.each([
    ['14:59', '2027-01-04T19:59:00Z', '2027-01-04T21:00:00.000Z'],
    ['15:05', '2027-01-04T20:05:00Z', '2027-01-05T14:36:00.000Z'],
    ['15:59', '2027-01-04T20:59:00Z', '2027-01-05T15:30:00.000Z'],
  ])('carries silence that began at %s over the close', async (_time, lastRow, alertAt) => {
    bootAt(lastRow, lastRow);
    const alertedAt = Date.parse(await firstFailure());
    expect(Math.abs(alertedAt - Date.parse(alertAt))).toBeLessThanOrEqual(REPORT_MS);
  });

  it('stays red through a restart outside market hours', async () => {
    bootAt('2027-01-04T20:00:00Z', '2027-01-04T18:00:00Z');
    await runUntil('2027-01-05T14:00:00Z');
    stop();
    boot();
    await runUntil('2027-01-05T14:20:00Z');
    expect(failedPings()).toHaveLength(fetchMock.mock.calls.length);
  });
});

describe('reminders while the check stays red', () => {
  it('sends one per further threshold of market silence, so a new outage is not hidden', async () => {
    // Quiet from 14:58 on Friday, then nothing on Monday either.
    bootAt('2027-01-08T20:00:00Z', '2027-01-08T19:58:00Z');
    await runUntil('2027-01-11T14:29:00Z');
    expect(isGreen()).toBe(false);
    expect(sendAlert).not.toHaveBeenCalled();

    await runUntil('2027-01-11T15:30:00Z');
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert.mock.calls[0]![0]).toContain('Still stale');
    await runUntil('2027-01-11T16:30:00Z');
    expect(sendAlert).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['just before', '2027-01-04T19:59:30Z'],
    ['just after', '2027-01-04T20:00:30Z'],
  ])('is not lost to a restart %s it is due', async (_when, restartAt) => {
    // The fourth hour of silence ends at 20:00.
    bootAt(restartAt, '2027-01-04T16:00:00Z');
    await runUntil('2027-01-04T20:50:00Z');
    expect(sendAlert).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['later in the session', '2027-01-04T20:15:00Z', '2027-01-04T20:50:00Z'],
    ['overnight', '2027-01-05T02:00:00Z', '2027-01-05T14:00:00Z'],
  ])('does not repeat one after a restart %s', async (_when, restartAt, until) => {
    // Overnight, the newest hour of silence ended as the market closed.
    const lastRow = until.startsWith('2027-01-05') ? '2027-01-04T18:58:00Z' : '2027-01-04T16:00:00Z';
    bootAt(restartAt, lastRow);
    await runUntil(until);
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it('sends none when nothing was ever ingested', async () => {
    bootAt('2027-01-04T15:00:00Z', null);
    await runUntil('2027-01-04T20:50:00Z');
    expect(sendAlert).not.toHaveBeenCalled();
  });
});

it('does nothing without a ping URL', async () => {
  vi.useFakeTimers();
  const latestRowAt = vi.fn(async () => null);
  stop = startIngestMonitor({
    latestRowAt,
    oneOffAlerts: { send: sendAlert },
    pingUrl: null,
    staleAfterMs: STALE_AFTER_MS,
  });
  await vi.advanceTimersByTimeAsync(REPORT_MS);
  expect(latestRowAt).not.toHaveBeenCalled();
});
