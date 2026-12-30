/** The columns the trader touches in the queue tables, whose migrations own them (sql/greenfield/). */
import { integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { Callout } from '../../shared/types.js';
import type { ExitContract } from './judge.js';

const isoTimestamp = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const ingestEvents = pgTable('ingest_events', {
  id: uuid('id').primaryKey(),
  occurredAt: isoTimestamp('occurred_at'),
  capturedAt: isoTimestamp('captured_at').notNull(),
  signalId: text('signal_id'),
  /** The feed's name as sent, risk label included. */
  callerLabel: text('caller_label'),
  callerId: uuid('caller_id'),
  raw: jsonb('raw').$type<unknown>(),
  soldCount: numeric('sold_count', { mode: 'number' }),
  positionCount: numeric('position_count', { mode: 'number' }),
});

export const ingestVerdicts = pgTable('ingest_verdicts', {
  ingestEventId: uuid('ingest_event_id').primaryKey(),
  disposition: text('disposition').$type<'callout' | 'not_callout' | 'failed' | 'missed'>(),
  code: text('code'),
  reason: text('reason'),
  ticker: text('ticker'),
  exitContract: jsonb('exit_contract').$type<ExitContract>(),
  parse: jsonb('parse').$type<Callout>(),
  claimedAt: isoTimestamp('claimed_at'),
  claimedBy: text('claimed_by'),
  processedAt: isoTimestamp('processed_at'),
});

export const accountWork = pgTable(
  'account_work',
  {
    ingestEventId: uuid('ingest_event_id').notNull(),
    accountId: uuid('account_id').notNull(),
    state: text('state').$type<'waiting' | 'done' | 'cancelled' | 'needs_review'>().notNull().default('waiting'),
    claimedBy: text('claimed_by'),
    claimExpiresAt: isoTimestamp('claim_expires_at'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: isoTimestamp('next_attempt_at').notNull().defaultNow(),
    lastError: text('last_error'),
  },
  (table) => [primaryKey({ columns: [table.ingestEventId, table.accountId] })]
);
