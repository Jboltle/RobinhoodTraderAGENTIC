import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActivitySource } from '../activityClient.js';
import {
  ActivityReader,
  FILL_CURSOR_ATTEMPTS,
  FILL_FAILURE_LIMIT_MS,
  FILL_PAGE_LIMIT,
  FILL_STALL_MS,
  LIVE_PAGE_LIMIT,
  REFUSED_RETRY_MS,
} from '../activityReader.js';
import { toIngestEvent } from '../ingestEvent.js';
import { MemoryIngestStore } from '../store.js';
import { StoreError } from '../storeError.js';
import type { ActivityPage, IngestGap } from '../types.js';
import { CONTRACT_TEXT, NOW, activityItem, minutesAgo } from './activityItems.js';

const PAGE_SIZE = 2;
const DAY_MINUTES = 24 * 60;
const signal = new AbortController().signal;

/** RelayDesk's feed, newest first; the cursor is an offset into it. */
let feed: unknown[];
let store: MemoryIngestStore;
let reader: ActivityReader;
let gaps: IngestGap[];
let stalls: Date[];
let errorLog: string[];

const readFeed: ActivitySource['fetchPage'] = async (cursor): Promise<ActivityPage> => {
  const start = Number(cursor ?? 0);
  const end = start + PAGE_SIZE;
  return { items: feed.slice(start, end), nextCursor: end < feed.length ? String(end) : null };
};
const fetchPage = vi.fn(readFeed);

const storedOrder = (): string[] => [...store.events.keys()];
const storedIds = (): string[] => storedOrder().sort();
const cursorsUsed = (): (string | null)[] => fetchPage.mock.calls.map(([cursor]) => cursor);

const newReader = (): ActivityReader =>
  new ActivityReader({
    source: { fetchPage },
    store,
    onGaps: (found) => gaps.push(...found),
    onStalled: (missedSince) => stalls.push(missedSince),
  });

const fillAll = async (): Promise<void> => {
  while (reader.hasMissedPeriod) await reader.fillNext(signal);
};

const fetchAndFill = async (): Promise<void> => {
  await reader.fetchNew(signal);
  await fillAll();
};

const alreadyStored = async (...items: unknown[]): Promise<void> => {
  await store.insertNew(items.map((item) => toIngestEvent(item)!));
};

const lastStored = activityItem('last', 60);
/** Reading this ends a fill: it is all older than the last stored event. */
const older = [activityItem('older-1', 70), activityItem('older-2', 71)];
const history = [lastStored, ...older];
const historyIds = ['last', 'older-1', 'older-2'];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  fetchPage.mockReset().mockImplementation(readFeed);
  errorLog = [];
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
    errorLog.push(String(line));
    return true;
  });
  feed = [];
  store = new MemoryIngestStore();
  gaps = [];
  stalls = [];
  reader = newReader();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('fetching what is new', () => {
  beforeEach(() => alreadyStored(...history));

  it('stores each event once, however often it is read', async () => {
    feed = [activityItem('a', 1), lastStored];

    await expect(reader.fetchNew(signal)).resolves.toHaveLength(1);
    await expect(reader.fetchNew(signal)).resolves.toHaveLength(0);
    expect(storedIds()).toEqual(['a', ...historyIds]);
  });

  it('reads until it reaches a stored event, then one page further, and stores oldest first', async () => {
    feed = [activityItem('c', 0.1), activityItem('b', 0.2), activityItem('a', 0.3), ...history];
    await expect(reader.fetchNew(signal)).resolves.toHaveLength(3);

    expect(cursorsUsed()).toEqual([null, '2', '4']);
    expect(storedOrder().slice(-3)).toEqual(['a', 'b', 'c']);
    expect(reader.hasMissedPeriod).toBe(false);
  });

  it('opens no missed period when all of the history is on the page it read', async () => {
    feed = [activityItem('a', 1), lastStored];
    await reader.fetchNew(signal);

    expect(reader.hasMissedPeriod).toBe(false);
    expect(store.catchUpFrom).toBeNull();
  });

  it('reads one page when nothing is new', async () => {
    feed = [...history];
    await reader.fetchNew(signal);

    expect(cursorsUsed()).toEqual([null]);
  });

  it('stores an event published late, on the page below the last stored event', async () => {
    feed = [activityItem('a', 1), lastStored, activityItem('late', 61), ...older];
    await reader.fetchNew(signal);

    expect(storedIds()).toContain('late');
  });

  it('stores every kind of event, including several about one alert', async () => {
    const event = (id: string, eventType: string): unknown => ({ ...activityItem(id, 1), alertId: 'alert-1', eventType });
    feed = [event('d', 'unknown'), event('c', 'source_message'), event('b', 'exit'), event('a', 'entry'), lastStored];
    await fetchAndFill();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd', ...historyIds]);
  });

  // Seen live: an exit arrives as a source message, labelled only by its reason code.
  it('stores a management message without a contract like any other event', async () => {
    const exit = { ...activityItem('exit', 1), eventType: 'source_message', reasonCode: 'management', contract: null };
    feed = [exit, lastStored];
    await reader.fetchNew(signal);

    expect(store.events.get('exit')?.raw).toEqual(exit);
  });

  it('stores the same call from two sources twice', async () => {
    feed = [activityItem('copy', 1), activityItem('original', 1), lastStored];
    await expect(reader.fetchNew(signal)).resolves.toHaveLength(2);
  });

  it('reads the same events again when storing them failed', async () => {
    feed = [activityItem('a', 1), lastStored];
    vi.spyOn(store, 'insertNew').mockRejectedValueOnce(new Error('database down'));

    await expect(reader.fetchNew(signal)).rejects.toThrow('database down');
    expect(store.lastCheckedAt).toBeNull();
    await expect(reader.fetchNew(signal)).resolves.toHaveLength(1);
    expect(store.lastCheckedAt).toEqual(NOW);
  });
});

