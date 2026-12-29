/**
 * The columns the worker touches in the greenfield schema, whose migrations
 * own the tables (sql/greenfield/, PR #23). `ingest_events.caller_id` is left
 * empty: how RelayDesk's signals group into Callers is not decided yet.
 */
import { boolean, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import type { GapReason } from './types.js';

const isoTimestamp = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const ingestEvents = pgTable('ingest_events', {
  externalId: text('external_id').notNull().unique(),
  occurredAt: isoTimestamp('occurred_at'),
  capturedAt: isoTimestamp('captured_at').notNull().defaultNow(),
  callerLabel: text('caller_label'),
  raw: jsonb('raw').$type<Record<string, unknown>>(),
});

/** One row: whether we are still hearing from RelayDesk. */
export const ingestStatus = pgTable('ingest_status', {
  onlyRow: boolean('only_row').primaryKey().default(true),
  lastCheckedAt: isoTimestamp('last_checked_at'),
  catchUpFrom: isoTimestamp('catch_up_from'),
  catchUpReached: isoTimestamp('catch_up_reached'),
});

/** Periods whose events were never read. */
export const ingestGaps = pgTable('ingest_gaps', {
  startedAt: isoTimestamp('started_at').notNull(),
  endedAt: isoTimestamp('ended_at').notNull(),
  reason: text('reason').$type<GapReason>().notNull(),
  acknowledgedAt: isoTimestamp('acknowledged_at'),
});
