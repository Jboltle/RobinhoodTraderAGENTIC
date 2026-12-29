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

const SEND_ATTEMPTS = 5;
/** Long enough for Healthchecks' limit of 5 pings a minute to clear. */
export const RETRY_DELAY_MS = 60_000;

export interface OneOffAlerts {
  /**
   * Send one notification. Retries in the background and never rejects, so it
   * can be called without awaiting it. Never put a secret in `summary`.
   */
  send(summary: string): Promise<void>;
}

/** Use the same check for every one-off alert. Without a ping URL, `send` does nothing. */
export function createOneOffAlerts(pingUrl: string | null): OneOffAlerts {
  // One at a time: interleaved pings could leave the check up.
  let queue: Promise<void> = Promise.resolve();
  return {
    send(summary) {
      if (pingUrl === null) return Promise.resolve();
      queue = queue.then(() => deliver(pingUrl, summary));
      return queue;
    },
  };
}

async function deliver(pingUrl: string, summary: string): Promise<void> {
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
    try {
      await pingHealthchecks(pingUrl, 'success', 'Re-arming this check for the alert that follows.');
      await pingHealthchecks(pingUrl, 'fail', summary);
      return;
    } catch (err) {
      const isLastAttempt = attempt === SEND_ATTEMPTS;
      log[isLastAttempt ? 'error' : 'warn'](
        isLastAttempt ? 'one-off alert was never delivered' : 'one-off alert not delivered, will retry',
        { summary, attempt, ...errorFields(err) }
      );
      if (!isLastAttempt) await sleep(RETRY_DELAY_MS, undefined, { ref: false });
    }
  }
}