describe('a missed period', () => {
  beforeEach(() => alreadyStored(...history));

  it('stores live alerts at once and fills the rest a page at a time', async () => {
    feed = [
      activityItem('live', 0.1),
      ...Array.from({ length: 9 }, (_, index) => activityItem(`missed-${index}`, 10 + index)),
      ...history,
    ];
    await reader.fetchNew(signal);
    expect(storedOrder().slice(-2)).toEqual(['missed-0', 'live']);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(reader.hasMissedPeriod).toBe(true);

    feed = [activityItem('live-2', 0), ...feed];
    await reader.fillNext(signal);
    await reader.fetchNew(signal);
    expect(storedIds()).toContain('live-2');

    await fillAll();
    expect(store.events.size).toBe(14);
    expect(store.catchUpFrom).toBeNull();
    expect(gaps).toEqual([]);
  });

  it('does not start the fill over for each live alert', async () => {
    feed = [...Array.from({ length: 8 }, (_, index) => activityItem(`missed-${index}`, 10 + index)), ...history];
    await reader.fetchNew(signal);
    await reader.fillNext(signal);
    feed = [activityItem('live', 0), activityItem('live-2', 0), ...feed];
    await reader.fetchNew(signal);
    fetchPage.mockClear();
    await reader.fillNext(signal);

    expect(cursorsUsed()).toEqual(['4']);
  });

  it('saves where to resume before it stores anything newer', async () => {
    const insertNew = vi.spyOn(store, 'insertNew');
    vi.spyOn(store, 'openCatchUp').mockRejectedValueOnce(new Error('database down'));
    feed = [activityItem('b', 10), activityItem('a', 11), lastStored];

    await expect(reader.fetchNew(signal)).rejects.toThrow('database down');
    expect(insertNew).not.toHaveBeenCalled();
  });

  it('fills the period after a restart part-way through', async () => {
    feed = [...Array.from({ length: 8 }, (_, index) => activityItem(`missed-${index}`, 10 + index)), ...history];
    await reader.fetchNew(signal);
    await reader.fillNext(signal);
    expect(store.events.size).toBe(7);

    reader = newReader();
    feed = [activityItem('live', 0), ...feed];
    await fetchAndFill();
    expect(store.events.size).toBe(12);
    expect(gaps).toEqual([]);
  });

  it('keeps what it read, and the period behind it, when a later page fails', async () => {
    feed = [activityItem('d', 0.1), activityItem('c', 0.2), activityItem('b', 0.3), activityItem('a', 0.4), ...history];
    fetchPage.mockImplementationOnce(readFeed).mockRejectedValueOnce(new Error('502'));

    await expect(reader.fetchNew(signal)).rejects.toThrow('502');
    expect(storedIds()).toEqual(['c', 'd', ...historyIds]);
    expect(store.lastCheckedAt).toBeNull();
    await fetchAndFill();
    expect(storedIds()).toEqual(['a', 'b', 'c', 'd', ...historyIds]);
  });

  it('is not hidden by an old item last on a page', async () => {
    feed = [
      activityItem('d', 10),
      activityItem('stray', 5 * DAY_MINUTES),
      activityItem('c', 11),
      activityItem('b', 12),
      activityItem('a', 13),
      ...history,
    ];
    await fetchAndFill();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd', ...historyIds, 'stray']);
  });

  it('holds back only a few pages of a burst', async () => {
    feed = [...Array.from({ length: 20 }, (_, index) => activityItem(`e${index}`, index / 60)), ...history];
    await reader.fetchNew(signal);

    expect(fetchPage).toHaveBeenCalledTimes(LIVE_PAGE_LIMIT);
    expect(reader.hasMissedPeriod).toBe(true);
    await fillAll();
    expect(store.events.size).toBe(23);
  });

  it('goes back to the newest page when the cursor stops working', async () => {
    feed = [...Array.from({ length: 6 }, (_, index) => activityItem(`missed-${index}`, 10 + index)), ...history];
    await reader.fetchNew(signal);
    fetchPage.mockClear().mockRejectedValue(new Error('cursor expired'));
    for (let attempt = 0; attempt < FILL_CURSOR_ATTEMPTS; attempt += 1) {
      await expect(reader.fillNext(signal)).rejects.toThrow('cursor expired');
    }
    fetchPage.mockReset().mockImplementation(readFeed);
    await fillAll();

    expect(cursorsUsed()[0]).toBeNull();
    expect(store.events.size).toBe(9);
  });

  it('does not give the period up when the cursor keeps failing and the newest page has not changed', async () => {
    feed = [...Array.from({ length: 6 }, (_, index) => activityItem(`missed-${index}`, 10 + index)), ...history];
    await reader.fetchNew(signal);
    fetchPage.mockImplementation((cursor) => (cursor ? Promise.reject(new Error('502')) : readFeed(null, signal)));
    for (let attempt = 0; attempt < 3 * (FILL_CURSOR_ATTEMPTS + 1); attempt += 1) {
      await reader.fillNext(signal).catch(() => undefined);
    }
    fetchPage.mockImplementation(readFeed);
    await fillAll();

    expect(gaps).toEqual([]);
    expect(store.events.size).toBe(9);
  });
});

