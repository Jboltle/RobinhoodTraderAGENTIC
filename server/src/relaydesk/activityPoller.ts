import { createLogger } from '../shared/logger.js';
import type { ActivitySource } from './activityClient.js';
import { toIngestEvent } from './ingestEvent.js';
import { pause } from './pause.js';
import type { IngestStore } from './store.js';
import type { IngestEvent } from './types.js';

const log = createLogger('relaydesk-poller');

/** How far back the very first run reads, when nothing is stored yet. */
export const FIRST_RUN_WINDOW_MS = 24 * 60 * 60 * 1_000;
/**
 * Between pages of one catch-up. RelayDesk has been seen to allow 1,000
 * requests per 15 minutes; this uses under half of that.
 */
export const PAGE_GAP_MS = 2_000;
/** About ten minutes of reading. New events wait for the catch-up, so it must end. */
export const MAX_CATCH_UP_PAGES = 300;
/** Bounds memory: a catch-up is held until it can be stored oldest first. */
export const MAX_CATCH_UP_EVENTS = 20_000;
/** Events per transaction. */
export const STORE_BATCH_SIZE = 500;

/** Events RelayDesk may have published between these times were never read. */
export interface IngestGap {
  readonly from: Date;
  readonly to: Date;
  readonly reason: 'limit_reached' | 'history_ended';
}

interface ActivityPollerDeps {
  readonly source: ActivitySource;
  readonly store: IngestStore;
  readonly onGap: (gap: IngestGap) => void;
}

/** Everything up to `throughMs` is stored. */
interface Checkpoint {
  readonly throughMs: number;
  /** False on the first run, when RelayDesk's history may simply be shorter than the window. */
  readonly isStoredEvent: boolean;
}

/** One read from the newest page back to the checkpoint, not stored yet. */
interface Walk {
  /** Newest first, by external id. */
  readonly events: Map<string, IngestEvent>;
  cursor: string | null;
  pagesRead: number;
}

type WalkEnd = 'caught_up' | IngestGap['reason'];

/** Field names only: an item can hold the Caller's own message text. */
const fieldNames = (item: unknown): string[] =>
  typeof item === 'object' && item !== null ? Object.keys(item).sort() : [];

/** Leaves out future times: one would make the unread gap behind it look stored. */
const pastTimesMs = (events: Iterable<IngestEvent>): number[] =>
  [...events].flatMap(({ occurredAt }) =>
    occurredAt && occurredAt.getTime() <= Date.now() ? [occurredAt.getTime()] : []
  );

export class ActivityPoller {
  private checkpoint: Checkpoint | null = null;
  private interruptedWalk: Walk | null = null;
  private readonly reportedProblems = new Set<string>();

  constructor(private readonly deps: ActivityPollerDeps) {}

  /**
   * Store new activity, from the newest page back to the last stored event.
   * Returns how many events were new.
   *
   * Nothing is stored until the whole stretch is read, and then oldest first.
   * The newest stored event is therefore always a safe place to resume from: a
   * crash part-way cannot leave an unread gap behind it.
   */
  async poll(signal: AbortSignal): Promise<number> {
    this.checkpoint ??= await this.loadCheckpoint();
    const { checkpoint } = this;
    const walk = this.interruptedWalk ?? { events: new Map(), cursor: null, pagesRead: 0 };
    const end = await this.readBack(walk, checkpoint, signal);

    const storedCount = await this.storeOldestFirst([...walk.events.values()].reverse());
    const timesMs = pastTimesMs(walk.events.values());
    if (end !== 'caught_up') this.reportGap(checkpoint, timesMs, end);
    this.advanceCheckpoint(checkpoint, timesMs);
    return storedCount;
  }

