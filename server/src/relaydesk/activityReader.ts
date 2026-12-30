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
import { isBrokenRule, type StoreError } from './storeError.js';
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
/** At 25 alerts to a page, about a month of them. Only pages that get further back count. */
export const FILL_PAGE_LIMIT = 300;
/** For older pages that fail, or lead no further back, while the newest one works. */
export const FILL_FAILURE_LIMIT_MS = 3 * 60 * MINUTE_MS;
/** Then the cursor itself may have expired, so start again from the newest page. */
export const FILL_CURSOR_ATTEMPTS = 3;
/** A missed period that has not got shorter for this long needs a person. */
export const FILL_STALL_MS = 10 * MINUTE_MS;
/**
 * Between passes over a period with events that break a database rule. All passes
 * share one page limit, so a longer period leaves less time to fix the rule:
 * about a day for a single page, but under half an hour for 120.
 */
export const REFUSED_RETRY_MS = 5 * MINUTE_MS;

/** RelayDesk answered, but not with activity we can use. */
export class UnusableFeedError extends Error {
  override readonly name = 'UnusableFeedError';
}

interface ActivityReaderDeps {
  readonly source: ActivitySource;
  readonly store: IngestStore;
  /** Periods never read. At startup, also those from earlier runs that no one has acknowledged. */
  readonly onGaps: (gaps: readonly IngestGap[]) => void;
  /** Events since then are still missing, and reading back to them has made no progress. Once per standstill. */
  readonly onStalled: (missedSince: Date) => void;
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
  /** The furthest this pass has got: `reached` goes back to the newest page when the cursor fails. */
  furthest: Date | null;
  /** Of this and earlier passes. */
  pageCount: number;
  /** By `performance.now()`. Null while it gets further back. */
  stuckSince: number | null;
  cursorFailures: number;
  previousPageIds: string;
  /** This pass met events that break a database rule, so another must follow. */
  hasRefused: boolean;
  /** By `performance.now()`. */
  resumesAt: number;
}

/** The furthest back a missed period has been read, and when that last changed. */
interface FillProgress {
  readonly reached: Date | null;
  readonly changedAt: number;
  isStallReported: boolean;
}

