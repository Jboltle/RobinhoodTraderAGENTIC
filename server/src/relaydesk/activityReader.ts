/**
 * Fetches RelayDesk's activity, stores what is new and fills what was missed.
 * It does not decide when: see fetchRequests.ts and worker.ts.
 *
 * New alerts are stored as soon as they are read, even when older ones are
 * still missing: a copied entry is refused at two minutes old. The unread
 * period behind them is saved first, so a crash cannot hide it, and is then
 * filled a page at a time between fetches.
 */
import { createLogger } from '../shared/logger.js';
import type { ActivitySource } from './activityClient.js';
import { toIngestEvent } from './ingestEvent.js';
import { selectUnseen, variantIdOf, type ReusedId } from './reusedIds.js';
import type { IngestStore } from './store.js';
import type { ActivityPage, GapReason, IngestEvent, IngestGap } from './types.js';

const log = createLogger('relaydesk-reader');

const MINUTE_MS = 60_000;
/** How far back the very first run reads, when nothing is stored yet. */
export const FIRST_RUN_WINDOW_MS = 24 * 60 * MINUTE_MS;
/** Just past the age at which the trader refuses an entry. Older alerts can wait for the fill. */
export const LIVE_WINDOW_MS = 3 * MINUTE_MS;
/** Several times the busiest half minute seen (35 alerts, 25 to a page). */
export const LIVE_PAGE_LIMIT = 5;
/** Read this far past the last stored event, for one published late. */
export const FILL_OVERLAP_MS = 5 * MINUTE_MS;
/** Failed requests count too. At 25 alerts to a page, about a month of them. */
export const FILL_REQUEST_LIMIT = 300;
/** Then the cursor itself may have expired, so start again from the newest page. */
export const FILL_CURSOR_ATTEMPTS = 3;

/** RelayDesk answered, but not with activity we can use. */
export class UnusableFeedError extends Error {
  override readonly name = 'UnusableFeedError';
}

interface ActivityReaderDeps {
  readonly source: ActivitySource;
  readonly store: IngestStore;
  /** Periods never read. At startup, also those from earlier runs that no one has acknowledged. */
  readonly onGaps: (gaps: readonly IngestGap[]) => void;
}

/** A page as read from the store's point of view. */
interface ReadPage {
  /** Newest first, as sent. */
  readonly events: readonly IngestEvent[];
  readonly unseen: readonly IngestEvent[];
  /** Holds an event stored earlier, so nothing is missing between it and the events above it. */
  readonly touchesStored: boolean;
}

/** One read from the newest page back to stored events, or past the live window. */
interface LiveRead {
  /** Newest first. Not stored yet, because older alerts may still be on the next page. */
  readonly held: IngestEvent[];
  readonly stored: IngestEvent[];
  pageCount: number;
  cursor: string | null;
  isHistoryEnded: boolean;
  /** How far back it has got. */
  reached: Date | null;
  hasTouchedStored: boolean;
  /** Nothing is missing between the newest page and stored events. */
  isJoined: boolean;
}

const newLiveRead = (): LiveRead => ({
  held: [],
  stored: [],
  pageCount: 0,
  cursor: null,
  isHistoryEnded: false,
  reached: null,
  hasTouchedStored: false,
  isJoined: false,
});

function isLiveReadOver(read: LiveRead): boolean {
  if (read.isJoined || read.isHistoryEnded || read.pageCount >= LIVE_PAGE_LIMIT) return true;
  const isPastLiveWindow = read.reached !== null && read.reached.getTime() < Date.now() - LIVE_WINDOW_MS;
  return isPastLiveWindow && !read.hasTouchedStored;
}

interface Fill {
  /** Everything up to here was stored before the unread period began. */
  readonly from: Date;
  cursor: string | null;
  isHistoryEnded: boolean;
  /** How far back reading has got. */
  reached: Date | null;
  requestCount: number;
  cursorFailures: number;
  previousPageIds: string;
}

const newFill = (from: Date): Fill => ({
  from,
  cursor: null,
  isHistoryEnded: false,
  reached: null,
  requestCount: 0,
  cursorFailures: 0,
  previousPageIds: '',
});

/** Field names only: an item can hold the Caller's own message text. */
const fieldNames = (item: unknown): string[] =>
  typeof item === 'object' && item !== null ? Object.keys(item).sort() : [];

/** Leaves out future times: one would make the unread period behind it look stored. */
const pastTimesMs = (events: readonly IngestEvent[]): number[] =>
  events.flatMap(({ occurredAt }) =>
    occurredAt && occurredAt.getTime() <= Date.now() ? [occurredAt.getTime()] : []
  );

