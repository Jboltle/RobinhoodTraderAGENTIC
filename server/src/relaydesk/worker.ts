/**
 * Decides when to read RelayDesk's activity: on a fixed interval, sooner when
 * the socket hints at news, later while RelayDesk is failing or asks us to wait.
 */
import { createLogger, errorFields } from '../shared/logger.js';
import { RATE_LIMITED_STATUS, RelayDeskRequestError } from './activityClient.js';
import type { ActivityPoller } from './activityPoller.js';
import { RelayDeskAuthError } from './auth.js';
import { pause } from './pause.js';

const log = createLogger('relaydesk-worker');

const SECOND_MS = 1_000;
/** Never read more often than this, whatever the setting or the socket says. */
export const MIN_POLL_GAP_MS = 5 * SECOND_MS;
/** A copied entry is refused at two minutes old, so slower than this wastes most of that. */
const POLL_INTERVAL_MAX_MS = 60 * SECOND_MS;
export const FAILURE_BACKOFF_MAX_MS = 5 * 60 * SECOND_MS;

/** First wait after a 429 that does not say how long to wait. */
export const RATE_LIMIT_BACKOFF_MIN_MS = 60 * SECOND_MS;
/**
 * After a 429, the pace RelayDesk accepted throughout a live run, for an hour. Going
 * straight back to a faster one would spend each new allowance and stop again.
 */
export const CAUTIOUS_INTERVAL_MS = 30 * SECOND_MS;
export const CAUTIOUS_PERIOD_MS = 60 * 60 * SECOND_MS;

interface PollDelay {
  /** Wait at least this long, whatever the socket says. */
  readonly minMs: number;
  /** Then up to this long in total for the socket to ask for a read. */
  readonly maxMs: number;
}

export const isRejectedLogin = (err: unknown): err is RelayDeskAuthError =>
  err instanceof RelayDeskAuthError && err.kind === 'rejected';

const isRateLimited = (err: unknown): boolean =>
  err instanceof RelayDeskRequestError && err.status === RATE_LIMITED_STATUS;

export function toPollIntervalMs(seconds: number): number {
  const intervalMs = seconds * SECOND_MS;
  if (intervalMs >= MIN_POLL_GAP_MS && intervalMs <= POLL_INTERVAL_MAX_MS) return intervalMs;
  const range = `${MIN_POLL_GAP_MS / SECOND_MS} to ${POLL_INTERVAL_MAX_MS / SECOND_MS}`;
  throw new Error(`RELAYDESK_POLL_INTERVAL_SECONDS must be ${range}, got ${seconds}.`);
}

export class IngestWorker {
  private wake = new AbortController();
  private consecutiveFailures = 0;
  private cautiousUntil = 0;

  constructor(
    private readonly poller: Pick<ActivityPoller, 'poll'>,
    private readonly pollIntervalMs: number
  ) {}

  /** Skip the rest of the interval. Only ever a hint: polling goes on without it. */
  pollSoon(): void {
    this.wake.abort();
  }

  /** Poll until `signal` aborts. Rejects only when RelayDesk's login is refused for good. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      this.wake = new AbortController();
      const { minMs, maxMs } = await this.pollOnce(signal);
      await pause(minMs, signal);
      await pause(maxMs - minMs, AbortSignal.any([signal, this.wake.signal]));
    }
  }

  private async pollOnce(signal: AbortSignal): Promise<PollDelay> {
    try {
      await this.poller.poll(signal);
      this.consecutiveFailures = 0;
      return this.delayAfterSuccess();
    } catch (err) {
      if (signal.aborted) return { minMs: 0, maxMs: 0 };
      if (isRejectedLogin(err)) throw err;
      return this.delayAfterFailure(err);
    }
  }

  private delayAfterSuccess(): PollDelay {
    if (performance.now() >= this.cautiousUntil) return { minMs: MIN_POLL_GAP_MS, maxMs: this.pollIntervalMs };
    const intervalMs = Math.max(this.pollIntervalMs, CAUTIOUS_INTERVAL_MS);
    return { minMs: intervalMs, maxMs: intervalMs };
  }

  private delayAfterFailure(err: unknown): PollDelay {
    this.consecutiveFailures += 1;
    const firstBackoffMs = isRateLimited(err) ? RATE_LIMIT_BACKOFF_MIN_MS : MIN_POLL_GAP_MS;
    const backoffMs = Math.min(firstBackoffMs * 2 ** (this.consecutiveFailures - 1), FAILURE_BACKOFF_MAX_MS);
    const requestedMs = err instanceof RelayDeskRequestError ? (err.retryAfterMs ?? 0) : 0;
    const delayMs = Math.max(backoffMs, requestedMs);
    if (isRateLimited(err)) this.cautiousUntil = performance.now() + delayMs + CAUTIOUS_PERIOD_MS;
    log.error('activity poll failed', {
      ...errorFields(err),
      consecutiveFailures: this.consecutiveFailures,
      retryInMs: delayMs,
    });
    return { minMs: delayMs, maxMs: delayMs };
  }
}
