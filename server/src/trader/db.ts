/**
 * The only place in the codebase that talks to the database.
 *
 * Every query runs through Drizzle over one direct Postgres connection
 * (SUPABASE_DB_URL), sign-in included: accounts, invites and sessions are rows
 * here like everything else.
 *
 * Settings, trades and broker credentials belong to an account (a user holds
 * one or more). Every method that touches them takes `accountId` as its first
 * argument, so a caller cannot forget to scope a query. The shared-data and
 * auth methods are grouped separately below and are the only ones without it.
 *
 * The connection authenticates as the database owner and is not subject to
 * RLS, so RLS is not what scopes these queries. This module is.
 *
 * Schema is owned by supabase/migrations/ and mirrored for the type system in
 * ./db/schema.ts — reconcile all three when it changes. Notable shape:
 *   users               who can sign in: id, email and the account the
 *                       dashboard shows (selected_account_id)
 *   accounts            one row per brokerage account, fk -> users: how it is
 *                       reached (adapter, adapter_data), its credentials as
 *                       ciphertext, and its trade settings as typed columns
 *                       (defaults mirror TradeSettingsSchema). One direct
 *                       Robinhood account per user, created at first sign-in
 *   sessions            signed-in browsers by token hash, fk -> users
 *   trades              per-account decision audit log, fk -> accounts and
 *                       users; one row per account per message
 *   messages            raw Discord archive written by the Listener
 *                       (server/listener) + the trader's verdict columns
 *                       (disposition/parse/processed_at); the poller's work
 *                       queue AND the feed source
 *   callers / recaps / recap_insights   shared, no user scope
 *   allowed_emails      invite list: an email here gets its users row at first
 *                       sign-in
 */
