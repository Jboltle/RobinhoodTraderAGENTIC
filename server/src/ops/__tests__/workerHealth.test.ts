/** The worker's own alert: alive is not enough, it has to be reaching its upstream. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { REPORT_INTERVAL_MS } from '../healthReporter.js';
import { WORKER_CONTACT_TIMEOUT_MS, startWorkerHealth, type WorkerHealth } from '../workerHealth.js';

const PING_URL = 'https://hc-ping.com/uuid';
const fetchMock = vi.fn<typeof fetch>();
let worker: WorkerHealth | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async () => new Response('OK'));
});

afterEach(() => {
  worker?.stop();
  fetchMock.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const lastPing = () => String(fetchMock.mock.lastCall![0]);

it('allows the full timeout after boot, then fails without contact', async () => {
  worker = startWorkerHealth(PING_URL);
  await vi.advanceTimersByTimeAsync(WORKER_CONTACT_TIMEOUT_MS);
  expect(lastPing()).toBe(PING_URL);

  await vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS);
  expect(lastPing()).toBe(`${PING_URL}/fail`);
});

it('recovers on the next contact', async () => {
  worker = startWorkerHealth(PING_URL);
  await vi.advanceTimersByTimeAsync(WORKER_CONTACT_TIMEOUT_MS + REPORT_INTERVAL_MS);
  expect(lastPing()).toBe(`${PING_URL}/fail`);

  worker.markContact();
  await vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS);
  expect(lastPing()).toBe(PING_URL);
});

it('accepts contact but never pings without a URL', async () => {
  worker = startWorkerHealth(null);
  worker.markContact();
  await vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS);
  expect(fetchMock).not.toHaveBeenCalled();
});
