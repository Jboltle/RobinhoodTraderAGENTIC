import { eq, inArray, lte, max, sql, type SQL } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';

import { createLogger } from '../shared/logger.js';
import { recordSignals, type FeedChange } from './callerDirectory.js';
import { postgresCallerTables } from './callerTables.js';
import type { RefusedEvent } from './refusedAlerts.js';
import { IDENTITY_FIELDS, type EventIdentity } from './reusedIds.js';
import { CALLER_ROSTER_PROBE_SQL, profileSource, type CallerRosterProbeRow } from './callerRoster.js';
import { callers, callerSignals, ingestEvents, ingestGaps, ingestStatus, relaydeskCallers, type CallerRosterTable } from './schema.js';
import { StoreError, toStoreError } from './storeError.js';
import { isEntry, type IngestEvent, type IngestGap } from './types.js';

const log = createLogger('relaydesk-store');

export interface IngestStore {
  /** What is stored under each of these external ids. Null when the row no longer says. */
  findStored(externalIds: readonly string[]): Promise<Map<string, EventIdentity | null>>;
  /** Store the events and return the external ids that were new. */
  insertNew(events: readonly IngestEvent[]): Promise<string[]>;
  /** Where the last run got to. */
  loadProgress(): Promise<StoredProgress>;
  hasEventAtOrBefore(time: Date): Promise<boolean>;
  /** After a good read whose events are all stored. Also proves the database takes writes. */
  markChecked(): Promise<void>;
  /**
   * Call before storing any event newer than an unread period: a restart
   * resumes from here. Returns where to read back to, which is earlier than
   * `from` when a previous catch-up is unfinished.
   */
  openCatchUp(from: Date): Promise<Date>;
  saveCatchUpProgress(reached: Date): Promise<void>;
  /** The period since `from` is read, except for `gap`. */
  closeCatchUp(from: Date, gap: IngestGap | null): Promise<void>;
  /** Gaps no one has acknowledged yet. */
  openGaps(): Promise<IngestGap[]>;
}

export interface StoredProgress {
  /**
   * RelayDesk's time for the newest stored event. Leaves out events dated after
   * their own capture: resuming from one would skip everything missed since.
   */
  readonly latestOccurredAt: Date | null;
  /** Set when the last run stopped before it had read back to here. */
  readonly catchUpFrom: Date | null;
}

/** Wakes a trader that LISTENs, as `messages_captured` does today. The rows are the queue; this carries no data. */
export const INGEST_CHANNEL = 'ingest_events_captured';

/** Server-side limits, so a locked table fails the poll instead of hanging it. */
export const CONNECTION_OPTIONS = '-c search_path=public -c statement_timeout=8s -c lock_timeout=4s';
/** Catches what the server cannot: a connection that died without telling us. */
export const OPERATION_TIMEOUT_MS = 12_000;

const MISSING_SCHEMA_CODES: ReadonlySet<string> = new Set(['42P01', '42703']);
export const REFUSED_EVENT_CODE = 'refused_by_database';

type Transaction = Parameters<Parameters<PostgresJsDatabase['transaction']>[0]>[0];

/**
 * Two workers overlap during a deploy. Writing the same rows in the same order
 * makes one wait for the other; in different orders they can deadlock.
 */
const inLockOrder = (events: readonly IngestEvent[]): IngestEvent[] =>
  [...events].sort((left, right) => (left.externalId < right.externalId ? -1 : 1));

/**
 * One statement, not a transaction. postgres.js 3.4.9 ends the whole process when
 * its connection drops inside a transaction, because it writes the rollback to a closed socket.
 */
async function insertTogether(db: PostgresJsDatabase, events: readonly IngestEvent[]): Promise<string[]> {
  const inserted = db.$with('inserted').as(
    db
      .insert(ingestEvents)
      .values(
        inLockOrder(events).map(({ externalId, occurredAt, callerLabel, signalId, raw }) => ({
          externalId,
          occurredAt,
          callerLabel,
          signalId,
          raw,
        }))
      )
      .onConflictDoNothing({ target: ingestEvents.externalId })
      .returning({ externalId: ingestEvents.externalId })
  );
  // Postgres delivers it once per statement, when the rows are visible, and not at all without new rows.
  const notified = sql<string>`pg_notify(${INGEST_CHANNEL}, '')::text`;
  const rows = await db.with(inserted).select({ externalId: inserted.externalId, notified }).from(inserted);
  return rows.map((row) => row.externalId);
}