import { and, asc, count, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';

import { config } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';
import {
  TERMINAL_ORDER_STATES,
  TradeSettingsSchema,
  defaultSettings,
  type Callout,
  type Decision,
  type ExecutionMode,
  type OptionContract,
  type ResolvedTradeSettings,
  type SubmittedOrder,
  type TradeSettings,
} from '../shared/types.js';
import {
  EmbedLike,
  MAX_CONTENT_LENGTH,
  assembleMessageText,
  truncateSafe,
} from '../shared/embedText.js';
import type { TrackedPosition } from './book/ladder.js';
import type { AccountRow } from './broker/types.js';
import { hashSessionToken } from './credentials.js';
import {
  accounts,
  allowedEmails,
  callers,
  messages,
  recapInsights,
  recaps,
  sessions,
  trackedCallouts,
  trades,
  users,
} from './db/schema.js';
import { realizedOptionPnl } from './dailyLoss.js';
import { applyStartupSchema } from './db/startupSchema.js';
import { openOptionLots, type LotRow, type OpenOptionLot } from './lots.js';
import { decryptTokens, encryptTokens } from './robinhood/tokenCrypto.js';
import type { RecapParse, RecapParseStatus } from './recaps/parser.js';
import type { PersistedState } from './robinhood/types.js';
import type { SnapTradeAdapterData } from './broker/types.js';

const log = createLogger('trader:db');

/** Legacy SnapTrade sync rows; kept for SQL tests until old rows are migrated off `snaptrade`. */
export interface SnapTradeAccountRow {
  readonly externalAccountId: string;
  readonly institution: string;
  readonly label: string;
  readonly isPaper: boolean;
  readonly needsReconnect: boolean;
  readonly adapterData: SnapTradeAdapterData;
}

/**
 * The trader's verdict on a captured Message. Null on the row means the poller
 * has not judged it yet. A Callout IS a message with disposition 'callout' —
 * the check constraint keeps `parse` present exactly then.
 */
export type MessageDisposition = 'callout' | 'not_callout' | 'failed' | 'missed' | 'recap';

/**
 * Legacy wire alias of MessageDisposition on the feed API, kept so the client
 * needs no changes: callout→parsed, missed→skipped, the rest map one-to-one.
 */
export type CalloutFeedStatus = 'parsed' | 'not_callout' | 'failed' | 'skipped';

const FEED_STATUS: Record<Exclude<MessageDisposition, 'recap'>, CalloutFeedStatus> = {
  callout: 'parsed',
  not_callout: 'not_callout',
  failed: 'failed',
  missed: 'skipped',
};

/** A feed item: a judged message row trimmed to the shape the dashboard reads. */
export interface StoredCallout {
  readonly messageId: string;
  readonly channelId: string;
  readonly channelName: string | null;
  /** '' only on rows migrated from before Caller Following existed. */
  readonly authorId: string | null;
  readonly authorName: string;
  /** Flattened at read: raw text + embed text, one field for display/search. */
  readonly content: string;
  readonly timestamp: string;
  readonly embeds: readonly Record<string, unknown>[];
  readonly parse: Callout | null;
  readonly parseStatus: CalloutFeedStatus;
}

/** An unprocessed `messages` row, as the poller consumes it. */
export interface PendingMessage {
  readonly messageId: string;
  readonly channelId: string;
  readonly channelName: string | null;
  readonly authorId: string;
  readonly authorName: string;
  /** Recovered from the raw snapshot (raw.author.avatar_url); null when absent. */
  readonly authorAvatarUrl: string | null;
  /** Raw text + attachment URLs, exactly as the Listener stored it. */
  readonly content: string;
  readonly embeds: readonly Record<string, unknown>[];
  readonly sentAt: string;
  readonly deletedAt: string | null;
  /** Non-null only on crash replay: the verdict was written but the row was never marked processed. */
  readonly disposition: MessageDisposition | null;
  /** The message this one replies to (raw.reference_id); null when it is not a reply. */
  readonly replyToMessageId: string | null;
}

/** A judged callout and who posted it: the card a reply can point at. */
export interface CalloutCard {
  readonly authorId: string;
  readonly parse: Callout;
}

/** A row in the shared `callers` table: one Caller (Discord author) in the roster. */
export interface Caller {
  readonly authorId: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly lastSeenAt: string;
}

/** A row in the shared `recaps` table: raw daily-recap post plus the cached parse. */
export interface StoredRecap {
  readonly messageId: string;
  readonly channelId: string;
  readonly postedAt: string;
  /** ISO trading day from the recap header; null for non-recap channel posts. */
  readonly recapDate: string | null;
  readonly content: string;
  readonly contentHash: string;
  readonly parse: RecapParse | null;
  readonly parseStatus: RecapParseStatus;
  readonly parserVersion: number;
}

/** Enough of a recaps row to decide whether a fetched message needs a re-save. */
export interface StoredRecapMeta {
  readonly messageId: string;
  readonly contentHash: string;
  readonly parserVersion: number;
}

export interface StoredRecapInsight {
  readonly windowDays: number;
  readonly generatedAt: string;
  readonly content: string;
}

/** The state a pending-approval row moves to once the user acts on it. */
export interface ApprovalOutcome {
  readonly kind: Extract<Decision['kind'], 'submitted' | 'execution_failed' | 'rejected'>;
  readonly code: Decision['code'];
  readonly reason: string;
  /** The submitted order for 'submitted'; the unchanged sized order otherwise. */
  readonly order: Decision['order'];
  readonly approvedAt: string;
}

/** A user identified by a live session token. */
export interface AuthUser {
  readonly id: string;
  readonly email: string | null;
}

/** A live session: its user and the account that user's dashboard and Settings show. */
export interface AuthSession {
  readonly user: AuthUser;
  /**
   * The account the user selected, or their oldest usable one when that
   * selection is gone or its row cannot be read. Never another user's. Null
   * only for a user with no usable account at all.
   */
  readonly account: AccountRow | null;
}

/** One of a user's accounts, with what the account menu shows about it. */
export interface AccountListing {
  readonly account: AccountRow;
  /** Has a connection of record (CONNECTED): the test listConnectedAccounts fans out by. */
  readonly connected: boolean;
  readonly executionMode: ExecutionMode;
  /** Null = follows every Caller. */
  readonly followedCallerIds: readonly string[] | null;
}

/**
 * An account whose row cannot be read: its adapter_data is not what its
 * adapter needs. Listed so it does not vanish; never selected or acted on.
 */
export interface UnusableAccount {
  readonly id: string;
  readonly label: string;
  readonly institution: string;
  readonly isPaper: boolean;
}

export interface AccountListings {
  /** Oldest first. */
  readonly accounts: AccountListing[];
  readonly unusable: UnusableAccount[];
}

/** What one SnapTrade sync did to a user's accounts. */
export interface SnapTradeSyncCounts {
  readonly added: number;
  /** Accounts already here that SnapTrade still lists. */
  readonly updated: number;
  /** Accounts SnapTrade no longer lists, marked disconnected by this sync. */
  readonly disconnected: number;
}

/** A placed order whose broker state is not yet terminal, with the account that placed it. */
export interface OpenOrderRow {
  readonly accountId: string;
  readonly decision: Decision;
}

export interface TraderDb {
  // ---- Per-account: accountId always first -----------------------------------

  getSettings(accountId: string): Promise<ResolvedTradeSettings>;
  saveSettings(accountId: string, settings: TradeSettings): Promise<ResolvedTradeSettings>;

  listDecisions(accountId: string, limit: number): Promise<Decision[]>;
  /** Filled option buys this account still holds, minus the sells that name them. */
  listOpenOptionLots(accountId: string): Promise<OpenOptionLot[]>;
  /** Realized option P&L on sells filled since `since`, from the lot ledger. Negative is a loss. */
  realizedOptionPnlSince(accountId: string, since: Date): Promise<number>;
  recordDecision(accountId: string, decision: Decision): Promise<void>;
  /**
   * Move a pending-approval row to its post-approval state, in place.
   *
   * Scoped to `kind = 'pending_approval'` so it doubles as a compare-and-set:
   * returns false when the row is already gone or already resolved, which is
   * what stops a double-click from submitting the same order twice.
   */
  resolvePendingApproval(
    accountId: string,
    messageId: string,
    outcome: ApprovalOutcome
  ): Promise<boolean>;
  /** Decisions for the given callouts, keyed by message id. */
  decisionsByMessageId(accountId: string, messageIds: readonly string[]): Promise<Map<string, Decision>>;
  /**
   * Replace the stored order on one decision row: the fill monitor's write.
   * Keyed like recordDecision's uniqueness, so it reaches synthetic rows
   * (max_loss_exit) as well as callout-driven ones.
   */
  updateOrder(accountId: string, messageId: string, order: SubmittedOrder): Promise<void>;
  /**
   * A hash of everything this account's feed page (listCallouts(limit) joined
   * with its decisions) is built from: equal versions mean an identical
   * page. Computed in the database, so only the hash crosses the wire.
   */
  feedVersion(accountId: string, limit: number): Promise<string>;

  /** Submitted orders since `since` — the daily cap counter. */
  countSubmittedSince(accountId: string, since: Date): Promise<number>;
  /** When this account last submitted an order for `ticker`; null if never. */
  lastSubmittedAt(accountId: string, ticker: string): Promise<Date | null>;

  getBrokerTokens(accountId: string): Promise<PersistedState | null>;
  saveBrokerTokens(accountId: string, state: PersistedState): Promise<void>;
  /** Disconnect: the stored credentials go, the account, its settings and its trades stay. */
  deleteBrokerTokens(accountId: string): Promise<void>;

  // ---- Shared data: not account-scoped ---------------------------------------

  /** Accounts with a connection of record — the pipeline's fan-out set. */
  listConnectedAccounts(): Promise<AccountRow[]>;
  /**
   * Every account's placed orders since `since` whose broker state is not yet
   * terminal: the fill monitor's work list. Cross-account by design (one sweep
   * serves everyone); each row carries the account that placed it.
   */
  listOpenOrders(since: Date): Promise<OpenOrderRow[]>;

  /** The poller's work queue: unjudged rows, oldest first. */
  listUnprocessedMessages(limit: number): Promise<PendingMessage[]>;
  /** Record the pipeline's verdict on a message. `parse` only for 'callout'. */
  setMessageDisposition(
    messageId: string,
    disposition: MessageDisposition,
    parse: Callout | null
  ): Promise<void>;
  /**
   * Atomically take ownership of an unprocessed row for `instanceId`. True
   * when this instance may handle it: unclaimed, already ours, or claimed
   * before `staleBefore` by an instance that never finished. False means
   * another live instance owns it — do not fan out.
   */
  claimMessage(messageId: string, instanceId: string, staleBefore: Date): Promise<boolean>;
  /** Instance currently holding the claim on a row, for diagnostics. */
  getMessageClaimant(messageId: string): Promise<string | null>;
  /** Take the row off the work queue once fully handled (fan-out included). */
  markMessageProcessed(messageId: string): Promise<void>;
  /**
   * Call `onMessage` whenever the Listener commits a row, and again after the
   * listening connection reconnects, since rows committed during the gap
   * notified nobody. Resolves whether a probe sent through the pool came
   * back: transaction-mode pooling accepts LISTEN but never delivers.
   */
  listenForMessages(onMessage: () => void): Promise<boolean>;

  /** The feed: judged messages (recaps excluded), newest first. */
  listCallouts(limit: number): Promise<StoredCallout[]>;
  /**
   * The Caller's buy callouts in `ticker` sent before `before`, newest first:
   * the entries a ticker-only exit ("out of NBIS") can be closing.
   */
  listCallerEntries(authorId: string, ticker: string, before: Date, limit: number): Promise<Callout[]>;
  /** The stored callout for one message, with its author; null unless it was judged a callout. */
  getMessageParse(messageId: string): Promise<CalloutCard | null>;

  /** Insert a Caller or refresh their display name/avatar/last-seen. */
  upsertCaller(caller: Caller): Promise<void>;
  listCallers(): Promise<Caller[]>;

  saveRecap(recap: StoredRecap): Promise<void>;
  /** Hash + parser version for the given message ids, for sweep upsert decisions. */
  listRecapMetas(messageIds: readonly string[]): Promise<Map<string, StoredRecapMeta>>;
  /** Daily recaps (rows with a recap_date) on or after `sinceDate` (ISO date). */
  listRecapsSince(sinceDate: string): Promise<StoredRecap[]>;
  latestRecapPostedAt(): Promise<string | null>;
  /** Rows whose cached parse predates `version` — re-parsed from raw at sweep. */
  listRecapsWithStaleParse(version: number): Promise<StoredRecap[]>;

  getRecapInsight(windowDays: number): Promise<StoredRecapInsight | null>;
  saveRecapInsight(insight: StoredRecapInsight): Promise<void>;

  /**
   * Open a tracked callout. A second open for the same message (crash replay)
   * is dropped, so a row's marks and fills are never reset.
   */
  openTrackedCallout(position: TrackedPosition): Promise<void>;
  /** Write a tracked position back in full (marks, ladder, fills, close). */
  saveTrackedCallout(position: TrackedPosition): Promise<void>;
  /** The book monitor's work list: open positions, oldest first. */
  listTrackedOpen(): Promise<TrackedPosition[]>;
  /** The Caller's newest open entry in this exact contract; what their exit closes. */
  findTrackedOpen(authorId: string, ticker: string, option: OptionContract): Promise<TrackedPosition | null>;
  /** Closed positions, newest close first; `since` null = all of them. */
  listTrackedClosedSince(since: Date | null): Promise<TrackedPosition[]>;

  // ---- Auth ------------------------------------------------------------------

  /**
   * The user a sign-in names: the one with this email, created on the spot,
   * with their Robinhood account, when the email is on the invite list. Null
   * when it is neither.
   */
  userForSignIn(email: string): Promise<AuthUser | null>;
  /** AuthSession.account for a user known by id rather than by token (the CLI scripts). */
  getSelectedAccount(userId: string): Promise<AccountRow | null>;
  /** Every account the user owns. Never another user's. */
  listAccounts(userId: string): Promise<AccountListings>;
  /**
   * Make one of the user's own accounts the one their dashboard and Settings
   * show. False, with nothing written, when `accountId` is not an account of
   * theirs. Which accounts trade is unaffected: that is listConnectedAccounts.
   */
  selectAccount(userId: string, accountId: string): Promise<boolean>;
  /**
   * Make the user's SnapTrade accounts match `found`, what SnapTrade lists as
   * able to take orders right now. Safe to repeat.
   *
   * A new account copies the settings and followed Callers of
   * `settingsFromAccountId` (one of the user's own), except that it starts in
   * approval mode whatever that account is in. An account already here keeps
   * its settings; one that was disconnected and is listed again comes back in
   * approval mode. One that is no longer listed is marked disconnected, never
   * deleted: its trades point at it. Accounts of other adapters are untouched.
   */
  syncSnapTradeAccounts(
    userId: string,
    settingsFromAccountId: string,
    found: readonly SnapTradeAccountRow[]
  ): Promise<SnapTradeSyncCounts>;
  /**
   * Attach the deployment's Alpaca paper account to this user, copying settings
   * from `settingsFromAccountId`. Idempotent on the same external account id.
   */
  ensureAlpacaPaperAccount(
    userId: string,
    settingsFromAccountId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string }
  ): Promise<AccountRow>;
  /**
   * Attach a futures expansion account (Alpaca paper or live keys), copying
   * settings from `settingsFromAccountId`. Idempotent on the logical external id.
   */
  ensureFuturesTradingAccount(
    userId: string,
    settingsFromAccountId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string; readonly isPaper: boolean }
  ): Promise<AccountRow>;
  /** Start a session for `token` (only its hash is stored), ending at `expiresAt`. */
  createSession(userId: string, token: string, expiresAt: Date): Promise<void>;
  /** End the session for `token`, if it exists. */
  deleteSession(token: string): Promise<void>;
  findUserByEmail(email: string): Promise<AuthUser | null>;
  /**
   * Resolve a bearer token to its user and their selected account, in one
   * query; null when unknown or expired.
   */
  verifyAccessToken(token: string): Promise<AuthSession | null>;
}

