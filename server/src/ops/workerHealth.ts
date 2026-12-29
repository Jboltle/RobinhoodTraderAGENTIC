/**
 * Worker health alert: is the ingest worker alive and still reaching its
 * upstream? Reported by the worker process itself.
 *
 * Imports nothing from the trader, so a worker that runs on its own does not
 * need the trader's environment. Quiet markets are the other alert, in
 * ingestHealth.ts.
 */
import { createLogger } from '../shared/logger.js';
import { startHealthReporter, type HealthVerdict } from './healthReporter.js';

const log = createLogger('ops:worker');

/** Ten missed polls at the worker's fastest allowed cadence of one every 30s. */
export const WORKER_CONTACT_TIMEOUT_MS = 5 * 60 * 1000;

export interface WorkerHealth {
  /**
   * Call after every successful authenticated upstream response and every
   * WebSocket frame, whether or not it carried an event. Never call it on an
   * error or a 401: an expired login has to go stale.
   */
  markContact(): void;
  stop(): void;
}

/** Start once at worker boot. Without a ping URL, markContact is harmless. */
export function startWorkerHealth(pingUrl: string | null): WorkerHealth {
  // Boot counts as contact, giving a new worker the full timeout to sign in.
  let lastContactAt = new Date();
  const markContact = (): void => {
    lastContactAt = new Date();
  };

  if (pingUrl === null) {
    log.info('worker health alert is off: HEALTHCHECKS_WORKER_URL is not set');
    return { markContact, stop: () => {} };
  }
  log.info('worker health alert is on');
  const stop = startHealthReporter({
    name: 'worker-contact',
    pingUrl,
    check: () => judgeWorkerContact(new Date(), lastContactAt),
  });
  return { markContact, stop };
}

function judgeWorkerContact(now: Date, lastContactAt: Date): HealthVerdict {
  const healthy = now.getTime() - lastContactAt.getTime() <= WORKER_CONTACT_TIMEOUT_MS;
  const latest = lastContactAt.toISOString();
  return {
    healthy,
    summary: healthy
      ? `Worker is reaching its upstream. Last contact: ${latest}.`
      : `Worker is running but has not reached its upstream since ${latest}.`,
  };
}
