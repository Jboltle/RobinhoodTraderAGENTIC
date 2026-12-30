import { assertConfigValid, config } from '../shared/config.js';
import { createLogger, errorFields } from '../shared/logger.js';
import { ingestAlertSettings, noticePingUrl } from '../ops/alertSettings.js';
import { startIngestMonitor } from '../ops/ingestHealth.js';
import { createOneOffAlerts } from '../ops/oneOffAlert.js';
import { createTraderDb, ensureTraderSchema } from './db.js';
import { TraderEvents } from './events.js';
import { JevCalloutDecider } from './pipeline/decide.js';
import { JevClient } from './pipeline/jev.js';
import { LlmCalloutParser } from './pipeline/parseCallout.js';
import { createMessageProcessor } from './pipeline/index.js';
import { startBookMonitor } from './book/monitor.js';
import { startFillMonitor } from './fills.js';
import { startSendingMonitor } from './sendingMonitor.js';
import { startLadderMonitor } from './ladderMonitor.js';
import { startMaxLossMonitor } from './maxLoss.js';
import { usesIngestPipeline } from './ingestMode.js';
import { startIngestPoller } from './ingest/poller.js';
import { INSTANCE_ID, startPoller } from './poller.js';
import { reparseStaleRecaps } from './recaps/sweep.js';
import { createMcpRegistry, restoreSessions } from './broker/registry.js';
import { deployedAdapters } from './adapters.js';
import { adoptDeploymentKeys, createDeploymentAlpaca } from './alpaca/deploymentKeys.js';
import { createExpansionRegistry } from './expansion/registry.js';
import { createLoginSaver, type LoginSaver } from './robinhood/loginSaver.js';
import { buildServer } from './server.js';

const log = createLogger('trader');

/** After SIGTERM; shorter than the launcher's own limit (src/index.ts). */
const SHUTDOWN_LIMIT_MS = 4_000;

/** A refreshed login that is lost here has to be connected again by hand. */
function finishSavingOnExit(logins: LoginSaver): void {
  process.once('SIGTERM', () => {
    setTimeout(() => process.exit(0), SHUTDOWN_LIMIT_MS);
    void logins.flush().then(() => process.exit(0));
  });
}

async function main(): Promise<void> {
  assertConfigValid();

  // Without this a rejection nobody waits for (a dropped connection in the
  // background) ends the process, and Max Loss with it.
  process.on('unhandledRejection', (reason) => log.error('unhandled rejection', errorFields(reason)));

  const db = createTraderDb();
  const events = new TraderEvents();
  const alpaca = createDeploymentAlpaca({
    apiKey: config.alpacaApiKey,
    apiSecret: config.alpacaApiSecret,
    paper: config.alpacaPaper,
  });
  const logins = createLoginSaver(db);
  finishSavingOnExit(logins);
  const brokers = createMcpRegistry(deployedAdapters(db, logins), config.tradeExecutionMode, (account) =>
    db.markNeedsReconnect(account.id)
  );
  const expansions = createExpansionRegistry();

  // DECISION_ENGINE=parser rolls the trade path back to the LLM parser.
  const parser =
    config.decisionEngine === 'jev'
      ? new JevCalloutDecider(new JevClient({ apiKey: config.jevApiKey, model: config.jevModel }))
      : new LlmCalloutParser();
  log.info('decision engine', { engine: config.decisionEngine });
  // Logged at boot on purpose: the one line to read when wondering why a
  // deployment is (not) placing orders.
  log.info('execution policy', { tradeExecutionMode: config.tradeExecutionMode });

  const executionMode = config.tradeExecutionMode;
  const processor = createMessageProcessor({
    parser,
    db,
    events,
    brokers,
    executionMode,
    expansions,
  });

  log.info('alpaca', { enabled: alpaca !== null, paper: config.alpacaPaper });
  log.info('expansions', {
    futuresCallers: expansions.futuresCallersConfigured(),
  });

  let isReady = false;
  const fastify = buildServer({
    isReady: () => isReady,
    db,
    events,
    brokers,
    executionMode,
    alpaca: alpaca && { ...alpaca, ownerEmail: config.alpacaOwnerEmail },
  });

  // Listen before anything else: on a deployed box the OAuth flow can only
  // complete via the dashboard hitting /api/broker/*, so the port must be open
  // while auth is pending. No fail-fast — a deployed server must stay up.
  await fastify.listen({ port: config.traderPort, host: config.traderHost });
  log.info('trader listening', {
    host: config.traderHost,
    port: config.traderPort,
    instanceId: INSTANCE_ID,
  });

  // Additive columns this code reads (db/startupSchema.ts), before any read.
  // Until it is through, every route answers that the trader is starting.
  await ensureTraderSchema();
  isReady = true;
  log.info('trader ready');

  void adoptDeploymentKeys(db, alpaca);

  // Warm every connected account's session before the first callout arrives.
  // Contained: a bad first query must not take the already-listening process
  // down (see listen comment above).
  try {
    await restoreSessions(db, brokers);
  } catch (err: unknown) {
    log.error('could not restore broker sessions', errorFields(err));
  }

  const relayDeskPipeline = usesIngestPipeline(await db.probeIngestMode());
  log.info('ingestion path', { relayDesk: relayDeskPipeline });

  if (relayDeskPipeline) {
    startIngestPoller({ db, processor });
  } else {
    // Discord Listener → messages table (production and staging).
    startPoller({ db, processor });
  }

  startIngestMonitor({
    ...ingestAlertSettings(),
    latestRowAt: () => db.latestIngestAt(),
    oneOffAlerts: createOneOffAlerts(noticePingUrl()),
  });

  // Recap format-drift recovery: rows parsed under an older PARSER_VERSION
  // re-parse from raw content. Errors are contained; trading never depends on it.
  void reparseStaleRecaps(db).catch((err: unknown) =>
    log.error('recap re-parse failed', errorFields(err))
  );

  // Fill read-back: keeps placed orders' broker state current. Read-only, so
  // it runs under every TRADE_EXECUTION_MODE.
  startFillMonitor({ db, brokers, events, lookbackMs: config.fillLookbackMs, executionMode });
  startSendingMonitor({ db, brokers, events });
  startLadderMonitor({ db, brokers, events, executionMode });

  // The tracked-callout book: closes the Callers' entries whose contract expired.
  startBookMonitor({ db, events });

  // Max Loss: process-lifetime flatten loop. Independent of the dashboard.
  startMaxLossMonitor({
    db,
    brokers,
    events,
    enqueue: (accountId, run) => processor.enqueue(accountId, run),
  });
}

main().catch((err) => {
  log.error('startup failed', errorFields(err));
  process.exit(1);
});
