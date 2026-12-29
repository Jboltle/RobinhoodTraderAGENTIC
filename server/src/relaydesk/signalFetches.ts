/**
 * Turns signal frames into fetches. A frame names only a symbol and can arrive
 * before its alert is listed, so the fetch is repeated until the alert shows up.
 * One callout can cause several frames, one for each bot that follows it.
 */
import type { FetchRequests } from './fetchRequests.js';
import { pause } from './pause.js';
import type { IngestEvent } from './types.js';

const ENTRY_EVENT_TYPE = 'entry';
/** Counted from the frame. The first fetch is immediate. */
export const RETRY_TIMES_MS: readonly number[] = [1_000, 3_000];
/** Frames this soon after the first are about the same callout. If one is not, the regular check finds it. */
export const SAME_CALLOUT_WINDOW_MS = 5_000;

interface AnnouncedCallout {
  /** Null when the frame named none, as a rejection does. */
  readonly symbol: string | null;
  isStored: boolean;
}

export class SignalFetches {
  private readonly announced = new Set<AnnouncedCallout>();

  constructor(private readonly requests: Pick<FetchRequests, 'request'>) {}

  /** Resolves once the callout is no longer waited for. Never rejects. */
  async announce(symbol: string | null, signal: AbortSignal): Promise<void> {
    if (this.isAnnounced(symbol)) return;
    const callout: AnnouncedCallout = { symbol, isStored: false };
    this.announced.add(callout);
    this.requests.request('signal');

    let waitedMs = 0;
    for (const retryMs of RETRY_TIMES_MS) {
      await pause(retryMs - waitedMs, signal);
      waitedMs = retryMs;
      if (!callout.isStored && !signal.aborted) this.requests.request('signal');
    }
    await pause(SAME_CALLOUT_WINDOW_MS - waitedMs, signal);
    this.announced.delete(callout);
  }

  /** Stop repeating for callouts whose entry has arrived. */
  noteStored(events: readonly IngestEvent[]): void {
    const entries = events.filter(({ raw }) => raw.eventType === ENTRY_EVENT_TYPE);
    for (const callout of this.announced) {
      callout.isStored ||= entries.some(({ raw }) => callout.symbol === null || raw.symbol === callout.symbol);
    }
  }

  private isAnnounced(symbol: string | null): boolean {
    if (symbol === null) return this.announced.size > 0;
    return [...this.announced].some((callout) => callout.symbol === symbol);
  }
}
