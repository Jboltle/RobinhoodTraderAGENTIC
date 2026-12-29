import { getTableColumns, inArray, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import type { CallerTables, Signals } from './callerDirectory.js';
import { callers, callerSignals } from './schema.js';

/** Overlapping workers write the same rows in the same order, so that neither can deadlock the other. */
const inKeyOrder = <Value>(byKey: ReadonlyMap<string, Value>): Value[] =>
  [...byKey].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, value]) => value);

const toRows = (signals: Signals) => inKeyOrder(signals).map((signal) => ({ ...signal, lastSeenAt: sql`now()` }));

export const postgresCallerTables = (db: PostgresJsDatabase): CallerTables => ({
  async readSignals(signalIds) {
    if (signalIds.length === 0) return new Map();
    const { lastSeenAt: _lastSeenAt, ...columns } = getTableColumns(callerSignals);
    const rows = await db.select(columns).from(callerSignals).where(inArray(callerSignals.signalId, [...signalIds]));
    return new Map(rows.map((signal) => [signal.signalId, signal]));
  },

  async findOrCreateCallers(identities) {
    if (identities.length === 0) return new Map();
    const byName = new Map(identities.map((identity) => [identity.nameKey, identity]));
    await db
      .insert(callers)
      .values(inKeyOrder(byName).map(({ nameKey, displayName }) => ({ nameKey, displayName, lastSeenAt: sql`now()` })))
      .onConflictDoNothing({ target: callers.nameKey });
    const rows = await db
      .select({ id: callers.id, nameKey: callers.nameKey })
      .from(callers)
      .where(inArray(callers.nameKey, [...byName.keys()]));
    return new Map(rows.flatMap(({ id, nameKey }) => (nameKey === null ? [] : [[nameKey, id] as const])));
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
          callerId: sql`excluded.caller_id`,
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
      .select({ id: callers.id })
      .from(callers)
      .where(inArray(callers.id, [...callerIds]))
      .orderBy(callers.id)
      .for('no key update');
    await db.update(callers).set({ lastSeenAt: sql`now()` }).where(inArray(callers.id, locked));
  },
});
