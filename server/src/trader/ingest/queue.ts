/**
 * The trader's queue of RelayDesk events (sql/greenfield/README.md, "Flow").
 * An event is untouched or fully planned: its verdict, the work it leaves each
 * account and the notices to its holders are saved together or not at all.
 */
import { and, asc, eq, isNull, lt, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';

import { callerSignals } from '../../relaydesk/schema.js';
import { INGEST_CHANNEL } from '../../relaydesk/store.js';
import { guardDatabase } from '../db/errors.js';
import { listenOn } from '../db/listen.js';
import { CONNECTED, accounts } from '../db/schema.js';
import type { Judgement, StoredEvent, Verdict } from './judge.js';
import { accountWork, ingestEvents, ingestVerdicts } from './tables.js';

/**
 * How long an event stays with the trader judging it. That takes milliseconds,
 * so a longer claim belongs to a trader that died, and an exit is waiting.
 */
const CLAIM_LENGTH_SECONDS = 30;
/** One locked row gives up its event for now instead of holding up the ones after it. */
const PLAN_LOCK_TIMEOUT = '3s';

export type PlanOutcome =
  /** Saved, by this call or by an earlier one whose answer was lost. */
  | { readonly kind: 'planned' }
  /** Another trader took the event over. Nothing was changed. */
  | { readonly kind: 'not_ours' }
  /** The feed moved to another Caller since the event was read. Nothing was changed; judge it again. */
  | { readonly kind: 'caller_changed' };

export interface IngestQueue {
  /** Events nobody is judging, oldest first, without the ones in `skip`. */
  listPending(skip: readonly string[], limit: number): Promise<string[]>;
  /** Takes the event and reads it as it is now. Null when another trader has it. */
  claim(eventId: string): Promise<StoredEvent | null>;
  plan(event: StoredEvent, judgement: Judgement): Promise<PlanOutcome>;
  /** See listenOn. */
  listen(wake: () => void): Promise<boolean>;
}

/** Stops the transaction, so that nothing in it is saved. */
class PlanAbandoned extends Error {
  constructor(readonly outcome: PlanOutcome) {
    super(outcome.kind);
  }
}

export function createIngestQueue(client: postgres.Sql, instanceId: string): IngestQueue {
  return guardDatabase<IngestQueue>(new PostgresIngestQueue(drizzle(client), client, instanceId), { once: ['listen'] });
}

class PostgresIngestQueue implements IngestQueue {
  constructor(
    private readonly db: PostgresJsDatabase,
    private readonly client: postgres.Sql,
    private readonly instanceId: string
  ) {}

  async listPending(skip: readonly string[], limit: number): Promise<string[]> {
    const rows = await this.db
      .select({ id: ingestVerdicts.ingestEventId })
      .from(ingestVerdicts)
      .innerJoin(ingestEvents, eq(ingestEvents.id, ingestVerdicts.ingestEventId))
      .where(and(this.isFree(), skip.length > 0 ? notInArray(ingestVerdicts.ingestEventId, [...skip]) : undefined))
      .orderBy(asc(sql`coalesce(${ingestEvents.occurredAt}, ${ingestEvents.capturedAt})`), asc(ingestEvents.id))
      .limit(limit);
    return rows.map((row) => row.id);
  }

  async claim(eventId: string): Promise<StoredEvent | null> {
    const claimed = await this.db
      .update(ingestVerdicts)
      .set({ claimedAt: sql`now()`, claimedBy: this.instanceId })
      .where(and(eq(ingestVerdicts.ingestEventId, eventId), this.isFree()))
      .returning({ id: ingestVerdicts.ingestEventId });
    if (claimed.length === 0) return null;
    const [event] = await this.db
      .select({
        id: ingestEvents.id,
        occurredAt: ingestEvents.occurredAt,
        callerId: ingestEvents.callerId,
        isTest: sql<boolean>`coalesce(${callerSignals.isTest}, false)`,
        raw: ingestEvents.raw,
      })
      .from(ingestEvents)
      .leftJoin(callerSignals, eq(callerSignals.signalId, ingestEvents.signalId))
      .where(eq(ingestEvents.id, eventId));
    return event ?? null;
  }

  async plan(event: StoredEvent, judgement: Judgement): Promise<PlanOutcome> {
    try {
      return await this.db.transaction((tx) => this.savePlan(tx, event, judgement));
    } catch (err) {
      if (err instanceof PlanAbandoned) return err.outcome;
      throw err;
    }
  }

  listen(wake: () => void): Promise<boolean> {
    return listenOn(this.client, INGEST_CHANNEL, wake);
  }

  /** Not planned yet, and with nobody or with us: a step that is tried again finds its own claim. */
  private isFree(): SQL | undefined {
    return and(
      isNull(ingestVerdicts.processedAt),
      or(
        isNull(ingestVerdicts.claimedAt),
        eq(ingestVerdicts.claimedBy, this.instanceId),
        lt(ingestVerdicts.claimedAt, sql`now() - make_interval(secs => ${CLAIM_LENGTH_SECONDS})`)
      )
    );
  }

  private async savePlan(tx: PostgresJsDatabase, event: StoredEvent, judgement: Judgement): Promise<PlanOutcome> {
    await tx.execute(sql`select set_config('lock_timeout', ${PLAN_LOCK_TIMEOUT}, true)`);
    const callerId = await saveSoldTotal(tx, event, judgement);
    // An exit judged without a Caller stays flagged; its notices below then have holders to go to.
    const wasExitWithoutCaller = judgement.isPossibleExit && event.callerId === null;
    if (callerId !== event.callerId && !wasExitWithoutCaller) throw new PlanAbandoned({ kind: 'caller_changed' });

    const saved = await tx
      .update(ingestVerdicts)
      .set({ ...toColumns(judgement.verdict), processedAt: sql`now()` })
      .where(and(this.isOurs(event.id), isNull(ingestVerdicts.processedAt)))
      .returning({ id: ingestVerdicts.ingestEventId });
    if (saved.length === 0) {
      const [planned] = await tx.select({ id: ingestVerdicts.ingestEventId }).from(ingestVerdicts).where(this.isOurs(event.id));
      if (planned) return { kind: 'planned' };
      throw new PlanAbandoned({ kind: 'not_ours' });
    }

    if (judgement.verdict.disposition === 'callout' && callerId !== null) await planBuys(tx, event.id, callerId);
    if (judgement.isPossibleExit && judgement.verdict.disposition === 'failed') {
      await tx.execute(sql`select public.open_missed_exit_notices(${event.id}::uuid)`);
    }
    return { kind: 'planned' };
  }

  private isOurs(eventId: string): SQL | undefined {
    return and(eq(ingestVerdicts.ingestEventId, eventId), eq(ingestVerdicts.claimedBy, this.instanceId));
  }
}

/**
 * Comes first, for every event: it waits for a feed that is just getting its
 * Caller and makes that wait for the verdict. Later in the transaction the same
 * update could deadlock with it.
 */
async function saveSoldTotal(tx: PostgresJsDatabase, event: StoredEvent, { soldTotal }: Judgement): Promise<string | null> {
  const [row] = await tx
    .update(ingestEvents)
    .set({ soldCount: soldTotal?.totalSoldSoFar ?? null, positionCount: soldTotal?.totalSize ?? null })
    .where(eq(ingestEvents.id, event.id))
    .returning({ callerId: ingestEvents.callerId });
  if (!row) throw new PlanAbandoned({ kind: 'not_ours' });
  return row.callerId;
}

/**
 * One row for each connected account that follows the Caller. Every other
 * setting is read when the row runs, trading being off included: that account
 * records why it did not buy.
 */
async function planBuys(tx: PostgresJsDatabase, eventId: string, callerId: string): Promise<void> {
  await tx.execute(sql`
    insert into ${accountWork} (ingest_event_id, account_id)
    select ${eventId}::uuid, ${accounts.id} from ${accounts}
     where ${CONNECTED} and ${callerId}::uuid = any(${accounts.followedCallerIds})
    on conflict do nothing`);
}

function toColumns(verdict: Verdict): Partial<typeof ingestVerdicts.$inferInsert> {
  const { disposition } = verdict;
  switch (disposition) {
    case 'callout':
      return { disposition, parse: verdict.parse };
    case 'not_callout':
    case 'missed':
      return { disposition, reason: verdict.reason };
    case 'failed':
      return {
        disposition,
        code: verdict.code,
        reason: verdict.reason,
        ticker: verdict.ticker,
        exitContract: verdict.exitContract,
      };
  }
}
