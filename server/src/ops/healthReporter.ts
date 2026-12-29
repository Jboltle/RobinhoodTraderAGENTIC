/**
 * Reports one health verdict to Healthchecks.io on a fixed interval.
 *
 * Healthchecks alerts in two cases: we send a failure, or we stop sending. The
 * second is why this is not a log-based alert: a crashed process logs nothing.
 * See docs/ops/ingest-health-alerts.md.
 */
import { createLogger, errorFields } from '../shared/logger.js';
import { pingHealthchecks } from './healthchecks.js';

const log = createLogger('ops:health');

/** Healthchecks rate-limits a check pinged more than 5 times a minute. */
export const REPORT_INTERVAL_MS = 60_000;
/**
 * A process that keeps crashing sooner than this goes silent and alerts. It must
 * stay well under the check's 6 minutes of allowed silence, or a deploy alerts.
 */
export const FIRST_REPORT_DELAY_MS = 3 * REPORT_INTERVAL_MS;

export interface HealthVerdict {
  readonly healthy: boolean;
  /** Sent as the ping body, so it is what the alert shows. Never put a secret in it. */
  readonly summary: string;
}

export interface HealthReporterOptions {
  readonly name: string;
  /** Treat as a secret: anyone holding it can keep the check green. */
  readonly pingUrl: string;
  /** Null when there is nothing to vouch for yet; no ping is sent. */
  readonly check: () => HealthVerdict | null | Promise<HealthVerdict | null>;
}

/** Returns a stopper. */
export function startHealthReporter(options: HealthReporterOptions): () => void {
  let stopped = false;
  let wasHealthy = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const report = async (): Promise<void> => {
    const verdict = await options.check();
    if (verdict === null) return;
    if (verdict.healthy !== wasHealthy) {
      wasHealthy = verdict.healthy;
      logTransition(options.name, verdict);
    }
    await pingHealthchecks(options.pingUrl, verdict.healthy ? 'success' : 'fail', verdict.summary);
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(tick, delayMs);
    timer.unref();
  };

  const tick = (): void => {
    void report()
      // No ping on an error: a blip stays inside the check's grace time, and
      // anything longer alerts because the pings stopped.
      .catch((err: unknown) =>
        log.warn('health ping not delivered', { check: options.name, ...errorFields(err) })
      )
      .finally(() => schedule(REPORT_INTERVAL_MS));
  };

  schedule(FIRST_REPORT_DELAY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function logTransition(name: string, verdict: HealthVerdict): void {
  if (verdict.healthy) log.info('health check recovered', { check: name, summary: verdict.summary });
  else log.error('health check failing', { check: name, summary: verdict.summary });
}
