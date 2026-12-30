/**
 * Drizzle table definitions mirroring sql/greenfield/, which owns the schema,
 * except for the Discord tables (messages, recaps, tracked_callouts,
 * recap_insights), which only supabase/migrations/ has — drizzle-kit never generates migrations here (`drizzle-kit pull`
 * exists only to verify this file against a live database).
 *
 * camelCase properties map to the snake_case columns, so query results are
 * already shaped like the row types in db.ts. Timestamps use mode 'date' and
 * are converted to ISO strings at the db.ts boundary: postgres-js's raw text
 * form ("2026-09-10 21:07:00+00") is not safely `new Date()`-parseable in
 * every JS engine, while a Date round-trip is.
 *
 * Check constraints and indexes are deliberately omitted — they live in the
 * migrations and nothing here queries by them at the type level.
 */
import {
  boolean,
  date,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

import type { TradingExpansionId } from '../../shared/expansion.js';
import type { Callout, Decision, ExecutionMode, OptionType, ResolvedTradeSettings } from '../../shared/types.js';
import type { ClosedBy, LadderLevel, TrackedFill, TrackedResult } from '../book/ladder.js';
import type { BrokerId } from '../broker/types.js';
import type { MessageDisposition } from '../db.js';
import type { RecapParse, RecapParseStatus } from '../recaps/parser.js';

const isoTimestamp = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const numericAsNumber = (name: string) => numeric(name, { mode: 'number' });

// ---- Per-user and per-account ---------------------------------------------------

/**
 * Identity, one row per person. Created when an invited email's password is
 * first set. The trade settings live on the user's accounts.
 */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull(),
  /** The account the dashboard and Settings show; fk -> accounts in the migration. */
  selectedAccountId: uuid('selected_account_id'),
  updatedAt: isoTimestamp('updated_at').notNull().defaultNow(),
});

/**
 * One real brokerage account with its resolved trade settings. Every user has
 * a direct Robinhood row from the start; connecting Alpaca paper adds
 * one more. Setting defaults mirror TradeSettingsSchema
 * (shared/types.ts).
 */
export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** How we reach the account. */
  adapter: text('adapter').$type<BrokerId>().notNull(),
  /** Product line: options (Robinhood-style callouts) or futures (Stormzy / Mitro, …). */
  expansion: text('expansion').$type<TradingExpansionId>().notNull().default('options'),
  /** Which broker holds it: 'robinhood', 'alpaca-paper', ... */
  institution: text('institution').notNull(),
  /** The broker's own account id; null on a direct Robinhood account. */
  externalAccountId: text('external_account_id'),
  label: text('label').notNull(),
  isPaper: boolean('is_paper').notNull().default(false),
  needsReconnect: boolean('needs_reconnect').notNull().default(false),
  disconnectedAt: isoTimestamp('disconnected_at'),
  /** Ciphertext only (AES-256-GCM under RH_TOKENS_VAULT_KEY); null when not connected. */
  credentials: text('credentials'),
  /** Set with credentials on DBs that enforce accounts_credentials_have_key_version. */
  credentialsKeyVersion: smallint('credentials_key_version'),
  /** Shape depends on `adapter`; validated on read (toAccount in db.ts). */
  adapterData: jsonb('adapter_data').$type<Record<string, unknown>>().notNull().default({}),
  executionMode: text('execution_mode').$type<ExecutionMode>().notNull().default('approval'),
  /** Whether this account may buy. */
  tradingEnabled: boolean('trading_enabled').notNull().default(false),
  /** Null = not chosen yet: nothing is bought until it is. */
  entryPct: numericAsNumber('entry_pct'),
  maxSingleContractPct: numericAsNumber('max_single_contract_pct').notNull().default(5),
  maxTradesPerDay: integer('max_trades_per_day').notNull().default(10),
  cooldownSeconds: numericAsNumber('cooldown_seconds').notNull().default(300),
  allowedTickers: text('allowed_tickers').array().notNull().default([]),
  blockedTickers: text('blocked_tickers').array().notNull().default([]),
  minConfidence: numericAsNumber('min_confidence').notNull().default(0.7),
  regularHoursOnly: boolean('regular_hours_only').notNull().default(true),
  allowRiskyTrades: boolean('allow_risky_trades').notNull().default(false),
  riskyMaxPct: numericAsNumber('risky_max_pct'),
  riskyMaxUsd: numericAsNumber('risky_max_usd'),
  buyUnpricedCallouts: boolean('buy_unpriced_callouts').notNull().default(false),
  slippagePct: numericAsNumber('slippage_pct').notNull().default(5),
  /** `callers.id` values; [] = nobody. */
  followedCallerIds: uuid('followed_caller_ids').array().notNull().default([]),
  maxLossPct: numericAsNumber('max_loss_pct'),
  maxLossUsd: numericAsNumber('max_loss_usd'),
  maxDailyLossPct: numericAsNumber('max_daily_loss_pct'),
  maxDailyLossUsd: numericAsNumber('max_daily_loss_usd'),
  exitMode: text('exit_mode').$type<ResolvedTradeSettings['exitMode']>().notNull().default('caller'),
  /** Null = not chosen yet, like entryPct. */
  closeOrTrimPct: numericAsNumber('close_or_trim_pct'),
  trimLevels: jsonb('trim_levels').$type<ResolvedTradeSettings['trimLevels']>().notNull().default([
    { gainPct: 25, portionPct: 25 },
    { gainPct: 50, portionPct: 25 },
    { gainPct: 75, portionPct: 25 },
    { gainPct: 100, portionPct: 25 },
  ]),
  createdAt: isoTimestamp('created_at').notNull().defaultNow(),
  updatedAt: isoTimestamp('updated_at').notNull().defaultNow(),
});

