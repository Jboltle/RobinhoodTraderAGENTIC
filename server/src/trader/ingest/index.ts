import type postgres from 'postgres';

import { DayStartBuyingPower } from '../dailyLoss.js';
import { INSTANCE_ID } from '../instance.js';
import { buyForAccount, type BuyDeps } from './buy.js';
import { startPlanner } from './planner.js';
import { createIngestQueue, type IngestQueue } from './queue.js';
import { startAccountWorker } from './worker.js';

export interface IngestDeps extends Pick<BuyDeps, 'db' | 'events' | 'brokers' | 'executionMode'> {
  readonly queue: IngestQueue;
  readonly now?: () => Date;
}

export const openIngestQueue = (client: postgres.Sql): IngestQueue => createIngestQueue(client, INSTANCE_ID);

/**
 * Trade on RelayDesk callouts until stopped: judge what the worker stored, then
 * run each account's share of it.
 *
 * Called by nothing but tests yet. Whoever adds the call turns on buying from
 * RelayDesk, which is the last step of the move to these tables.
 */
export function startIngest({ queue, now = () => new Date(), ...deps }: IngestDeps): () => void {
  const dayStart = new DayStartBuyingPower();
  const worker = startAccountWorker({
    queue,
    run: (accountId, work) => buyForAccount({ ...deps, dayStart, now }, accountId, work),
  });
  const planner = startPlanner({ queue, now, onPlanned: worker.wake });
  return () => {
    planner.stop();
    worker.stop();
  };
}