const isWhollyBefore = (events: readonly IngestEvent[], limitMs: number): boolean => {
  const timesMs = pastTimesMs(events);
  return timesMs.length > 0 && timesMs.every((timeMs) => timeMs < limitMs);
};

/** By position, not the lowest: an old item higher up the page says nothing about what follows. */
function lastPastTime(events: readonly IngestEvent[]): Date | null {
  const timeMs = pastTimesMs(events).at(-1);
  return timeMs === undefined ? null : new Date(timeMs);
}

const isLastPage = ({ items, nextCursor }: ActivityPage): boolean => nextCursor === null || items.length === 0;

const idsOf = (events: readonly IngestEvent[]): string => JSON.stringify(events.map((event) => event.externalId));

function findFeedProblem({ activityEnabled }: ActivityPage, events: readonly IngestEvent[]): string | null {
  if (activityEnabled === false) return 'RelayDesk says activity is turned off for this account';
  if (events.length === 0) return 'the newest activity page has no usable item';
  if (events.every((event) => !event.occurredAt)) return 'no item on the newest activity page has a readable time';
  return null;
}

export class ActivityReader {
  /** Null until progress is loaded. Everything up to here is stored or covered by the fill. */
  private storedThrough: Date | null = null;
  private fill: Fill | null = null;
  private readonly reportedProblems = new Set<string>();

  constructor(private readonly deps: ActivityReaderDeps) {}

  get hasMissedPeriod(): boolean {
    return this.fill !== null;
  }

  /**
   * Store everything new, and return it. Rejects when a read or a write failed,
   * or the feed cannot be used, but not before storing what it could.
   */
  async fetchNew(signal: AbortSignal): Promise<IngestEvent[]> {
    const storedThrough = this.storedThrough ?? (await this.loadProgress());
    const read = newLiveRead();
    let failure: unknown = null;
    try {
      while (!isLiveReadOver(read)) await this.readLivePage(read, storedThrough, signal);
    } catch (err) {
      failure = err;
    }

    const isAnythingRead = read.held.length > 0 || read.stored.length > 0;
    if (!read.isJoined && isAnythingRead) await this.openFill(storedThrough, read);
    read.stored.push(...(await this.storeOldestFirst(read.held)));
    if (failure) throw failure;
    await this.deps.store.markChecked();
    return read.stored;
  }

  private async readLivePage(read: LiveRead, storedThrough: Date, signal: AbortSignal): Promise<void> {
    const sent = await this.deps.source.fetchPage(read.cursor, signal);
    const { events, unseen, touchesStored } = await this.readPage(sent);
    read.pageCount += 1;
    read.cursor = sent.nextCursor;
    read.isHistoryEnded = isLastPage(sent);
    read.reached = lastPastTime(events) ?? read.reached;
    read.held.push(...unseen);

    if (touchesStored) {
      read.hasTouchedStored = true;
      read.stored.push(...(await this.storeOldestFirst(read.held.splice(0))));
    }
    // Reads one page further than it must, for an event published late. A fill does that anyway.
    const isNothingFurther = unseen.length === 0 || this.fill !== null || read.isHistoryEnded;
    read.isJoined = (touchesStored && isNothingFurther) || isWhollyBefore(events, storedThrough.getTime() - FILL_OVERLAP_MS);

    const problem = read.pageCount === 1 ? findFeedProblem(sent, events) : null;
    if (problem) throw new UnusableFeedError(problem);
  }

  /** Read one page of the missed period. A failure is safe to repeat. */
  async fillNext(signal: AbortSignal): Promise<void> {
    const { fill } = this;
    if (!fill) return;
    if (fill.isHistoryEnded) return this.closeFill(fill, 'history_ended');
    if (fill.requestCount >= FILL_REQUEST_LIMIT) return this.closeFill(fill, 'limit_reached');

    fill.requestCount += 1;
    const sent = await this.fetchFillPage(fill, signal);
    const { events, unseen } = await this.readPage(sent);
    if (isWhollyBefore(events, fill.from.getTime() - FILL_OVERLAP_MS)) return this.closeFill(fill, null);

    await this.storeOldestFirst(unseen);
    const pageIds = idsOf(events);
    // The same page again means the cursor is not moving us back.
    const isStuck = events.length > 0 && pageIds === fill.previousPageIds;
    fill.previousPageIds = pageIds;
    fill.cursor = sent.nextCursor;
    fill.isHistoryEnded = isLastPage(sent) || isStuck;
    fill.reached = lastPastTime(events) ?? fill.reached;
    if (fill.reached) await this.deps.store.saveCatchUpProgress(fill.reached);
  }