/** Stands in for an event Postgres will not hold, already judged, so that nothing waits on it or reads it again. */
async function insertRefused(
  tx: Transaction,
  { externalId, signalId, raw }: IngestEvent,
  code: string | null
): Promise<string[]> {
  const inserted = await tx
    .insert(ingestEvents)
    .values({ externalId, signalId, raw: { [REFUSED_EVENT_CODE]: code, fields: Object.keys(raw).sort() } })
    .onConflictDoNothing({ target: ingestEvents.externalId })
    .returning({ externalId: ingestEvents.externalId });
  await tx.execute(sql`
    update ingest_verdicts
       set disposition = 'failed', code = ${REFUSED_EVENT_CODE}, processed_at = now(),
           reason = 'The database could not store this event. Look it up in RelayDesk.'
     where processed_at is null
       and ingest_event_id = (select id from ingest_events where external_id = ${externalId})`);
  return inserted.map((row) => row.externalId);
}

async function readFeed(
  tx: Transaction,
  roster: CallerRosterTable,
  signalId: string | null
): Promise<Pick<RefusedEvent, 'signalName' | 'callerName'>> {
  const [feed] = await tx
    .select({ signalName: callerSignals.signalName, callerName: roster.displayName })
    .from(callerSignals)
    .leftJoin(roster, eq(roster.id, callerSignals.callerId))
    .where(eq(callerSignals.signalId, signalId ?? ''));
  return feed ?? { signalName: null, callerName: null };
}

interface Connection {
  readonly client: postgres.Sql;
  readonly db: PostgresJsDatabase;
}

export class PostgresIngestStore implements IngestStore {
  private connection: Connection;
  private roster: CallerRosterTable | undefined;
  private readonly reportedSignals = new Set<string | null>();
  private unreportedRefusals: RefusedEvent[] = [];

  /** `connect` is called again whenever a connection stops answering. */
  constructor(
    private readonly connect: () => postgres.Sql,
    private readonly onFeedChanges: (changes: readonly FeedChange[]) => void = () => undefined,
    private readonly onRefused: (events: readonly RefusedEvent[]) => void = () => undefined
  ) {
    this.connection = this.open();
  }

  /** Fails unless the tables exist with every column the worker touches. */
  async assertReady(): Promise<void> {
    try {
      await this.run(async (db) => {
        const roster = await this.rosterTable(db);
        for (const table of [roster, callerSignals, ingestEvents, ingestStatus, ingestGaps]) {
          await db.select().from(table).limit(0);
        }
      });
    } catch (err) {
      if (!(err instanceof StoreError) || !MISSING_SCHEMA_CODES.has(err.code ?? '')) throw err;
      throw new Error(
        'The database lacks the greenfield ingest tables. Apply sql/greenfield/ to an empty database, ' +
          `or run with --dry-run to store nothing. ${err.message}`
      );
    }
  }

  async close(timeoutSeconds: number): Promise<void> {
    await this.connection.client.end({ timeout: timeoutSeconds });
  }

  findStored(externalIds: readonly string[]): Promise<Map<string, EventIdentity | null>> {
    if (externalIds.length === 0) return Promise.resolve(new Map());
    const fields = IDENTITY_FIELDS.map((field) => sql`${field}::text, ${ingestEvents.raw} -> ${field}::text`);
    const isWhole = sql`${ingestEvents.raw} is not null and not ${ingestEvents.raw} ? ${REFUSED_EVENT_CODE}::text`;
    const identity: SQL<EventIdentity | null> = sql`case when ${isWhole}
      then jsonb_build_object(${sql.join(fields, sql`, `)}) end`;
    return this.run(async (db) => {
      const rows = await db
        .select({ externalId: ingestEvents.externalId, identity })
        .from(ingestEvents)
        .where(inArray(ingestEvents.externalId, [...externalIds]));
      return new Map(rows.map((row) => [row.externalId, row.identity]));
    });
  }

  async insertNew(events: readonly IngestEvent[]): Promise<string[]> {
    if (events.length === 0) return [];
    await this.recordSignals(events);
    try {
      return await this.insert(events);
    } finally {
      // Also after a failure: the refused ones are stored by then, so a retry does not see them again.
      this.reportRefusals();
    }
  }

  loadProgress(): Promise<StoredProgress> {
    return this.run(async (db) => {
      const [newest] = await db
        .select({ occurredAt: max(ingestEvents.occurredAt) })
        .from(ingestEvents)
        .where(lte(ingestEvents.occurredAt, ingestEvents.capturedAt));
      const [status] = await db.select({ catchUpFrom: ingestStatus.catchUpFrom }).from(ingestStatus);
      return { latestOccurredAt: newest?.occurredAt ?? null, catchUpFrom: status?.catchUpFrom ?? null };
    });
  }

  hasEventAtOrBefore(time: Date): Promise<boolean> {
    return this.run(async (db) => {
      const rows = await db
        .select({ externalId: ingestEvents.externalId })
        .from(ingestEvents)
        .where(lte(ingestEvents.occurredAt, time))
        .limit(1);
      return rows.length > 0;
    });
  }

