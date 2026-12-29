/**
 * Reports one health verdict to Healthchecks.io on a fixed interval.
 *
 * Healthchecks alerts in two cases: we send a failure, or we stop sending. The
 * second is why this is not a log-based alert: a crashed process logs nothing.
 * See docs/ops/ingest-health-alerts.md.
 */
import { createLogger, errorFields } from '../shared/logger.js';

const log = createLogger('ops:health');

/** Healthchecks rate-limits a check pinged more than 5 times a minute. */
export const REPORT_INTERVAL_MS = 60_000;
const PING_TIMEOUT_MS = 10_000;
/** A mistyped UUID or a rate-limited ping also answers 200, with a longer body. */
const PING_ACCEPTED_BODY = 'OK';

export interface HealthVerdict {
  readonly healthy: boolean;
  /** Sent as the ping body, so it is what the alert shows. Never put a secret in it. */
  readonly summary: string;
}

export interface HealthReporterOptions {
  readonly name: string;
  /** Treat as a secret: anyone holding it can keep the check green. */
  readonly pingUrl: string;
  readonly check: () => HealthVerdict | Promise<HealthVerdict>;
}

/** Starts reporting immediately. Returns a stopper. */
export function startHealthReporter(options: HealthReporterOptions): () => void {
  let stopped = false;
  let wasHealthy = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const report = async (): Promise<void> => {
    const verdict = await options.check();
    if (verdict.healthy !== wasHealthy) {
      wasHealthy = verdict.healthy;
      logTransition(options.name, verdict);
    }
    await sendPing(options.pingUrl, verdict);
  };

  const tick = (): void => {
    void report()
      // No ping on an error: a blip stays inside the check's grace time, and
      // anything longer alerts because the pings stopped.
      .catch((err: unknown) =>
        log.warn('health ping not delivered', { check: options.name, ...errorFields(err) })
      )
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(tick, REPORT_INTERVAL_MS);
        timer.unref();
      });
  };

  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function logTransition(name: string, verdict: HealthVerdict): void {
  if (verdict.healthy) log.info('health check recovered', { check: name, summary: verdict.summary });
  else log.error('health check failing', { check: name, summary: verdict.summary });
}

async function sendPing(pingUrl: string, verdict: HealthVerdict): Promise<void> {
  const url = new URL(pingUrl);
  if (!verdict.healthy) url.pathname = `${url.pathname.replace(/\/$/, '')}/fail`;

  const response = await fetch(url, {
    method: 'POST',
    body: verdict.summary,
    signal: AbortSignal.timeout(PING_TIMEOUT_MS),
  });
  const body = (await response.text()).trim();
  if (!response.ok || body !== PING_ACCEPTED_BODY) {
    throw new Error(`Healthchecks did not accept the ping: ${response.status} ${body}`);
  }
}