/** Notified by the Listener's insert (server/listener/src/listener/db.py). */
const MESSAGES_CHANNEL = 'messages_captured';
/** How long the startup probe gets to come back before notifications are written off. */
const LISTEN_PROBE_TIMEOUT_MS = 5000;

function connect(options: { max?: number } = {}): postgres.Sql {
  const { hostname } = new URL(config.supabaseDbUrl);
  const plaintext =
    /^(localhost|127\.0\.0\.1|host\.docker\.internal)$/i.test(hostname) ||
    hostname.endsWith('.railway.internal');
  return postgres(config.supabaseDbUrl, {
    prepare: false,
    ssl: plaintext ? false : 'require',
    // Pooler startups can omit public; unqualified "accounts" then
    // fails as relation-not-exist and Drizzle reports only the SQL.
    connection: { options: '-c search_path=public' },
    ...options,
  });
}

/** Apply the additive schema changes in db/startupSchema.ts, on a short-lived connection. */
export async function ensureTraderSchema(): Promise<void> {
  const client = connect({ max: 1 });
  try {
    await applyStartupSchema(client);
  } finally {
    await client.end({ timeout: 5 });
  }
}

export function createTraderDb(): TraderDb {
  // prepare: false keeps the connection usable behind a transaction-mode
  // pooler, should one ever sit in front of the database.
  // Remote URLs often omit sslmode; TLS is required anyway, and 'require' does
  // not verify the certificate (Railway's Postgres serves a self-signed one).
  // TLS stays off for local Postgres, which has none, and on Railway's private
  // network, which WireGuard already encrypts. (The Bun-era leak that first
  // forced this is in docs/reports/2026-10-20-bun-tls-upgrade-leak.md.)
  const client = connect();
  return new DrizzleTraderDb(drizzle(client), client);
}

// =============================================================================
// Implementation
// =============================================================================

class DrizzleTraderDb implements TraderDb {
  constructor(
    private readonly db: PostgresJsDatabase,
    private readonly client: postgres.Sql
  ) {}

