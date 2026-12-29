/**
 * Worker health alert: is the ingest worker alive, reading its upstream and
 * able to store what it reads? Reported by the worker process itself. Whether
 * new rows keep arriving is the other alert, in ingestHealth.ts.
 */
import { createLogger } from '../shared/logger.js';
import { startHealthReporter, type HealthVerdict } from './healthReporter.js';

const log = createLogger('ops:worker');

/** Must stay longer than the worker's slowest pace, a fetch every 4 minutes outside market hours. */
export const WORKER_CONTACT_TIMEOUT_MS = 5 * 60 * 1000;

export interface WorkerHealth {
  /**
   * Call only when a fetch has finished and the database has stored everything
   * new in it, even if that was nothing. Never call it for a read alone or for
   * socket traffic: both carry on while the database is locked or refusing
   * writes, and the check would stay green with nothing being stored.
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
      summary: `Worker has not completed a fetch since it started at ${startedAt.toISOString()}.`,
    };
  }
  const latest = lastContactAt.toISOString();
  return {
    healthy: !isTimedOut,
    summary: isTimedOut
      ? `Worker is running but has not completed a fetch since ${latest}.`
      : `Worker is reading its upstream and storing. Last completed fetch: ${latest}.`,
  };
}