const newFill = (from: Date): Fill => ({
  from,
  cursor: null,
  isHistoryEnded: false,
  reached: null,
  furthest: null,
  pageCount: 0,
  stuckSince: null,
  cursorFailures: 0,
  previousPageIds: '',
  hasRefused: false,
  resumesAt: 0,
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

const isFurtherBack = (reached: Date | null, than: Date | null): boolean =>
  reached !== null && (than === null || reached < than);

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
  private fillProgress: FillProgress | null = null;
  private readonly reportedProblems = new Set<string>();

  constructor(private readonly deps: ActivityReaderDeps) {}

  get hasMissedPeriod(): boolean {
    return this.fill !== null && performance.now() >= this.fill.resumesAt;
  }

  /**
   * Store everything new, and return it. Rejects when a read or a write failed,
   * or the feed cannot be used, but not before storing what it could.
   */
  async fetchNew(signal: AbortSignal): Promise<IngestEvent[]> {
    this.watchFill();
    const storedThrough = this.storedThrough ?? (await this.loadProgress());
    const read = newLiveRead();
    let failure: unknown = null;
    try {
      while (!isLiveReadOver(read)) await this.readLivePage(read, storedThrough, signal);
    } catch (err) {
      failure = err;
    }

    const isAnythingRead = read.held.length > 0 || read.stored.length > 0;
    // After a broken rule the period is open already, and opening it here would start it over at every fetch.
    if (!read.isJoined && isAnythingRead && !isBrokenRule(failure)) await this.openFill(storedThrough, read);
    read.stored.push(...(await this.storeOldestFirst(read.held)));
    if (failure) {
      // While nothing at all can be read, the time is not up for older pages.
      if (this.fill && !isBrokenRule(failure)) this.fill.stuckSince = null;
      throw failure;
    }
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
    // Reads one page further than it must, for an event published late.
    const isNothingFurther = read.isHistoryEnded || unseen.every((event) => this.isAheadOfFill(event));
    read.isJoined = (touchesStored && isNothingFurther) || isWhollyBefore(events, storedThrough.getTime() - FILL_OVERLAP_MS);

    const problem = read.pageCount === 1 ? findFeedProblem(sent, events) : null;
    if (problem) throw new UnusableFeedError(problem);
  }

  /** The fill will still get there. It would miss an event published late in the part it has read. */
  private isAheadOfFill({ occurredAt }: IngestEvent): boolean {
    if (!this.fill) return false;
    const { reached } = this.fill;
    return reached === null || (occurredAt !== null && occurredAt <= reached);
  }

  /** Works from outside the fill, because a fill that gets no turn cannot report itself. */
  private watchFill(): void {
    if (!this.fill) return;
    const { from, reached } = this.fill;
    const last = this.fillProgress;
    if (!last || isFurtherBack(reached, last.reached)) {
      this.fillProgress = { reached, changedAt: performance.now(), isStallReported: false };
    } else if (!last.isStallReported && performance.now() - last.changedAt >= FILL_STALL_MS) {
      last.isStallReported = true;
      this.deps.onStalled(from);
    }
  }

  /** Read one page of the missed period. A failure is safe to repeat. */
  async fillNext(signal: AbortSignal): Promise<void> {
    const { fill } = this;
    if (!fill) return;
    const isOutOfTime = fill.stuckSince !== null && performance.now() - fill.stuckSince >= FILL_FAILURE_LIMIT_MS;
    if (fill.pageCount >= FILL_PAGE_LIMIT || isOutOfTime) return this.closeFill(fill, 'limit_reached');
    if (fill.isHistoryEnded) return this.endPass(fill, 'history_ended');

    const sent = await this.fetchFillPage(fill, signal);
    const { events, unseen } = await this.readPage(sent);
    if (isWhollyBefore(events, fill.from.getTime() - FILL_OVERLAP_MS)) return this.endPass(fill, null);

    try {
      await this.storeOldestFirst(unseen);
    } catch (err) {
      // The next pass tries again. The rest of the period must not wait for it.
      if (!isBrokenRule(err)) throw err;
    }
    const pageIds = idsOf(events);
    // The same page again means the cursor is not moving us back.
    const isStuck = events.length > 0 && pageIds === fill.previousPageIds;
    fill.previousPageIds = pageIds;
    fill.cursor = sent.nextCursor;
    fill.isHistoryEnded = isLastPage(sent) || isStuck;
    fill.reached = lastPastTime(events) ?? fill.reached;
    if (isFurtherBack(fill.reached, fill.furthest)) {
      fill.furthest = fill.reached;
      fill.pageCount += 1;
      fill.stuckSince = null;
    } else {
      fill.stuckSince ??= performance.now();
    }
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
    try {
      return this.noteStored(events, await this.deps.store.insertNew([...events].reverse()));
    } catch (err) {
      if (!isBrokenRule(err)) throw err;
    }
    await this.keepPeriodOpen(events);
    return this.storeOneByOne(events);
  }

  /** Stores what it can, then rejects if an event broke a database rule. */
  private async storeOneByOne(events: readonly IngestEvent[]): Promise<IngestEvent[]> {
    const stored: IngestEvent[] = [];
    let refusal: StoreError | null = null;
    for (const event of [...events].reverse()) {
      try {
        stored.unshift(...this.noteStored([event], await this.deps.store.insertNew([event])));
      } catch (err) {
        if (!isBrokenRule(err)) throw err;
        refusal = err;
        this.reportRefused(event, err);
      }
    }
    if (refusal) throw refusal;
    return stored;
  }

  /** Before anything newer than these events is stored, so that they are read again even after a restart. */
  private async keepPeriodOpen(events: readonly IngestEvent[]): Promise<void> {
    const fromMs = Math.min(this.storedThrough?.getTime() ?? Date.now(), ...pastTimesMs(events));
    if (!this.fill || fromMs < this.fill.from.getTime() - FILL_OVERLAP_MS) {
      this.fill = newFill(await this.deps.store.openCatchUp(new Date(fromMs)));
    }
    this.fill.hasRefused = true;
  }

  private noteStored(events: readonly IngestEvent[], ids: readonly string[]): IngestEvent[] {
    const storedIds = new Set(ids);
    const stored = events.filter((event) => storedIds.has(event.externalId));
    for (const event of stored) this.logStored(event);
    const newestMs = Math.max(this.storedThrough?.getTime() ?? 0, ...pastTimesMs(events));
    this.storedThrough = new Date(newestMs);
    return stored;
  }

  /** Must finish before any event newer than the missed period is stored. */
  private async openFill(storedThrough: Date, { cursor, isHistoryEnded, reached }: LiveRead): Promise<void> {
    const from = await this.deps.store.openCatchUp(storedThrough);
    const hasRefused = this.fill?.hasRefused ?? false;
    this.fill = { ...newFill(from), cursor, isHistoryEnded, reached, furthest: reached, hasRefused };
    log.info('filling a missed period', { from: from.toISOString() });
  }

  private async fetchFillPage(fill: Fill, signal: AbortSignal): Promise<ActivityPage> {
    try {
      const page = await this.deps.source.fetchPage(fill.cursor, signal);
      fill.cursorFailures = 0;
      return page;
    } catch (err) {
      if (signal.aborted) throw err;
      fill.stuckSince ??= performance.now();
      fill.cursorFailures += 1;
      if (fill.cursorFailures >= FILL_CURSOR_ATTEMPTS) {
        fill.cursor = null;
        fill.cursorFailures = 0;
        fill.previousPageIds = '';
      }
      throw err;
    }
  }

  /** At the end of the period. Starts over while the database still refuses some of its events. */
  private async endPass(fill: Fill, unfinished: GapReason | null): Promise<void> {
    if (!fill.hasRefused) return this.closeFill(fill, unfinished);
    const resumesAt = performance.now() + REFUSED_RETRY_MS;
    this.fill = { ...newFill(fill.from), pageCount: fill.pageCount, resumesAt };
  }

  private async closeFill(fill: Fill, unfinished: GapReason | null): Promise<void> {
    const gap = unfinished ? await this.findGap(fill, unfinished) : null;
    await this.deps.store.closeCatchUp(fill.from, gap);
    this.fill = null;
    this.fillProgress = null;
    if (gap) this.deps.onGaps([gap]);
    else log.info('missed period filled', { from: fill.from.toISOString() });
  }

  private async findGap({ from, reached, hasRefused }: Fill, reason: GapReason): Promise<IngestGap | null> {
    // A refused event can be anywhere in the period.
    const to = hasRefused || !reached ? new Date() : reached;
    if (to <= from) return null;
    // On a first run RelayDesk's history may simply be shorter than the window. A refused event is surely missing.
    const isMissing = hasRefused || (await this.deps.store.hasEventAtOrBefore(from));
    return isMissing ? { from, to, reason } : null;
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

  private reportRefused({ externalId }: IngestEvent, { code, message }: StoreError): void {
    const problem = 'an event breaks a database rule; it is read again until it is stored or its period is given up';
    this.logErrorOnce(`${externalId} ${code}`, problem, { externalId, code, error: message });
  }

  private reportReusedId({ event, storedAs }: ReusedId): void {
    const { externalId } = event;
    const problem = storedAs
      ? 'RelayDesk reused an id for a different event; stored as a second event'
      : 'RelayDesk changed an event already stored; kept the first version';
    this.logErrorOnce(`${variantIdOf(event)} ${problem}`, problem, { externalId, storedAs, eventType: event.raw.eventType });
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