describe('older pages that cannot be read', () => {
  const missedItems = Array.from({ length: 10 }, (_, index) => activityItem(`missed-${index}`, 10 + index));
  /** More than the limit on pages read. */
  const FAILURES = 2 * FILL_PAGE_LIMIT;

  beforeEach(async () => {
    await alreadyStored(...history);
    feed = [...missedItems, ...history];
    await reader.fetchNew(signal);
  });

  const failOlderPages = (): void => {
    fetchPage.mockImplementation((cursor) => (cursor ? Promise.reject(new Error('502')) : readFeed(null, signal)));
  };
  const tryToFill = async (attempts: number, totalMs: number): Promise<void> => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await reader.fillNext(signal).catch(() => undefined);
      vi.advanceTimersByTime(totalMs / attempts);
    }
  };
  const expectAllStored = async (): Promise<void> => {
    fetchPage.mockImplementation(readFeed);
    await fillAll();
    expect(gaps).toEqual([]);
    expect(store.events.size).toBe(feed.length);
  };

  it('do not use up the limit when a signal interrupts them', async () => {
    const interrupted = AbortSignal.abort();
    fetchPage.mockRejectedValue(new Error('aborted'));
    for (let attempt = 0; attempt < FAILURES; attempt += 1) await reader.fillNext(interrupted).catch(() => undefined);
    await expectAllStored();
  });

  it('do not end the period while they have failed for less than the time limit', async () => {
    failOlderPages();
    await tryToFill(FAILURES, FILL_FAILURE_LIMIT_MS - 1);
    await expectAllStored();
  });

  it('end it as a gap at the time limit', async () => {
    failOlderPages();
    await tryToFill(FAILURES, FILL_FAILURE_LIMIT_MS + FILL_STALL_MS);
    expect(gaps).toMatchObject([{ from: new Date(minutesAgo(60)), reason: 'limit_reached' }]);
    expect(store.catchUpFrom).toBeNull();
  });

  it('do not count the time in which RelayDesk did not answer at all', async () => {
    fetchPage.mockRejectedValue(new Error('502'));
    await tryToFill(1, FILL_FAILURE_LIMIT_MS);
    await expect(reader.fetchNew(signal)).rejects.toThrow('502');
    await tryToFill(1, 0);
    await expectAllStored();
  });

  it('start the time again after a page further back', async () => {
    failOlderPages();
    await tryToFill(1, FILL_FAILURE_LIMIT_MS - 1);
    fetchPage.mockImplementation(readFeed);
    await reader.fillNext(signal);
    failOlderPages();
    await tryToFill(2, FILL_STALL_MS);
    await expectAllStored();
  });
});

