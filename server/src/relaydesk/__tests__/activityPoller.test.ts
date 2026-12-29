import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActivitySource } from '../activityClient.js';
import { ActivityPoller, MAX_PAGES_PER_POLL } from '../activityPoller.js';
import { MemoryIngestStore } from '../store.js';
import type { ActivityPage } from '../types.js';
import { CONTRACT_TEXT, NOW, activityItem } from './activityItems.js';

const PAGE_SIZE = 2;
const DAY_MINUTES = 24 * 60;
const signal = new AbortController().signal;

/** RelayDesk's feed, newest first; the cursor is an offset into it. */
let feed: unknown[];
let store: MemoryIngestStore;
let poller: ActivityPoller;
let errorLog: string[];

const readFeed: ActivitySource['fetchPage'] = async (cursor): Promise<ActivityPage> => {
  const start = Number(cursor ?? 0);
  const end = start + PAGE_SIZE;
  return { items: feed.slice(start, end), nextCursor: end < feed.length ? String(end) : null };
};
const fetchPage = vi.fn(readFeed);

const storedIds = (): string[] => [...store.events.keys()].sort();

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
  poller = new ActivityPoller({ source: { fetchPage }, store });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ActivityPoller', () => {
  it('stores each event once, however often it is read', async () => {
    feed = [activityItem('b', 1), activityItem('a', 2)];

    await expect(poller.poll(signal)).resolves.toBe(2);
    await expect(poller.poll(signal)).resolves.toBe(0);
    expect(storedIds()).toEqual(['a', 'b']);
  });

  it('keeps the first version of an event that changes later', async () => {
    feed = [activityItem('a', 1)];
    await poller.poll(signal);
    feed = [{ ...activityItem('a', 1), contract: 'edited' }];
    await poller.poll(signal);

    expect(store.events.get('a')?.raw.contract).toBe(CONTRACT_TEXT);
  });

  it('stores every kind of event, including several about one alert', async () => {
    const event = (id: string, eventType: string): unknown => ({ ...activityItem(id, 1), alertId: 'alert-1', eventType });
    feed = [event('d', 'unknown'), event('c', 'source_message'), event('b', 'exit'), event('a', 'entry')];
    await poller.poll(signal);

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reads back one day on start and no further', async () => {
    feed = [
      activityItem('d', 1),
      activityItem('c', 2),
      activityItem('b', 3),
      activityItem('a', DAY_MINUTES + 1),
      activityItem('too-old', DAY_MINUTES + 2),
    ];
    await poller.poll(signal);

    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(storedIds()).not.toContain('too-old');
  });

  it('starts every poll at the newest page and stops where the last one began', async () => {
    feed = [activityItem('b', 5), activityItem('a', 6)];
    await poller.poll(signal);
    fetchPage.mockClear();

    feed = [activityItem('e', 1), activityItem('d', 2), activityItem('c', 3), ...feed];
    await expect(poller.poll(signal)).resolves.toBe(3);
    expect(fetchPage.mock.calls.map(([cursor]) => cursor)).toEqual([null, '2']);
  });

  it('fills the gap left by a poll that failed between pages', async () => {
    feed = [activityItem('d', 1), activityItem('c', 2), activityItem('b', 3), activityItem('a', 4)];
    fetchPage.mockImplementationOnce(readFeed).mockRejectedValueOnce(new Error('502'));

    await expect(poller.poll(signal)).rejects.toThrow('502');
    expect(storedIds()).toEqual(['c', 'd']);

    await poller.poll(signal);
    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('does not stop at an old item that sits above newer ones', async () => {
    feed = [activityItem('a', 60)];
    await poller.poll(signal);
    feed = [activityItem('a', 60), activityItem('d', 1), activityItem('c', 2), activityItem('b', 3)];
    await poller.poll(signal);

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('still walks back after an event dated in the future', async () => {
    feed = [activityItem('future', -DAY_MINUTES)];
    await poller.poll(signal);
    vi.setSystemTime(NOW.getTime() + 60_000);
    feed = [activityItem('d', -0.9), activityItem('c', -0.8), activityItem('b', -0.7)];
    await poller.poll(signal);

    expect(storedIds()).toEqual(['b', 'c', 'd', 'future']);
  });

  it('says so when a backlog is longer than one poll may read', async () => {
    feed = Array.from({ length: (MAX_PAGES_PER_POLL + 1) * PAGE_SIZE }, (_, index) =>
      activityItem(`e${index}`, index + 1)
    );
    await poller.poll(signal);

    expect(fetchPage).toHaveBeenCalledTimes(MAX_PAGES_PER_POLL);
    expect(errorLog.join()).toContain('older events were not read');
  });

  it('reports an item without an id once, by field name only, and stores the rest', async () => {
    feed = [{ messagePreview: 'private text' }, activityItem('a', 1)];
    await poller.poll(signal);
    await poller.poll(signal);

    expect(storedIds()).toEqual(['a']);
    expect(errorLog).toHaveLength(1);
    expect(errorLog[0]).toContain('"messagePreview"');
    expect(errorLog[0]).not.toContain('private text');
  });

  it('stores an item without a readable time, reports it, and reads on past it', async () => {
    feed = [activityItem('c', 1), { ...activityItem('b', 2), occurredAt: 'soon' }, activityItem('a', 3)];
    await poller.poll(signal);

    expect(storedIds()).toEqual(['a', 'b', 'c']);
    expect(store.events.get('b')?.occurredAt).toBeNull();
    expect(errorLog.join()).toContain('no readable time');
  });

  it('reads on past a whole page without readable times', async () => {
    const withoutTime = (id: string): unknown => ({ ...activityItem(id, 1), occurredAt: null });
    feed = [withoutTime('d'), withoutTime('c'), activityItem('b', 2), activityItem('a', 3)];
    await poller.poll(signal);

    expect(storedIds()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('reads the same events again when storing them failed', async () => {
    feed = [activityItem('a', 1)];
    vi.spyOn(store, 'insertNew').mockRejectedValueOnce(new Error('database down'));

    await expect(poller.poll(signal)).rejects.toThrow('database down');
    await expect(poller.poll(signal)).resolves.toBe(1);
  });
});
