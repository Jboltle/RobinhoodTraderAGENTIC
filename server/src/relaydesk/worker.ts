/**
 * Decides when to read RelayDesk's activity: every 30 s, sooner when the
 * socket reports a signal, later while RelayDesk is failing or asks us to wait.
 */
import { createLogger, errorFields } from '../shared/logger.js';
import { RelayDeskRequestError } from './activityClient.js';
import type { ActivityPoller } from './activityPoller.js';
import { RelayDeskAuthError } from './auth.js';
import { pause } from './pause.js';

const log = createLogger('relaydesk-worker');

export const POLL_INTERVAL_MS = 30_000;
/** Never read more often than this, however many signals arrive. */
export const MIN_POLL_GAP_MS = 5_000;
export const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;
/** Extra reads after a signal whose activity item has not appeared yet. */
export const SIGNAL_FOLLOW_UPS = 2;

interface PollDelay {
  /** Wait at least this long, whatever the socket says. */
  readonly minMs: number;
  /** Then up to this long in total for the socket to ask for a read. */
  readonly maxMs: number;
}

export const isRejectedLogin = (err: unknown): err is RelayDeskAuthError =>
  err instanceof RelayDeskAuthError && err.kind === 'rejected';

export class IngestWorker {
  private wake = new AbortController();
  private isExpectingEvent = false;
  private followUpsLeft = 0;
  private consecutiveFailures = 0;

  constructor(private readonly poller: Pick<ActivityPoller, 'poll'>) {}

  /** The last read failed, so nothing is being stored, whatever the socket says. */
  get isFailing(): boolean {
    return this.consecutiveFailures > 0;
  }

  /** Read soon: signals may have been missed while the socket was down. */
  onConnected(): void {
    this.wake.abort();
  }

  /** Read soon, and again if the signal's activity item is not there yet. */
  onSignal(): void {
    this.isExpectingEvent = true;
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
    const isExpectingEvent = this.isExpectingEvent;
    this.isExpectingEvent = false;
    try {
      const storedCount = await this.poller.poll(signal);
      this.consecutiveFailures = 0;
      return this.delayAfterSuccess(storedCount, isExpectingEvent);
    } catch (err) {
      if (signal.aborted) return { minMs: 0, maxMs: 0 };
      if (isRejectedLogin(err)) throw err;
      return this.delayAfterFailure(err);
    }
  }

  private delayAfterSuccess(storedCount: number, isExpectingEvent: boolean): PollDelay {
    if (storedCount > 0) this.followUpsLeft = 0;
    else if (isExpectingEvent) this.followUpsLeft = SIGNAL_FOLLOW_UPS;
    else this.followUpsLeft = Math.max(0, this.followUpsLeft - 1);
    return { minMs: MIN_POLL_GAP_MS, maxMs: this.followUpsLeft > 0 ? MIN_POLL_GAP_MS : POLL_INTERVAL_MS };
  }

  private delayAfterFailure(err: unknown): PollDelay {
    this.consecutiveFailures += 1;
    const backoffMs = Math.min(MIN_POLL_GAP_MS * 2 ** (this.consecutiveFailures - 1), FAILURE_BACKOFF_MAX_MS);
    const requestedMs = err instanceof RelayDeskRequestError ? (err.retryAfterMs ?? 0) : 0;
    const delayMs = Math.max(backoffMs, requestedMs);
    log.error('activity poll failed', {
      ...errorFields(err),
      consecutiveFailures: this.consecutiveFailures,
      retryInMs: delayMs,
    });
    return { minMs: delayMs, maxMs: delayMs };
  }
}
