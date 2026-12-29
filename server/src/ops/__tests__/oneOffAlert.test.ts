import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const sleep = vi.hoisted(() => vi.fn(async (_ms: number): Promise<void> => {}));
vi.mock('node:timers/promises', () => ({ setTimeout: sleep }));

import { createOneOffAlerts, QUICK_RETRY_DELAY_MS, SLOW_RETRY_DELAY_MS } from '../oneOffAlert.js';

const PING_URL = 'https://hc-ping.com/secret-uuid';
const MINUTE_MS = 60_000;
const FAIL_URL = `${PING_URL}/fail`;
const fetchMock = vi.fn<typeof fetch>();
let stderr = '';

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async () => new Response('OK'));
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  fetchMock.mockReset();
  sleep.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pings = () => fetchMock.mock.calls.map(([url, init]) => [String(url), String(init!.body)]);

it('re-arms the check before each failure, so every alert notifies', async () => {
  const alerts = createOneOffAlerts(PING_URL);
  await Promise.all([alerts.send('first'), alerts.send('second')]);
  expect(pings()).toEqual([
    [PING_URL, expect.any(String)],
    [FAIL_URL, 'first'],
    [PING_URL, expect.any(String)],
    [FAIL_URL, 'second'],
  ]);
});

it('does nothing without a ping URL', async () => {
  await createOneOffAlerts(null).send('gap');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('retries an alert Healthchecks did not record', async () => {
  fetchMock.mockImplementationOnce(async () => new Response('OK (rate limited)'));
  await createOneOffAlerts(PING_URL).send('gap');
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([QUICK_RETRY_DELAY_MS]);
  expect(pings().at(-1)).toEqual([FAIL_URL, expect.stringMatching(/^gap/)]);
});

it('outlasts a Healthchecks outage of most of a day, and says when the alert was raised', async () => {
  const outageMs = 20 * 60 * MINUTE_MS;
  const raisedAt = new Date('2027-01-04T15:00:00Z');
  vi.useFakeTimers({ now: raisedAt, toFake: ['Date'] });
  sleep.mockImplementation(async (ms) => {
    vi.setSystemTime(Date.now() + ms);
  });
  fetchMock.mockImplementation(async () => {
    if (Date.now() < raisedAt.getTime() + outageMs) throw new Error('fetch failed');
    return new Response('OK');
  });

  const alerts = createOneOffAlerts(PING_URL);
  await Promise.all([alerts.send('first gap'), alerts.send('second gap')]);

  const delivered = pings().filter(([url]) => url === FAIL_URL).map(([, body]) => body);
  expect(delivered).toEqual([
    expect.stringMatching(/^first gap.*2027-01-04T15:00:00\.000Z/),
    expect.stringMatching(/^second gap.*2027-01-04T15:00:00\.000Z/),
  ]);
});

it('retries every minute at first, then less often', async () => {
  fetchMock.mockRejectedValue(new Error('fetch failed'));
  await createOneOffAlerts(PING_URL).send('gap');
  const delays = sleep.mock.calls.map(([ms]) => ms);
  expect(delays.slice(0, 10)).toEqual(Array(10).fill(QUICK_RETRY_DELAY_MS));
  expect(new Set(delays.slice(10))).toEqual(new Set([SLOW_RETRY_DELAY_MS]));
  expect(delays.reduce((total, ms) => total + ms, 0)).toBeGreaterThanOrEqual(24 * 60 * MINUTE_MS);
});

it('gives up without rejecting, logs what was lost, and still sends the next one', async () => {
  const alerts = createOneOffAlerts(PING_URL);
  fetchMock.mockRejectedValue(new Error('fetch failed'));
  await alerts.send('lost gap');
  expect(stderr).toContain('one-off alert was never delivered');
  expect(stderr).toContain('lost gap');
  expect(stderr).not.toContain('secret-uuid');

  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response('OK'));
  await alerts.send('next gap');
  expect(pings().at(-1)).toEqual([FAIL_URL, 'next gap']);
});
