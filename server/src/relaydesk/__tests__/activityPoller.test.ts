import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActivitySource } from '../activityClient.js';
import {
  ActivityPoller,
  MAX_CATCH_UP_EVENTS,
  MAX_CATCH_UP_PAGES,
  PAGE_GAP_MS,
  STORE_BATCH_SIZE,
  type IngestGap,
} from '../activityPoller.js';
import { MemoryIngestStore } from '../store.js';
import type { ActivityPage } from '../types.js';
import { toIngestEvent } from '../ingestEvent.js';
import { CONTRACT_TEXT, NOW, activityItem, minutesAgo } from './activityItems.js';

const PAGE_SIZE = 2;
const DAY_MINUTES = 24 * 60;
const signal = new AbortController().signal;

/** RelayDesk's feed, newest first; the cursor is an offset into it. */
let feed: unknown[];
let store: MemoryIngestStore;
let poller: ActivityPoller;
let gaps: IngestGap[];
let errorLog: string[];

const readFeed: ActivitySource['fetchPage'] = async (cursor): Promise<ActivityPage> => {
  const start = Number(cursor ?? 0);
  const end = start + PAGE_SIZE;
  return { items: feed.slice(start, end), nextCursor: end < feed.length ? String(end) : null };
};
const fetchPage = vi.fn(readFeed);

const storedIds = (): string[] => [...store.events.keys()].sort();
const storedOrder = (): string[] => [...store.events.keys()];

const newPoller = (): ActivityPoller =>
  new ActivityPoller({ source: { fetchPage }, store, onGap: (gap) => gaps.push(gap) });

/** Runs a poll to its end, skipping the waits between pages. */
const poll = async (): Promise<number> => {
  const result = poller.poll(signal);
  result.catch(() => undefined);
  await vi.runAllTimersAsync();
  return result;
};

