/**
 * Environment for the ingest alerts. Kept out of shared/config.ts because that
 * file stops the process on a bad value, and a typo in an optional alert must
 * not stop exits and Max Loss. Each process reads only the settings it uses.
 */
import { createLogger } from '../shared/logger.js';

const log = createLogger('ops:settings');

const MS_PER_MINUTE = 60_000;
const DEFAULT_STALE_MINUTES = 60;
const MIN_STALE_MINUTES = 5;
/** One full session. More than this delays the alert by days. */
const MAX_STALE_MINUTES = 390;
/** Healthchecks accepts a ping sent to one of these without counting it as a success. */
const PING_ACTION_SUFFIX = /\/(start|log|fail)\/?$/;

export interface IngestAlertSettings {
  readonly pingUrl: string | null;
  /** Market-hours silence that counts as stale. */
  readonly staleAfterMs: number;
}

export const ingestAlertSettings = (): IngestAlertSettings => ({
  pingUrl: readPingUrl('HEALTHCHECKS_INGEST_URL', process.env.HEALTHCHECKS_INGEST_URL),
  staleAfterMs: readStaleMinutes(process.env.INGEST_STALE_AFTER_MINUTES) * MS_PER_MINUTE,
});

export const workerPingUrl = (): string | null =>
  readPingUrl('HEALTHCHECKS_WORKER_URL', process.env.HEALTHCHECKS_WORKER_URL);

export const noticePingUrl = (): string | null =>
  readPingUrl('HEALTHCHECKS_NOTICE_URL', process.env.HEALTHCHECKS_NOTICE_URL);

/** Null turns the alert off. The value is a secret, so it is never logged. */
function readPingUrl(name: string, raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) {
    const level = process.env.NODE_ENV === 'production' ? 'warn' : 'info';
    log[level]('alert is off: its ping URL is not set', { variable: name });
    return null;
  }
  if (!isPingUrl(value)) {
    log.error('ALERT IS OFF: its ping URL is not valid. Copy it again from Healthchecks.', { variable: name });
    return null;
  }
  return value;
}

function isPingUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, username, password, pathname } = new URL(value);
  const isHttp = protocol === 'https:' || protocol === 'http:';
  // fetch refuses a URL holding credentials, and prints them in its error.
  const hasCredentials = username !== '' || password !== '';
  return isHttp && !hasCredentials && !PING_ACTION_SUFFIX.test(pathname);
}

function readStaleMinutes(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value) return DEFAULT_STALE_MINUTES;
  const minutes = Number(value);
  if (minutes >= MIN_STALE_MINUTES && minutes <= MAX_STALE_MINUTES) return minutes;
  log.error('INGEST_STALE_AFTER_MINUTES is not a number in the allowed range; using the default', {
    minMinutes: MIN_STALE_MINUTES,
    maxMinutes: MAX_STALE_MINUTES,
    defaultMinutes: DEFAULT_STALE_MINUTES,
  });
  return DEFAULT_STALE_MINUTES;
}