  private async loadCheckpoint(): Promise<Checkpoint> {
    const latest = await this.deps.store.latestOccurredAt();
    if (latest) log.info('reading back to the last stored event', { occurredAt: latest.toISOString() });
    return latest
      ? { throughMs: latest.getTime(), isStoredEvent: true }
      : { throughMs: Date.now() - FIRST_RUN_WINDOW_MS, isStoredEvent: false };
  }

  /**
   * A failure keeps the pages already read for the next poll, so a long
   * catch-up survives errors. If the next poll gets no further, it is dropped:
   * the cursor itself may have expired.
   */
  private async readBack(walk: Walk, checkpoint: Checkpoint, signal: AbortSignal): Promise<WalkEnd> {
    this.interruptedWalk = null;
    const pagesReadBefore = walk.pagesRead;
    try {
      for (;;) {
        if (walk.pagesRead > pagesReadBefore) await pause(PAGE_GAP_MS, signal);
        const end = await this.readPage(walk, checkpoint, signal);
        if (end) return end;
      }
    } catch (err) {
      if (walk.pagesRead > pagesReadBefore) this.interruptedWalk = walk;
      throw err;
    }
  }

  /** Returns how the walk ended, or null when there is more to read. */
  private async readPage(walk: Walk, checkpoint: Checkpoint, signal: AbortSignal): Promise<WalkEnd | null> {
    const { items, nextCursor } = await this.deps.source.fetchPage(walk.cursor, signal);
    const isNewestPage = walk.pagesRead === 0;
    const events = this.readEvents(items);
    const knownCount = walk.events.size;
    for (const event of events) {
      if (!walk.events.has(event.externalId)) walk.events.set(event.externalId, event);
    }
    walk.cursor = nextCursor;
    walk.pagesRead += 1;

    // The last time, not the lowest: a stray old item higher up the page must
    // not end the walk before a gap below it is read.
    const lastTimeMs = pastTimesMs(events).at(-1);
    if (lastTimeMs !== undefined && lastTimeMs <= checkpoint.throughMs) return 'caught_up';
    if (isNewestPage && items.length === 0) return 'caught_up';
    // A page of nothing but known events means the cursor is not moving us back.
    const isExhausted = nextCursor === null || items.length === 0 || (events.length > 0 && walk.events.size === knownCount);
    if (isExhausted) return checkpoint.isStoredEvent ? 'history_ended' : 'caught_up';
    if (walk.pagesRead >= MAX_CATCH_UP_PAGES || walk.events.size >= MAX_CATCH_UP_EVENTS) return 'limit_reached';
    return null;
  }

  private reportGap(checkpoint: Checkpoint, timesMs: readonly number[], reason: IngestGap['reason']): void {
    const oldestReadMs = timesMs.reduce((oldest, timeMs) => Math.min(oldest, timeMs), Date.now());
    if (oldestReadMs <= checkpoint.throughMs) return;
    this.deps.onGap({ from: new Date(checkpoint.throughMs), to: new Date(oldestReadMs), reason });
  }

  private advanceCheckpoint(checkpoint: Checkpoint, timesMs: readonly number[]): void {
    const newestMs = timesMs.reduce((newest, timeMs) => Math.max(newest, timeMs), checkpoint.throughMs);
    if (newestMs > checkpoint.throughMs) this.checkpoint = { throughMs: newestMs, isStoredEvent: true };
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
    let storedCount = 0;
    for (let start = 0; start < events.length; start += STORE_BATCH_SIZE) {
      const batch = events.slice(start, start + STORE_BATCH_SIZE);
      const storedIds = new Set(await this.deps.store.insertNew(batch));
      for (const event of batch) if (storedIds.has(event.externalId)) this.logStored(event);
      storedCount += storedIds.size;
    }
    return storedCount;
  }

  private logStored({ externalId, occurredAt, callerLabel, raw }: IngestEvent): void {
    log.info('event stored', {
      externalId,
      eventType: raw.eventType,
      callerLabel,
      lagMs: occurredAt ? Date.now() - occurredAt.getTime() : null,
    });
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