/** Per-account decision audit log; one row per callout per account. */
export const trades = pgTable('trades', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  accountId: uuid('account_id')
    .notNull()
    .references(() => accounts.id),
  /**
   * What the row is about when no RelayDesk event is: the Discord message id, or
   * a Max Loss or own-target key. Exactly one of this and `ingestEventId` is set.
   */
  messageId: text('system_key'),
  /** The RelayDesk event behind the trade, and whose event it was. */
  ingestEventId: uuid('ingest_event_id'),
  callerId: uuid('caller_id'),
  kind: text('kind').$type<Decision['kind']>().notNull(),
  code: text('code').$type<Decision['code']>(),
  reason: text('reason').notNull(),
  ticker: text('ticker'),
  action: text('action').$type<Decision['action']>(),
  orderPayload: jsonb('order_payload').$type<Decision['order']>(),
  /**
   * Our id for the order, given to the broker when sending. Set when the row is
   * inserted and never in an update: it is a key, and changing one locks the row
   * against the sales that point at it.
   */
  clientOrderId: text('client_order_id').notNull().default(sql`gen_random_uuid()`),
  sentAt: isoTimestamp('sent_at'),
  /** Two good lookups found no trace of a `sending` order. It may still turn up. */
  notFoundAt: isoTimestamp('not_found_at'),
  /** The broker could not say what became of a `sending` order. */
  needsReviewAt: isoTimestamp('needs_review_at'),
  approvedAt: isoTimestamp('approved_at'),
  timestamp: isoTimestamp('timestamp').notNull().defaultNow(),
});

/** The purchases a sale takes its contracts from. */
export const exitLots = pgTable(
  'exit_lots',
  {
    exitTradeId: uuid('exit_trade_id')
      .notNull()
      .references(() => trades.id, { onDelete: 'cascade' }),
    entryTradeId: uuid('entry_trade_id')
      .notNull()
      .references(() => trades.id, { onDelete: 'cascade' }),
    quantity: numericAsNumber('quantity').notNull(),
    gainPcts: numeric('gain_pcts').array(),
  },
  (table) => [primaryKey({ columns: [table.exitTradeId, table.entryTradeId] })]
);

/** A user's password hash. Replacing it writes a new id, which ends the old one's sessions. */
export const userPasswords = pgTable('user_passwords', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  passwordHash: text('password_hash').notNull(),
  setAt: isoTimestamp('set_at').notNull().defaultNow(),
});

/** One signed-in browser, keyed by the SHA-256 of its bearer token. */
export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** The password the session was started with. */
  passwordId: uuid('password_id')
    .notNull()
    .references(() => userPasswords.id, { onDelete: 'cascade' }),
  createdAt: isoTimestamp('created_at').notNull().defaultNow(),
  expiresAt: isoTimestamp('expires_at').notNull(),
});

// ---- Shared data ----------------------------------------------------------------

/**
 * Raw Discord archive + processing outcome, one row per captured message.
 * The Listener (server/listener) writes the capture columns; the trader's
 * poller writes only disposition/parse/processed_at. A Callout is a row whose
 * disposition says so — parse present iff disposition = 'callout' (check
 * constraint in the migration).
 */
export const messages = pgTable('messages', {
  id: text('id').primaryKey(),
  channelId: text('channel_id').notNull(),
  channelName: text('channel_name'),
  authorId: text('author_id').notNull(),
  authorName: text('author_name').notNull(),
  authorIsBot: boolean('author_is_bot').notNull().default(false),
  /** Raw text + attachment URLs. Embeds are flattened at read, never stored in. */
  content: text('content').notNull().default(''),
  embeds: jsonb('embeds').$type<Record<string, unknown>[]>().notNull().default([]),
  attachments: jsonb('attachments').$type<Record<string, unknown>[]>().notNull().default([]),
  raw: jsonb('raw').$type<Record<string, unknown>>().notNull().default({}),
  sentAt: isoTimestamp('sent_at').notNull(),
  editedAt: isoTimestamp('edited_at'),
  capturedAt: isoTimestamp('captured_at').notNull().defaultNow(),
  deletedAt: isoTimestamp('deleted_at'),
  /** Null until the poller has judged the row. */
  disposition: text('disposition').$type<MessageDisposition>(),
  parse: jsonb('parse').$type<Callout>(),
  processedAt: isoTimestamp('processed_at'),
  /** Poller claim: set by the instance handling the row, cleared once processed. */
  claimedAt: isoTimestamp('claimed_at'),
  /** Instance id of the last poller to claim the row (kept after processing). */
  claimedBy: text('claimed_by'),
});

