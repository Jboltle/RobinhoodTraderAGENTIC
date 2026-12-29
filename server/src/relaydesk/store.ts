import { inArray, lte, max, sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';

import { callers, ingestEvents } from './schema.js';
import type { IngestEvent } from './types.js';

export interface IngestStore {
  /**
   * Store the events not seen before, with their Callers, and return their
   * external ids. A known `externalId` is left exactly as first written.
   */
  insertNew(events: readonly IngestEvent[]): Promise<string[]>;
  /**
   * RelayDesk's time for the newest stored event, or null when there is none.
   * Leaves out events dated after their own capture: resuming from one would
   * skip everything missed since.
   */
  latestOccurredAt(): Promise<Date | null>;
}

/** Wakes a trader that LISTENs, as `messages_captured` does today. The rows are the queue; this carries no data. */
export const INGEST_CHANNEL = 'ingest_events_captured';

type Transaction = Parameters<Parameters<PostgresJsDatabase['transaction']>[0]>[0];

type CallerRow = typeof callers.$inferInsert & { relaydeskCallerId: string };

/**
 * Two workers overlap during a deploy. Writing shared rows in the same order
 * makes one wait for the other; in different orders they can deadlock.
 */
const inLockOrder = <Row>(rows: Iterable<Row>, keyOf: (row: Row) => string): Row[] =>
  [...rows].sort((left, right) => (keyOf(left) < keyOf(right) ? -1 : 1));

/** One row per Caller, from their latest event: a single upsert may not touch a row twice. */
function latestCallerRows(events: readonly IngestEvent[]): CallerRow[] {
  const rows = new Map<string, CallerRow>();
  for (const { caller, occurredAt } of events) {
    if (!caller) continue;
    const lastSeenAt = occurredAt ?? new Date();
    const known = rows.get(caller.relaydeskCallerId);
    if (!known || known.lastSeenAt < lastSeenAt) rows.set(caller.relaydeskCallerId, { ...caller, lastSeenAt });
  }
  return inLockOrder(rows.values(), (row) => row.relaydeskCallerId);
}

/** Returns our id for each RelayDesk caller id. */
async function upsertCallers(tx: Transaction, events: readonly IngestEvent[]): Promise<Map<string, string>> {
  const rows = latestCallerRows(events);
  if (rows.length === 0) return new Map();
  await tx
    .insert(callers)
    .values(rows)
    .onConflictDoUpdate({
      target: callers.relaydeskCallerId,
      set: { displayName: sql`excluded.display_name`, lastSeenAt: sql`excluded.last_seen_at` },
      // Backfill reads newest first; an older event must not bring back an old name.
      setWhere: lte(callers.lastSeenAt, sql`excluded.last_seen_at`),
    });
  const stored = await tx
    .select({ id: callers.id, relaydeskCallerId: callers.relaydeskCallerId })
    .from(callers)
    .where(inArray(callers.relaydeskCallerId, rows.map((row) => row.relaydeskCallerId)));
  return new Map(stored.map((row) => [row.relaydeskCallerId!, row.id]));
}

export class PostgresIngestStore implements IngestStore {
  private readonly db: PostgresJsDatabase;

  constructor(client: postgres.Sql) {
    this.db = drizzle(client);
  }

  /** Fails unless both tables exist with every column the worker touches. */
  async assertReady(): Promise<void> {
    try {
      await this.db.select().from(ingestEvents).limit(0);
      await this.db.select().from(callers).limit(0);
    } catch (cause) {
      throw new Error(
        'The database lacks the greenfield ingest tables. Apply sql/greenfield/ to an empty database, ' +
          'or run with --dry-run to store nothing.',
        { cause }
      );
    }
  }

  async insertNew(events: readonly IngestEvent[]): Promise<string[]> {
    const unseen = await this.withoutKnown(events);
    if (unseen.length === 0) return [];
    return this.db.transaction(async (tx) => {
      const callerIds = await upsertCallers(tx, unseen);
      const inserted = await tx
        .insert(ingestEvents)
        .values(
          inLockOrder(unseen, (event) => event.externalId).map(({ externalId, occurredAt, caller, callerLabel, raw }) => ({
            externalId,
            occurredAt,
            callerId: caller ? callerIds.get(caller.relaydeskCallerId) : null,
            callerLabel,
            raw,
          }))
        )
        .onConflictDoNothing({ target: ingestEvents.externalId })
        .returning({ externalId: ingestEvents.externalId });
      // In the transaction, so it is delivered only once the rows are visible.
      if (inserted.length > 0) await tx.execute(sql`select pg_notify(${INGEST_CHANNEL}, '')`);
      return inserted.map((row) => row.externalId);
    });
  }

  async latestOccurredAt(): Promise<Date | null> {
    const [row] = await this.db
      .select({ latest: max(ingestEvents.occurredAt) })
      .from(ingestEvents)
      .where(lte(ingestEvents.occurredAt, ingestEvents.capturedAt));
    return row?.latest ?? null;
  }

  /** Saves rewriting Callers on every poll. The conflict clause, not this, is the idempotency guard. */
  private async withoutKnown(events: readonly IngestEvent[]): Promise<IngestEvent[]> {
    if (events.length === 0) return [];
    const known = await this.db
      .select({ externalId: ingestEvents.externalId })
      .from(ingestEvents)
      .where(inArray(ingestEvents.externalId, events.map((event) => event.externalId)));
    const knownIds = new Set(known.map((row) => row.externalId));
    return events.filter((event) => !knownIds.has(event.externalId));
  }
}

/** Stand-in for tests and --dry-run: same contract, gone when the process exits. */
export class MemoryIngestStore implements IngestStore {
  readonly events = new Map<string, IngestEvent>();

  async insertNew(events: readonly IngestEvent[]): Promise<string[]> {
    const inserted: string[] = [];
    for (const event of events) {
      if (this.events.has(event.externalId)) continue;
      this.events.set(event.externalId, event);
      inserted.push(event.externalId);
    }
    return inserted;
  }

  async latestOccurredAt(): Promise<Date | null> {
    const times = [...this.events.values()].flatMap(({ occurredAt }) => (occurredAt ? [occurredAt.getTime()] : []));
    const pastTimes = times.filter((timeMs) => timeMs <= Date.now());
    return pastTimes.length > 0 ? new Date(Math.max(...pastTimes)) : null;
  }
}
