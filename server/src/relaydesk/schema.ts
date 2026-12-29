/**
 * The columns the worker touches in the greenfield schema, whose migrations
 * own the tables (sql/greenfield/, PR #23).
 */
import { boolean, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { RiskLabel } from './callerIdentity.js';
import type { GapReason } from './types.js';

const isoTimestamp = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** The worker never writes `unknown`: an unnamed feed gets no row. A person may. */
export type SignalRisk = RiskLabel | 'unknown';

/** Whole people: every signal of theirs leads to one row. */
export const callers = pgTable('callers', {
  id: uuid('id').primaryKey().defaultRandom(),
  nameKey: text('name_key').unique(),
  displayName: text('display_name').notNull(),
  lastSeenAt: isoTimestamp('last_seen_at').notNull(),
});

/** Which Caller each RelayDesk signal belongs to. Correct a wrong grouping here. */
export const callerSignals = pgTable('caller_signals', {
  signalId: text('signal_id').primaryKey(),
  signalName: text('signal_name').notNull(),
  /** Null means the name carries no label. */
  riskLabel: text('risk_label').$type<SignalRisk>(),
  /** Has no Caller, so nobody can follow it. Every other signal must have one. */
  isTest: boolean('is_test').notNull().default(false),
  callerId: uuid('caller_id'),
  lastSeenAt: isoTimestamp('last_seen_at').notNull(),
});

/** Leaves out `caller_id`, which a trigger fills in from `caller_signals`. */
export const ingestEvents = pgTable('ingest_events', {
  externalId: text('external_id').notNull().unique(),
  occurredAt: isoTimestamp('occurred_at'),
  capturedAt: isoTimestamp('captured_at').notNull().defaultNow(),
  callerLabel: text('caller_label'),
  signalId: text('signal_id'),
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
