import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKER_CONTACT_TIMEOUT_MS } from '../../ops/workerHealth.js';
import { OFF_HOURS_INTERVAL_MS, regularCheck, toCheckIntervalMs } from '../regularCheck.js';

const INTERVAL_MS = 5_000;
const MINUTE_MS = 60_000;
const request = vi.fn();
let shutdown: AbortController;

const startAt = (time: string): void => {
  vi.setSystemTime(new Date(time));
  void regularCheck({ request }, INTERVAL_MS).run(shutdown.signal);
};

beforeEach(() => {
  vi.useFakeTimers();
  request.mockReset();
  shutdown = new AbortController();
});

afterEach(() => {
  shutdown.abort();
  vi.useRealTimers();
});

describe('regularCheck', () => {
  it('asks at every interval while the market is open', async () => {
    startAt('2027-01-05T15:00:00Z');
    await vi.advanceTimersByTimeAsync(MINUTE_MS);

    expect(request).toHaveBeenCalledTimes(MINUTE_MS / INTERVAL_MS);
    expect(request).toHaveBeenCalledWith('regular_check');
  });

  it.each([
    ['overnight', '2027-01-05T03:00:00Z'],
    ['at the weekend', '2027-01-09T15:00:00Z'],
    ['on a holiday', '2027-01-18T15:00:00Z'],
  ])('asks every 4 minutes %s', async (_label, time) => {
    startAt(time);
    await vi.advanceTimersByTimeAsync(3 * OFF_HOURS_INTERVAL_MS);

    expect(request).toHaveBeenCalledTimes(3);
  });

  it('asks often enough outside market hours to keep the worker-contact alert quiet', () => {
    expect(OFF_HOURS_INTERVAL_MS).toBeLessThanOrEqual(WORKER_CONTACT_TIMEOUT_MS - MINUTE_MS);
  });

  it('picks up the pace at the opening bell', async () => {
    startAt('2027-01-05T14:29:50Z');
    await vi.advanceTimersByTimeAsync(2 * INTERVAL_MS);

    expect(request).toHaveBeenCalledTimes(1);
  });

  it('stops on shutdown', async () => {
    startAt('2027-01-05T15:00:00Z');
    shutdown.abort();
    request.mockReset();
    await vi.advanceTimersByTimeAsync(MINUTE_MS);

    expect(request).not.toHaveBeenCalled();
  });
});

describe('toCheckIntervalMs', () => {
  it.each([5, 30, 60])('accepts %d seconds', (seconds) => {
    expect(toCheckIntervalMs(seconds)).toBe(seconds * 1_000);
  });

  it.each([0, 4.9, 61, -30])('refuses %d seconds', (seconds) => {
    expect(() => toCheckIntervalMs(seconds)).toThrow('RELAYDESK_CHECK_INTERVAL_SECONDS must be 5 to 60');
  });
});
