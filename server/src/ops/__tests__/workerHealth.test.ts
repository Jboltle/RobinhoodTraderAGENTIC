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

it('never vouches for a worker that has only booted', async () => {
  worker = startWorkerHealth(PING_URL);
  await vi.advanceTimersByTimeAsync(WORKER_CONTACT_TIMEOUT_MS);
  expect(fetchMock).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS);
  expect(lastPing()).toBe(`${PING_URL}/fail`);
});

it.each([20, 240])('lets a worker that crashes every %d seconds go silent', async (lifetimeSeconds) => {
  for (let restart = 0; restart < 30; restart += 1) {
    worker = startWorkerHealth(PING_URL);
    await vi.advanceTimersByTimeAsync(lifetimeSeconds * 1000);
    worker.stop();
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([40, 90, 150])('lets a worker that stores once and crashes at %d seconds go silent', async (lifetimeSeconds) => {
  for (let restart = 0; restart < 30; restart += 1) {
    worker = startWorkerHealth(PING_URL);
    worker.markContact();
    await vi.advanceTimersByTimeAsync(lifetimeSeconds * 1000);
    worker.stop();
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it('is healthy while contact is recent, and fails once it is not', async () => {
  worker = startWorkerHealth(PING_URL);
  worker.markContact();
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
  await vi.advanceTimersByTimeAsync(WORKER_CONTACT_TIMEOUT_MS);
  expect(fetchMock).not.toHaveBeenCalled();
});