describe('an event published late, during a fill', () => {
  it('is stored though it sits just behind the first page, where the fill has already been', async () => {
    await alreadyStored(...history);
    const missed = Array.from({ length: 10 }, (_, index) => activityItem(`missed-${index}`, 10 + index));
    feed = [...missed, ...history];
    await reader.fetchNew(signal);
    await reader.fillNext(signal);
    const late = [activityItem('late', 10.4), activityItem('later', 10.5)];
    feed = [activityItem('live', 0), missed[0], ...late, ...missed.slice(1), ...history];
    await reader.fetchNew(signal);
    expect(storedIds()).toEqual(expect.arrayContaining(['late', 'later']));

    await fillAll();
    expect(store.events.size).toBe(feed.length);
  });
});

describe('a missed period that gets no shorter', () => {
  beforeEach(async () => {
    await alreadyStored(...history);
    feed = [...Array.from({ length: 10 }, (_, index) => activityItem(`missed-${index}`, 10 + index)), ...history];
    await reader.fetchNew(signal);
  });

  it('is reported once, whether fetches work or not', async () => {
    vi.advanceTimersByTime(FILL_STALL_MS - 1);
    await reader.fetchNew(signal);
    expect(stalls).toEqual([]);

    vi.advanceTimersByTime(FILL_STALL_MS);
    fetchPage.mockRejectedValue(new Error('502'));
    await expect(reader.fetchNew(signal)).rejects.toThrow('502');
    await expect(reader.fetchNew(signal)).rejects.toThrow('502');
    expect(stalls).toEqual([new Date(minutesAgo(60))]);
  });

  it('is not reported while pages of it are read, and is again after another standstill', async () => {
    for (let page = 0; page < 3; page += 1) {
      await reader.fillNext(signal);
      await reader.fetchNew(signal);
      vi.advanceTimersByTime(FILL_STALL_MS / 2);
    }
    expect(stalls).toEqual([]);

    vi.advanceTimersByTime(FILL_STALL_MS);
    await reader.fetchNew(signal);
    await reader.fillNext(signal);
    await reader.fetchNew(signal);
    vi.advanceTimersByTime(FILL_STALL_MS);
    await reader.fetchNew(signal);
    expect(stalls).toHaveLength(2);
  });

  it('is not reported once it is filled', async () => {
    await fillAll();
    vi.advanceTimersByTime(FILL_STALL_MS);
    await reader.fetchNew(signal);
    expect(stalls).toEqual([]);
  });
});

