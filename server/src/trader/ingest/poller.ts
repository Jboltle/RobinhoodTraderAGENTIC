/**
 * Consumes pending rows in `ingest_verdicts` on the greenfield database:
 * maps RelayDesk `raw` with the structured mapper, then fans out through the
 * same per-account pipeline production uses for Discord messages.
 */
import { createLogger, errorFields } from '../../shared/logger.js';
import type { IngestVerdictWrite, PendingIngestEvent, TraderDb } from '../db.js';
import { INSTANCE_ID, POLL_BATCH_SIZE, POLL_INTERVAL_MS, STALENESS_WINDOW_MS } from '../poller.js';
import type { MessageProcessor } from '../pipeline/index.js';
import {
  ingestParsedVerdict,
  mapIngestEvent,
  relayDeskEnvelope,
  type IngestParsedVerdict,
} from './envelope.js';

const log = createLogger('trader:ingest');

const INGEST_POLL_MS = POLL_INTERVAL_MS;
const CLAIM_STALE_MS = 10 * 60 * 1000;


export interface IngestPollerDeps {
  readonly db: TraderDb;
  readonly processor: MessageProcessor;
  readonly now?: () => Date;
  readonly instanceId?: string;
}

export function startIngestPoller(deps: IngestPollerDeps): () => void {
  const now = deps.now ?? (() => new Date());
  const instanceId = deps.instanceId ?? INSTANCE_ID;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const rows = await deps.db.listPendingIngestEvents(POLL_BATCH_SIZE);
      for (const row of rows) await handleRow(deps, row, instanceId, now);
    } catch (err: unknown) {
      log.error('ingest poll failed', errorFields(err));
    }
    if (!stopped) timer = setTimeout(() => void tick(), INGEST_POLL_MS);
  };

  void deps.db.listenForIngestEvents(() => void tick()).catch((err: unknown) => {
    log.warn('ingest notifications unavailable; polling only', errorFields(err));
  });
  void tick();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

async function handleRow(
  deps: IngestPollerDeps,
  row: PendingIngestEvent,
  instanceId: string,
  now: () => Date
): Promise<void> {
  const staleBefore = new Date(now().getTime() - CLAIM_STALE_MS);
  if (!(await claimIngestVerdict(deps.db, row.eventId, instanceId, staleBefore))) return;

  const mapped = mapIngestEvent(row.raw);
  let parsed = ingestParsedVerdict(mapped);
  if (parsed.status === 'failed' || parsed.status === 'not_callout') {
    await saveFinishedVerdict(deps.db, row.eventId, instanceId, parsed);
    return;
  }

  const eventAt = row.occurredAt ?? row.capturedAt;
  const missed =
    parsed.callout?.action === 'buy' && now().getTime() - eventAt.getTime() > STALENESS_WINDOW_MS;

  if (missed) {
    parsed = {
      status: 'missed',
      callout: null,
      parseError: null,
      failureCode: null,
      failureReason: 'callout was already stale when the trader processed it',
    };
  }

  const callerName = row.displayName ?? row.callerLabel ?? 'RelayDesk';
  const envelope = relayDeskEnvelope({
    externalId: row.externalId,
    occurredAt: row.occurredAt,
    capturedAt: row.capturedAt,
    callerId: row.callerId,
    callerName,
    raw: row.raw,
  });

  const callerId = row.callerId;
  if (!callerId) {
    await saveFinishedVerdict(deps.db, row.eventId, instanceId, {
      status: 'failed',
      callout: null,
      parseError: null,
      failureCode: 'missing_caller',
      failureReason: 'RelayDesk event has no Caller yet',
    });
    return;
  }

  await deps.processor.process(envelope, { preParsed: parsed, callerId, missed: missed || undefined });
  await saveFinishedVerdict(deps.db, row.eventId, instanceId, parsed);
}

async function claimIngestVerdict(
  db: TraderDb,
  eventId: string,
  instanceId: string,
  staleBefore: Date
): Promise<boolean> {
  return db.claimIngestVerdict(eventId, instanceId, staleBefore);
}

async function saveFinishedVerdict(
  db: TraderDb,
  eventId: string,
  instanceId: string,
  parsed: IngestParsedVerdict
): Promise<void> {
  const write: IngestVerdictWrite = {
    disposition: parsed.status,
    parse: parsed.status === 'callout' ? parsed.callout : null,
    code: parsed.failureCode,
    reason:
      parsed.failureReason ??
      (parsed.status === 'missed' ? 'callout was already stale when the trader processed it' : null),
    processed: true,
  };
  await db.saveIngestVerdict(eventId, instanceId, write);
}