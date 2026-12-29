/**
 * Stale-ingest alert: are rows landing in our database during market hours?
 *
 * The trader reports this from the database, so it also catches a worker that
 * looks healthy and stores nothing. Whether the worker itself is alive is the
 * other alert, in workerHealth.ts.
 *
 * The verdict depends only on the newest row and the clock. A restart, the
 * closing bell or a second trader therefore cannot turn an outage green.
 */
import { createLogger } from '../shared/logger.js';
import type { IngestAlertSettings } from './alertSettings.js';
import { startHealthReporter, type HealthVerdict } from './healthReporter.js';
import { marketMsBetween } from './marketCalendar.js';
import type { OneOffAlerts } from './oneOffAlert.js';

const log = createLogger('ops:ingest');

const MS_PER_MINUTE = 60_000;
/** Longer than a restart takes, first report included. */
const RESTART_ALLOWANCE_MS = 10 * MS_PER_MINUTE;

/** When the newest ingested row was stored, by our clock; null when there is none. */
export type LatestRowSource = () => Promise<Date | null>;

export interface IngestMonitorOptions extends IngestAlertSettings {
  readonly latestRowAt: LatestRowSource;
  readonly oneOffAlerts: OneOffAlerts;
}

/** Returns a stopper. Does nothing without a ping URL. */
export function startIngestMonitor(options: IngestMonitorOptions): () => void {
  const { latestRowAt, oneOffAlerts, pingUrl, staleAfterMs } = options;
  if (pingUrl === null) return () => {};
  log.info('stale-ingest alert is on', { staleAfterMinutes: staleAfterMs / MS_PER_MINUTE });

  const isReminderDue = createReminderSchedule(staleAfterMs);
  return startHealthReporter({
    name: 'ingest-freshness',
    pingUrl,
    check: async () => {
      const latest = await latestRowAt();
      const now = new Date();
      const verdict = judgeIngestFreshness(latest, now, staleAfterMs);
      if (latest !== null && isReminderDue(latest, now)) {
        log.error('ingest is still stale', { summary: verdict.summary });
        void oneOffAlerts.send(`Still stale. ${verdict.summary}`);
      }
      return verdict;
    },
  });
}

function judgeIngestFreshness(latest: Date | null, now: Date, staleAfterMs: number): HealthVerdict {
  if (latest === null) return { healthy: false, summary: 'Nothing has ever been ingested.' };
  const silentMs = marketMsBetween(latest, now);
  const silentMinutes = Math.floor(silentMs / MS_PER_MINUTE);
  return {
    healthy: silentMs <= staleAfterMs,
    summary: `Market-hours minutes since the last ingested row: ${silentMinutes}. It was stored at ${latest.toISOString()}.`,
  };
}

/**
 * Due each time the silence grows by another full threshold after the first.
 * The check notifies once and then stays down, so without this a false alarm on
 * a quiet afternoon would hide an outage the next morning.
 */
function createReminderSchedule(staleAfterMs: number): (latest: Date, now: Date) => boolean {
  const thresholdsPassed = (latest: Date, at: Date): number =>
    Math.floor(marketMsBetween(latest, at) / staleAfterMs);

  let thresholdsSeen: number | null = null;
  return (latest, now) => {
    const thresholds = thresholdsPassed(latest, now);
    // After a restart, look back far enough to catch a reminder that fell due
    // while nothing was running. At worst one is sent twice.
    thresholdsSeen ??= thresholdsPassed(latest, new Date(now.getTime() - RESTART_ALLOWANCE_MS));
    const isDue = thresholds > Math.max(thresholdsSeen, 1);
    thresholdsSeen = thresholds;
    return isDue;
  };
}
