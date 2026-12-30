import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RelayDeskRequestError } from '../activityClient.js';
import { RelayDeskAuthError } from '../auth.js';
import { FetchRequests } from '../fetchRequests.js';
import { pause } from '../pause.js';
import { StoreError } from '../storeError.js';
import type { IngestEvent } from '../types.js';
import {
  CAUTIOUS_INTERVAL_MS,
  CAUTIOUS_PERIOD_MS,
  FETCHES_PER_OLDER_PAGE,
  FAILURE_BACKOFF_MAX_MS,
  FAILURE_BACKOFF_MIN_MS,
  FILL_GAP_MS,
  IngestWorker,
  OLDER_PAGE_MAX_WAIT_MS,
  RATE_LIMIT_BACKOFF_MIN_MS,
  SIGNAL_FETCH_GAP_MS,
} from '../worker.js';

const HOUR_MS = 60 * 60_000;
const SLOW_ANSWER_MS = 8_000;
const TRADER_STALENESS_WINDOW_MS = 2 * 60_000;

const reader = {
  fetchNew: vi.fn<(signal: AbortSignal) => Promise<IngestEvent[]>>(),
  fillNext: vi.fn<(signal: AbortSignal) => Promise<void>>(),
  hasMissedPeriod: false,
};
const { fetchNew, fillNext } = reader;
const onFetched = vi.fn();
let requests: FetchRequests;
let shutdown: AbortController;
let running: Promise<void>;

const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const start = async (): Promise<void> => {
  running = new IngestWorker({ reader, requests, onFetched }).run(shutdown.signal);
  running.catch(() => undefined);
  await advance(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  fetchNew.mockReset().mockResolvedValue([]);
  fillNext.mockReset().mockResolvedValue(undefined);
  reader.hasMissedPeriod = false;
  onFetched.mockReset();
  requests = new FetchRequests();
  shutdown = new AbortController();
});