describe('an event that breaks a database rule', () => {
  const CHECK_VIOLATION = '23514';
  let refusedIds: Set<string>;

  beforeEach(async () => {
    await alreadyStored(...history);
    refusedIds = new Set(['bad']);
    const insertNew = store.insertNew.bind(store);
    vi.spyOn(store, 'insertNew').mockImplementation(async (events) => {
      if (events.some(({ externalId }) => refusedIds.has(externalId))) throw new StoreError('broken rule', CHECK_VIOLATION);
      return insertNew(events);
    });
    feed = [activityItem('good-2', 1), activityItem('bad', 2), activityItem('good-1', 3), ...history];
  });

  it('fails the fetch, but not before the good events beside it are stored', async () => {
    await expect(reader.fetchNew(signal)).rejects.toThrow('broken rule');

    expect(storedIds()).toEqual(['good-1', 'good-2', ...historyIds]);
    expect(store.catchUpFrom).toEqual(new Date(minutesAgo(60)));
    expect(store.lastCheckedAt).toBeNull();
  });

  it('is stored once the rule is gone, even when newer events have pushed it away and the worker restarted', async () => {
    await expect(reader.fetchNew(signal)).rejects.toThrow('broken rule');
    feed = [...Array.from({ length: LIVE_PAGE_LIMIT * PAGE_SIZE }, (_, index) => activityItem(`new-${index}`, 0)), ...feed];
    await fetchAndFill();
    expect(store.events.has('bad')).toBe(false);
    expect(store.catchUpFrom).not.toBeNull();

    refusedIds.clear();
    reader = newReader();
    await fetchAndFill();
    expect(store.events.has('bad')).toBe(true);
    expect(store.catchUpFrom).toBeNull();
    expect(gaps).toEqual([]);
  });

  it('does not keep older events of a missed period out', async () => {
    feed = [
      ...Array.from({ length: 4 }, (_, index) => activityItem(`missed-${index}`, 10 + index)),
      activityItem('bad', 20),
      ...Array.from({ length: 4 }, (_, index) => activityItem(`older-missed-${index}`, 30 + index)),
      ...history,
    ];
    await fetchAndFill();
    expect(store.events.size).toBe(8 + history.length);

    expect(reader.hasMissedPeriod).toBe(false);
    refusedIds.clear();
    vi.advanceTimersByTime(REFUSED_RETRY_MS);
    await fillAll();
    expect(store.events.has('bad')).toBe(true);
    expect(store.catchUpFrom).toBeNull();
  });

  it('is reported in the end on a very first run too', async () => {
    store.events.clear();
    feed = [activityItem('good', 1), activityItem('bad', 2)];
    await expect(reader.fetchNew(signal)).rejects.toThrow('broken rule');
    for (let pass = 0; pass < 2 * FILL_PAGE_LIMIT && store.catchUpFrom; pass += 1) {
      await fillAll();
      vi.advanceTimersByTime(REFUSED_RETRY_MS);
    }
    expect(store.catchUpFrom).toBeNull();
    expect(gaps).toMatchObject([{ reason: 'limit_reached' }]);
  });

  it('does not send a missed period back to its start at each fetch', async () => {
    const missed = Array.from({ length: 5 * PAGE_SIZE }, (_, index) => activityItem(`missed-${index}`, 10 + index));
    const top = Array.from({ length: PAGE_SIZE }, (_, index) => activityItem(`top-${index}`, 1));
    feed = [...top, activityItem('bad', 2), ...missed, ...history];
    await expect(reader.fetchNew(signal)).rejects.toThrow('broken rule');
    await reader.fillNext(signal);
    await reader.fillNext(signal);
    await reader.fillNext(signal);
    const reached = store.catchUpReached;

    feed = [activityItem('new', 0), ...feed];
    await expect(reader.fetchNew(signal)).rejects.toThrow('broken rule');
    expect(storedIds()).toContain('new');
    await reader.fillNext(signal);
    expect(store.catchUpReached!.getTime()).toBeLessThan(reached!.getTime());
  });

  it('becomes a reported gap in the end, so that it cannot hold the worker up for good', async () => {
    await expect(reader.fetchNew(signal)).rejects.toThrow('broken rule');
    feed = [...Array.from({ length: LIVE_PAGE_LIMIT * PAGE_SIZE }, (_, index) => activityItem(`new-${index}`, 0)), ...feed];
    for (let pass = 0; pass < FILL_PAGE_LIMIT && store.catchUpFrom; pass += 1) {
      await fetchAndFill();
      vi.advanceTimersByTime(REFUSED_RETRY_MS);
    }

    expect(store.catchUpFrom).toBeNull();
    expect(gaps).toMatchObject([{ from: new Date(minutesAgo(60)), reason: 'limit_reached' }]);
    expect(gaps[0]!.to.getTime()).toBeGreaterThan(Date.parse(minutesAgo(2)));
  });
});

