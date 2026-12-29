/**
 * Worker health alert: is the ingest worker alive and still reaching its
 * upstream? Reported by the worker process itself. Whether rows are being
 * stored is the other alert, in ingestHealth.ts.
 */
import { createLogger } from '../shared/logger.js';
import { startHealthReporter, type HealthVerdict } from './healthReporter.js';

const log = createLogger('ops:worker');

/** Ten missed polls at the worker's cadence of one every 30s. */
export const WORKER_CONTACT_TIMEOUT_MS = 5 * 60 * 1000;

export interface WorkerHealth {
  /**
   * Call after every read of the upstream that succeeded, whether or not it
   * carried an event. Never call it on an error or a refused login, nor for
   * socket traffic while reads are failing: only reads store events.
   */
  markContact(): void;
  stop(): void;
}

/** Start once at worker boot. Without a ping URL, markContact is harmless. */
export function startWorkerHealth(pingUrl: string | null): WorkerHealth {
  const startedAt = new Date();
  let lastContactAt: Date | null = null;
  const markContact = (): void => {
    lastContactAt = new Date();
  };

  if (pingUrl === null) return { markContact, stop: () => {} };
  log.info('worker health alert is on');
  const stop = startHealthReporter({
    name: 'worker-contact',
    pingUrl,
    check: () => judgeWorkerContact(new Date(), startedAt, lastContactAt),
  });
  return { markContact, stop };
}

function judgeWorkerContact(now: Date, startedAt: Date, lastContactAt: Date | null): HealthVerdict | null {
  const silentMs = now.getTime() - (lastContactAt ?? startedAt).getTime();
  const isTimedOut = silentMs > WORKER_CONTACT_TIMEOUT_MS;

  // Booting proves nothing. Staying silent lets a crash loop alert.
  if (lastContactAt === null) {
    if (!isTimedOut) return null;
    return {
      healthy: false,
      summary: `Worker has not reached its upstream since it started at ${startedAt.toISOString()}.`,
    };
  }
  const latest = lastContactAt.toISOString();
  return {
    healthy: !isTimedOut,
    summary: isTimedOut
      ? `Worker is running but has not reached its upstream since ${latest}.`
      : `Worker is reaching its upstream. Last contact: ${latest}.`,
  };
}
