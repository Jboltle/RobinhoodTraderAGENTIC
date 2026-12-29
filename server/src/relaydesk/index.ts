/**
 * RelayDesk ingest worker: a process of its own that copies RelayDesk activity
 * into `ingest_events` and does nothing else. It never judges, maps or trades.
 *
 *   npm run relaydesk            # needs a database with the greenfield tables
 *   npm run relaydesk:dry-run    # logs what it would store
 *
 * Not started by src/index.ts: this repo's database lacks the greenfield tables.
 */
import type postgres from 'postgres';

import { config } from '../shared/config.js';
import { createLogger, errorFields } from '../shared/logger.js';
import { connectPostgres } from '../shared/postgres.js';
import { ActivityClient } from './activityClient.js';
import { ActivityPoller, type IngestGap } from './activityPoller.js';
import { createRelayDeskAuth } from './auth.js';
import { runIngest } from './ingest.js';
import { SignalSocket } from './signalSocket.js';
import { MemoryIngestStore, PostgresIngestStore, type IngestStore } from './store.js';
import { IngestWorker, toPollIntervalMs } from './worker.js';

const log = createLogger('relaydesk');

const DRY_RUN_FLAG = '--dry-run';
const DB_CLOSE_TIMEOUT_S = 5;

/**
 * Worker health seam: called after every good read of the activity feed, and
 * for nothing else. The socket can look alive while no event is stored. Does
 * nothing until server/src/ops/workerHealth.ts (PR #30) is merged, then becomes
 * `startWorkerHealth(config.healthchecksWorkerUrl).markContact`.
 */
const markContact = (): void => {};

/**
 * Tell the operator that callouts, exits included, may be missing for good.
 * Only a log line so far: the schema (PR #23) has no table for gaps, and worker
 * health (PR #30) has no alert for a one-off event.
 */
function reportGap({ from, to, reason }: IngestGap): void {
  log.error('INGEST GAP: some RelayDesk events were never read. Check RelayDesk for calls and exits in this period.', {
    from: from.toISOString(),
    to: to.toISOString(),
    reason,
  });
}

async function openPostgresStore(client: postgres.Sql): Promise<IngestStore> {
  const store = new PostgresIngestStore(client);
  await store.assertReady();
  return store;
}

async function main(): Promise<void> {
  const isDryRun = process.argv.includes(DRY_RUN_FLAG);
  if (!isDryRun && !config.supabaseDbUrl) {
    throw new Error('SUPABASE_DB_URL is required. Set it in .env (see .env.example).');
  }
  const pollIntervalMs = toPollIntervalMs(config.relaydeskPollIntervalSeconds);
  const auth = createRelayDeskAuth();
  const shutdown = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => shutdown.abort());

  const client = isDryRun ? null : connectPostgres({ max: 1 });
  try {
    const store = client ? await openPostgresStore(client) : new MemoryIngestStore();
    const source = new ActivityClient({ auth, onContact: markContact });
    const poller = new ActivityPoller({ source, store, onGap: reportGap });
    const worker = new IngestWorker(poller, pollIntervalMs);
    const pollSoon = (): void => worker.pollSoon();
    const socket = new SignalSocket({ auth, onConnected: pollSoon, onSignal: pollSoon });

    auth.start();
    log.info('ingest worker running', { isDryRun, pollIntervalMs });
    await runIngest({ worker, socket }, shutdown.signal);
  } finally {
    shutdown.abort();
    auth.stop();
    await client?.end({ timeout: DB_CLOSE_TIMEOUT_S });
  }
}

main().catch((err: unknown) => {
  log.error('ingest worker stopped', errorFields(err));
  process.exitCode = 1;
});
