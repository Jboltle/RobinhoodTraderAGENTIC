import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toIngestEvent } from '../ingestEvent.js';
import { RETRY_TIMES_MS, SAME_CALLOUT_WINDOW_MS, SignalFetches } from '../signalFetches.js';
import type { IngestEvent } from '../types.js';
import { activityItem } from './activityItems.js';

const [FIRST_RETRY_MS] = RETRY_TIMES_MS as [number, number];
const request = vi.fn();
let shutdown: AbortController;
let signals: SignalFetches;

const announce = (symbol: string | null): void => void signals.announce(symbol, shutdown.signal);
const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const eventOf = (symbol: string, eventType = 'entry'): IngestEvent =>
  toIngestEvent({ ...activityItem('a', 0), eventType, symbol })!;

beforeEach(() => {
  vi.useFakeTimers();
  request.mockReset();
  shutdown = new AbortController();
  signals = new SignalFetches({ request });
});

afterEach(() => {
  shutdown.abort();
  vi.useRealTimers();
});

describe('SignalFetches', () => {
  it('fetches at once, then twice more while the callout has not shown up', async () => {
    announce('XYZ');
    expect(request.mock.calls).toEqual([['signal']]);
    await advance(FIRST_RETRY_MS);
    expect(request).toHaveBeenCalledTimes(2);
    await advance(60_000);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('stops once the entry is stored', async () => {
    announce('XYZ');
    signals.noteStored([eventOf('XYZ')]);
    await advance(60_000);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an entry for another symbol', eventOf('ABC')],
    ['a message about the same symbol', eventOf('XYZ', 'source_message')],
  ])('is not satisfied by %s', async (_label, event) => {
    announce('XYZ');
    signals.noteStored([event]);
    await advance(FIRST_RETRY_MS);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('treats several frames for one callout as one, a rejection without a symbol included', async () => {
    announce('XYZ');
    announce('XYZ');
    await advance(FIRST_RETRY_MS / 2);
    announce('XYZ');
    announce(null);
    expect(request).toHaveBeenCalledTimes(1);
    await advance(60_000);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('fetches for another symbol, and for the same one later', async () => {
    announce('XYZ');
    announce('ABC');
    expect(request).toHaveBeenCalledTimes(2);
    await advance(SAME_CALLOUT_WINDOW_MS);
    request.mockReset();
    announce('XYZ');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('asks for nothing after shutdown', async () => {
    announce('XYZ');
    shutdown.abort();
    await advance(60_000);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