const callerTable = (name: string) =>
  pgTable(name, {
    /** What accounts store in followed_caller_ids. */
    id: uuid('id').primaryKey().defaultRandom(),
    /** Null for a Caller known only from RelayDesk. */
    discordAuthorId: text('discord_author_id'),
    displayName: text('display_name').notNull(),
    avatarUrl: text('avatar_url'),
    lastSeenAt: isoTimestamp('last_seen_at').notNull(),
  });

/** The Caller roster: one row per person whose callouts can be followed. */
export const callers = callerTable('callers');

/**
 * The same roster where it was renamed by hand, with a Discord-shaped `callers`
 * put in its place. Read when it exists (callerRoster in db.ts).
 */
export const renamedCallers = callerTable('relaydesk_callers');

/** Raw daily-recap posts + cached parse (raw-first: content re-parses freely). */
export const recaps = pgTable('recaps', {
  messageId: text('message_id').primaryKey(),
  channelId: text('channel_id').notNull(),
  postedAt: isoTimestamp('posted_at').notNull(),
  /** ISO trading day from the recap header; null for non-recap channel posts. */
  recapDate: date('recap_date'),
  content: text('content').notNull(),
  contentHash: text('content_hash').notNull(),
  parse: jsonb('parse').$type<RecapParse>(),
  parseStatus: text('parse_status').$type<RecapParseStatus>().notNull(),
  parserVersion: integer('parser_version').notNull().default(0),
});

/**
 * The tracked-callout book: one row per Caller entry, keyed by the opening
 * Buy's message id. Shape mirrors TrackedPosition (book/ladder.ts).
 */
export const trackedCallouts = pgTable('tracked_callouts', {
  messageId: text('message_id').primaryKey(),
  authorId: text('author_id').notNull(),
  ticker: text('ticker').notNull(),
  optionType: text('option_type').$type<OptionType>().notNull(),
  strike: numericAsNumber('strike').notNull(),
  expiration: date('expiration').notNull(),
  entryPrice: numericAsNumber('entry_price'),
  nominalQty: integer('nominal_qty').notNull().default(0),
  openedAt: isoTimestamp('opened_at').notNull(),
  closedAt: isoTimestamp('closed_at'),
  closedBy: text('closed_by').$type<ClosedBy>(),
  exitPrice: numericAsNumber('exit_price'),
  lastMark: numericAsNumber('last_mark'),
  lastMarkAt: isoTimestamp('last_mark_at'),
  highestPct: numericAsNumber('highest_pct'),
  highestPrice: numericAsNumber('highest_price'),
  ladder: jsonb('ladder').$type<LadderLevel[]>().notNull().default([]),
  fills: jsonb('fills').$type<TrackedFill[]>().notNull().default([]),
  result: text('result').$type<TrackedResult>(),
});

/** Cached LLM narration per recap window. */
export const recapInsights = pgTable('recap_insights', {
  windowDays: integer('window_days').primaryKey(),
  generatedAt: isoTimestamp('generated_at').notNull(),
  content: text('content').notNull(),
});

/** An account's exceptions for one Caller. Null means the account's own setting, 0 means off. */
export const callerSettings = pgTable(
  'caller_settings',
  {
    accountId: uuid('account_id').notNull(),
    callerId: uuid('caller_id').notNull(),
    entryPct: numericAsNumber('entry_pct'),
    maxSingleContractPct: numericAsNumber('max_single_contract_pct'),
    exitMode: text('exit_mode').$type<ResolvedTradeSettings['exitMode']>(),
    trimLevels: jsonb('trim_levels').$type<ResolvedTradeSettings['trimLevels']>(),
    closeOrTrimPct: numericAsNumber('close_or_trim_pct'),
    maxLossPct: numericAsNumber('max_loss_pct'),
    maxLossUsd: numericAsNumber('max_loss_usd'),
    cooldownSeconds: numericAsNumber('cooldown_seconds'),
    allowRiskyTrades: boolean('allow_risky_trades'),
    riskyMaxPct: numericAsNumber('risky_max_pct'),
    riskyMaxUsd: numericAsNumber('risky_max_usd'),
    /** Not an exception: every callout from this Caller counts as risky. */
    alwaysRisky: boolean('always_risky').notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.callerId] })]
);

/** The invite list: an email here gets its users row when its password is first set. */
export const allowedEmails = pgTable('allowed_emails', {
  email: text('email').primaryKey(),
  addedAt: isoTimestamp('added_at').notNull().defaultNow(),
});

/**
 * Whether an account has a connection of record: what the account list shows
 * and what the pipeline fans out over. One rule for every adapter: not
 * disconnected, not refused by its broker (needs reconnect), and holding its own
 * credentials.
 */
export const CONNECTED = sql<boolean>`(${accounts.disconnectedAt} is null and not ${accounts.needsReconnect} and ${accounts.credentials} is not null)`;
