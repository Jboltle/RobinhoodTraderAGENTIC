/**
 * The columns the worker touches in the greenfield schema, whose migrations
 * own the tables (sql/greenfield/, PR #23). This repo's own `callers` table is
 * a different one, keyed by Discord author id: see trader/db/schema.ts.
 */
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const isoTimestamp = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const callers = pgTable('callers', {
  id: uuid('id').primaryKey().defaultRandom(),
  relaydeskCallerId: text('relaydesk_caller_id').unique(),
  displayName: text('display_name').notNull(),
  lastSeenAt: isoTimestamp('last_seen_at').notNull(),
});

export const ingestEvents = pgTable('ingest_events', {
  externalId: text('external_id').notNull().unique(),
  occurredAt: isoTimestamp('occurred_at'),
  capturedAt: isoTimestamp('captured_at').notNull().defaultNow(),
  callerId: uuid('caller_id').references(() => callers.id),
  callerLabel: text('caller_label'),
  raw: jsonb('raw').$type<Record<string, unknown>>().notNull(),
});
