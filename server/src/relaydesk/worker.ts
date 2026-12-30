/**
 * Runs the fetch whenever something asks for one, fills missed periods in
 * between, and slows down while RelayDesk is failing or asks us to wait.
 */
import { createLogger, errorFields } from '../shared/logger.js';
import { RATE_LIMITED_STATUS, RelayDeskRequestError } from './activityClient.js';
import type { ActivityReader } from './activityReader.js';
import { RelayDeskAuthError } from './auth.js';
import type { FetchRequests } from './fetchRequests.js';
import { pause } from './pause.js';
import { isBrokenRule } from './storeError.js';
import type { IngestEvent } from './types.js';

const log = createLogger('relaydesk-worker');

const SECOND_MS = 1_000;
export const FAILURE_BACKOFF_MIN_MS = 5 * SECOND_MS;
/** Keeps recovery well inside the two minutes after which the trader refuses an entry. */
export const FAILURE_BACKOFF_MAX_MS = 30 * SECOND_MS;
/** Between the pages of a missed period. With the regular check, about half of the rate limit seen: 1,000 requests per 15 minutes. */
export const FILL_GAP_MS = 2 * SECOND_MS;
/** Then a missed period gets a page even if the next fetch is due already. Otherwise a slow RelayDesk would leave it no time. */
export const FETCHES_PER_OLDER_PAGE = 3;
/** Then not even a signal goes first. That costs a live event one answer, far less than the two minutes the trader allows. */
export const OLDER_PAGE_MAX_WAIT_MS = 30 * SECOND_MS;
/** A burst of signals must not use up the rate limit. */
export const SIGNAL_FETCH_GAP_MS = SECOND_MS;

/** First wait after a 429 that does not say how long to wait. */
export const RATE_LIMIT_BACKOFF_MIN_MS = 60 * SECOND_MS;
const RATE_LIMIT_BACKOFF_MAX_MS = 5 * 60 * SECOND_MS;
/**
 * The regular check after a 429, for an hour: the pace RelayDesk accepted throughout a
 * live run. Going straight back to a faster one would spend each new allowance and stop again.
 */
export const CAUTIOUS_INTERVAL_MS = 30 * SECOND_MS;
export const CAUTIOUS_PERIOD_MS = 60 * 60 * SECOND_MS;

/** When the next fetch may start, counted from the last. The later ones include the earlier. */
interface FetchDelay {
  /** Nothing fetches before this: RelayDesk asked us to wait, or a signal just had its fetch. */
  readonly holdMs: number;
  /** A signal or a reconnect fetches at once after `holdMs`; the regular check only after this. */
  readonly regularCheckMs: number;
  /** Fetch now even if nothing asks. */
  readonly maxMs: number;
}

const NO_DELAY: FetchDelay = { holdMs: 0, regularCheckMs: 0, maxMs: 0 };
/** Until something asks. A timer cannot be endless, but waking early costs one fetch a day. */
const UNTIL_REQUESTED_MS = 24 * 60 * 60 * SECOND_MS;

export const isRejectedLogin = (err: unknown): err is RelayDeskAuthError =>
  err instanceof RelayDeskAuthError && err.kind === 'rejected';

const isRateLimited = (err: unknown): boolean =>
  err instanceof RelayDeskRequestError && err.status === RATE_LIMITED_STATUS;

const requestedWaitMs = (err: unknown): number =>
  err instanceof RelayDeskRequestError ? (err.retryAfterMs ?? 0) : 0;

const exponentialMs = (firstMs: number, attempt: number, maxMs: number): number =>
  Math.min(firstMs * 2 ** (attempt - 1), maxMs);

interface IngestWorkerDeps {
  readonly reader: Pick<ActivityReader, 'fetchNew' | 'fillNext' | 'hasMissedPeriod'>;
  readonly requests: FetchRequests;
  /** RelayDesk was read, and the database took everything new. Nothing less counts as healthy. */
  readonly onFetched: (stored: readonly IngestEvent[]) => void;
}

export class IngestWorker {
  private consecutiveFailures = 0;
  private cautiousUntil = 0;
  private fetchesSinceOlderPage = 0;
  private olderPageOwedSince = 0;
  private isRuleBroken = false;
  private lastSignalFetchAt = -Infinity;

  constructor(private readonly deps: IngestWorkerDeps) {}

  /** Fetch at once and then on request until `signal` aborts. Rejects only when RelayDesk's login is refused for good. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const delay = await this.fetchOnce(signal);
      await this.waitAndFill(this.spaceSignals(delay), signal);
    }
  }

  private async fetchOnce(signal: AbortSignal): Promise<FetchDelay> {
    const { reader, requests, onFetched } = this.deps;
    const reasons = requests.take();
    if (reasons.includes('signal')) this.lastSignalFetchAt = performance.now();
    try {
      const stored = await reader.fetchNew(signal);
      this.isRuleBroken = false;
      onFetched(stored);
      return this.delayAfterRead();
    } catch (err) {
      if (isBrokenRule(err)) {
        if (!this.isRuleBroken) log.error('activity fetch failed', { ...errorFields(err), reasons });
        this.isRuleBroken = true;
        // Not healthy, but everything else was read and stored, so going slower would only delay other events.
        return this.delayAfterRead();
      }
      return this.delayAfterFailure(err, 'activity fetch failed', signal, { reasons });
    }
  }

  private async waitAndFill(firstDelay: FetchDelay, signal: AbortSignal): Promise<void> {
    const { reader } = this.deps;
    let startedAt = performance.now();
    let delay = firstDelay;

    for (;;) {
      const waitedMs = performance.now() - startedAt;
      const { wanted, untilMs } = this.nextStep(delay, waitedMs);
      if (signal.aborted || waitedMs >= delay.maxMs) return;

      // While fetches fail, a fill would only add to the trouble.
      const canFill = this.consecutiveFailures === 0 && reader.hasMissedPeriod;
      if (!canFill || !this.isOlderPageOwed) {
        if (wanted?.aborted) return;
        const wake = wanted ? AbortSignal.any([signal, wanted]) : signal;
        const remainingMs = untilMs - waitedMs;
        const isFillDue = canFill && this.fillGapMs < remainingMs;
        await pause(isFillDue ? this.fillGapMs : remainingMs, wake);
        if (!isFillDue || wake.aborted) continue;
      }
      const slowdown = await this.fillOnce(signal);
      if (!slowdown) continue;
      delay = slowdown;
      startedAt = performance.now();
    }
  }

  /** What can start a fetch now, and until when that holds. */
  private nextStep(delay: FetchDelay, waitedMs: number): { wanted: AbortSignal | null; untilMs: number } {
    const { requests } = this.deps;
    if (waitedMs < delay.holdMs) return { wanted: null, untilMs: delay.holdMs };
    if (waitedMs < delay.regularCheckMs) return { wanted: requests.wanted('urgent'), untilMs: delay.regularCheckMs };
    return { wanted: requests.wanted('any'), untilMs: delay.maxMs };
  }