  async getSettings(accountId: string): Promise<ResolvedTradeSettings> {
    const [row] = await this.db
      .select(accountColumns)
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1);
    // An account row always exists for a signed-in user; one that was removed
    // by hand falls back to the schema defaults (approval, following no one)
    // rather than an error.
    return row ? toSettings(row) : defaultSettings();
  }

  async saveSettings(accountId: string, settings: TradeSettings): Promise<ResolvedTradeSettings> {
    const payload = TradeSettingsSchema.parse(settings);
    await this.db.update(accounts).set(payload).where(eq(accounts.id, accountId));
    return payload;
  }

  async listOpenOptionLots(accountId: string): Promise<ReturnType<typeof openOptionLots>> {
    return openOptionLots(await this.lotRows(accountId));
  }

  async realizedOptionPnlSince(accountId: string, since: Date): Promise<number> {
    return realizedOptionPnl(await this.lotRows(accountId), since);
  }

  private async lotRows(accountId: string): Promise<LotRow[]> {
    const rows = await this.db
      .select({
        id: trades.id,
        messageId: trades.messageId,
        action: trades.action,
        authorId: messages.authorId,
        at: trades.timestamp,
        order: trades.orderPayload,
      })
      .from(trades)
      .leftJoin(messages, eq(messages.id, trades.messageId))
      .where(eq(trades.accountId, accountId));
    return rows.map((row) => ({
      id: row.id,
      messageId: row.messageId,
      action: row.action,
      authorId: row.authorId,
      at: row.at.toISOString(),
      order: row.order,
    }));
  }

  async listDecisions(accountId: string, limit: number): Promise<Decision[]> {
    const rows = await this.db
      .select()
      .from(trades)
      .where(eq(trades.accountId, accountId))
      .orderBy(desc(trades.timestamp))
      .limit(limit);
    return rows.map(toDecision);
  }

  async recordDecision(accountId: string, decision: Decision): Promise<void> {
    // Backstop for the poller claim: one decision per account per message
    // (trades_account_message_uidx) — a second write for the same pair is
    // dropped. user_id is the account's owner, read in the same statement.
    await this.db.insert(trades).values({
      userId: sql`(select ${accounts.userId} from ${accounts} where ${accounts.id} = ${accountId})`,
      accountId,
      messageId: decision.messageId,
      kind: decision.kind,
      code: decision.code,
      reason: decision.reason,
      ticker: decision.ticker,
      action: decision.action,
      orderPayload: decision.order,
      timestamp: new Date(decision.at),
    }).onConflictDoNothing({ target: [trades.accountId, trades.messageId] });
  }

  async resolvePendingApproval(
    accountId: string,
    messageId: string,
    outcome: ApprovalOutcome
  ): Promise<boolean> {
    const updated = await this.db
      .update(trades)
      .set({
        kind: outcome.kind,
        code: outcome.code,
        reason: outcome.reason,
        orderPayload: outcome.order,
        approvedAt: new Date(outcome.approvedAt),
      })
      .where(
        and(
          eq(trades.accountId, accountId),
          eq(trades.messageId, messageId),
          eq(trades.kind, 'pending_approval')
        )
      )
      .returning({ messageId: trades.messageId });
    return updated.length > 0;
  }

  async updateOrder(accountId: string, messageId: string, order: SubmittedOrder): Promise<void> {
    await this.db
      .update(trades)
      .set({ orderPayload: order })
      .where(and(eq(trades.accountId, accountId), eq(trades.messageId, messageId)));
  }

  async listOpenOrders(since: Date): Promise<OpenOrderRow[]> {
    // Placed orders only (an orderId exists), state not terminal. The jsonb
    // reads stay in SQL so a thousand historical rows never cross the wire.
    const terminal = [...TERMINAL_ORDER_STATES];
    const rows = await this.db
      .select()
      .from(trades)
      .where(
        and(
          inArray(trades.kind, ['submitted', 'max_loss_exit']),
          gte(trades.timestamp, since),
          sql`${trades.orderPayload} ->> 'orderId' is not null`,
          sql`lower(coalesce(${trades.orderPayload} ->> 'status', '')) not in ${terminal}`
        )
      )
      .orderBy(asc(trades.timestamp));
    return rows.map((row) => ({ accountId: row.accountId, decision: toDecision(row) }));
  }

  async decisionsByMessageId(
    accountId: string,
    messageIds: readonly string[]
  ): Promise<Map<string, Decision>> {
    if (messageIds.length === 0) return new Map();
    const rows = await this.db
      .select()
      .from(trades)
      .where(and(eq(trades.accountId, accountId), inArray(trades.messageId, [...messageIds])))
      .orderBy(asc(trades.timestamp));
    // Ascending order means the last write for a message id wins, which is the
    // newest outcome — a retried message shows its final state.
    return new Map(rows.map((row) => [row.messageId, toDecision(row)]));
  }

  async feedVersion(accountId: string, limit: number): Promise<string> {
    // Same rows, filter and order as listCallouts, hashing every column the
    // feed shows (content and embeds change on Discord embed unfurls without
    // edited_at moving), plus the account's trades rows for those messages.
    const [row] = await this.db.execute<{ version: string }>(sql`
      with feed as (
        select id, channel_id, channel_name, author_id, author_name, content, embeds,
               sent_at, disposition, parse
          from messages
         where disposition is not null and disposition <> 'recap'
         order by sent_at desc
         limit ${limit}
      )
      select md5(concat_ws('#',
        ${accountId}::text,
        (select string_agg(md5(feed::text), ',' order by sent_at desc, id) from feed),
        (select string_agg(md5(t::text), ',' order by t.timestamp, t.id)
           from trades t
          where t.account_id = ${accountId} and t.message_id in (select id from feed))
      )) as version
    `);
    return row!.version;
  }

  async countSubmittedSince(accountId: string, since: Date): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(trades)
      .where(
        and(eq(trades.accountId, accountId), eq(trades.kind, 'submitted'), gte(trades.timestamp, since))
      );
    return row?.value ?? 0;
  }

  async lastSubmittedAt(accountId: string, ticker: string): Promise<Date | null> {
    const [row] = await this.db
      .select({ timestamp: trades.timestamp })
      .from(trades)
      .where(
        and(
          eq(trades.accountId, accountId),
          eq(trades.kind, 'submitted'),
          eq(trades.ticker, ticker.toUpperCase())
        )
      )
      .orderBy(desc(trades.timestamp))
      .limit(1);
    return row?.timestamp ?? null;
  }

  async getBrokerTokens(accountId: string): Promise<PersistedState | null> {
    const [row] = await this.db
      .select({ credentials: accounts.credentials })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1);
    if (!row?.credentials) return null;
    const blob = Buffer.from(row.credentials, 'base64');
    return JSON.parse(decryptTokens(blob, config.rhTokensVaultKey)) as PersistedState;
  }

  async saveBrokerTokens(accountId: string, state: PersistedState): Promise<void> {
    const blob = encryptTokens(JSON.stringify(state), config.rhTokensVaultKey);
    const saved = await this.db
      .update(accounts)
      .set({ credentials: blob.toString('base64'), disconnectedAt: null })
      .where(eq(accounts.id, accountId))
      .returning({ id: accounts.id });
    // A refreshed token that reaches no row is lost, and Robinhood has already
    // retired the one before it: fail loudly instead.
    if (saved.length === 0) throw new Error(`no account ${accountId} to store broker credentials on`);
  }

  async deleteBrokerTokens(accountId: string): Promise<void> {
    await this.db
      .update(accounts)
      .set({ credentials: null, disconnectedAt: new Date() })
      .where(eq(accounts.id, accountId));
  }

  async listConnectedAccounts(): Promise<AccountRow[]> {
    const rows = await this.db
      .select(accountColumns)
      .from(accounts)
      .where(CONNECTED)
      .orderBy(asc(accounts.createdAt), asc(accounts.id));
    // One unreadable row must not stop every other account from trading.
    return rows.flatMap((row) => {
      try {
        return [toAccount(row)];
      } catch (err: unknown) {
        log.error('skipping an account whose row cannot be read', {
          accountId: row.id,
          error: err instanceof Error ? err.message : String(err),
        });
        return [];
      }
    });
  }

  async listUnprocessedMessages(limit: number): Promise<PendingMessage[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(isNull(messages.processedAt))
      .orderBy(asc(messages.sentAt))
      .limit(limit);
    return rows.map(toPendingMessage);
  }

  async setMessageDisposition(
    messageId: string,
    disposition: MessageDisposition,
    parse: Callout | null
  ): Promise<void> {
    await this.db.update(messages).set({ disposition, parse }).where(eq(messages.id, messageId));
  }

  async claimMessage(messageId: string, instanceId: string, staleBefore: Date): Promise<boolean> {
    const rows = await this.db
      .update(messages)
      .set({ claimedAt: new Date(), claimedBy: instanceId })
      .where(
        and(
          eq(messages.id, messageId),
          isNull(messages.processedAt),
          or(
            isNull(messages.claimedAt),
            eq(messages.claimedBy, instanceId),
            lt(messages.claimedAt, staleBefore)
          )
        )
      )
      .returning({ id: messages.id });
    return rows.length > 0;
  }

  async getMessageClaimant(messageId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ claimedBy: messages.claimedBy })
      .from(messages)
      .where(eq(messages.id, messageId));
    return row?.claimedBy ?? null;
  }

  async markMessageProcessed(messageId: string): Promise<void> {
    // claimed_at is released so a row the Listener re-opens (recap edits)
    // can be claimed again; claimed_by stays as the record of who handled it.
    await this.db
      .update(messages)
      .set({ processedAt: new Date(), claimedAt: null })
      .where(eq(messages.id, messageId));
  }

  async listenForMessages(onMessage: () => void): Promise<boolean> {
    let heard = (): void => {};
    const delivered = new Promise<boolean>((resolve) => {
      heard = () => resolve(true);
    });
    await this.client.listen(
      MESSAGES_CHANNEL,
      () => {
        heard();
        onMessage();
      },
      onMessage
    );
    await this.client.notify(MESSAGES_CHANNEL, 'probe');
    const timedOut = new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), LISTEN_PROBE_TIMEOUT_MS).unref();
    });
    return Promise.race([delivered, timedOut]);
  }

  async listCallouts(limit: number): Promise<StoredCallout[]> {
    // Egress: only what the feed shows — never raw, the full Discord payload.
    const rows = await this.db
      .select({
        id: messages.id,
        channelId: messages.channelId,
        channelName: messages.channelName,
        authorId: messages.authorId,
        authorName: messages.authorName,
        content: messages.content,
        embeds: messages.embeds,
        sentAt: messages.sentAt,
        disposition: messages.disposition,
        parse: messages.parse,
      })
      .from(messages)
      .where(and(isNotNull(messages.disposition), ne(messages.disposition, 'recap')))
      .orderBy(desc(messages.sentAt))
      .limit(limit);
    return rows.map(toStoredCallout);
  }

  async listCallerEntries(
    authorId: string,
    ticker: string,
    before: Date,
    limit: number
  ): Promise<Callout[]> {
    // ponytail: filters parse jsonb without an index, fine at a few thousand
    // rows. Upgrade path: an index on (author_id, sent_at).
    const rows = await this.db
      .select({ parse: messages.parse })
      .from(messages)
      .where(
        and(
          eq(messages.authorId, authorId),
          eq(messages.disposition, 'callout'),
          lt(messages.sentAt, before),
          sql`${messages.parse}->>'action' = 'buy'`,
          sql`${messages.parse}->>'ticker' = ${ticker.toUpperCase()}`
        )
      )
      .orderBy(desc(messages.sentAt))
      .limit(limit);
    return rows.flatMap((row) => (row.parse ? [row.parse] : []));
  }

  async getMessageParse(messageId: string): Promise<CalloutCard | null> {
    const [row] = await this.db
      .select({ authorId: messages.authorId, parse: messages.parse })
      .from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.disposition, 'callout')));
    return row?.parse ? { authorId: row.authorId, parse: row.parse } : null;
  }

  async upsertCaller(caller: Caller): Promise<void> {
    await this.db
      .insert(callers)
      .values({
        authorId: caller.authorId,
        displayName: caller.displayName,
        avatarUrl: caller.avatarUrl,
        lastSeenAt: new Date(caller.lastSeenAt),
      })
      .onConflictDoUpdate({
        target: callers.authorId,
        set: {
          displayName: caller.displayName,
          lastSeenAt: new Date(caller.lastSeenAt),
          // Null avatar (old-bot envelopes) must not clobber a stored one:
          // omitting the column leaves the existing value untouched on conflict.
          ...(caller.avatarUrl !== null && { avatarUrl: caller.avatarUrl }),
        },
      });
  }

  async listCallers(): Promise<Caller[]> {
    const rows = await this.db.select().from(callers).orderBy(asc(callers.displayName));
    return rows.map((row) => ({
      authorId: row.authorId,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      lastSeenAt: row.lastSeenAt.toISOString(),
    }));
  }

  async saveRecap(recap: StoredRecap): Promise<void> {
    const values = {
      messageId: recap.messageId,
      channelId: recap.channelId,
      postedAt: new Date(recap.postedAt),
      recapDate: recap.recapDate,
      content: recap.content,
      contentHash: recap.contentHash,
      parse: recap.parse,
      parseStatus: recap.parseStatus,
      parserVersion: recap.parserVersion,
    };
    await this.db
      .insert(recaps)
      .values(values)
      .onConflictDoUpdate({ target: recaps.messageId, set: values });
  }

  async listRecapMetas(messageIds: readonly string[]): Promise<Map<string, StoredRecapMeta>> {
    // Unlike PostgREST (where `in` filters ride in the query string), a SQL IN
    // list has no practical size limit at this scale — no chunking needed.
    if (messageIds.length === 0) return new Map();
    const rows = await this.db
      .select({
        messageId: recaps.messageId,
        contentHash: recaps.contentHash,
        parserVersion: recaps.parserVersion,
      })
      .from(recaps)
      .where(inArray(recaps.messageId, [...messageIds]));
    return new Map(rows.map((row) => [row.messageId, row]));
  }

  async listRecapsSince(sinceDate: string): Promise<StoredRecap[]> {
    const rows = await this.db
      .select()
      .from(recaps)
      .where(gte(recaps.recapDate, sinceDate))
      .orderBy(asc(recaps.recapDate));
    return rows.map(toStoredRecap);
  }

  async latestRecapPostedAt(): Promise<string | null> {
    const [row] = await this.db
      .select({ postedAt: recaps.postedAt })
      .from(recaps)
      .orderBy(desc(recaps.postedAt))
      .limit(1);
    return row ? row.postedAt.toISOString() : null;
  }

  async listRecapsWithStaleParse(version: number): Promise<StoredRecap[]> {
    const rows = await this.db.select().from(recaps).where(lt(recaps.parserVersion, version));
    return rows.map(toStoredRecap);
  }

  async getRecapInsight(windowDays: number): Promise<StoredRecapInsight | null> {
    const [row] = await this.db
      .select()
      .from(recapInsights)
      .where(eq(recapInsights.windowDays, windowDays))
      .limit(1);
    if (!row) return null;
    return {
      windowDays: row.windowDays,
      generatedAt: row.generatedAt.toISOString(),
      content: row.content,
    };
  }

  async saveRecapInsight(insight: StoredRecapInsight): Promise<void> {
    const values = {
      windowDays: insight.windowDays,
      generatedAt: new Date(insight.generatedAt),
      content: insight.content,
    };
    await this.db
      .insert(recapInsights)
      .values(values)
      .onConflictDoUpdate({ target: recapInsights.windowDays, set: values });
  }

  async openTrackedCallout(position: TrackedPosition): Promise<void> {
    await this.db
      .insert(trackedCallouts)
      .values(fromTrackedPosition(position))
      .onConflictDoNothing({ target: trackedCallouts.messageId });
  }

  async saveTrackedCallout(position: TrackedPosition): Promise<void> {
    const { messageId, ...values } = fromTrackedPosition(position);
    await this.db.update(trackedCallouts).set(values).where(eq(trackedCallouts.messageId, messageId));
  }

  async listTrackedOpen(): Promise<TrackedPosition[]> {
    const rows = await this.db
      .select()
      .from(trackedCallouts)
      .where(isNull(trackedCallouts.closedAt))
      .orderBy(asc(trackedCallouts.openedAt));
    return rows.map(toTrackedPosition);
  }

  async findTrackedOpen(
    authorId: string,
    ticker: string,
    option: OptionContract
  ): Promise<TrackedPosition | null> {
    const [row] = await this.db
      .select()
      .from(trackedCallouts)
      .where(
        and(
          isNull(trackedCallouts.closedAt),
          eq(trackedCallouts.authorId, authorId),
          eq(trackedCallouts.ticker, ticker.toUpperCase()),
          eq(trackedCallouts.optionType, option.optionType),
          eq(trackedCallouts.strike, option.strike),
          eq(trackedCallouts.expiration, option.expiration)
        )
      )
      .orderBy(desc(trackedCallouts.openedAt))
      .limit(1);
    return row ? toTrackedPosition(row) : null;
  }

  async listTrackedClosedSince(since: Date | null): Promise<TrackedPosition[]> {
    const rows = await this.db
      .select()
      .from(trackedCallouts)
      .where(
        since === null
          ? isNotNull(trackedCallouts.closedAt)
          : and(isNotNull(trackedCallouts.closedAt), gte(trackedCallouts.closedAt, since))
      )
      .orderBy(desc(trackedCallouts.closedAt));
    return rows.map(toTrackedPosition);
  }

  async userForSignIn(email: string): Promise<AuthUser | null> {
    const normalized = email.trim().toLowerCase();
    const existing = await this.findUserByEmail(normalized);
    if (existing) return existing;

    const [invite] = await this.db
      .select({ email: allowedEmails.email })
      .from(allowedEmails)
      .where(eq(allowedEmails.email, normalized))
      .limit(1);
    if (!invite) return null;

    // One transaction, so a user never exists without the account every
    // per-account route resolves. Two first sign-ins racing: the loser inserts
    // nothing and reads the winner's row.
    const created = await this.db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({ email: normalized })
        .onConflictDoNothing({ target: users.email })
        .returning({ id: users.id, email: users.email });
      if (!user) return null;
      // Both writes tolerate the row already being there: until the accounts
      // contract migration, a database trigger creates it on the users insert.
      await tx
        .insert(accounts)
        .values({ userId: user.id, ...DIRECT_ROBINHOOD_ACCOUNT })
        .onConflictDoNothing();
      await tx
        .update(users)
        .set({
          selectedAccountId: sql`(select ${accounts.id} from ${accounts} where ${accounts.userId} = ${user.id} and ${accounts.adapter} = ${DIRECT_ROBINHOOD_ACCOUNT.adapter})`,
        })
        .where(and(eq(users.id, user.id), isNull(users.selectedAccountId)));
      return user;
    });
    return created ?? this.findUserByEmail(normalized);
  }

  async getSelectedAccount(userId: string): Promise<AccountRow | null> {
    const rows = await this.db
      .select(accountColumns)
      .from(accounts)
      .innerJoin(users, eq(users.id, accounts.userId))
      .where(eq(accounts.userId, userId))
      .orderBy(...SELECTED_ACCOUNT_FIRST);
    return readAccountRows(rows).readable[0]?.account ?? null;
  }

  async listAccounts(userId: string): Promise<AccountListings> {
    const rows = await this.db
      .select({ ...accountColumns, connected: CONNECTED })
      .from(accounts)
      .where(eq(accounts.userId, userId))
      .orderBy(asc(accounts.createdAt), asc(accounts.id));
    const { readable, unreadable } = readAccountRows(rows);
    return {
      accounts: readable.map(({ row, account }) => ({
        account,
        connected: row.connected,
        executionMode: row.executionMode,
        followedCallerIds: row.followedCallerIds,
      })),
      unusable: unreadable.map(({ id, label, institution, isPaper }) => ({ id, label, institution, isPaper })),
    };
  }

  async selectAccount(userId: string, accountId: string): Promise<boolean> {
    // Ownership is part of the statement that writes the selection: the id is
    // only ever matched among this user's own accounts, so no row is updated
    // for someone else's account or for one that does not exist. Compared as
    // text so an id that is not a uuid matches nothing instead of failing the
    // cast.
    const updated = await this.db
      .update(users)
      .set({ selectedAccountId: sql`${accounts.id}` })
      .from(accounts)
      .where(
        and(
          eq(users.id, userId),
          eq(accounts.userId, users.id),
          sql`${accounts.id}::text = ${accountId}`
        )
      )
      .returning({ id: users.id });
    return updated.length > 0;
  }

  async syncSnapTradeAccounts(
    userId: string,
    settingsFromAccountId: string,
    rows: readonly SnapTradeAccountRow[]
  ): Promise<SnapTradeSyncCounts> {
    return this.db.transaction(async (tx) => {
      const [template] = await tx
        .select()
        .from(accounts)
        .where(and(eq(accounts.id, settingsFromAccountId), eq(accounts.userId, userId)));
      if (!template) {
        throw new Error(`account ${settingsFromAccountId} is not one of user ${userId}'s accounts`);
      }
      // Everything that is not the row's identity or its connection is a
      // setting, so a settings column added later is copied without a change here.
      const {
        id: _id,
        credentials: _credentials,
        disconnectedAt: _disconnectedAt,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        ...settings
      } = template;

      let added = 0;
      for (const found of rows) {
        // A plain object: the jsonb column takes any record, not the interface.
        const row = { ...found, adapterData: { ...found.adapterData } };
        const executionMode = row.isPaper ? settings.executionMode : NEW_ACCOUNT_EXECUTION_MODE;
        const [written] = await tx
          .insert(accounts)
          .values({ ...settings, ...row, adapter: SNAPTRADE_ADAPTER, executionMode })
          .onConflictDoUpdate({
            target: [accounts.userId, accounts.adapter, accounts.externalAccountId],
            set: {
              institution: row.institution,
              label: row.label,
              isPaper: row.isPaper,
              needsReconnect: row.needsReconnect,
              adapterData: row.adapterData,
              // Each account keeps its own execution mode across sync and reconnect.
              executionMode: accounts.executionMode,
              disconnectedAt: null,
            },
          })
          // xmax is 0 on a row this statement inserted, and set on one it updated.
          .returning({ inserted: sql<boolean>`xmax = 0` });
        if (written?.inserted) added += 1;
      }

      const listed = rows.map((row) => row.externalAccountId);
      const disconnected = await tx
        .update(accounts)
        .set({ disconnectedAt: new Date() })
        .where(
          and(
            eq(accounts.userId, userId),
            eq(accounts.adapter, SNAPTRADE_ADAPTER),
            isNull(accounts.disconnectedAt),
            listed.length === 0
              ? undefined
              : or(isNull(accounts.externalAccountId), notInArray(accounts.externalAccountId, listed))
          )
        )
        .returning({ id: accounts.id });

      return { added, updated: rows.length - added, disconnected: disconnected.length };
    });
  }

  async ensureAlpacaPaperAccount(
    userId: string,
    settingsFromAccountId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string }
  ): Promise<AccountRow> {
    return this.db.transaction(async (tx) => {
      const [template] = await tx
        .select()
        .from(accounts)
        .where(and(eq(accounts.id, settingsFromAccountId), eq(accounts.userId, userId)));
      if (!template) {
        throw new Error(`account ${settingsFromAccountId} is not one of user ${userId}'s accounts`);
      }
      const {
        id: _id,
        credentials: _credentials,
        disconnectedAt: _disconnectedAt,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        ...settings
      } = template;

      const label =
        ids.accountNumber === '' ? 'Alpaca Paper' : `Alpaca Paper · ${ids.accountNumber}`;
      const [written] = await tx
        .insert(accounts)
        .values({
          ...settings,
          userId,
          adapter: ALPACA_ADAPTER,
          institution: 'alpaca-paper',
          externalAccountId: ids.externalAccountId,
          label,
          isPaper: true,
          needsReconnect: false,
          adapterData: {},
          executionMode: settings.executionMode,
          credentials: null,
          disconnectedAt: null,
        })
        .onConflictDoUpdate({
          target: [accounts.userId, accounts.adapter, accounts.externalAccountId],
          set: {
            institution: 'alpaca-paper',
            label,
            isPaper: true,
            needsReconnect: false,
            adapterData: {},
            disconnectedAt: null,
          },
        })
        .returning(accountColumns);
      if (!written) throw new Error('Alpaca paper account upsert returned no row');
      return toAccount(written);
    });
  }

  async ensureFuturesTradingAccount(
    userId: string,
    settingsFromAccountId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string; readonly isPaper: boolean }
  ): Promise<AccountRow> {
    return this.db.transaction(async (tx) => {
      const [template] = await tx
        .select()
        .from(accounts)
        .where(and(eq(accounts.id, settingsFromAccountId), eq(accounts.userId, userId)));
      if (!template) {
        throw new Error(`account ${settingsFromAccountId} is not one of user ${userId}'s accounts`);
      }
      const {
        id: _id,
        credentials: _credentials,
        disconnectedAt: _disconnectedAt,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        ...settings
      } = template;

      const logicalExternalId = `${ids.externalAccountId}:futures`;
      const institution = ids.isPaper ? 'alpaca-futures-paper' : 'alpaca-futures';
      const labelBase = ids.isPaper ? 'Futures Paper' : 'Futures';
      const label =
        ids.accountNumber === '' ? labelBase : `${labelBase} · ${ids.accountNumber}`;

      const [written] = await tx
        .insert(accounts)
        .values({
          ...settings,
          userId,
          adapter: ALPACA_ADAPTER,
          expansion: 'futures',
          institution,
          externalAccountId: logicalExternalId,
          label,
          isPaper: ids.isPaper,
          needsReconnect: false,
          adapterData: { brokerageAccountId: ids.externalAccountId },
          executionMode: settings.executionMode,
          credentials: null,
          disconnectedAt: null,
        })
        .onConflictDoUpdate({
          target: [accounts.userId, accounts.adapter, accounts.externalAccountId],
          set: {
            expansion: 'futures',
            institution,
            label,
            isPaper: ids.isPaper,
            needsReconnect: false,
            adapterData: { brokerageAccountId: ids.externalAccountId },
            disconnectedAt: null,
          },
        })
        .returning(accountColumns);
      if (!written) throw new Error('futures account upsert returned no row');
      return toAccount(written);
    });
  }

  async createSession(userId: string, token: string, expiresAt: Date): Promise<void> {
    // A new sign-in is also when the user's expired sessions are cleared out.
    await this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), lt(sessions.expiresAt, new Date())));
    await this.db.insert(sessions).values({ tokenHash: hashSessionToken(token), userId, expiresAt });
  }

  async deleteSession(token: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.tokenHash, hashSessionToken(token)));
  }

  async findUserByEmail(email: string): Promise<AuthUser | null> {
    const [row] = await this.db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.email, email.trim().toLowerCase()))
      .limit(1);
    return row ?? null;
  }

  async verifyAccessToken(token: string): Promise<AuthSession | null> {
    // Joined to the user's own accounts only, so a selection can never resolve
    // to someone else's account. Every one of them is read, selected first:
    // a selected row that cannot be read falls back to the next instead of
    // failing the session, which would answer 401 on every route, the one
    // that selects another account included.
    const rows = await this.db
      .select({ id: users.id, email: users.email, account: accountColumns })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .leftJoin(accounts, eq(accounts.userId, users.id))
      .where(and(eq(sessions.tokenHash, hashSessionToken(token)), gt(sessions.expiresAt, new Date())))
      .orderBy(...SELECTED_ACCOUNT_FIRST);
    const [first] = rows;
    if (!first) return null;
    const accountRows = rows.flatMap((row) => (row.account ? [row.account] : []));
    return {
      user: { id: first.id, email: first.email },
      account: readAccountRows(accountRows).readable[0]?.account ?? null,
    };
  }
}

