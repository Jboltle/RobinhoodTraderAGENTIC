/**
 * Stale-ingest alert: are rows landing in our database during market hours?
 *
 * The trader reports this from the database, so it also catches a worker that
 * looks healthy and stores nothing. Whether the worker itself is alive is the
 * other alert, in workerHealth.ts.
 */
import { createLogger } from '../shared/logger.js';
import { isoDateEt } from '../trader/book/ladder.js';
import type { TraderDb } from '../trader/db.js';
import { isRegularUsTradingHours } from '../trader/pipeline/riskFilter.js';
import { startHealthReporter, type HealthVerdict } from './healthReporter.js';

const log = createLogger('ops:ingest');

const MS_PER_MINUTE = 60_000;

/**
 * Weekdays the NYSE is closed all day (nyse.com/markets/hours-calendars). Add
 * each new year. A missing date costs a false alert, never a missed one.
 */
const MARKET_HOLIDAYS: ReadonlySet<string> = new Set([
  '2027-01-01',
  '2027-01-18',
  '2027-02-15',
  '2027-03-26',
  '2027-05-31',
  '2027-06-18',
  '2027-07-05',
  '2027-09-06',
  '2027-11-25',
  '2027-12-24',
]);

export interface IngestFreshnessInput {
  readonly now: Date;
  readonly latestIngestAt: Date | null;
  readonly staleAfterMs: number;
  /** The previous verdict was stale. */
  readonly alreadyStale: boolean;
}

export function judgeIngestFreshness(input: IngestFreshnessInput): HealthVerdict {
  const { now, latestIngestAt, staleAfterMs, alreadyStale } = input;
  const windowStart = new Date(now.getTime() - staleAfterMs);
  const latest = latestIngestAt?.toISOString() ?? 'never';

  if (latestIngestAt !== null && latestIngestAt >= windowStart) {
    return { healthy: true, summary: `Ingest is fresh. Latest: ${latest}.` };
  }

  // Both ends must be in the session, or the overnight gap reads as silence at 9:30.
  const openForWholeWindow = isMarketOpen(now) && isMarketOpen(windowStart);
  // Only a new row ends an outage. The closing bell must not report a recovery.
  if (openForWholeWindow || alreadyStale) {
    const minutes = staleAfterMs / MS_PER_MINUTE;
    return {
      healthy: false,
      summary: `No ingest for over ${minutes} minutes of market hours. Latest: ${latest}.`,
    };
  }
  return { healthy: true, summary: 'Not judged: the market has not been open for the full window.' };
}

export interface IngestMonitorOptions {
  readonly db: Pick<TraderDb, 'latestIngestAt'>;
  readonly pingUrl: string | null;
  readonly staleAfterMs: number;
}

/** Returns a stopper. Does nothing without a ping URL. */
export function startIngestMonitor(options: IngestMonitorOptions): () => void {
  const { db, pingUrl, staleAfterMs } = options;
  if (pingUrl === null) {
    log.info('stale-ingest alert is off: HEALTHCHECKS_INGEST_URL is not set');
    return () => {};
  }
  log.info('stale-ingest alert is on', { staleAfterMinutes: staleAfterMs / MS_PER_MINUTE });
  let alreadyStale = false;
  return startHealthReporter({
    name: 'ingest-freshness',
    pingUrl,
    check: async () => {
      const verdict = judgeIngestFreshness({
        latestIngestAt: await db.latestIngestAt(),
        now: new Date(),
        staleAfterMs,
        alreadyStale,
      });
      alreadyStale = !verdict.healthy;
      return verdict;
    },
  });
}

function isMarketOpen(at: Date): boolean {
  return isRegularUsTradingHours(at) && !MARKET_HOLIDAYS.has(isoDateEt(at));
}
