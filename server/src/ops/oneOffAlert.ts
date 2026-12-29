/**
 * Alerts for something that happened once, such as an ingest gap, rather than
 * for a state that can recover.
 *
 * Healthchecks notifies only when a check changes state. Each alert therefore
 * sends a success first, which re-arms the check, and then the failure. The
 * check stays down afterwards until someone pauses it or the next alert comes.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { createLogger, errorFields } from '../shared/logger.js';
import { pingHealthchecks } from './healthchecks.js';

const log = createLogger('ops:notice');

const MS_PER_MINUTE = 60_000;
/** Long enough for Healthchecks' limit of 5 pings a minute to clear. */
export const QUICK_RETRY_DELAY_MS = MS_PER_MINUTE;
const QUICK_RETRIES = 10;
export const SLOW_RETRY_DELAY_MS = 5 * MS_PER_MINUTE;
const SLOW_RETRIES = (24 * 60 * MS_PER_MINUTE) / SLOW_RETRY_DELAY_MS;

export interface OneOffAlerts {
  /**
   * Send one notification. Retries in the background for a day and never
   * rejects, so it can be called without awaiting it. Unsent alerts are held in
   * memory, so a restart loses them. Never put a secret in `summary`.
   */
  send(summary: string): Promise<void>;
}

/** Give each process a check of its own: two sending at once can merge into one notification. Without a ping URL, `send` does nothing. */
export function createOneOffAlerts(pingUrl: string | null): OneOffAlerts {
  // One at a time: interleaved pings could leave the check up.
  let queue: Promise<void> = Promise.resolve();
  return {
    send(summary) {
      if (pingUrl === null) return Promise.resolve();
      const raisedAt = new Date();
      queue = queue.then(() => deliver(pingUrl, summary, raisedAt));
      return queue;
    },
  };
}

async function deliver(pingUrl: string, summary: string, raisedAt: Date): Promise<void> {
  for (let retries = 0; ; retries += 1) {
    try {
      await pingHealthchecks(pingUrl, 'success', 'Re-arming this check for the alert that follows.');
      await pingHealthchecks(pingUrl, 'fail', withRaisedTimeIfLate(summary, raisedAt));
      return;
    } catch (err) {
      const details = { summary, retries, ...errorFields(err) };
      if (retries === QUICK_RETRIES + SLOW_RETRIES) {
        log.error('one-off alert was never delivered', details);
        return;
      }
      log.warn('one-off alert not delivered, will retry', details);
      const delayMs = retries < QUICK_RETRIES ? QUICK_RETRY_DELAY_MS : SLOW_RETRY_DELAY_MS;
      await sleep(delayMs, undefined, { ref: false });
    }
  }
}

/** A late alert may describe something that has since recovered. */
function withRaisedTimeIfLate(summary: string, raisedAt: Date): string {
  const isLate = Date.now() - raisedAt.getTime() >= QUICK_RETRY_DELAY_MS;
  return isLate ? `${summary} (Delivered late. Raised at ${raisedAt.toISOString()}.)` : summary;
}
