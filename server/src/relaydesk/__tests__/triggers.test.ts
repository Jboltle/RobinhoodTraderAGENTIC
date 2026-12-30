/** The triggers, worker and reader together: whichever trigger finds an item, it is stored once. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ActivityReader } from '../activityReader.js';
import { FetchRequests } from '../fetchRequests.js';
import { regularCheck } from '../regularCheck.js';
import { SignalFetches } from '../signalFetches.js';
import { MemoryIngestStore } from '../store.js';
import { IngestWorker } from '../worker.js';
import { NOW, activityItem } from './activityItems.js';

const CHECK_INTERVAL_MS = 5_000;
const LISTING_DELAY_MS = 800;

let shutdown: AbortController;
let feed: unknown[];
let store: MemoryIngestStore;
let signals: SignalFetches;
const fetchPage = vi.fn(async () => ({ items: feed, nextCursor: null }));

const entry = (id: string, symbol: string): unknown => ({ ...activityItem(id, 0), eventType: 'entry', symbol });
const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  shutdown = new AbortController();
  feed = [activityItem('old', 5)];
  store = new MemoryIngestStore();
  const requests = new FetchRequests();
  signals = new SignalFetches(requests);
  const reader = new ActivityReader({ source: { fetchPage }, store, onGaps: () => undefined, onStalled: () => undefined });
  const worker = new IngestWorker({ reader, requests, onFetched: (stored) => signals.noteStored(stored) });
  void worker.run(shutdown.signal);
  void regularCheck(requests, CHECK_INTERVAL_MS).run(shutdown.signal);
  await advance(CHECK_INTERVAL_MS + 2_000);
  fetchPage.mockClear();
});

afterEach(() => {
  shutdown.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('stores a callout listed after its signal frame on the first retry, and then stops retrying', async () => {
  void signals.announce('XYZ', shutdown.signal);
  void signals.announce('XYZ', shutdown.signal);
  await advance(LISTING_DELAY_MS);
  feed = [entry('new', 'XYZ'), ...feed];
  await advance(1_000 - LISTING_DELAY_MS);
  expect(store.events.has('new')).toBe(true);
  expect(fetchPage).toHaveBeenCalledTimes(2);

  await advance(1_900);
  expect(fetchPage).toHaveBeenCalledTimes(2);
});

it('finds what no signal announced at the next check', async () => {
  feed = [entry('new', 'XYZ'), ...feed];
  await advance(CHECK_INTERVAL_MS);
  expect(store.events.has('new')).toBe(true);
});

it('hands an item to the store once, whichever trigger finds it again', async () => {
  const insertNew = vi.spyOn(store, 'insertNew');
  feed = [entry('new', 'XYZ'), ...feed];
  void signals.announce('XYZ', shutdown.signal);
  await advance(4 * CHECK_INTERVAL_MS);

  expect(insertNew).toHaveBeenCalledTimes(1);
  expect(fetchPage.mock.calls.length).toBeGreaterThan(4);
});
