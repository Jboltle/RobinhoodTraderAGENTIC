/**
 * Asks for a fetch every few seconds, as RelayDesk's own Activity screen does.
 * RelayDesk announces only some entries on its socket and no exits, so this is
 * what finds the rest.
 */
import { marketMsBetween } from '../ops/marketCalendar.js';
import type { FetchRequests, FetchTrigger } from './fetchRequests.js';
import { pause } from './pause.js';

const SECOND_MS = 1_000;
/** The pace of RelayDesk's own screen. */
const INTERVAL_MIN_MS = 5 * SECOND_MS;
/** A copied entry is refused at two minutes old, so slower than this wastes most of that. */
const INTERVAL_MAX_MS = 60 * SECOND_MS;
/** Nothing can be traded, but the worker-contact alert fires after 5 minutes without a fetch. */
export const OFF_HOURS_INTERVAL_MS = 4 * 60 * SECOND_MS;

export function toCheckIntervalMs(seconds: number): number {
  const intervalMs = seconds * SECOND_MS;
  if (intervalMs >= INTERVAL_MIN_MS && intervalMs <= INTERVAL_MAX_MS) return intervalMs;
  const range = `${INTERVAL_MIN_MS / SECOND_MS} to ${INTERVAL_MAX_MS / SECOND_MS}`;
  throw new Error(`RELAYDESK_CHECK_INTERVAL_SECONDS must be ${range}, got ${seconds}.`);
}

const isMarketOpen = (): boolean => marketMsBetween(new Date(), new Date(Date.now() + 1)) > 0;

/** Looks at the clock every `intervalMs`, so the faster pace starts with the opening bell. */
export const regularCheck = (requests: Pick<FetchRequests, 'request'>, intervalMs: number): FetchTrigger => ({
  async run(signal) {
    let lastAskedAt = performance.now();
    while (!signal.aborted) {
      await pause(intervalMs, signal);
      // Half an interval of slack: a timer that fires a moment early must not add a whole one.
      const isOffHoursDue = performance.now() - lastAskedAt >= OFF_HOURS_INTERVAL_MS - intervalMs / 2;
      const isTooSoon = !isMarketOpen() && !isOffHoursDue;
      if (signal.aborted || isTooSoon) continue;
      lastAskedAt = performance.now();
      requests.request('regular_check');
    }
  },
});