  private async loadProgress(): Promise<Date> {
    const { store, onGaps } = this.deps;
    const { latestOccurredAt, catchUpFrom } = await store.loadProgress();
    const openGaps = await store.openGaps();
    if (openGaps.length > 0) onGaps(openGaps);
    if (catchUpFrom) this.fill = newFill(catchUpFrom);
    log.info('resuming', { storedThrough: latestOccurredAt, missedSince: catchUpFrom });
    this.storedThrough = latestOccurredAt ?? new Date(Date.now() - FIRST_RUN_WINDOW_MS);
    return this.storedThrough;
  }

  private async readPage({ items }: ActivityPage): Promise<ReadPage> {
    const events = this.toEvents(items);
    const stored = await this.deps.store.findStored(
      events.flatMap((event) => [event.externalId, variantIdOf(event)])
    );
    const { unseen, reused } = selectUnseen([...events].reverse(), stored);
    for (const reusedId of reused) this.reportReusedId(reusedId);
    return {
      events,
      unseen: unseen.reverse(),
      touchesStored: events.some((event) => stored.has(event.externalId)),
    };
  }

  private toEvents(items: readonly unknown[]): IngestEvent[] {
    const events: IngestEvent[] = [];
    for (const item of items) {
      const event = toIngestEvent(item);
      if (event) events.push(event);
      else this.reportOnce('activity item has no usable id; not stored', item);
      if (event && !event.occurredAt) this.reportOnce('activity item has no readable time', item);
    }
    return events;
  }

  /** `events` is newest first. An entry must not arrive after its own exit. */
  private async storeOldestFirst(events: readonly IngestEvent[]): Promise<IngestEvent[]> {
    if (events.length === 0) return [];
    const storedIds = new Set(await this.deps.store.insertNew([...events].reverse()));
    const stored = events.filter((event) => storedIds.has(event.externalId));
    for (const event of stored) this.logStored(event);
    const newestMs = Math.max(this.storedThrough?.getTime() ?? 0, ...pastTimesMs(events));
    this.storedThrough = new Date(newestMs);
    return stored;
  }

  /** Must finish before any event newer than the missed period is stored. */
  private async openFill(storedThrough: Date, { cursor, isHistoryEnded, reached }: LiveRead): Promise<void> {
    const from = await this.deps.store.openCatchUp(storedThrough);
    this.fill = { ...newFill(from), cursor, isHistoryEnded, reached };
    log.info('filling a missed period', { from: from.toISOString() });
  }

  private async fetchFillPage(fill: Fill, signal: AbortSignal): Promise<ActivityPage> {
    try {
      const page = await this.deps.source.fetchPage(fill.cursor, signal);
      fill.cursorFailures = 0;
      return page;
    } catch (err) {
      if (signal.aborted) throw err;
      fill.cursorFailures += 1;
      if (fill.cursorFailures >= FILL_CURSOR_ATTEMPTS) {
        fill.cursor = null;
        fill.cursorFailures = 0;
      }
      throw err;
    }
  }

  private async closeFill(fill: Fill, unfinished: GapReason | null): Promise<void> {
    const gap = unfinished ? await this.findGap(fill, unfinished) : null;
    await this.deps.store.closeCatchUp(fill.from, gap);
    this.fill = null;
    if (gap) this.deps.onGaps([gap]);
    else log.info('missed period filled', { from: fill.from.toISOString() });
  }

  private async findGap({ from, reached }: Fill, reason: GapReason): Promise<IngestGap | null> {
    const to = reached ?? new Date();
    if (to <= from) return null;
    // On a first run RelayDesk's history may simply be shorter than the window.
    const hadStoredBefore = await this.deps.store.hasEventAtOrBefore(from);
    return hadStoredBefore ? { from, to, reason } : null;
  }

  private logStored({ externalId, occurredAt, signalId, callerLabel, raw }: IngestEvent): void {
    log.info('event stored', {
      externalId,
      eventType: raw.eventType,
      signalId,
      callerLabel,
      lagMs: occurredAt ? Date.now() - occurredAt.getTime() : null,
    });
  }

  private reportReusedId({ event, storedAs }: ReusedId): void {
    const { externalId } = event;
    const problem = storedAs
      ? 'RelayDesk reused an id for a different event; stored as a second event'
      : 'RelayDesk changed an entry already stored; kept the first version';
    this.logErrorOnce(variantIdOf(event), problem, { externalId, storedAs, eventType: event.raw.eventType });
  }

  /** Once per problem and item shape: the item stays on the newest page for many fetches. */
  private reportOnce(problem: string, item: unknown): void {
    const fields = fieldNames(item);
    this.logErrorOnce(`${problem} ${fields.join()}`, problem, { fields });
  }

  private logErrorOnce(key: string, problem: string, meta: Record<string, unknown>): void {
    if (this.reportedProblems.has(key)) return;
    this.reportedProblems.add(key);
    log.error(problem, meta);
  }
}