// =============================================================================
// Row mapping — Drizzle rows are already camelCase and typed; what remains is
// Date -> ISO string conversion and trimming table rows to their public shapes.
// =============================================================================

/** The direct Robinhood account every user gets at first sign-in. */
const DIRECT_ROBINHOOD_ACCOUNT = {
  adapter: 'robinhood',
  institution: 'robinhood',
  label: 'Robinhood',
} as const;

const SNAPTRADE_ADAPTER = 'snaptrade';
const ALPACA_ADAPTER = 'alpaca';
/** Every newly connected account waits for approval, a paper one included. */
const NEW_ACCOUNT_EXECUTION_MODE: ExecutionMode = 'approval';

/**
 * Whether an account has a connection of record: what the account list shows
 * and what the pipeline fans out over. A SnapTrade account stores no
 * credentials (the deployment's key reaches it), so it is connected until a
 * sync finds it gone (disconnected_at) or its brokerage login broken
 * (needs_reconnect). Every other account is connected while it has stored
 * credentials.
 */
const CONNECTED = sql<boolean>`case when ${accounts.adapter} = ${SNAPTRADE_ADAPTER} or ${accounts.adapter} = ${ALPACA_ADAPTER} then ${accounts.disconnectedAt} is null and not ${accounts.needsReconnect} else ${accounts.credentials} is not null end`;