  markChecked(): Promise<void> {
    return this.saveStatus({ lastCheckedAt: sql`now()` });
  }

  openCatchUp(from: Date): Promise<Date> {
    return this.run(async (db) => {
      const [status] = await db
        .insert(ingestStatus)
        .values({ catchUpFrom: from })
        .onConflictDoUpdate({
          target: ingestStatus.onlyRow,
          // An overlapping worker may still be reading back further.
          set: { catchUpFrom: sql`least(${ingestStatus.catchUpFrom}, excluded.catch_up_from)`, catchUpReached: null },
        })
        .returning({ catchUpFrom: ingestStatus.catchUpFrom });
      return status?.catchUpFrom ?? from;
    });
  }

  saveCatchUpProgress(reached: Date): Promise<void> {
    return this.saveStatus({ catchUpReached: reached });
  }

  /** One statement for the same reason as `insertTogether`. */
  closeCatchUp(from: Date, gap: IngestGap | null): Promise<void> {
    return this.run(async (db) => {
      const savedGap = gap
        ? [
            db
              .$with('saved_gap')
              .as(
                db
                  .insert(ingestGaps)
                  .values({ startedAt: gap.from, endedAt: gap.to, reason: gap.reason })
                  // A restart or an overlapping worker saves the same gap again. One that grew needs a person again.
                  .onConflictDoUpdate({
                    target: ingestGaps.startedAt,
                    set: {
                      endedAt: sql`greatest(${ingestGaps.endedAt}, excluded.ended_at)`,
                      acknowledgedAt: sql`case when excluded.ended_at <= ${ingestGaps.endedAt} then ${ingestGaps.acknowledgedAt} end`,
                    },
                  })
                  .returning({ reason: ingestGaps.reason })
              ),
          ]
        : [];
      await db
        .with(...savedGap)
        .update(ingestStatus)
        .set({ catchUpFrom: null, catchUpReached: null })
        .where(sql`${ingestStatus.catchUpFrom} >= ${from.toISOString()}::timestamptz`);
    });
  }

  openGaps(): Promise<IngestGap[]> {
    return this.run((db) =>
      db
        .select({ from: ingestGaps.startedAt, to: ingestGaps.endedAt, reason: ingestGaps.reason })
        .from(ingestGaps)
        .where(sql`${ingestGaps.acknowledgedAt} is null`)
        .orderBy(ingestGaps.startedAt)
    );
  }

  /** The table the worker fills. Cached: the split does not change while this process runs. */
  private async rosterTable(db: PostgresJsDatabase): Promise<CallerRosterTable> {
    if (this.roster) return this.roster;
    const rows = await db.execute(sql.raw(CALLER_ROSTER_PROBE_SQL));
    const source = profileSource((rows as unknown as CallerRosterProbeRow[])[0]);
    this.roster = source === 'relaydesk_callers' ? relaydeskCallers : callers;
    return this.roster;
  }

  private saveStatus(values: { lastCheckedAt?: SQL; catchUpReached?: Date }): Promise<void> {
    return this.run(async (db) => {
      await db.insert(ingestStatus).values(values).onConflictDoUpdate({ target: ingestStatus.onlyRow, set: values });
    });
  }

  /** A signal whose value the database refuses must not keep the event itself out. A broken rule does, until it is fixed. */
  private async recordSignals(events: readonly IngestEvent[]): Promise<void> {
    try {
      const known = await this.run(async (db) =>
        recordSignals(postgresCallerTables(db, await this.rosterTable(db)), events, this.onFeedChanges)
      );
      this.reportUnknownSignals(events.filter(({ signalId }) => signalId === null || !known.has(signalId)));
      return;
    } catch (err) {
      if (!(err instanceof StoreError) || !err.isRefusedValue) throw err;
      const [event] = events;
      if (events.length === 1 && event) {
        log.error("the database refused an event's signal; the event keeps the Caller its signal already had, if any", {
          externalId: event.externalId,
          code: err.code,
        });
        return;
      }
    }
    for (const event of events) await this.recordSignals([event]);
  }

  /** Once per signal: giving it a row settles the messages after this one too. */
  private reportUnknownSignals(events: readonly IngestEvent[]): void {
    const messages = events.filter(({ raw }) => !isEntry(raw));
    const signalIds = [...new Set(messages.map(({ signalId }) => signalId))].filter((id) => !this.reportedSignals.has(id));
    for (const signalId of signalIds) this.reportedSignals.add(signalId);
    if (signalIds.length === 0) return;
    this.onFeedChanges(signalIds.map((signalId) => ({ kind: 'message_from_unknown', signalId })));
  }