describe('a gap', () => {
  const lastSeen = activityItem('last', 10 * DAY_MINUTES);
  const recentItems = (count: number): unknown[] =>
    Array.from({ length: count }, (_, index) => activityItem(`e${index}`, 10 + index));

  beforeEach(() => alreadyStored(lastSeen));

  it('is saved and reported once at the request limit, keeping what was read', async () => {
    const readCount = (FILL_PAGE_LIMIT + 1) * PAGE_SIZE;
    feed = [...recentItems(readCount + PAGE_SIZE), lastSeen];
    await fetchAndFill();
    await fetchAndFill();

    const gap = { from: new Date(minutesAgo(10 * DAY_MINUTES)), to: new Date(minutesAgo(9 + readCount)), reason: 'limit_reached' };
    expect(gaps).toEqual([gap]);
    expect(store.gaps).toEqual([gap]);
    expect(store.catchUpFrom).toBeNull();
    expect(store.events.size).toBe(readCount + 1);
  });

  it("is reported when RelayDesk's history ends before the last stored event", async () => {
    feed = recentItems(3);
    await fetchAndFill();

    expect(gaps).toEqual([
      { from: new Date(minutesAgo(10 * DAY_MINUTES)), to: new Date(minutesAgo(12)), reason: 'history_ended' },
    ]);
  });

  it('is reported when the cursor keeps returning the same page', async () => {
    fetchPage.mockResolvedValue({ items: [activityItem('a', 10)], nextCursor: 'same' });
    await fetchAndFill();

    expect(gaps).toMatchObject([{ reason: 'history_ended' }]);
  });

  it('is reported again at every start until someone acknowledges it', async () => {
    feed = recentItems(3);
    await fetchAndFill();
    gaps = [];
    reader = newReader();
    await fetchAndFill();
    await fetchAndFill();

    expect(gaps).toHaveLength(1);
  });
});

describe('the very first run', () => {
  it('reads back one day and no further', async () => {
    feed = [
      activityItem('d', 1),
      activityItem('c', 10),
      activityItem('b', 11),
      activityItem('a', DAY_MINUTES + 1),
      activityItem('too-old', DAY_MINUTES + 10),
      activityItem('too-old-2', DAY_MINUTES + 11),
    ];
    await fetchAndFill();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('is no gap when history is shorter than a day', async () => {
    feed = [activityItem('b', 1), activityItem('a', 10)];
    await fetchAndFill();

    expect(storedIds()).toEqual(['a', 'b']);
    expect(gaps).toEqual([]);
    expect(store.catchUpFrom).toBeNull();
  });
});

describe('an event dated in the future', () => {
  it('does not hide what was missed behind it', async () => {
    await alreadyStored(activityItem('future', -DAY_MINUTES), ...history);
    feed = [activityItem('future', -DAY_MINUTES), activityItem('c', 2), activityItem('b', 3), activityItem('a', 4), ...history];
    await fetchAndFill();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'future', ...historyIds]);
  });
});

