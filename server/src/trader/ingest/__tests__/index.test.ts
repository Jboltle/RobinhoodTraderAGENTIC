import { afterEach, expect, it, vi } from 'vitest';

import { createFakeDb } from '../../__tests__/fakeDb.js';
import { makeFakeBroker, makeFakeRegistry } from '../../__tests__/harness.js';
import { TraderEvents } from '../../events.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { startIngest } from '../index.js';
import type { IngestQueue } from '../queue.js';
import { entryEvent } from './events.js';

afterEach(() => vi.useRealTimers());

it('looks for work the moment something is planned, and stops when told to', async () => {
  vi.useFakeTimers();
  let hasEvent = false;
  let wakePlanner = (): void => {};
  const listWaitingAccounts = vi.fn(async () => []);
  const queue: IngestQueue = {
    listPending: async () => (hasEvent ? ['event-1'] : []),
    claim: async () => entryEvent(),
    plan: async () => {
      hasEvent = false;
      return { kind: 'planned' };
    },
    listen: async (wake) => {
      wakePlanner = wake;
      return true;
    },
    listWaitingAccounts,
    claimWork: async () => null,
    finishWork: async () => {},
    postponeWork: async () => {},
  };
  const stop = startIngest({
    queue,
    db: createFakeDb(),
    events: new TraderEvents(),
    brokers: makeFakeRegistry(() => ({ session: {} as RobinhoodMcpClient, broker: makeFakeBroker() })),
    executionMode: 'immediate',
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(listWaitingAccounts).toHaveBeenCalledTimes(1);

  hasEvent = true;
  wakePlanner();
  await vi.advanceTimersByTimeAsync(0);
  expect(listWaitingAccounts).toHaveBeenCalledTimes(2);

  stop();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(listWaitingAccounts).toHaveBeenCalledTimes(2);
});