const alreadyStored = async (...items: unknown[]): Promise<void> => {
  await store.insertNew(items.map((item) => toIngestEvent(item)!));
};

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
  poller = newPoller();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ActivityPoller', () => {
  it('stores each event once, however often it is read', async () => {
    feed = [activityItem('b', 1), activityItem('a', 2)];

    await expect(poll()).resolves.toBe(2);
    await expect(poll()).resolves.toBe(0);
    expect(storedIds()).toEqual(['a', 'b']);
  });

  it('keeps the first version of an event that changes later', async () => {
    feed = [activityItem('a', 1)];
    await poll();
    feed = [{ ...activityItem('a', 1), contract: 'edited' }];
    await poll();

    expect(store.events.get('a')?.raw.contract).toBe(CONTRACT_TEXT);
  });

  it('stores every kind of event, including several about one alert', async () => {
    const event = (id: string, eventType: string): unknown => ({ ...activityItem(id, 1), alertId: 'alert-1', eventType });
    feed = [event('d', 'unknown'), event('c', 'source_message'), event('b', 'exit'), event('a', 'entry')];
    await poll();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  // Seen live: an exit arrives as a source message, labelled only by its reason code.
  it('stores a management message without a contract like any other event', async () => {
    const exit = { ...activityItem('exit', 1), eventType: 'source_message', reasonCode: 'management', contract: null };
    feed = [exit, activityItem('entry', 2)];
    await poll();

    expect(storedIds()).toEqual(['entry', 'exit']);
    expect(store.events.get('exit')?.raw).toEqual(exit);
  });

  it('reads back one day on the very first run and no further', async () => {
    feed = [
      activityItem('d', 1),
      activityItem('c', 2),
      activityItem('b', 3),
      activityItem('a', DAY_MINUTES + 1),
      activityItem('too-old', DAY_MINUTES + 2),
    ];
    await poll();

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(storedIds()).not.toContain('too-old');
  });

  it('starts every poll at the newest page and stops where the last one began', async () => {
    feed = [activityItem('b', 5), activityItem('a', 6)];
    await poll();
    fetchPage.mockClear();

    feed = [activityItem('e', 1), activityItem('d', 2), activityItem('c', 3), ...feed];
    await expect(poll()).resolves.toBe(3);
    expect(fetchPage.mock.calls.map(([cursor]) => cursor)).toEqual([null, '2']);
  });

  it('reads back to the last stored event after an outage longer than a day', async () => {
    const lastStored = activityItem('a', 5 * DAY_MINUTES);
    await alreadyStored(lastStored);
    feed = [
      activityItem('e', 1),
      activityItem('d', 2 * DAY_MINUTES),
      activityItem('c', 3 * DAY_MINUTES),
      activityItem('b', 4 * DAY_MINUTES),
      lastStored,
      activityItem('older', 6 * DAY_MINUTES),
      activityItem('oldest', 7 * DAY_MINUTES),
    ];
    await poll();

    expect(storedOrder().slice(-4)).toEqual(['b', 'c', 'd', 'e']);
    expect(storedIds()).not.toContain('oldest');
    expect(gaps).toEqual([]);
  });

  it('stores nothing newer than an unread gap, so a crash part-way loses nothing', async () => {
    const lastStored = activityItem('a', 5);
    await alreadyStored(lastStored);
    feed = [activityItem('e', 1), activityItem('d', 2), activityItem('c', 3), activityItem('b', 4), lastStored];
    fetchPage.mockImplementationOnce(readFeed).mockRejectedValueOnce(new Error('502'));
    await expect(poll()).rejects.toThrow('502');
    expect(storedIds()).toEqual(['a']);

    poller = newPoller();
    await poll();
    expect(storedIds()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('picks an interrupted catch-up up where it stopped, then reads what arrived meanwhile', async () => {
    feed = [activityItem('d', 1), activityItem('c', 2), activityItem('b', 3), activityItem('a', 4)];
    fetchPage.mockImplementationOnce(readFeed).mockRejectedValueOnce(new Error('502'));
    await expect(poll()).rejects.toThrow('502');
    fetchPage.mockClear();

    await poll();
    expect(fetchPage.mock.calls.map(([cursor]) => cursor)).toEqual(['2']);
    feed = [activityItem('e', 0), ...feed];
    await poll();
    expect(storedOrder()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('starts over when an interrupted catch-up gets no further', async () => {
    feed = [activityItem('d', 1), activityItem('c', 2), activityItem('b', 3), activityItem('a', 4)];
    fetchPage.mockImplementationOnce(readFeed).mockRejectedValue(new Error('cursor expired'));
    await expect(poll()).rejects.toThrow();
    await expect(poll()).rejects.toThrow();
    fetchPage.mockReset().mockImplementation(readFeed);

    await poll();
    expect(fetchPage.mock.calls[0]?.[0]).toBeNull();
    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('waits between the pages of a catch-up', async () => {
    feed = [activityItem('c', 1), activityItem('b', 2), activityItem('a', 3)];
    const polling = poller.poll(signal);
    await vi.advanceTimersByTimeAsync(PAGE_GAP_MS - 1);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    await polling;
  });

  it('stores a long catch-up in batches', async () => {
    const eventCount = STORE_BATCH_SIZE + 1;
    const items = Array.from({ length: eventCount }, (_, index) => activityItem(`e${index}`, index / 60));
    fetchPage.mockResolvedValueOnce({ items, nextCursor: null });
    const insertNew = vi.spyOn(store, 'insertNew');

    await expect(poll()).resolves.toBe(eventCount);
    expect(insertNew.mock.calls.map(([batch]) => batch.length)).toEqual([STORE_BATCH_SIZE, 1]);
  });

  it('does not stop at an old item that sits above newer ones', async () => {
    feed = [activityItem('a', 60)];
    await poll();
    feed = [activityItem('a', 60), activityItem('d', 1), activityItem('c', 2), activityItem('b', 3)];
    await poll();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('still walks back after an event dated in the future', async () => {
    feed = [activityItem('future', -DAY_MINUTES)];
    await poll();
    vi.setSystemTime(NOW.getTime() + 60_000);
    feed = [activityItem('d', -0.9), activityItem('c', -0.8), activityItem('b', -0.7)];
    await poll();

    expect(storedIds()).toEqual(['b', 'c', 'd', 'future']);
  });

  it('gives up at the page limit, keeps what it read and reports the gap once', async () => {
    const lastStored = activityItem('last', 10 * DAY_MINUTES);
    await alreadyStored(lastStored);
    const pageCount = MAX_CATCH_UP_PAGES + 1;
    feed = [
      ...Array.from({ length: pageCount * PAGE_SIZE }, (_, index) => activityItem(`e${index}`, index + 1)),
      lastStored,
    ];
    const readCount = MAX_CATCH_UP_PAGES * PAGE_SIZE;
    await expect(poll()).resolves.toBe(readCount);
    await poll();

    expect(gaps).toEqual([
      { from: new Date(minutesAgo(10 * DAY_MINUTES)), to: new Date(minutesAgo(readCount)), reason: 'limit_reached' },
    ]);
  });

  it('gives up before holding too many events in memory', async () => {
    await alreadyStored(activityItem('last', 100 * DAY_MINUTES));
    const items = Array.from({ length: MAX_CATCH_UP_EVENTS }, (_, index) => activityItem(`e${index}`, 1 + index / 60));
    fetchPage.mockResolvedValueOnce({ items, nextCursor: 'more' });
    await poll();

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(gaps).toMatchObject([{ reason: 'limit_reached' }]);
  });

  it("reports a gap when RelayDesk's history ends before the last stored event", async () => {
    await alreadyStored(activityItem('last', 5 * DAY_MINUTES));
    feed = [activityItem('c', 1), activityItem('b', 2), activityItem('a', 3)];
    await poll();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'last']);
    expect(gaps).toEqual([
      { from: new Date(minutesAgo(5 * DAY_MINUTES)), to: new Date(minutesAgo(3)), reason: 'history_ended' },
    ]);
  });

  it('stops and reports a gap when the cursor keeps returning the same page', async () => {
    await alreadyStored(activityItem('last', 5 * DAY_MINUTES));
    fetchPage.mockResolvedValue({ items: [activityItem('a', 1)], nextCursor: 'same' });
    await poll();

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(gaps).toHaveLength(1);
  });

  it('reports no gap on a first run, or when RelayDesk returns nothing', async () => {
    feed = [activityItem('a', 1)];
    await poll();
    feed = [];
    await poll();

    expect(gaps).toEqual([]);
  });

  it('does not resume from a stored event dated in the future', async () => {
    await alreadyStored(activityItem('future', -DAY_MINUTES), activityItem('a', 5));
    feed = [activityItem('future', -DAY_MINUTES), activityItem('d', 2), activityItem('c', 3), activityItem('b', 4), activityItem('a', 5)];
    await poll();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd', 'future']);
  });

  it('reports an item without an id once, by field name only, and stores the rest', async () => {
    feed = [{ messagePreview: 'private text' }, activityItem('a', 1)];
    await poll();
    await poll();

    expect(storedIds()).toEqual(['a']);
    expect(errorLog).toHaveLength(1);
    expect(errorLog[0]).toContain('"messagePreview"');
    expect(errorLog[0]).not.toContain('private text');
  });

  it('stores an item without a readable time, reports it, and reads on past it', async () => {
    feed = [activityItem('c', 1), { ...activityItem('b', 2), occurredAt: 'soon' }, activityItem('a', 3)];
    await poll();

    expect(storedIds()).toEqual(['a', 'b', 'c']);
    expect(store.events.get('b')?.occurredAt).toBeNull();
    expect(errorLog.join()).toContain('no readable time');
  });

  it('reads on past a whole page without readable times', async () => {
    const withoutTime = (id: string): unknown => ({ ...activityItem(id, 1), occurredAt: null });
    feed = [withoutTime('d'), withoutTime('c'), activityItem('b', 2), activityItem('a', 3)];
    await poll();

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reads the same events again when storing them failed', async () => {
    feed = [activityItem('a', 1)];
    vi.spyOn(store, 'insertNew').mockRejectedValueOnce(new Error('database down'));

    await expect(poll()).rejects.toThrow('database down');
    await expect(poll()).resolves.toBe(1);
  });
});