afterEach(async () => {
  shutdown.abort();
  await running?.catch(() => undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('fetching on request', () => {
  it('fetches at once, then only when something asks', async () => {
    await start();
    await advance(HOUR_MS);
    expect(fetchNew).toHaveBeenCalledTimes(1);

    requests.request('signal');
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it.each(['regular_check', 'socket_connected', 'signal'] as const)('fetches at once for a %s', async (reason) => {
    await start();
    requests.request(reason);
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('turns requests made together into one fetch', async () => {
    await start();
    for (let index = 0; index < 20; index += 1) requests.request('signal');
    await advance(HOUR_MS);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('does not lose a request made while a fetch is running', async () => {
    let finishFetch = (_stored: IngestEvent[]): void => undefined;
    fetchNew.mockImplementationOnce(() => new Promise((resolve) => (finishFetch = resolve)));
    await start();
    requests.request('signal');
    finishFetch([]);
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('runs one fetch at a time, however slow it is', async () => {
    fetchNew.mockImplementation(() => new Promise(() => undefined));
    await start();
    requests.request('regular_check');
    requests.request('signal');
    await advance(HOUR_MS);
    expect(fetchNew).toHaveBeenCalledTimes(1);
    running = Promise.resolve();
  });

  it('fetches at most once a second for signals, starting with the first at once', async () => {
    await start();
    const frameIntervalMs = 100;
    const seconds = 10;
    for (let sentMs = 0; sentMs < seconds * SIGNAL_FETCH_GAP_MS; sentMs += frameIntervalMs) {
      requests.request('signal');
      await advance(0);
      if (sentMs === 0) expect(fetchNew).toHaveBeenCalledTimes(2);
      await advance(frameIntervalMs);
    }
    expect(fetchNew.mock.calls.length).toBeLessThanOrEqual(1 + seconds + 1);
    expect(fetchNew.mock.calls.length).toBeGreaterThanOrEqual(seconds);
  });

  it('limits signals while fetches fail, too', async () => {
    fetchNew.mockRejectedValue(new Error('502'));
    await start();
    requests.request('signal');
    await advance(0);
    requests.request('signal');
    await advance(SIGNAL_FETCH_GAP_MS - 1);
    expect(fetchNew).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(fetchNew).toHaveBeenCalledTimes(3);
  });

  it('stops promptly on shutdown', async () => {
    await start();
    shutdown.abort();
    await expect(running).resolves.toBeUndefined();
    expect(fetchNew).toHaveBeenCalledTimes(1);
  });
});

describe('a failed fetch', () => {
  it('is repeated without being asked, and does not count as healthy', async () => {
    fetchNew.mockRejectedValueOnce(new Error('502')).mockRejectedValueOnce(new Error('502'));
    await start();
    await advance(FAILURE_BACKOFF_MIN_MS);
    expect(fetchNew).toHaveBeenCalledTimes(2);
    await advance(2 * FAILURE_BACKOFF_MIN_MS - 1);
    expect(fetchNew).toHaveBeenCalledTimes(2);
    expect(onFetched).not.toHaveBeenCalled();
    await advance(1);
    expect(fetchNew).toHaveBeenCalledTimes(3);
    expect(onFetched).toHaveBeenCalledTimes(1);
  });

  it('is repeated well inside the two minutes the trader allows, however long it has failed', async () => {
    fetchNew.mockRejectedValue(new Error('502'));
    await start();
    await advance(HOUR_MS);
    fetchNew.mockClear();
    await advance(FAILURE_BACKOFF_MAX_MS);
    expect(fetchNew).toHaveBeenCalledTimes(1);
    expect(FAILURE_BACKOFF_MAX_MS).toBeLessThanOrEqual(TRADER_STALENESS_WINDOW_MS / 4);
  });

  it('is repeated at once after a reconnect or signal, but not for a regular check', async () => {
    fetchNew.mockRejectedValue(new Error('502'));
    await start();
    await advance((1 + 2 + 4) * FAILURE_BACKOFF_MIN_MS);
    fetchNew.mockClear();
    requests.request('regular_check');
    await advance(FAILURE_BACKOFF_MIN_MS);
    expect(fetchNew).not.toHaveBeenCalled();
    requests.request('socket_connected');
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(1);
  });

  it('is not repeated before the time a server error asks for', async () => {
    const retryAfterMs = 50_000;
    fetchNew.mockRejectedValueOnce(new RelayDeskRequestError('unavailable', 503, retryAfterMs));
    await start();
    requests.request('signal');
    await advance(retryAfterMs - 1);
    expect(fetchNew).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('keeps going through a temporary auth problem', async () => {
    fetchNew.mockRejectedValueOnce(new RelayDeskAuthError('HTTP 503', 'unavailable'));
    await start();
    await advance(FAILURE_BACKOFF_MIN_MS);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('ends the worker when the login is refused for good', async () => {
    fetchNew.mockRejectedValueOnce(new RelayDeskAuthError('TOKEN_EXPIRED', 'rejected'));
    await start();
    await expect(running).rejects.toThrow('TOKEN_EXPIRED');
  });
});

describe('a rate limit', () => {
  it.each([
    ['a minute when RelayDesk does not say how long', null, RATE_LIMIT_BACKOFF_MIN_MS],
    ['as long as RelayDesk asks', 90_000, 90_000],
    ['no longer than RelayDesk asks', 12_000, 12_000],
  ])('waits %s, whatever asks for a fetch', async (_label, retryAfterMs, waitMs) => {
    fetchNew.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429, retryAfterMs));
    await start();
    requests.request('signal');
    await advance(waitMs - 1);
    expect(fetchNew).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('waits longer when the wait RelayDesk asked for was not enough', async () => {
    fetchNew.mockRejectedValue(new RelayDeskRequestError('slow down', 429, 1_000));
    await start();
    await advance(1_000);
    expect(fetchNew).toHaveBeenCalledTimes(2);
    await advance(RATE_LIMIT_BACKOFF_MIN_MS);
    expect(fetchNew).toHaveBeenCalledTimes(2);
    await advance(RATE_LIMIT_BACKOFF_MIN_MS);
    expect(fetchNew).toHaveBeenCalledTimes(3);
  });

  it('slows the regular check and fills for an hour, but not a signal', async () => {
    fetchNew.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429));
    reader.hasMissedPeriod = true;
    await start();
    await advance(RATE_LIMIT_BACKOFF_MIN_MS);
    requests.request('regular_check');
    await advance(CAUTIOUS_INTERVAL_MS - 1);
    expect(fetchNew).toHaveBeenCalledTimes(2);
    expect(fillNext).not.toHaveBeenCalled();
    await advance(1);
    expect(fetchNew).toHaveBeenCalledTimes(3);
    requests.request('signal');
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(4);

    await advance(CAUTIOUS_PERIOD_MS);
    requests.request('regular_check');
    await advance(0);
    fetchNew.mockClear();
    requests.request('regular_check');
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(1);
  });

  it('during a fill holds up fetches too', async () => {
    reader.hasMissedPeriod = true;
    fillNext.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429));
    await start();
    await advance(FILL_GAP_MS);
    requests.request('signal');
    await advance(RATE_LIMIT_BACKOFF_MIN_MS - 1);
    expect(fetchNew).toHaveBeenCalledTimes(1);
    expect(fillNext).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });
});

describe('a missed period', () => {
  beforeEach(() => {
    reader.hasMissedPeriod = true;
  });

  it('is filled a page at a time while a request still gets its fetch', async () => {
    await start();
    await advance(2 * FILL_GAP_MS);
    expect(fillNext).toHaveBeenCalledTimes(2);
    requests.request('signal');
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('does not hold up fetches when a page of it fails', async () => {
    fillNext.mockRejectedValue(new Error('502'));
    await start();
    await advance(FILL_GAP_MS);
    expect(fillNext).toHaveBeenCalledTimes(1);
    requests.request('signal');
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('gives way to a signal at once', async () => {
    fillNext.mockImplementationOnce(
      (signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    );
    await start();
    await advance(FILL_GAP_MS);
    requests.request('signal');
    await advance(0);
    expect(fetchNew).toHaveBeenCalledTimes(2);
  });

  it('waits while fetches fail', async () => {
    fetchNew.mockRejectedValue(new Error('502'));
    await start();
    await advance(HOUR_MS);
    expect(fillNext).not.toHaveBeenCalled();
  });

  /** Every fetch ends with the next regular check already due, as when RelayDesk answers slowly. */
  const alwaysDue = (): void => {
    fetchNew.mockImplementation(async (signal) => {
      requests.request('regular_check');
      await pause(SLOW_ANSWER_MS, signal);
      return [];
    });
  };

  it('gets a page after every few checks when RelayDesk is too slow to leave time between them', async () => {
    alwaysDue();
    await start();
    await advance(2 * FETCHES_PER_OLDER_PAGE * SLOW_ANSWER_MS);

    expect(fillNext).toHaveBeenCalledTimes(2);
    expect(fetchNew.mock.calls.length).toBeGreaterThanOrEqual(2 * FETCHES_PER_OLDER_PAGE);
  });

  it('goes on during the slow hour after a rate limit', async () => {
    fetchNew.mockRejectedValueOnce(new RelayDeskRequestError('slow down', 429));
    await start();
    await advance(RATE_LIMIT_BACKOFF_MIN_MS);
    for (let check = 0; check < 2 * FETCHES_PER_OLDER_PAGE; check += 1) {
      requests.request('regular_check');
      await advance(CAUTIOUS_INTERVAL_MS);
    }

    expect(fillNext).toHaveBeenCalledTimes(2);
  });

  it('interrupts its page only for a signal, and then still owes one', async () => {
    let fillSignal = new AbortController().signal;
    fillNext.mockImplementation(
      (signal) =>
        new Promise((_resolve, reject) => {
          fillSignal = signal;
          signal.addEventListener('abort', () => reject(signal.reason));
        })
    );
    await start();
    await advance(FILL_GAP_MS);
    requests.request('regular_check');
    requests.request('socket_connected');
    await advance(SLOW_ANSWER_MS);
    expect(fillSignal.aborted).toBe(false);

    requests.request('signal');
    await advance(0);
    expect(fillSignal.aborted).toBe(true);
    expect(fetchNew).toHaveBeenCalledTimes(2);

    fillNext.mockClear();
    for (let check = 0; check < FETCHES_PER_OLDER_PAGE; check += 1) {
      requests.request('regular_check');
      await advance(SIGNAL_FETCH_GAP_MS);
    }
    expect(fillNext).toHaveBeenCalledTimes(1);
  });

  it('still gets a whole page now and then while signals never pause', async () => {
    const answer = async (signal: AbortSignal): Promise<void> => {
      await pause(SLOW_ANSWER_MS, signal);
      signal.throwIfAborted();
    };
    let finishedPages = 0;
    fetchNew.mockImplementation(async (signal) => {
      await answer(signal);
      return [];
    });
    fillNext.mockImplementation(async (signal) => {
      await answer(signal);
      finishedPages += 1;
    });
    const signals = setInterval(() => requests.request('signal'), SIGNAL_FETCH_GAP_MS);
    await start();
    const waitForPageMs = FETCHES_PER_OLDER_PAGE * SLOW_ANSWER_MS + OLDER_PAGE_MAX_WAIT_MS;
    await advance(waitForPageMs - SLOW_ANSWER_MS);
    expect(finishedPages).toBe(0);
    await advance(3 * SLOW_ANSWER_MS);
    expect(finishedPages).toBe(1);

    fetchNew.mockClear();
    await advance(2 * SLOW_ANSWER_MS);
    clearInterval(signals);
    expect(fetchNew.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(finishedPages).toBe(1);
  });
});

describe('an event that breaks a database rule', () => {
  beforeEach(() => {
    fetchNew.mockRejectedValue(new StoreError('broken rule', '23514'));
  });

  it('does not count as healthy, but slows down neither regular checks nor a missed period', async () => {
    reader.hasMissedPeriod = true;
    await start();
    await advance(2 * FILL_GAP_MS);
    expect(fillNext).toHaveBeenCalledTimes(2);

    for (let check = 0; check < 5; check += 1) {
      requests.request('regular_check');
      await advance(0);
    }
    expect(fetchNew).toHaveBeenCalledTimes(6);
    expect(onFetched).not.toHaveBeenCalled();
  });

  it('is logged once, not at every check', async () => {
    await start();
    requests.request('regular_check');
    await advance(0);
    expect(vi.mocked(process.stderr.write)).toHaveBeenCalledTimes(1);
  });
});
