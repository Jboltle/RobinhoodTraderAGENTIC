import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Callout } from '../../../shared/types.js';
import type { BrokerId } from '../../broker/types.js';
import { DatabaseError } from '../../db/errors.js';
import type { BuyWork } from '../queue.js';
import { ACCOUNTS_AT_ONCE_PER_BROKER, startAccountWorker, type WorkQueue } from '../worker.js';

const CONNECTION_LOST = new DatabaseError('The database did not answer. Try again in a moment.', true, null);
const never = (): Promise<never> => new Promise(() => {});

interface Row {
  readonly accountId: string;
  readonly adapter: BrokerId;
  readonly eventId: string;
  dueAt: number;
  attempts: number;
  isClaimed: boolean;
}

/** Rows in event order, by the rules of the real queue. */
function fakeQueue(rows: readonly (readonly [accountId: string, eventId: string, adapter?: BrokerId])[]) {
  const waiting: Row[] = rows.map(([accountId, eventId, adapter = 'alpaca']) => ({
    accountId, adapter, eventId, dueAt: 0, attempts: 0, isClaimed: false,
  }));
  const done: string[] = [];
  const reasons: string[] = [];
  const find = (accountId: string, eventId: string) =>
    waiting.find((row) => row.accountId === accountId && row.eventId === eventId)!;
  const queue: WorkQueue = {
    listWaitingAccounts: async () =>
      [...new Map(waiting.filter(({ dueAt }) => dueAt <= Date.now()).map((row) => [row.accountId, row])).values()],
    claimWork: async (accountId) => {
      const row = waiting.find((candidate) => candidate.accountId === accountId);
      if (!row || row.dueAt > Date.now()) return null;
      row.attempts += 1;
      row.isClaimed = true;
      const { eventId, attempts } = row;
      return { eventId, attempts, occurredAt: null, signalId: null, callerLabel: null, callout: {} as Callout, lastError: null } satisfies BuyWork;
    },
    finishWork: async (accountId, eventId) => {
      waiting.splice(waiting.indexOf(find(accountId, eventId)), 1);
      done.push(eventId);
    },
    postponeWork: async (accountId, eventId, delayMs, reason) => {
      find(accountId, eventId).dueAt = Date.now() + delayMs;
      reasons.push(reason);
    },
  };
  return { queue, done, reasons };
}

describe('startAccountWorker', () => {
  let stop = (): void => {};
  const start = (queue: WorkQueue, run: (accountId: string, work: BuyWork) => Promise<void>) => {
    const worker = startAccountWorker({ queue, run });
    stop = worker.stop;
    return worker;
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it("runs an account's work in order, one row at a time", async () => {
    const { queue, done } = fakeQueue([['a', '1'], ['a', '2'], ['a', '3']]);
    let running = 0;
    let most = 0;
    start(queue, async () => {
      most = Math.max(most, (running += 1));
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      running -= 1;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(done).toEqual(['1', '2', '3']);
    expect(most).toBe(1);
  });

  it('does not let one account that never finishes hold up another', async () => {
    const { queue, done } = fakeQueue([['stuck', '1'], ['fine', '2']]);
    start(queue, (accountId) => (accountId === 'stuck' ? never() : Promise.resolve()));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toEqual(['2']);
  });

  it('tries a failed row again, ever later, and keeps the later ones of that account behind it', async () => {
    const { queue, done, reasons } = fakeQueue([['a', '1'], ['a', '2']]);
    const tries: number[] = [];
    let isDown = true;
    start(queue, async (_, { eventId }) => {
      if (eventId === '1') tries.push(Date.now());
      if (isDown) throw CONNECTION_LOST;
    });
    await vi.advanceTimersByTimeAsync(50_000);
    const waits = tries.slice(1).map((at, index) => at - tries[index]!);
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);
    expect(done).toEqual([]);
    expect(new Set(reasons)).toEqual(new Set([CONNECTION_LOST.message]));

    isDown = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(done).toEqual(['1', '2']);
  });

  it('goes on when the queue itself could not be reached', async () => {
    const { queue, done } = fakeQueue([['a', '1'], ['b', '2']]);
    const claim = vi.spyOn(queue, 'claimWork').mockRejectedValueOnce(CONNECTION_LOST);
    vi.spyOn(queue, 'listWaitingAccounts').mockRejectedValueOnce(CONNECTION_LOST);
    start(queue, async () => {});
    await vi.advanceTimersByTimeAsync(3_000);
    expect(claim).toHaveBeenCalled();
    expect(done.sort()).toEqual(['1', '2']);
  });

  it('runs a fixed number of accounts at once per broker, and one broker cannot use up another', async () => {
    const robinhood = Array.from({ length: ACCOUNTS_AT_ONCE_PER_BROKER + 1 }, (_, i) => [`r${i}`, `r${i}`, 'robinhood'] as const);
    const { queue, done } = fakeQueue([...robinhood, ['a', 'a', 'alpaca']]);
    const release: (() => void)[] = [];
    start(queue, (accountId) => (accountId === 'a' ? Promise.resolve() : new Promise((resolve) => release.push(resolve))));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(release).toHaveLength(ACCOUNTS_AT_ONCE_PER_BROKER);
    expect(done).toEqual(['a']);

    release[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveLength(ACCOUNTS_AT_ONCE_PER_BROKER + 1);
  });

  it('starts at once when woken', async () => {
    const { queue, done } = fakeQueue([]);
    const listed = vi.spyOn(queue, 'listWaitingAccounts');
    const worker = start(queue, async () => {});
    await vi.advanceTimersByTimeAsync(0);
    worker.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(listed).toHaveBeenCalledTimes(2);
    expect(done).toEqual([]);
  });
});
