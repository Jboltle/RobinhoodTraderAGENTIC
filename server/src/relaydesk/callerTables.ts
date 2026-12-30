import { and, eq, getTableColumns, getTableName, inArray, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import type { CallerTables, Signals } from './callerDirectory.js';
import { callers, callerSignals, ingestEvents, type CallerRosterTable } from './schema.js';
import { ENTRY_EVENT_TYPE } from './types.js';

/** Overlapping workers write the same rows in the same order, so that neither can deadlock the other. */
const inKeyOrder = <Value>(byKey: ReadonlyMap<string, Value>): Value[] =>
  [...byKey].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, value]) => value);

const toRows = (signals: Signals) => inKeyOrder(signals).map((signal) => ({ ...signal, lastSeenAt: sql`now()` }));

export const postgresCallerTables = (db: PostgresJsDatabase, roster: CallerRosterTable = callers): CallerTables => ({
  async readSignals(signalIds) {
    if (signalIds.length === 0) return new Map();
    const { lastSeenAt: _lastSeenAt, ...columns } = getTableColumns(callerSignals);
    const rows = await db.select(columns).from(callerSignals).where(inArray(callerSignals.signalId, [...signalIds]));
    return new Map(rows.map((signal) => [signal.signalId, signal]));
  },

  async readNewestEntryTimes(signalIds) {
    if (signalIds.length === 0) return new Map();
    const rows = await db
      .select({
        signalId: ingestEvents.signalId,
        // A time in the future is a broken one, and would make every later name look old.
        newest: sql<string | null>`max(least(${ingestEvents.occurredAt}, ${ingestEvents.capturedAt}))
          filter (where ${ingestEvents.occurredAt} is not null)`,
      })
      .from(ingestEvents)
      .where(
        and(inArray(ingestEvents.signalId, [...signalIds]), eq(sql`${ingestEvents.raw} ->> 'eventType'`, ENTRY_EVENT_TYPE))
      )
      .groupBy(ingestEvents.signalId);
    return new Map(
      rows.flatMap(({ signalId, newest }) => (signalId && newest ? [[signalId, new Date(newest)] as const] : []))
    );
  },

  async findOrCreateCallers(identities) {
    if (identities.length === 0) return new Map();
    const byName = new Map(identities.map((identity) => [identity.nameKey, identity]));
    const keys = [...byName.keys()];
    // callout-trader keeps people in relaydesk_callers by hand; feeds are signals
    // in caller_signals, not new roster rows (docs/ops/relaydesk-feeds.md).
    if (getTableName(roster) !== 'relaydesk_callers') {
      await db
        .insert(roster)
        .values(inKeyOrder(byName).map(({ nameKey, displayName }) => ({ nameKey, displayName, lastSeenAt: sql`now()` })))
        .onConflictDoNothing({ target: roster.nameKey });
    }
    const rows = await db
      .select({ id: roster.id, nameKey: roster.nameKey, displayName: roster.displayName })
      .from(roster)
      .where(inArray(roster.nameKey, keys));
    return new Map(rows.flatMap(({ nameKey, ...caller }) => (nameKey === null ? [] : [[nameKey, caller] as const])));
  },

  async saveSignals(signals) {
    if (signals.size === 0) return;
    await db
      .insert(callerSignals)
      .values(toRows(signals))
      .onConflictDoUpdate({
        target: callerSignals.signalId,
        set: {
          signalName: sql`excluded.signal_name`,
          riskLabel: sql`excluded.risk_label`,
          isTest: sql`excluded.is_test`,
          lastSeenAt: sql`excluded.last_seen_at`,
        },
      });
  },

  async touchSignals(signals) {
    if (signals.size === 0) return;
    await db
      .insert(callerSignals)
      .values(toRows(signals))
      .onConflictDoUpdate({ target: callerSignals.signalId, set: { lastSeenAt: sql`excluded.last_seen_at` } });
  },

  async touchCallers(callerIds) {
    if (callerIds.length === 0) return;
    const locked = db
      .select({ id: roster.id })
      .from(roster)
      .where(inArray(roster.id, [...callerIds]))
      .orderBy(roster.id)
      .for('no key update');
    await db.update(roster).set({ lastSeenAt: sql`now()` }).where(inArray(roster.id, locked));
  },
});
