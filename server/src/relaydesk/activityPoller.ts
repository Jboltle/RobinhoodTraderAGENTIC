import { createLogger } from '../shared/logger.js';
import type { ActivitySource } from './activityClient.js';
import { toIngestEvent } from './ingestEvent.js';
import type { IngestStore } from './store.js';
import type { IngestEvent } from './types.js';

const log = createLogger('relaydesk-poller');

/** How far back a starting worker reads, so a restart or deploy leaves no gap. */
export const BACKFILL_WINDOW_MS = 24 * 60 * 60 * 1_000;
export const MAX_PAGES_PER_POLL = 20;

interface ActivityPollerDeps {
  readonly source: ActivitySource;
  readonly store: IngestStore;
}

/** Field names only: an item can hold the Caller's own message text. */
const fieldNames = (item: unknown): string[] =>
  typeof item === 'object' && item !== null ? Object.keys(item).sort() : [];

const eventTimesMs = (events: readonly IngestEvent[]): number[] =>
  events.flatMap(({ occurredAt }) => (occurredAt ? [occurredAt.getTime()] : []));

export class ActivityPoller {
  /**
   * Everything up to this time is stored. It moves only when a poll has read
   * back to it, so a poll that fails between pages is walked again in full.
   */
  private syncedThroughMs = Date.now() - BACKFILL_WINDOW_MS;
  private readonly reportedProblems = new Set<string>();

  constructor(private readonly deps: ActivityPollerDeps) {}

  /**
   * Store new activity, from the newest page back to where the last complete
   * poll got to. Returns how many events were new.
   */
  async poll(signal: AbortSignal): Promise<number> {
    let cursor: string | null = null;
    let newestMs = this.syncedThroughMs;
    let storedCount = 0;

    for (let page = 0; page < MAX_PAGES_PER_POLL; page += 1) {
      const { items, nextCursor } = await this.deps.source.fetchPage(cursor, signal);
      const events = this.readEvents(items);
      storedCount += await this.storeOldestFirst(events);
      const timesMs = eventTimesMs(events);
      newestMs = Math.max(newestMs, ...timesMs);

      // The last time, not the lowest: a stray old item higher up the page
      // must not end the walk before a gap below it is read.
      const lastTimeMs = timesMs.at(-1);
      const hasReachedSynced = lastTimeMs !== undefined && lastTimeMs <= this.syncedThroughMs;
      if (hasReachedSynced || items.length === 0 || nextCursor === null) {
        this.markSyncedThrough(newestMs);
        return storedCount;
      }
      cursor = nextCursor;
    }

    log.error('activity backlog exceeds the page limit; older events were not read', {
      pages: MAX_PAGES_PER_POLL,
      unreadSince: new Date(this.syncedThroughMs).toISOString(),
    });
    this.markSyncedThrough(newestMs);
    return storedCount;
  }

  /** Capped at now: one future-dated item would otherwise end every later walk early. */
  private markSyncedThrough(newestMs: number): void {
    this.syncedThroughMs = Math.min(newestMs, Date.now());
  }

  private readEvents(items: readonly unknown[]): IngestEvent[] {
    const events: IngestEvent[] = [];
    for (const item of items) {
      const event = toIngestEvent(item);
      if (event) events.push(event);
      else this.reportOnce('activity item has no usable id; not stored', item);
      if (event && !event.occurredAt) this.reportOnce('activity item has no readable time', item);
    }
    return events;
  }

  private async storeOldestFirst(events: readonly IngestEvent[]): Promise<number> {
    const storedIds = new Set(await this.deps.store.insertNew([...events].reverse()));
    for (const event of events) {
      if (!storedIds.has(event.externalId)) continue;
      log.info('event stored', {
        externalId: event.externalId,
        eventType: event.raw.eventType,
        callerLabel: event.callerLabel,
        lagMs: event.occurredAt ? Date.now() - event.occurredAt.getTime() : null,
      });
    }
    return storedIds.size;
  }

  /** Once per problem and item shape: the item stays on the newest page for many polls. */
  private reportOnce(problem: string, item: unknown): void {
    const fields = fieldNames(item);
    const key = `${problem} ${fields.join()}`;
    if (this.reportedProblems.has(key)) return;
    this.reportedProblems.add(key);
    log.error(problem, { fields });
  }
}