  /** Returns a new delay only when RelayDesk wants us to slow down; any other failure must not hold up live alerts. */
  private async fillOnce(signal: AbortSignal): Promise<FetchDelay | null> {
    // A signal hardly ever waits for a page of old events. Anything else does, or the period might never be read.
    const fillSignal = this.isOlderPageOverdue ? signal : AbortSignal.any([signal, this.deps.requests.wanted('signal')]);
    try {
      await this.deps.reader.fillNext(fillSignal);
      this.fetchesSinceOlderPage = 0;
      return null;
    } catch (err) {
      if (!fillSignal.aborted) this.fetchesSinceOlderPage = 0;
      if (isRateLimited(err)) return this.delayAfterFailure(err, 'fetching a missed period failed', signal);
      if (isRejectedLogin(err)) throw err;
      if (!fillSignal.aborted) log.error('fetching a missed period failed', errorFields(err));
      return null;
    }
  }

  private get isOlderPageOwed(): boolean {
    if (this.fetchesSinceOlderPage < FETCHES_PER_OLDER_PAGE) return false;
    return this.isOlderPageOverdue || !this.deps.requests.wanted('signal').aborted;
  }

  private get isOlderPageOverdue(): boolean {
    const isOwed = this.fetchesSinceOlderPage >= FETCHES_PER_OLDER_PAGE;
    return isOwed && performance.now() - this.olderPageOwedSince >= OLDER_PAGE_MAX_WAIT_MS;
  }

  private spaceSignals(delay: FetchDelay): FetchDelay {
    const remainingMs = this.lastSignalFetchAt + SIGNAL_FETCH_GAP_MS - performance.now();
    return { ...delay, holdMs: Math.max(delay.holdMs, remainingMs) };
  }

  private get isCautious(): boolean {
    return performance.now() < this.cautiousUntil;
  }

  private get fillGapMs(): number {
    return this.isCautious ? CAUTIOUS_INTERVAL_MS : FILL_GAP_MS;
  }

  private delayAfterRead(): FetchDelay {
    this.consecutiveFailures = 0;
    this.fetchesSinceOlderPage = this.deps.reader.hasMissedPeriod ? this.fetchesSinceOlderPage + 1 : 0;
    if (this.fetchesSinceOlderPage === FETCHES_PER_OLDER_PAGE) this.olderPageOwedSince = performance.now();
    return { holdMs: 0, regularCheckMs: this.isCautious ? CAUTIOUS_INTERVAL_MS : 0, maxMs: UNTIL_REQUESTED_MS };
  }

  private delayAfterFailure(
    err: unknown,
    message: string,
    signal: AbortSignal,
    details: Record<string, unknown> = {}
  ): FetchDelay {
    if (signal.aborted) return NO_DELAY;
    if (isRejectedLogin(err)) throw err;
    this.consecutiveFailures += 1;
    const delay = isRateLimited(err) ? this.rateLimitDelay(err) : this.retryDelay(err);
    log.error(message, {
      ...errorFields(err),
      ...details,
      consecutiveFailures: this.consecutiveFailures,
      retryInMs: delay.maxMs,
    });
    return delay;
  }

  /** The regular check does not end it, or there would be no slowing down. */
  private retryDelay(err: unknown): FetchDelay {
    const holdMs = requestedWaitMs(err);
    const backoffMs = exponentialMs(FAILURE_BACKOFF_MIN_MS, this.consecutiveFailures, FAILURE_BACKOFF_MAX_MS);
    const waitMs = Math.max(backoffMs, holdMs);
    return { holdMs, regularCheckMs: waitMs, maxMs: waitMs };
  }

  private rateLimitDelay(err: unknown): FetchDelay {
    const requestedMs = requestedWaitMs(err);
    const backoffMs = exponentialMs(RATE_LIMIT_BACKOFF_MIN_MS, this.consecutiveFailures, RATE_LIMIT_BACKOFF_MAX_MS);
    // Take RelayDesk at its word once. If that was not enough, wait at least the backoff too.
    const waitMs = requestedMs > 0 && this.consecutiveFailures === 1 ? requestedMs : Math.max(backoffMs, requestedMs);
    this.cautiousUntil = performance.now() + waitMs + CAUTIOUS_PERIOD_MS;
    return { holdMs: waitMs, regularCheckMs: waitMs, maxMs: waitMs };
  }
}