/**
 * Every accounts column except the credentials: what a settings read and an
 * account read select, so the ciphertext only crosses the wire for
 * getBrokerTokens.
 */
const { credentials: _credentials, ...accountColumns } = getTableColumns(accounts);
type AccountRecord = Omit<typeof accounts.$inferSelect, 'credentials'>;

/** Orders a user's accounts (joined to users) so the selected one is first, then the oldest. */
const SELECTED_ACCOUNT_FIRST = [
  sql`(${accounts.id} = ${users.selectedAccountId}) desc nulls last`,
  asc(accounts.createdAt),
  asc(accounts.id),
];

const SnapTradeAdapterDataSchema = z.object({
  connectionId: z.string(),
  institutionSlug: z.string(),
  maskedAccountNumber: z.string().nullable(),
});

/** The columns an AccountRow is read from. */
export type AccountIdentityRecord = Pick<
  AccountRecord,
  | 'id'
  | 'userId'
  | 'adapter'
  | 'expansion'
  | 'institution'
  | 'externalAccountId'
  | 'label'
  | 'isPaper'
  | 'needsReconnect'
  | 'adapterData'
>;

/** Account ids already reported unreadable, so a row read on every request is logged once per process. */
const reportedUnreadable = new Set<string>();

/**
 * Splits account rows, in the order given, into the ones that can be read and
 * the ones that cannot. One unreadable row must never fail the read of the
 * rest: not a user's other accounts, and not their session.
 */
