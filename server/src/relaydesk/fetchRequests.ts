/**
 * "There may be new alerts", kept apart from fetching them. Anything can ask,
 * and every request leads to the same fetch. A push from RelayDesk would be one
 * more reason here, and could replace the regular check.
 */
export type FetchReason = 'regular_check' | 'socket_connected' | 'signal';

/** Urgent requests come from something that just happened. Only RelayDesk asking us to wait holds them back. */
export type Urgency = 'any' | 'urgent';

const isUrgent = (reason: FetchReason): boolean => reason !== 'regular_check';

export class FetchRequests {
  private readonly reasons = new Set<FetchReason>();
  private pending = { any: new AbortController(), urgent: new AbortController() };

  /** Requests add up to one fetch until it starts, so at most one is ever waiting. */
  request(reason: FetchReason): void {
    this.reasons.add(reason);
    this.pending.any.abort();
    if (isUrgent(reason)) this.pending.urgent.abort();
  }

  /** Aborts as soon as a fetch of this urgency is wanted. */
  wanted(urgency: Urgency): AbortSignal {
    return this.pending[urgency].signal;
  }

  /** Take every request made so far. One made during the fetch that follows asks for another. */
  take(): FetchReason[] {
    const taken = [...this.reasons];
    this.reasons.clear();
    this.pending = { any: new AbortController(), urgent: new AbortController() };
    return taken;
  }
}

/** Something that asks for fetches until `signal` aborts. Never rejects. */
export interface FetchTrigger {
  run(signal: AbortSignal): Promise<void>;
}