  /** Falls back to one event at a time when a value is refused, so that one bad event cannot block the rest. */
  private async insert(events: readonly IngestEvent[]): Promise<string[]> {
    try {
      return await this.run((db) => insertTogether(db, events));
    } catch (err) {
      if (!(err instanceof StoreError) || !err.isRefusedValue) throw err;
      const [event] = events;
      if (events.length === 1 && event) return this.storeRefused(event, err);
    }
    const storedIds: string[] = [];
    for (const event of events) storedIds.push(...(await this.insert([event])));
    return storedIds;
  }

  private async storeRefused(event: IngestEvent, { code }: StoreError): Promise<string[]> {
    const { externalId, signalId, raw } = event;
    const { storedIds, feed } = await this.run((db) =>
      db.transaction(async (tx) => ({
        storedIds: await insertRefused(tx, event, code),
        feed: await readFeed(tx, await this.rosterTable(tx), signalId),
      }))
    );
    log.error('the database refused an event; stored as failed, without its content', {
      externalId,
      code,
      fields: Object.keys(raw).sort(),
    });
    // Without a new row an overlapping worker stored it, and reports it.
    if (storedIds.length > 0) this.unreportedRefusals.push({ externalId, signalId, ...feed, isEntry: isEntry(raw), code });
    return storedIds;
  }

  private reportRefusals(): void {
    const refusals = this.unreportedRefusals;
    this.unreportedRefusals = [];
    if (refusals.length > 0) this.onRefused(refusals);
  }

  private open(): Connection {
    const client = this.connect();
    return { client, db: drizzle(client) };
  }

  /** Every database call goes through here: bounded in time, and failing only with a StoreError. */
  private async run<Result>(operation: (db: PostgresJsDatabase) => Promise<Result>): Promise<Result> {
    const { client, db } = this.connection;
    const { promise: timedOut, cancel } = rejectAfter(OPERATION_TIMEOUT_MS, () => {
      // Later calls would queue behind the stuck one.
      this.connection = this.open();
      client.end({ timeout: 0 }).catch(() => undefined);
    });
    try {
      return await Promise.race([operation(db), timedOut]);
    } catch (err) {
      throw toStoreError(err);
    } finally {
      cancel();
    }
  }
}

function rejectAfter(ms: number, onTimeout: () => void): { promise: Promise<never>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new StoreError(`the database did not answer within ${ms} ms`, null));
    }, ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/** Stand-in for tests and --dry-run: same contract, gone when the process exits. */
export class MemoryIngestStore implements IngestStore {
  readonly events = new Map<string, IngestEvent>();
  readonly gaps: IngestGap[] = [];
  catchUpFrom: Date | null = null;
  catchUpReached: Date | null = null;
  lastCheckedAt: Date | null = null;

  async findStored(externalIds: readonly string[]): Promise<Map<string, EventIdentity | null>> {
    return new Map(
      externalIds.flatMap((externalId) => {
        const event = this.events.get(externalId);
        return event ? [[externalId, event.raw] as const] : [];
      })
    );
  }

  async insertNew(events: readonly IngestEvent[]): Promise<string[]> {
    const inserted: string[] = [];
    for (const event of events) {
      if (this.events.has(event.externalId)) continue;
      this.events.set(event.externalId, event);
      inserted.push(event.externalId);
    }
    return inserted;
  }

  async loadProgress(): Promise<StoredProgress> {
    const pastTimes = this.timesMs().filter((timeMs) => timeMs <= Date.now());
    const latestOccurredAt = pastTimes.length > 0 ? new Date(Math.max(...pastTimes)) : null;
    return { latestOccurredAt, catchUpFrom: this.catchUpFrom };
  }

  async hasEventAtOrBefore(time: Date): Promise<boolean> {
    return this.timesMs().some((timeMs) => timeMs <= time.getTime());
  }

  async markChecked(): Promise<void> {
    this.lastCheckedAt = new Date();
  }

  async openCatchUp(from: Date): Promise<Date> {
    if (!this.catchUpFrom || from < this.catchUpFrom) this.catchUpFrom = from;
    this.catchUpReached = null;
    return this.catchUpFrom;
  }

  async saveCatchUpProgress(reached: Date): Promise<void> {
    this.catchUpReached = reached;
  }

  async closeCatchUp(_from: Date, gap: IngestGap | null): Promise<void> {
    if (gap) this.gaps.push(gap);
    this.catchUpFrom = null;
    this.catchUpReached = null;
  }

  async openGaps(): Promise<IngestGap[]> {
    return [...this.gaps];
  }

  private timesMs(): number[] {
    return [...this.events.values()].flatMap(({ occurredAt }) => (occurredAt ? [occurredAt.getTime()] : []));
  }
}
