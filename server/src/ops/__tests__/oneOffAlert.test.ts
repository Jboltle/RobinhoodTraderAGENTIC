import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const sleep = vi.hoisted(() => vi.fn(async (_ms: number): Promise<void> => {}));
vi.mock('node:timers/promises', () => ({ setTimeout: sleep }));

import { createOneOffAlerts, RETRY_DELAY_MS } from '../oneOffAlert.js';

const PING_URL = 'https://hc-ping.com/secret-uuid';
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
  sleep.mockClear();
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
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([RETRY_DELAY_MS]);
  expect(pings().at(-1)).toEqual([FAIL_URL, 'gap']);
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