describe('an id RelayDesk uses again', () => {
  const variants = (): unknown[] => [...store.events.values()].filter(({ externalId }) => externalId.startsWith('x~'));
  const entry = { ...activityItem('x', 1), eventType: 'entry' };

  beforeEach(async () => {
    await alreadyStored(...history);
    feed = [entry, lastStored];
    await reader.fetchNew(signal);
  });

  it('stores an exit that reuses its entry\'s id, once, and says so', async () => {
    feed = [{ ...entry, eventType: 'exit' }, lastStored];
    await reader.fetchNew(signal);
    await reader.fetchNew(signal);

    expect(variants()).toMatchObject([{ raw: { id: 'x', eventType: 'exit' } }]);
    expect(store.events.get('x')?.raw).toEqual(entry);
    expect(errorLog).toHaveLength(1);
    expect(errorLog[0]).toContain('reused an id');
  });

  it('logs a changed entry but does not store it, which could buy it twice', async () => {
    feed = [{ ...entry, contract: 'edited' }, lastStored];
    await reader.fetchNew(signal);
    await reader.fetchNew(signal);

    expect(variants()).toEqual([]);
    expect(store.events.get('x')?.raw.contract).toBe(CONTRACT_TEXT);
    expect(errorLog).toHaveLength(1);
  });

  describe('for a message', () => {
    const TEXT = 'sold 3 of 15';
    const message = { ...activityItem('x', 1), eventType: 'source_message', contract: null, reasonCode: null, messagePreview: TEXT };
    const rewritten = [
      ['reason code', { reasonCode: 'management' }],
      ['contract', { contract: CONTRACT_TEXT }],
      ['time format', { occurredAt: minutesAgo(1).replace('Z', '+00:00') }],
    ] as const;

    it.each(rewritten)('logs a changed %s but does not store the message again', async (_label, change) => {
      store.events.delete('x');
      feed = [message, lastStored];
      await reader.fetchNew(signal);
      feed = [{ ...message, ...change }, lastStored];
      await reader.fetchNew(signal);
      await reader.fetchNew(signal);

      expect(variants()).toEqual([]);
      expect(store.events.get('x')?.raw).toEqual(message);
      expect(errorLog).toHaveLength(1);
      expect(errorLog[0]).not.toContain(TEXT);
    });

    it.each(rewritten)('does not store it again after a changed %s when it was itself the second event', async (_label, change) => {
      feed = [message, lastStored];
      await reader.fetchNew(signal);
      feed = [{ ...message, ...change }, lastStored];
      await reader.fetchNew(signal);

      expect(variants()).toMatchObject([{ raw: message }]);
      expect(errorLog).toHaveLength(2);
    });

    it.each([
      ['time', { occurredAt: minutesAgo(0.5) }],
      ['text and reason code', { messagePreview: 'sold the rest', reasonCode: 'management' }],
      ['kind of event', { eventType: 'exit' }],
    ])('stores a real second event, with another %s', async (_label, change) => {
      store.events.delete('x');
      feed = [message, lastStored];
      await reader.fetchNew(signal);
      feed = [{ ...message, ...change }, lastStored];
      await reader.fetchNew(signal);

      expect(variants()).toMatchObject([{ raw: change }]);
    });
  });

  it('stores a second event without text when its contract differs', async () => {
    const exit = { ...entry, eventType: 'exit' };
    store.events.delete('x');
    feed = [exit, lastStored];
    await reader.fetchNew(signal);
    feed = [{ ...exit, contract: 'XYZ 2030-03-15 105 CALL' }, lastStored];
    await reader.fetchNew(signal);

    expect(variants()).toHaveLength(1);
  });

  it('ignores a change to anything else', async () => {
    feed = [{ ...entry, state: 'done', reasonCode: 'filled' }, lastStored];
    await expect(reader.fetchNew(signal)).resolves.toHaveLength(0);

    expect(errorLog).toEqual([]);
  });
});

describe('a feed that cannot be used', () => {
  beforeEach(() => alreadyStored(...history));

  it.each([
    ['is empty', { items: [], nextCursor: null }, 'no usable item'],
    ['has no usable id', { items: [{ id: 1 }, null], nextCursor: null }, 'no usable item'],
    ['has no readable time', { items: [{ ...activityItem('a', 1), occurredAt: 12 }], nextCursor: null }, 'readable time'],
    ['is turned off', { items: [lastStored], nextCursor: null, activityEnabled: false }, 'turned off'],
  ])('fails the fetch when it %s', async (_label, page, reason) => {
    fetchPage.mockResolvedValue(page);

    await expect(reader.fetchNew(signal)).rejects.toThrow(reason);
    expect(store.lastCheckedAt).toBeNull();
  });

  it('reports an item without an id once, by field name only, and stores the rest', async () => {
    feed = [{ messagePreview: 'private text' }, activityItem('a', 1), lastStored];
    await reader.fetchNew(signal);
    await reader.fetchNew(signal);

    expect(storedIds()).toEqual(['a', ...historyIds]);
    expect(errorLog).toHaveLength(1);
    expect(errorLog[0]).toContain('"messagePreview"');
    expect(errorLog[0]).not.toContain('private text');
  });

  it('stores an item without a readable time, reports it, and reads on past it', async () => {
    feed = [activityItem('b', 1), { ...activityItem('a', 2), occurredAt: 'soon' }, ...history];
    await fetchAndFill();

    expect(storedIds()).toEqual(['a', 'b', ...historyIds]);
    expect(store.events.get('a')?.occurredAt).toBeNull();
    expect(errorLog.join()).toContain('no readable time');
  });
});
