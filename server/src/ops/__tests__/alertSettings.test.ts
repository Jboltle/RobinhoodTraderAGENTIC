/** A bad value costs one alert, never the process, and is never printed when secret. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ingestAlertSettings, noticePingUrl, workerPingUrl } from '../alertSettings.js';

const minutes = (count: number): number => count * 60 * 1000;
let stderr = '';

beforeEach(() => {
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('ping URLs', () => {
  it('reads each one', () => {
    vi.stubEnv('HEALTHCHECKS_INGEST_URL', ' https://hc-ping.com/a ');
    vi.stubEnv('HEALTHCHECKS_WORKER_URL', 'https://hc-ping.com/b');
    vi.stubEnv('HEALTHCHECKS_NOTICE_URL', 'https://hc-ping.com/c');
    expect(ingestAlertSettings().pingUrl).toBe('https://hc-ping.com/a');
    expect(workerPingUrl()).toBe('https://hc-ping.com/b');
    expect(noticePingUrl()).toBe('https://hc-ping.com/c');
    expect(stderr).toBe('');
  });

  it.each([
    'secret-uuid',
    'ftp://hc-ping.com/secret-uuid',
    'https://user:secret-uuid@hc-ping.com/a',
    'https://hc-ping.com/secret-uuid/log',
    'https://hc-ping.com/secret-uuid/fail/',
  ])('turns the alert off for %s, and does not print it', (value) => {
    vi.stubEnv('HEALTHCHECKS_WORKER_URL', value);
    expect(workerPingUrl()).toBeNull();
    expect(stderr).toContain('ALERT IS OFF');
    expect(stderr).toContain('HEALTHCHECKS_WORKER_URL');
    expect(stderr).not.toContain('secret-uuid');
  });

  it('warns about a missing one in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('HEALTHCHECKS_WORKER_URL', ' ');
    expect(workerPingUrl()).toBeNull();
    expect(stderr).toContain('alert is off');
  });
});

describe('the stale threshold', () => {
  it.each([
    ['', 60],
    ['5', 5],
    ['90', 90],
    ['390', 390],
  ])('reads "%s" as %d minutes', (value, expected) => {
    vi.stubEnv('INGEST_STALE_AFTER_MINUTES', value);
    expect(ingestAlertSettings().staleAfterMs).toBe(minutes(expected));
  });

  it.each(['0', '-5', 'soon', 'Infinity', '0.5', '391', '3600'])('falls back to the default for %s and says so', (value) => {
    vi.stubEnv('INGEST_STALE_AFTER_MINUTES', value);
    expect(ingestAlertSettings().staleAfterMs).toBe(minutes(60));
    expect(stderr).toContain('INGEST_STALE_AFTER_MINUTES');
  });
});
