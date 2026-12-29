import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RelayDeskRequestError } from '../activityClient.js';
import { RelayDeskAuthError } from '../auth.js';
import {
  FAILURE_BACKOFF_MAX_MS,
  IngestWorker,
  MIN_POLL_GAP_MS,
  POLL_INTERVAL_MS,
  SIGNAL_FOLLOW_UPS,
} from '../worker.js';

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
  worker = new IngestWorker({ poll });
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
    worker.onSignal();
    await advance(0);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('collapses a burst of signals into one poll after the gap', async () => {
    await start();
    poll.mockResolvedValueOnce(1);
    for (let index = 0; index < 20; index += 1) worker.onSignal();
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
    worker.onSignal();
    finishPoll(0);
    await advance(MIN_POLL_GAP_MS);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('looks again when a signal has no activity item yet, then settles', async () => {
    await start();
    await advance(MIN_POLL_GAP_MS);
    worker.onSignal();
    await advance(SIGNAL_FOLLOW_UPS * MIN_POLL_GAP_MS);
    expect(poll).toHaveBeenCalledTimes(2 + SIGNAL_FOLLOW_UPS);
    await advance(POLL_INTERVAL_MS - 1);
    expect(poll).toHaveBeenCalledTimes(2 + SIGNAL_FOLLOW_UPS);
  });

  it('stops looking as soon as the item appears', async () => {
    await start();
    await advance(MIN_POLL_GAP_MS);
    poll.mockResolvedValueOnce(1);
    worker.onSignal();
    await advance(MIN_POLL_GAP_MS);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('polls once, without follow-ups, after a reconnect', async () => {
    await start();
    await advance(MIN_POLL_GAP_MS);
    worker.onConnected();
    await advance(2 * MIN_POLL_GAP_MS);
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

  it('says it is failing from a failed poll until the next good one', async () => {
    poll.mockRejectedValueOnce(new RelayDeskRequestError('refused', 401));
    await start();
    expect(worker.isFailing).toBe(true);
    await advance(MIN_POLL_GAP_MS);
    expect(worker.isFailing).toBe(false);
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

  it('honours Retry-After even when signals arrive', async () => {
    const retryAfterMs = 90_000;
    poll.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429, retryAfterMs));
    await start();
    worker.onSignal();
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

  it('stops promptly on shutdown', async () => {
    await start();
    shutdown.abort();
    await expect(running).resolves.toBeUndefined();
    expect(poll).toHaveBeenCalledTimes(1);
  });
});
