/**
 * RelayDesk ingest worker: a process of its own that copies RelayDesk activity
 * into `ingest_events` and does nothing else. It never judges, maps or trades.
 *
 *   npm run relaydesk            # needs a database with the greenfield tables
 *   npm run relaydesk:dry-run    # logs what it would store
 *
 * Not started by src/index.ts: this repo's database lacks the greenfield tables.
 */
import { noticePingUrl, workerPingUrl } from '../ops/alertSettings.js';
import { createOneOffAlerts, type OneOffAlerts } from '../ops/oneOffAlert.js';
import { startWorkerHealth } from '../ops/workerHealth.js';
import { config } from '../shared/config.js';
import { createLogger, errorFields } from '../shared/logger.js';
import { connectPostgres } from '../shared/postgres.js';
import { ActivityClient } from './activityClient.js';
import { ActivityReader } from './activityReader.js';
import { createRelayDeskAuth } from './auth.js';
import type { RenamedSignal } from './callerDirectory.js';
import { FetchRequests } from './fetchRequests.js';
import { runIngest } from './ingest.js';
import { regularCheck, toCheckIntervalMs } from './regularCheck.js';
import { SignalFetches } from './signalFetches.js';
import { SignalSocket } from './signalSocket.js';
import { CONNECTION_OPTIONS, MemoryIngestStore, PostgresIngestStore } from './store.js';
import type { IngestGap } from './types.js';
import { IngestWorker } from './worker.js';

const log = createLogger('relaydesk');

const DRY_RUN_FLAG = '--dry-run';
const DB_CLOSE_TIMEOUT_S = 2;
/** After SIGTERM. A stuck write or token refresh must not outlive the platform's patience. */
const SHUTDOWN_TIMEOUT_MS = 5_000;

/** Tell the operator that callouts, exits included, may be missing for good. */
function reportGaps(gaps: readonly IngestGap[], alerts: OneOffAlerts): void {
  const periods = gaps.map(({ from, to, reason }) => ({ from: from.toISOString(), to: to.toISOString(), reason }));
  log.error('INGEST GAP: some RelayDesk events were never read. Check RelayDesk for calls and exits in this period.', {
    periods,
  });
  const listed = periods.map(({ from, to, reason }) => `from ${from} to ${to} (${reason})`).join('; ');
  // Retries in the background and never rejects.
  void alerts.send(`INGEST GAP: RelayDesk events were never read ${listed}. Check RelayDesk for calls and exits.`);
}

/** Only a person can tell a new name from a signal that changed hands. */
function reportRenamed(signals: readonly RenamedSignal[], alerts: OneOffAlerts): void {
  for (const { signalId, oldName, newName, isTest } of signals) {
    const outcome = isTest ? 'It counts as a test feed and has no Caller.' : 'It kept its Caller.';
    log.error(`FEED RENAMED: ${outcome} Check its row in caller_signals.`, { signalId, oldName, newName });
    void alerts.send(`FEED RENAMED: RelayDesk signal ${signalId} has a new name. ${outcome} Check its row in caller_signals.`);
  }
}

async function openPostgresStore(alerts: OneOffAlerts): Promise<PostgresIngestStore> {
  const store = new PostgresIngestStore(
    () => connectPostgres({ max: 1, connection: { options: CONNECTION_OPTIONS } }),
    (signals) => reportRenamed(signals, alerts)
  );
  await store.assertReady();
  return store;
}

function stopOnSignal(shutdown: AbortController): void {
  const stop = (): void => {
    shutdown.abort();
    setTimeout(() => {
      log.error('shutdown took too long; exiting now');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, stop);
}

async function main(): Promise<void> {
  const isDryRun = process.argv.includes(DRY_RUN_FLAG);
  if (!isDryRun && !config.supabaseDbUrl) {
    throw new Error('SUPABASE_DB_URL is required. Set it in .env (see .env.example).');
  }
  const checkIntervalMs = toCheckIntervalMs(config.relaydeskCheckIntervalSeconds);
  const auth = createRelayDeskAuth();
  const shutdown = new AbortController();
  stopOnSignal(shutdown);

  const alerts = createOneOffAlerts(isDryRun ? null : noticePingUrl());
  const postgresStore = isDryRun ? null : await openPostgresStore(alerts);
  const health = startWorkerHealth(isDryRun ? null : workerPingUrl());
  try {
    const reader = new ActivityReader({
      source: new ActivityClient({ auth }),
      store: postgresStore ?? new MemoryIngestStore(),
      onGaps: (gaps) => reportGaps(gaps, alerts),
    });
    const requests = new FetchRequests();
    const signals = new SignalFetches(requests);
    const worker = new IngestWorker({
      reader,
      requests,
      onFetched: (stored) => {
        health.markContact();
        signals.noteStored(stored);
      },
    });
    const triggers = [new SignalSocket({ auth, requests, signals }), regularCheck(requests, checkIntervalMs)];

    auth.start();
    log.info('ingest worker running', { isDryRun, checkIntervalMs });
    await runIngest({ worker, triggers }, shutdown.signal);
  } finally {
    shutdown.abort();
    auth.stop();
    health.stop();
    await postgresStore?.close(DB_CLOSE_TIMEOUT_S);
  }
}

main().catch((err: unknown) => {
  log.error('ingest worker stopped', errorFields(err));
  // Not only an exit code: a database that will not answer keeps the process alive.
  process.exit(1);
});
