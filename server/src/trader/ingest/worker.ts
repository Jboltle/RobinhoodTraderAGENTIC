import { createLogger, errorFields } from '../../shared/logger.js';
import type { BrokerId } from '../broker/types.js';
import { startDrainLoop, type RunningLoop } from '../drainLoop.js';
import { postponeReason } from './buy.js';
import type { BuyWork, IngestQueue } from './queue.js';

const log = createLogger('trader:ingest');

/** Each broker has its own places, so that one that stopped answering cannot use up another's. */
export const ACCOUNTS_AT_ONCE_PER_BROKER = 20;
const FIRST_RETRY_MS = 1_000;
/** Short: an entry can be bought for two minutes only. */
const LONGEST_RETRY_MS = 15_000;

export type WorkQueue = Pick<IngestQueue, 'listWaitingAccounts' | 'claimWork' | 'finishWork' | 'postponeWork'>;

export interface WorkerDeps {
  readonly queue: WorkQueue;
  /** Decides on one row and saves the trade. Throws to be tried again. */
  readonly run: (accountId: string, work: BuyWork) => Promise<void>;
}

/**
 * Runs each account's work, oldest first and one row at a time. Accounts do not
 * wait for each other, two of one login included.
 */
export function startAccountWorker({ queue, run }: WorkerDeps): RunningLoop {
  const busy = new Map<string, BrokerId>();
  const isFull = (adapter: BrokerId): boolean =>
    [...busy.values()].filter((broker) => broker === adapter).length >= ACCOUNTS_AT_ONCE_PER_BROKER;

  const start = (accountId: string, adapter: BrokerId): void => {
    busy.set(accountId, adapter);
    void runAccount(queue, run, accountId)
      .catch((err: unknown) => log.error("an account's work stopped; it goes on at the next check", { accountId, ...errorFields(err) }))
      .finally(() => {
        const wasFull = isFull(adapter);
        busy.delete(accountId);
        if (wasFull) loop.wake();
      });
  };

  const loop = startDrainLoop({
    async drain() {
      const waiting = await queue.listWaitingAccounts();
      let started = 0;
      for (const { accountId, adapter } of waiting) {
        if (busy.has(accountId) || isFull(adapter)) continue;
        start(accountId, adapter);
        started += 1;
      }
      return started;
    },
    batchSize: Infinity,
    log,
  });
  return loop;
}

async function runAccount(queue: WorkQueue, run: WorkerDeps['run'], accountId: string): Promise<void> {
  for (;;) {
    const work = await queue.claimWork(accountId);
    if (work === null) return;
    const { eventId } = work;
    try {
      await run(accountId, work);
      await queue.finishWork(accountId, eventId);
    } catch (err) {
      const retryInMs = Math.min(FIRST_RETRY_MS * 2 ** (work.attempts - 1), LONGEST_RETRY_MS);
      log.warn('work put off', { accountId, eventId, attempts: work.attempts, retryInMs, ...errorFields(err) });
      await queue.postponeWork(accountId, eventId, retryInMs, postponeReason(err));
      return;
    }
  }
}
