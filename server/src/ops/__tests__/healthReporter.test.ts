/** The Healthchecks ping protocol: what is sent, and when nothing is. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIRST_REPORT_DELAY_MS, REPORT_INTERVAL_MS, startHealthReporter, type HealthVerdict } from '../healthReporter.js';

const PING_URL = 'https://hc-ping.com/secret-uuid';
const HEALTHY: HealthVerdict = { healthy: true, summary: 'fine' };
const FAILING: HealthVerdict = { healthy: false, summary: 'broken' };

const fetchMock = vi.fn<typeof fetch>();
let stderr = '';
let stop: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async () => new Response('OK'));
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  stop();
  fetchMock.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const start = (check: () => HealthVerdict | null, pingUrl = PING_URL): void => {
  stop = startHealthReporter({ name: 'test', pingUrl, check });
};
const firstReport = () => vi.advanceTimersByTimeAsync(FIRST_REPORT_DELAY_MS);
const nextReport = () => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS);
const pingedUrls = () => fetchMock.mock.calls.map(([url]) => String(url));

describe('startHealthReporter', () => {
  it('pings success every interval, once the process has stayed up', async () => {
    start(() => HEALTHY);
    await vi.advanceTimersByTimeAsync(FIRST_REPORT_DELAY_MS - 1);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await nextReport();
    expect(pingedUrls()).toEqual([PING_URL, PING_URL]);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'POST', body: 'fine' });
  });

  it('pings /fail with the summary while the check is failing', async () => {
    start(() => FAILING);
    await firstReport();
    expect(pingedUrls()).toEqual([`${PING_URL}/fail`]);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ body: 'broken' });
  });

  it('puts /fail before a query string', async () => {
    start(() => FAILING, 'https://hc-ping.com/key/ingest?create=1');
    await firstReport();
    expect(pingedUrls()).toEqual(['https://hc-ping.com/key/ingest/fail?create=1']);
  });

  it('logs a failure once, not on every report', async () => {
    start(() => FAILING);
    await firstReport();
    await nextReport();
    await nextReport();
    expect(stderr.match(/health check failing/g)).toHaveLength(1);
  });

  it('sends nothing when the check itself throws, then carries on', async () => {
    const check = vi.fn(() => HEALTHY).mockImplementationOnce(() => {
      throw new Error('database unreachable');
    });
    start(check);
    await firstReport();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stderr).toContain('database unreachable');

    await nextReport();
    expect(pingedUrls()).toEqual([PING_URL]);
  });

  it('warns when Healthchecks answers 200 without accepting the ping, and keeps the URL out of the log', async () => {
    fetchMock.mockImplementation(async () => new Response('OK (not found)'));
    start(() => HEALTHY);
    await firstReport();
    expect(stderr).toContain('OK (not found)');
    expect(stderr).not.toContain('secret-uuid');
  });

  it('survives an unreachable Healthchecks', async () => {
    fetchMock.mockRejectedValueOnce(new Error('fetch failed'));
    start(() => HEALTHY);
    await firstReport();
    await nextReport();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops', async () => {
    start(() => HEALTHY);
    await firstReport();
    stop();
    await nextReport();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stays stopped when stopped during a report', async () => {
    fetchMock.mockImplementationOnce(async () => {
      stop();
      return new Response('OK');
    });
    start(() => HEALTHY);
    await firstReport();
    await nextReport();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing while there is nothing to vouch for', async () => {
    start(() => null);
    await firstReport();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts the answer to a ping that created the check', async () => {
    fetchMock.mockImplementation(async () => new Response('Created', { status: 201 }));
    start(() => HEALTHY);
    await firstReport();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stderr).not.toContain('not delivered');
  });
});