export function readAccountRows<Row extends AccountIdentityRecord>(
  rows: readonly Row[]
): { readonly readable: Array<{ readonly row: Row; readonly account: AccountRow }>; readonly unreadable: Row[] } {
  const readable: Array<{ readonly row: Row; readonly account: AccountRow }> = [];
  const unreadable: Row[] = [];
  for (const row of rows) {
    try {
      readable.push({ row, account: toAccount(row) });
    } catch (err: unknown) {
      unreadable.push(row);
      if (reportedUnreadable.has(row.id)) continue;
      reportedUnreadable.add(row.id);
      log.error('an account row cannot be read; it is listed as unusable and never acted on', {
        accountId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { readable, unreadable };
}

/** Throws when adapter_data does not have the shape its adapter needs. */
function toAccount(row: AccountIdentityRecord): AccountRow {
  const identity = {
    id: row.id,
    userId: row.userId,
    expansion: row.expansion ?? 'options',
    institution: row.institution,
    externalAccountId: row.externalAccountId,
    label: row.label,
    isPaper: row.isPaper,
    needsReconnect: row.needsReconnect,
  };
  switch (row.adapter) {
    case 'robinhood':
      return { ...identity, adapter: 'robinhood', adapterData: {} };
    case 'alpaca':
      return { ...identity, adapter: 'alpaca', adapterData: {} };
    case 'snaptrade':
      return {
        ...identity,
        adapter: 'snaptrade',
        adapterData: SnapTradeAdapterDataSchema.parse(row.adapterData),
      };
    default: {
      const unknown: never = row.adapter;
      throw new Error(`unknown adapter ${String(unknown)} on account ${row.id}`);
    }
  }
}

function toSettings(row: AccountRecord): ResolvedTradeSettings {
  return {
    executionMode: row.executionMode,
    equitySmallPct: row.equitySmallPct,
    equityMediumPct: row.equityMediumPct,
    equityFullPct: row.equityFullPct,
    optionsSmallPct: row.optionsSmallPct,
    optionsMediumPct: row.optionsMediumPct,
    optionsFullPct: row.optionsFullPct,
    optionsLottoPct: row.optionsLottoPct,
    maxSingleContractPct: row.maxSingleContractPct,
    maxTradesPerDay: row.maxTradesPerDay,
    cooldownSeconds: row.cooldownSeconds,
    allowedTickers: row.allowedTickers,
    blockedTickers: row.blockedTickers,
    minConfidence: row.minConfidence,
    regularHoursOnly: row.regularHoursOnly,
    allowLottoTrades: row.allowLottoTrades,
    followedCallerIds: row.followedCallerIds,
    maxLossPct: row.maxLossPct,
    maxLossUsd: row.maxLossUsd,
    maxDailyLossPct: row.maxDailyLossPct,
    maxDailyLossUsd: row.maxDailyLossUsd,
    exitMode: row.exitMode,
    trimLevels: row.trimLevels,
  };
}

function toDecision(row: typeof trades.$inferSelect): Decision {
  return {
    at: row.timestamp.toISOString(),
    messageId: row.messageId,
    kind: row.kind,
    code: row.code,
    reason: row.reason,
    ticker: row.ticker,
    action: row.action,
    order: row.orderPayload,
  };
}

/**
 * The read-time flatten: messages rows hold raw parts (text + embeds), and the
 * feed shows one text field. Same assembly flattenEnvelope performs on the
 * parse path; rows migrated from callouts history carry pre-flattened content
 * with empty embeds, so they pass through unchanged.
 */
function flattenRowContent(content: string, embeds: readonly Record<string, unknown>[]): string {
  return truncateSafe(
    assembleMessageText({
      body: content,
      stickerNames: [],
      attachmentUrls: [],
      embeds: embeds as readonly EmbedLike[],
    }),
    MAX_CONTENT_LENGTH
  );
}

function toStoredCallout(
  row: Pick<
    typeof messages.$inferSelect,
    | 'id'
    | 'channelId'
    | 'channelName'
    | 'authorId'
    | 'authorName'
    | 'content'
    | 'embeds'
    | 'sentAt'
    | 'disposition'
    | 'parse'
  >
): StoredCallout {
  return {
    messageId: row.id,
    channelId: row.channelId,
    channelName: row.channelName,
    authorId: row.authorId,
    authorName: row.authorName,
    content: flattenRowContent(row.content, row.embeds),
    timestamp: row.sentAt.toISOString(),
    embeds: row.embeds,
    parse: row.parse,
    // listCallouts filters recap rows out, so the cast never sees 'recap'.
    parseStatus: FEED_STATUS[row.disposition as Exclude<MessageDisposition, 'recap'>],
  };
}

function toPendingMessage(row: typeof messages.$inferSelect): PendingMessage {
  const raw = row.raw as { author?: { avatar_url?: string | null }; reference_id?: string | null };
  const author = raw.author;
  return {
    messageId: row.id,
    channelId: row.channelId,
    channelName: row.channelName,
    authorId: row.authorId,
    authorName: row.authorName,
    authorAvatarUrl: author?.avatar_url ?? null,
    content: row.content,
    embeds: row.embeds,
    sentAt: row.sentAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
    disposition: row.disposition,
    replyToMessageId: raw.reference_id ?? null,
  };
}

function toTrackedPosition(row: typeof trackedCallouts.$inferSelect): TrackedPosition {
  return {
    messageId: row.messageId,
    authorId: row.authorId,
    ticker: row.ticker,
    option: { optionType: row.optionType, strike: row.strike, expiration: row.expiration },
    entryPrice: row.entryPrice,
    nominalQty: row.nominalQty,
    openedAt: row.openedAt.toISOString(),
    closedAt: row.closedAt?.toISOString() ?? null,
    closedBy: row.closedBy,
    exitPrice: row.exitPrice,
    lastMark: row.lastMark,
    lastMarkAt: row.lastMarkAt?.toISOString() ?? null,
    highestPct: row.highestPct,
    highestPrice: row.highestPrice,
    ladder: row.ladder,
    fills: row.fills,
    result: row.result,
  };
}

function fromTrackedPosition(position: TrackedPosition): typeof trackedCallouts.$inferInsert {
  return {
    messageId: position.messageId,
    authorId: position.authorId,
    ticker: position.ticker,
    optionType: position.option.optionType,
    strike: position.option.strike,
    expiration: position.option.expiration,
    entryPrice: position.entryPrice,
    nominalQty: position.nominalQty,
    openedAt: new Date(position.openedAt),
    closedAt: position.closedAt === null ? null : new Date(position.closedAt),
    closedBy: position.closedBy,
    exitPrice: position.exitPrice,
    lastMark: position.lastMark,
    lastMarkAt: position.lastMarkAt === null ? null : new Date(position.lastMarkAt),
    highestPct: position.highestPct,
    highestPrice: position.highestPrice,
    ladder: [...position.ladder],
    fills: [...position.fills],
    result: position.result,
  };
}

function toStoredRecap(row: typeof recaps.$inferSelect): StoredRecap {
  return {
    messageId: row.messageId,
    channelId: row.channelId,
    postedAt: row.postedAt.toISOString(),
    recapDate: row.recapDate,
    content: row.content,
    contentHash: row.contentHash,
    parse: row.parse,
    parseStatus: row.parseStatus,
    parserVersion: row.parserVersion,
  };
}
