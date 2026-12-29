import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RelayDeskRequestError } from '../activityClient.js';
import { RelayDeskAuthError } from '../auth.js';
import {
  CAUTIOUS_INTERVAL_MS,
  CAUTIOUS_PERIOD_MS,
  FAILURE_BACKOFF_MAX_MS,
  IngestWorker,
  MIN_POLL_GAP_MS,
  RATE_LIMIT_BACKOFF_MIN_MS,
  toPollIntervalMs,
} from '../worker.js';

const POLL_INTERVAL_MS = 20_000;

const poll = vi.fn<(signal: AbortSignal) => Promise<number>>();
let shutdown: AbortController;
let worker: IngestWorker;
let running: Promise<void>;

const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const start = async (): Promise<void> => {
  running = worker.run(shutdown.signal);
  running.catch(() => undefined);
  await advance(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  poll.mockReset().mockResolvedValue(0);
  shutdown = new AbortController();
  worker = new IngestWorker({ poll }, POLL_INTERVAL_MS);
});

afterEach(async () => {
  shutdown.abort();
  await running.catch(() => undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('IngestWorker', () => {
  it('polls at once and then every interval', async () => {
    await start();
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(POLL_INTERVAL_MS - 1);
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('polls immediately on a signal once the minimum gap has passed', async () => {
    await start();
    await advance(MIN_POLL_GAP_MS);
    worker.pollSoon();
    await advance(0);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('collapses a burst of signals into one poll after the gap', async () => {
    await start();
    poll.mockResolvedValueOnce(1);
    for (let index = 0; index < 20; index += 1) worker.pollSoon();
    await advance(MIN_POLL_GAP_MS - 1);
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(2);
    await advance(MIN_POLL_GAP_MS);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('does not lose a signal that arrives while a poll is running', async () => {
    let finishPoll = (_count: number): void => undefined;
    poll.mockImplementationOnce(() => new Promise((resolve) => (finishPoll = resolve)));
    await start();
    worker.pollSoon();
    finishPoll(0);
    await advance(MIN_POLL_GAP_MS);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('backs off while polls fail and recovers', async () => {
    poll.mockRejectedValueOnce(new Error('502')).mockRejectedValueOnce(new Error('502'));
    await start();
    await advance(MIN_POLL_GAP_MS);
    expect(poll).toHaveBeenCalledTimes(2);
    await advance(2 * MIN_POLL_GAP_MS - 1);
    expect(poll).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(3);
    await advance(POLL_INTERVAL_MS);
    expect(poll).toHaveBeenCalledTimes(4);
  });

  it('keeps going through a temporary auth problem', async () => {
    poll.mockRejectedValueOnce(new RelayDeskAuthError('HTTP 503', 'unavailable'));
    await start();
    await advance(MIN_POLL_GAP_MS);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('never waits longer than the backoff cap', async () => {
    poll.mockRejectedValue(new Error('502'));
    await start();
    await advance(60 * 60_000);
    const callsAfterAnHour = poll.mock.calls.length;
    await advance(FAILURE_BACKOFF_MAX_MS);
    expect(poll).toHaveBeenCalledTimes(callsAfterAnHour + 1);
  });

  it('waits at least a minute after a 429 that does not say how long', async () => {
    poll.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429));
    await start();
    worker.pollSoon();
    await advance(RATE_LIMIT_BACKOFF_MIN_MS - 1);
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('keeps to the cautious pace for an hour after a 429, whatever the socket says', async () => {
    poll.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429));
    await start();
    await advance(RATE_LIMIT_BACKOFF_MIN_MS);
    worker.pollSoon();
    await advance(CAUTIOUS_INTERVAL_MS - 1);
    expect(poll).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(3);

    await advance(CAUTIOUS_PERIOD_MS);
    poll.mockClear();
    await advance(3 * POLL_INTERVAL_MS);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it('honours Retry-After even when signals arrive', async () => {
    const retryAfterMs = 90_000;
    poll.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429, retryAfterMs));
    await start();
    worker.pollSoon();
    await advance(retryAfterMs - 1);
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('rejects when the login is refused for good', async () => {
    poll.mockRejectedValueOnce(new RelayDeskAuthError('TOKEN_EXPIRED', 'rejected'));
    await start();
    await expect(running).rejects.toThrow('TOKEN_EXPIRED');
  });

  it.each([5, 30, 60])('accepts an interval of %d seconds', (seconds) => {
    expect(toPollIntervalMs(seconds)).toBe(seconds * 1_000);
  });

  it.each([0, 4.9, 61, -30])('refuses an interval of %d seconds', (seconds) => {
    expect(() => toPollIntervalMs(seconds)).toThrow('RELAYDESK_POLL_INTERVAL_SECONDS must be 5 to 60');
  });

  it('stops promptly on shutdown', async () => {
    await start();
    shutdown.abort();
    await expect(running).resolves.toBeUndefined();
    expect(poll).toHaveBeenCalledTimes(1);
  });
});
