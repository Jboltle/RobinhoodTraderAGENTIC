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
 * Schema is owned by sql/greenfield/ and mirrored for the type system in
 * ./db/schema.ts — reconcile both when it changes. The Discord tables
 * (messages, recaps, tracked_callouts, recap_insights) are only in
 * supabase/migrations/; where they are missing they read as empty. Notable
 * shape:
 *   users               who can sign in: id, email and the account the
 *                       dashboard shows (selected_account_id)
 *   accounts            one row per brokerage account, fk -> users: how it is
 *                       reached (adapter, adapter_data), its credentials as
 *                       ciphertext, and its trade settings as typed columns
 *                       (defaults mirror TradeSettingsSchema). One direct
 *                       Robinhood account per user, created with the user
 *   user_passwords      one password hash per user; no row, no sign-in
 *   sessions            signed-in browsers by token hash, fk -> users and the
 *                       password they signed in with
 *   trades              per-account decision audit log, fk -> accounts and
 *                       users; one row per account per message
 *   messages            raw Discord archive written by the Listener
 *                       (server/listener) + the trader's verdict columns
 *                       (disposition/parse/processed_at); the poller's work
 *                       queue AND the feed source
 *   callers / recaps / recap_insights   shared, no user scope
 *   allowed_emails      invite list: an email here gets its users row when its
 *                       password is first set
 */
import { and, asc, count, desc, eq, getTableColumns, gt, gte, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';

import { INGEST_CHANNEL } from '../relaydesk/store.js';
import { CALLER_ROSTER_PROBE_SQL, profileSource, type CallerRosterProbeRow } from '../relaydesk/callerRoster.js';
import {
  INGEST_MODE_PROBE_SQL,
  toIngestModeProbe,
  type IngestModeProbe,
  type IngestModeProbeRow,
} from './ingestMode.js';
import { config } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';
import { connectPostgres } from '../shared/postgres.js';
import {
  TERMINAL_ORDER_STATES,
  SettingsSaveSchema,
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
  exitLots,
  messages,
  recapInsights,
  recaps,
  renamedCallers,
  sessions,
  trackedCallouts,
  trades,
  userPasswords,
  users,
} from './db/schema.js';
import { realizedOptionPnl } from './dailyLoss.js';
import { brokenConstraint, guardDatabase, isMissingTable, isSaleRefusal } from './db/errors.js';
import { applyStartupSchema } from './db/startupSchema.js';
import { openOptionLots, type LotRow, type OpenLotsOptions, type OpenOptionLot } from './lots.js';
import { parseAlpacaCredentials, serializeAlpacaCredentials, type AlpacaStoredCredentials } from './alpaca/credentials.js';
import { decryptTokens, encryptTokens } from './robinhood/tokenCrypto.js';
import type { RecapParse, RecapParseStatus } from './recaps/parser.js';
import type { PersistedState } from './robinhood/types.js';
import { SETTINGS_RULES, SettingsRuleError } from './settingsRules.js';

const log = createLogger('trader:db');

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

/** One RelayDesk event the ingest poller may judge next. */
export interface PendingIngestEvent {
  readonly eventId: string;
  readonly externalId: string;
  readonly occurredAt: Date | null;
  readonly capturedAt: Date;
  readonly callerId: string | null;
  readonly callerLabel: string | null;
  readonly displayName: string | null;
  readonly raw: Record<string, unknown>;
}

export interface IngestVerdictWrite {
  readonly disposition: MessageDisposition;
  readonly parse: Callout | null;
  readonly code: string | null;
  readonly reason: string | null;
  readonly processed: boolean;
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

/** A row in the shared `callers` table: one Caller in the roster. */
export interface Caller {
  /** What followedCallerIds holds. */
  readonly id: string;
  /** Their Discord id; null for a Caller known only from RelayDesk. */
  readonly authorId: string | null;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  readonly lastSeenAt: string;
}

/** A Caller as one of their Discord messages shows them. */
export type SeenCaller = Omit<Caller, 'id' | 'authorId'> & { readonly authorId: string };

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
  readonly kind: Extract<
    Decision['kind'],
    'submitted' | 'execution_failed' | 'rejected' | 'risk_rejected'
  >;
  readonly code: Decision['code'];
  readonly reason: string;
  /** The submitted order for 'submitted'; the unchanged sized order otherwise. */
  readonly order: Decision['order'];
  readonly approvedAt: string;
}

const SENT_BUT_NOT_SAVED = 'This sale was sent, but its details were not saved. Check it in your broker account.';

/** What became of a trade saved as `sending`. `sending` again when that is still not known. */
export interface SendingAnswer {
  readonly kind: Extract<Decision['kind'], 'submitted' | 'execution_failed' | 'sending'>;
  readonly code: Decision['code'];
  readonly reason: string;
  /** Added to the stored order. Its size and limit stay as they were sent. */
  readonly order: Pick<SubmittedOrder, 'orderId' | 'status'>;
  /** What looking the order up came to, when it settled nothing. */
  readonly doubt?: 'not_found' | 'needs_review';
}

/** A trade whose order went out, or was about to, and whose answer is not saved. */
export interface SendingRow {
  readonly accountId: string;
  readonly decision: Decision;
  readonly clientOrderId: string;
  /** An earlier lookup already told the user that the order's state is in doubt. */
  readonly isInDoubt: boolean;
}

export type ApprovedOrder = SubmittedOrder & Required<Pick<SubmittedOrder, 'approvalId'>>;

/** A user identified by a live session token. */
export interface AuthUser {
  readonly id: string;
  readonly email: string | null;
}

/** A user's password as stored: never leaves the sign-in route. */
export interface StoredPassword {
  readonly id: string;
  readonly hash: string;
  readonly user: AuthUser;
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
  readonly followedCallerIds: readonly string[];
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

/** A placed order whose broker state is not yet terminal, with the account that placed it. */
export interface OpenOrderRow {
  readonly accountId: string;
  readonly decision: Decision;
}

export interface TraderDb {
  // ---- Per-account: accountId always first -----------------------------------

  getSettings(accountId: string): Promise<ResolvedTradeSettings>;
  /**
   * SettingsSaveSchema says which absent fields are kept as saved; any other
   * takes its default. Never changes the trading switch. Rejects with
   * SettingsRuleError when the result would break a rule (settingsRules.ts).
   */
  saveSettings(accountId: string, settings: TradeSettings): Promise<ResolvedTradeSettings>;
  /** Write whom the account follows and nothing else. */
  saveFollowing(accountId: string, followedCallerIds: string[]): Promise<ResolvedTradeSettings>;
  /** Turn the account's buying on or off and nothing else. Rejects with SettingsRuleError like saveSettings. */
  setTradingEnabled(accountId: string, enabled: boolean): Promise<ResolvedTradeSettings>;

  listDecisions(accountId: string, limit: number): Promise<Decision[]>;
  /**
   * What the user is shown, newest first: every trade waiting for approval,
   * however old, and the `limit` latest others. An answered trade counts from
   * its answer, so an old one stays listed long enough to show how it ended.
   */
  listDecisionsToShow(accountId: string, limit: number): Promise<Decision[]>;
  /** Filled option buys this account still holds, minus the sells that name them. */
  listOpenOptionLots(accountId: string, options?: OpenLotsOptions): Promise<OpenOptionLot[]>;
  /** Realized option P&L on sells filled since `since`, from the lot ledger. Negative is a loss. */
  realizedOptionPnlSince(accountId: string, since: Date): Promise<number>;
  /**
   * Save a decision once, a sale together with the purchases it sells from.
   * Rejects when those purchases do not account for a sale, except one the
   * broker already has: that is a fact, and is saved anyway.
   */
  recordDecision(accountId: string, decision: Decision): Promise<void>;
  /**
   * Move a pending-approval row to its post-approval state, in place.
   *
   * For outcomes that send nothing. Scoped to `kind = 'pending_approval'` so it
   * doubles as a compare-and-set: false when the row is already gone, claimed
   * or resolved.
   */
  resolvePendingApproval(
    accountId: string,
    messageId: string,
    outcome: ApprovalOutcome
  ): Promise<boolean>;
  /**
   * Save a trade as `sending`, before its order goes to the broker. Only who
   * gets true may send it, under `clientOrderId`: anyone else's trade for the
   * same message is already there. Rejects when the database refuses the trade;
   * nothing may be sent then either.
   */
  saveSending(accountId: string, decision: Decision, clientOrderId: string): Promise<boolean>;
  /**
   * Move a pending trade to `sending`, before `order` goes to the broker.
   * Resolves to the id to send it under, for one caller only across every trader
   * process; null means someone else has it and nothing may be sent. The
   * order's approvalId tells a repeat of this same call from another approve.
   */
  claimPendingApproval(accountId: string, messageId: string, order: ApprovedOrder, approvedAt: string): Promise<string | null>;
  /** Record what became of a trade saved as `sending`. False when it no longer was. */
  settleSending(accountId: string, messageId: string, answer: SendingAnswer): Promise<boolean>;
  /** Every account's trades still `sending` that were saved before `savedBefore`, oldest first. */
  listSending(savedBefore: Date): Promise<SendingRow[]>;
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

  /** Buys sent since `since`, answered or not: the daily cap counter. */
  countEntriesSince(accountId: string, since: Date): Promise<number>;
  /** When this account last sent an order for `ticker`, answered or not; null if never. */
  lastSubmittedAt(accountId: string, ticker: string): Promise<Date | null>;

  getBrokerTokens(accountId: string): Promise<PersistedState | null>;
  saveBrokerTokens(accountId: string, state: PersistedState): Promise<void>;
  saveRefreshedLogin(accountId: string, state: PersistedState): Promise<boolean>;
  /** Disconnect: the stored credentials go, the account, its settings and its trades stay. */
  deleteBrokerTokens(accountId: string): Promise<void>;
  getAlpacaCredentials(accountId: string): Promise<AlpacaStoredCredentials | null>;
  /** Paper accounts connected before accounts kept their own keys, and not disconnected since. */
  countAlpacaAccountsWithoutKeys(): Promise<number>;
  /** Store `keys` on those of them that are this Alpaca account. Returns how many. */
  adoptAlpacaKeys(externalAccountId: string, keys: AlpacaStoredCredentials): Promise<number>;

  // ---- Shared data: not account-scoped ---------------------------------------

  /** Accounts with a connection of record — the pipeline's fan-out set. */
  listConnectedAccounts(): Promise<AccountRow[]>;
  /** The broker refused the account's login: out of trading until its credentials are saved again. */
  markNeedsReconnect(accountId: string): Promise<void>;
  /**
   * Every account's placed orders since `since` whose broker state is not yet
   * terminal: the fill monitor's work list. Cross-account by design (one sweep
   * serves everyone); each row carries the account that placed it.
   */
  listOpenOrders(since: Date): Promise<OpenOrderRow[]>;

  /** The poller's work queue: unjudged rows, oldest first. */
  listUnprocessedMessages(limit: number): Promise<PendingMessage[]>;
  /** When the newest ingested row was stored; null when there is none. Feeds the stale-ingest alert. */
  latestIngestAt(): Promise<Date | null>;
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

  /** Greenfield RelayDesk queue: verdict rows waiting for the trader. */
  listPendingIngestEvents(limit: number): Promise<PendingIngestEvent[]>;
  claimIngestVerdict(eventId: string, instanceId: string, staleBefore: Date): Promise<boolean>;
  saveIngestVerdict(eventId: string, instanceId: string, verdict: IngestVerdictWrite): Promise<void>;
  listenForIngestEvents(onEvent: () => void): Promise<boolean>;
  probeIngestMode(): Promise<IngestModeProbe>;

  /** The feed: judged messages (recaps excluded), newest first. */
  listCallouts(limit: number): Promise<StoredCallout[]>;
  /**
   * The Caller's buy callouts in `ticker` sent before `before`, newest first:
   * the entries a ticker-only exit ("out of NBIS") can be closing.
   */
  listCallerEntries(authorId: string, ticker: string, before: Date, limit: number): Promise<Callout[]>;
  /** The Caller's buy and sell callouts in `ticker` sent before `before`, newest first. */
  listCallerCallouts(authorId: string, ticker: string, before: Date, limit: number): Promise<Callout[]>;
  /** The stored callout for one message, with its author; null unless it was judged a callout. */
  getMessageParse(messageId: string): Promise<CalloutCard | null>;

  /** Insert a Caller or refresh their display name/avatar/last-seen. Resolves their Caller id. */
  upsertCaller(caller: SeenCaller): Promise<string>;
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
   * The user to give a password to: the one with this email, created on the
   * spot, with their Robinhood account, when the email is on the invite list.
   * Null when it is neither. Only for an operator's command: a request to sign
   * in creates nobody.
   */
  userForSignIn(email: string): Promise<AuthUser | null>;
  /** The password of the user with this email; null for no such user or none set. */
  findPassword(email: string): Promise<StoredPassword | null>;
  /** Set or replace the user's password, ending every session they have. */
  setPassword(userId: string, passwordHash: string): Promise<void>;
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
   * Attach an Alpaca paper account to this user, in one write with the `keys`
   * it trades with. A new account starts from the default settings:
   * nothing is copied from another account, so it buys nothing until its owner
   * has set it up. Idempotent on the same external account id: settings already
   * saved on it stay.
   */
  ensureAlpacaPaperAccount(
    userId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string },
    keys: AlpacaStoredCredentials
  ): Promise<AccountRow>;
  /**
   * Attach a futures expansion account (Alpaca paper or live keys), from the
   * default settings like the one above. Idempotent on the logical external id.
   */
  ensureFuturesTradingAccount(
    userId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string; readonly isPaper: boolean }
  ): Promise<AccountRow>;
  /**
   * Start a session for `token` (only its hash is stored), ending at
   * `expiresAt`. Throws when `password` has been replaced since it was read.
   */
  createSession(password: StoredPassword, token: string, expiresAt: Date): Promise<void>;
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

/** Apply the additive schema changes in db/startupSchema.ts, on a short-lived connection. */
export async function ensureTraderSchema(): Promise<void> {
  const client = connectPostgres({ max: 1 });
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
  const client = connectPostgres();
  return guardDatabase<TraderDb>(new DrizzleTraderDb(drizzle(client), client), {
    once: ['listenForMessages', 'listenForIngestEvents'],
  });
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
    // Drizzle leaves a column out of the UPDATE when its value is undefined.
    return this.updateSettings(accountId, SettingsSaveSchema.parse(settings));
  }

  async saveFollowing(accountId: string, followedCallerIds: string[]): Promise<ResolvedTradeSettings> {
    return this.updateSettings(accountId, { followedCallerIds });
  }

  async setTradingEnabled(accountId: string, enabled: boolean): Promise<ResolvedTradeSettings> {
    return this.updateSettings(accountId, { tradingEnabled: enabled });
  }

  private async updateSettings(
    accountId: string,
    values: Partial<ResolvedTradeSettings>
  ): Promise<ResolvedTradeSettings> {
    const [row] = await this.db
      .update(accounts)
      .set(values)
      .where(eq(accounts.id, accountId))
      .returning(accountColumns)
      .catch((err: unknown) => {
        const constraint = brokenConstraint(err);
        const rule = SETTINGS_RULES.find((candidate) => candidate.constraint === constraint);
        throw rule ? new SettingsRuleError(rule.message) : err;
      });
    return row ? toSettings(row) : defaultSettings();
  }

  async listOpenOptionLots(accountId: string, options?: OpenLotsOptions): Promise<OpenOptionLot[]> {
    return openOptionLots(await this.lotRows(accountId), options);
  }

  async realizedOptionPnlSince(accountId: string, since: Date): Promise<number> {
    return realizedOptionPnl(await this.lotRows(accountId), since);
  }

  private async lotRows(accountId: string): Promise<LotRow[]> {
    const trade = {
      id: trades.id,
      messageId: trades.messageId,
      kind: trades.kind,
      action: trades.action,
      at: trades.timestamp,
      order: trades.orderPayload,
    };
    const ofAccount = eq(trades.accountId, accountId);
    const rows = await whereTableExists(
      this.db
        .select({ ...trade, authorId: messages.authorId })
        .from(trades)
        .leftJoin(messages, eq(messages.id, trades.messageId))
        .where(ofAccount),
      // Failing here instead would leave Max Loss without a ledger, and it then
      // skips every option (maxLoss.ts scanAccount).
      async () =>
        (await this.db.select(trade).from(trades).where(ofAccount)).map((row) => ({ ...row, authorId: null }))
    );
    return rows.map((row) => ({
      id: row.id,
      messageId: row.messageId,
      action: row.action,
      authorId: row.authorId,
      at: row.at.toISOString(),
      order: row.order,
      isSending: row.kind === 'sending',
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

  async listDecisionsToShow(accountId: string, limit: number): Promise<Decision[]> {
    const latest = this.db
      .select({ id: trades.id })
      .from(trades)
      .where(and(eq(trades.accountId, accountId), ne(trades.kind, 'pending_approval')))
      .orderBy(desc(sql`coalesce(${trades.approvedAt}, ${trades.timestamp})`))
      .limit(limit);
    const rows = await this.db
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.accountId, accountId),
          or(eq(trades.kind, 'pending_approval'), inArray(trades.id, latest))
        )
      )
      .orderBy(desc(trades.timestamp));
    return rows.map(toDecision);
  }

  async recordDecision(accountId: string, decision: Decision): Promise<void> {
    try {
      await this.insertDecision(accountId, decision);
    } catch (err) {
      if (!decision.order?.orderId || !isSaleRefusal(err)) throw err;
      log.warn('saving a sent sale that its purchases do not account for', { accountId, messageId: decision.messageId });
      await this.recordRefusedSale(accountId, decision, decision.order.orderId);
    }
  }

  /**
   * Backstop for the poller claim: one decision per account per message
   * (trades_account_system_key). A second write for the same pair is dropped.
   */
  private async insertDecision(accountId: string, decision: Decision): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [saved] = await tx
        .insert(trades)
        .values(tradeValues(accountId, decision))
        .onConflictDoNothing(ONE_PER_MESSAGE)
        .returning({ id: trades.id });
      if (saved) await linkPurchases(tx, saved.id, decision.order);
    });
  }

  /**
   * The database checks a sale when it is saved as sent, not when a sale of
   * unknown outcome turns out to have been sent. So this one takes both steps.
   * Run again after a dropped connection, it finishes the second.
   */
  private async recordRefusedSale(accountId: string, sale: Decision, orderId: string): Promise<void> {
    await this.insertDecision(accountId, {
      ...sale,
      kind: 'execution_failed',
      code: 'order_unknown',
      reason: SENT_BUT_NOT_SAVED,
    });
    await this.db
      .update(trades)
      .set({ kind: sale.kind, code: sale.code, reason: sale.reason })
      .where(
        and(
          eq(trades.accountId, accountId),
          eq(trades.messageId, sale.messageId),
          eq(trades.code, 'order_unknown'),
          sql`${trades.orderPayload} ->> 'orderId' = ${orderId}`
        )
      );
  }

  async saveSending(accountId: string, decision: Decision, clientOrderId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await lockForSending(tx, accountId, decision.order);
      const [saved] = await tx
        .insert(trades)
        .values({ ...tradeValues(accountId, decision), clientOrderId, sentAt: SENT_NOW })
        .onConflictDoNothing(ONE_PER_MESSAGE)
        .returning({ id: trades.id });
      if (saved) {
        await linkPurchases(tx, saved.id, decision.order);
        return true;
      }
      // Already there. Under our own id it is this call's: its first commit went
      // through and only the answer was lost, so the order has not gone out yet.
      const own = await tx
        .select({ id: trades.id })
        .from(trades)
        .where(
          and(
            eq(trades.accountId, accountId),
            eq(trades.messageId, decision.messageId),
            eq(trades.clientOrderId, clientOrderId),
            eq(trades.kind, 'sending')
          )
        );
      return own.length > 0;
    });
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
      .where(and(tradeKey(accountId, messageId), eq(trades.kind, 'pending_approval')))
      .returning({ id: trades.id });
    return updated.length > 0;
  }

  async claimPendingApproval(
    accountId: string,
    messageId: string,
    order: ApprovedOrder,
    approvedAt: string
  ): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      await lockForSending(tx, accountId, order);
      const [claimed] = await tx
        .update(trades)
        .set({
          kind: 'sending',
          code: null,
          reason: SENDING_REASON,
          orderPayload: order,
          approvedAt: new Date(approvedAt),
          sentAt: SENT_NOW,
        })
        .where(and(tradeKey(accountId, messageId), eq(trades.kind, 'pending_approval')))
        .returning({ id: trades.id, clientOrderId: trades.clientOrderId });
      if (claimed) {
        await tx.delete(exitLots).where(eq(exitLots.exitTradeId, claimed.id));
        await linkPurchases(tx, claimed.id, order);
        return claimed.clientOrderId;
      }
      // As in saveSending: this same approve took it, and its answer was lost.
      const [own] = await tx
        .select({ clientOrderId: trades.clientOrderId })
        .from(trades)
        .where(
          and(
            tradeKey(accountId, messageId),
            eq(trades.kind, 'sending'),
            sql`${trades.orderPayload} ->> 'approvalId' = ${order.approvalId}`
          )
        );
      return own?.clientOrderId ?? null;
    });
  }

  async settleSending(accountId: string, messageId: string, answer: SendingAnswer): Promise<boolean> {
    const now = new Date();
    const settled = await this.db
      .update(trades)
      .set({
        kind: answer.kind,
        code: answer.code,
        reason: answer.reason,
        orderPayload: sql`${trades.orderPayload} || ${JSON.stringify(answer.order)}::text::jsonb`,
        notFoundAt: answer.doubt === 'not_found' ? now : null,
        needsReviewAt: answer.doubt === 'needs_review' ? now : null,
      })
      .where(and(tradeKey(accountId, messageId), eq(trades.kind, 'sending')))
      .returning({ id: trades.id });
    return settled.length > 0;
  }

  async listSending(savedBefore: Date): Promise<SendingRow[]> {
    const rows = await this.db
      .select()
      .from(trades)
      .where(and(eq(trades.kind, 'sending'), lt(sql`coalesce(${trades.sentAt}, ${trades.timestamp})`, savedBefore.toISOString())))
      .orderBy(asc(trades.timestamp));
    return rows.map((row) => ({
      accountId: row.accountId,
      decision: toDecision(row),
      clientOrderId: row.clientOrderId,
      isInDoubt: row.notFoundAt !== null || row.needsReviewAt !== null,
    }));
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
    const feed: PromiseLike<{ version: string }[]> = this.db.execute<{ version: string }>(sql`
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
          where t.account_id = ${accountId} and t.system_key in (select id from feed))
      )) as version
    `);
    const [row] = await whereTableExists(feed, () => [{ version: EMPTY_FEED_VERSION }]);
    return row!.version;
  }

  async countEntriesSince(accountId: string, since: Date): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(trades)
      .where(
        and(
          eq(trades.accountId, accountId),
          inArray(trades.kind, SENT_KINDS),
          eq(trades.action, 'buy'),
          gte(trades.timestamp, since)
        )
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
          inArray(trades.kind, SENT_KINDS),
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
    const saved = await this.db
      .update(accounts)
      .set({
        ...sealed(JSON.stringify(state)),
        disconnectedAt: null,
        needsReconnect: false,
      })
      .where(eq(accounts.id, accountId))
      .returning({ id: accounts.id });
    // A refreshed token that reaches no row is lost, and Robinhood has already
    // retired the one before it: fail loudly instead.
    if (saved.length === 0) throw new Error(`no account ${accountId} to store broker credentials on`);
  }

  async saveRefreshedLogin(accountId: string, state: PersistedState): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // Tried again by its caller, so it need not queue behind whoever holds the row.
      await tx.execute(sql`set local lock_timeout = ${sql.raw(`'${REFRESHED_LOGIN_LOCK_TIMEOUT}'`)}`);
      const saved = await tx
        .update(accounts)
        // Without tokens it is a refused login: that must not undo needs_reconnect.
        .set({ ...sealed(JSON.stringify(state)), ...(state.tokens && { needsReconnect: false }) })
        .where(and(eq(accounts.id, accountId), isNull(accounts.disconnectedAt), isNotNull(accounts.credentials)))
        .returning({ id: accounts.id });
      return saved.length > 0;
    });
  }

  async deleteBrokerTokens(accountId: string): Promise<void> {
    await this.db
      .update(accounts)
      .set({ credentials: null, credentialsKeyVersion: null, disconnectedAt: new Date() })
      .where(eq(accounts.id, accountId));
  }

  async getAlpacaCredentials(accountId: string): Promise<AlpacaStoredCredentials | null> {
    const [row] = await this.db
      .select({ credentials: accounts.credentials, adapter: accounts.adapter })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1);
    if (!row?.credentials || row.adapter !== ALPACA_ADAPTER) return null;
    const blob = Buffer.from(row.credentials, 'base64');
    try {
      return parseAlpacaCredentials(decryptTokens(blob, config.rhTokensVaultKey));
    } catch {
      return null;
    }
  }

  async countAlpacaAccountsWithoutKeys(): Promise<number> {
    return this.db.$count(accounts, ALPACA_WITHOUT_KEYS);
  }

  async adoptAlpacaKeys(externalAccountId: string, keys: AlpacaStoredCredentials): Promise<number> {
    const adopted = await this.db
      .update(accounts)
      .set(sealed(serializeAlpacaCredentials(keys)))
      .where(and(ALPACA_WITHOUT_KEYS, eq(accounts.externalAccountId, externalAccountId)))
      .returning({ id: accounts.id });
    return adopted.length;
  }

  async markNeedsReconnect(accountId: string): Promise<void> {
    await this.db.update(accounts).set({ needsReconnect: true }).where(eq(accounts.id, accountId));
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
    const rows = await whereTableExists(
      this.db.select().from(messages).where(isNull(messages.processedAt)).orderBy(asc(messages.sentAt)).limit(limit),
      () => []
    );
    return rows.map(toPendingMessage);
  }

  async latestIngestAt(): Promise<Date | null> {
    const fromRelayDesk = await whereTableExists(
      this.client.unsafe<{ at: Date | null }[]>(
        `select coalesce(
           (select last_checked_at from ingest_status where only_row = true),
           (select max(captured_at) from ingest_events)
         ) as at`
      ),
      async () => [] as { at: Date | null }[]
    );
    if (fromRelayDesk[0]?.at) return fromRelayDesk[0].at;
    const [row] = await whereTableExists(
      this.db.select({ capturedAt: messages.capturedAt }).from(messages).orderBy(desc(messages.sentAt)).limit(1),
      () => []
    );
    return row?.capturedAt ?? null;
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

  async listPendingIngestEvents(limit: number): Promise<PendingIngestEvent[]> {
    const rows = await this.client.unsafe<
      {
        event_id: string;
        external_id: string;
        occurred_at: Date | null;
        captured_at: Date;
        caller_id: string | null;
        caller_label: string | null;
        display_name: string | null;
        raw: Record<string, unknown>;
      }[]
    >(
      `select e.id as event_id, e.external_id, e.occurred_at, e.captured_at, e.caller_id, e.caller_label,
              coalesce(c.display_name, rc.display_name) as display_name, e.raw
         from ingest_verdicts v
         join ingest_events e on e.id = v.ingest_event_id
         left join callers c on c.id = e.caller_id
         left join relaydesk_callers rc on rc.id = e.caller_id
        where v.processed_at is null
        order by coalesce(e.occurred_at, e.captured_at) asc
        limit $1`,
      [limit]
    );
    return rows.map((row) => ({
      eventId: row.event_id,
      externalId: row.external_id,
      occurredAt: row.occurred_at,
      capturedAt: row.captured_at,
      callerId: row.caller_id,
      callerLabel: row.caller_label,
      displayName: row.display_name,
      raw: row.raw ?? {},
    }));
  }

  async claimIngestVerdict(eventId: string, instanceId: string, staleBefore: Date): Promise<boolean> {
    const rows = await this.client.unsafe<{ one: number }[]>(
      `update ingest_verdicts
          set claimed_at = now(), claimed_by = $2
        where ingest_event_id = $1
          and processed_at is null
          and (claimed_at is null or claimed_by = $2 or claimed_at < $3)
        returning 1 as one`,
      [eventId, instanceId, staleBefore]
    );
    return rows.length > 0;
  }

  async saveIngestVerdict(eventId: string, instanceId: string, verdict: IngestVerdictWrite): Promise<void> {
    await this.client.unsafe(
      `update ingest_verdicts
          set disposition = $3,
              parse = $4,
              code = $5,
              reason = $6,
              processed_at = case when $7 then now() else processed_at end
        where ingest_event_id = $1
          and claimed_by = $2`,
      [
        eventId,
        instanceId,
        verdict.disposition,
        verdict.parse,
        verdict.code,
        verdict.reason,
        verdict.processed,
      ]
    );
  }

  async probeIngestMode(): Promise<IngestModeProbe> {
    const [row] = await this.client.unsafe<IngestModeProbeRow[]>(INGEST_MODE_PROBE_SQL);
    return toIngestModeProbe(row ?? { has_ingest_events: false, has_messages: false });
  }

  async listenForIngestEvents(onEvent: () => void): Promise<boolean> {
    let heard = (): void => {};
    const delivered = new Promise<boolean>((resolve) => {
      heard = () => resolve(true);
    });
    await this.client.listen(
      INGEST_CHANNEL,
      () => {
        heard();
        onEvent();
      },
      onEvent
    );
    await this.client.notify(INGEST_CHANNEL, 'probe');
    const timedOut = new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), LISTEN_PROBE_TIMEOUT_MS).unref();
    });
    return Promise.race([delivered, timedOut]);
  }

  async listCallouts(limit: number): Promise<StoredCallout[]> {
    const relayDesk = await whereTableExists(this.listRelayDeskCallouts(limit), () => null);
    if (relayDesk !== null) return relayDesk;

    // Egress: only what the feed shows — never raw, the full Discord payload.
    const rows = await whereTableExists(
      this.db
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
        .limit(limit),
      () => []
    );
    return rows.map(toStoredCallout);
  }

  private async listRelayDeskCallouts(limit: number): Promise<StoredCallout[]> {
    const rows = await this.client.unsafe<
      {
        external_id: string;
        occurred_at: Date | null;
        captured_at: Date;
        caller_id: string | null;
        display_name: string | null;
        raw: Record<string, unknown>;
        disposition: MessageDisposition;
        parse: Callout | null;
      }[]
    >(
      `select e.external_id, e.occurred_at, e.captured_at, e.caller_id,
              coalesce(c.display_name, rc.display_name, e.caller_label, 'RelayDesk') as display_name,
              e.raw, v.disposition, v.parse
         from ingest_events e
         join ingest_verdicts v on v.ingest_event_id = e.id
         left join callers c on c.id = e.caller_id
         left join relaydesk_callers rc on rc.id = e.caller_id
        where v.disposition is not null
        order by coalesce(e.occurred_at, e.captured_at) desc
        limit $1`,
      [limit]
    );
    return rows.map((row) => {
      const at = (row.occurred_at ?? row.captured_at).toISOString();
      const preview =
        typeof row.raw?.messagePreview === 'string' ? row.raw.messagePreview.trim() : row.display_name ?? 'RelayDesk';
      return {
        messageId: row.external_id,
        channelId: 'relaydesk',
        channelName: 'RelayDesk',
        authorId: row.caller_id,
        authorName: row.display_name ?? 'RelayDesk',
        content: preview,
        timestamp: at,
        embeds: [],
        parse: row.parse,
        parseStatus: FEED_STATUS[row.disposition as Exclude<MessageDisposition, 'recap'>],
      };
    });
  }

  async listCallerEntries(
    authorId: string,
    ticker: string,
    before: Date,
    limit: number
  ): Promise<Callout[]> {
    return this.callerCallouts(authorId, ticker, before, limit, sql`${messages.parse}->>'action' = 'buy'`);
  }

  async listCallerCallouts(
    authorId: string,
    ticker: string,
    before: Date,
    limit: number
  ): Promise<Callout[]> {
    return this.callerCallouts(authorId, ticker, before, limit);
  }

  private async callerCallouts(
    authorId: string,
    ticker: string,
    before: Date,
    limit: number,
    only?: SQL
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
          only,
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

  /**
   * The table with a uuid per Caller. Looked up rather than assumed: on one
   * deployment it was renamed by hand and `callers` holds something else there.
   */
  private async callerRoster(): Promise<typeof callers> {
    const [row] = await this.client.unsafe<CallerRosterProbeRow[]>(CALLER_ROSTER_PROBE_SQL);
    return profileSource(row) === 'relaydesk_callers' ? renamedCallers : callers;
  }

  async upsertCaller(caller: SeenCaller): Promise<string> {
    const roster = await this.callerRoster();
    const seen = { displayName: caller.displayName, lastSeenAt: new Date(caller.lastSeenAt) };
    const [row] = await this.db
      .insert(roster)
      .values({ discordAuthorId: caller.authorId, avatarUrl: caller.avatarUrl, ...seen })
      .onConflictDoUpdate({
        target: roster.discordAuthorId,
        set: {
          ...seen,
          // Null avatar (old-bot envelopes) must not clobber a stored one:
          // omitting the column leaves the existing value untouched on conflict.
          ...(caller.avatarUrl !== null && { avatarUrl: caller.avatarUrl }),
        },
      })
      .returning({ id: roster.id });
    return row!.id;
  }

  async listCallers(): Promise<Caller[]> {
    const roster = await this.callerRoster();
    const rows = await this.db.select().from(roster).orderBy(asc(roster.displayName));
    return rows.map((row) => ({
      id: row.id,
      authorId: row.discordAuthorId ?? row.id,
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
    const rows = await whereTableExists(
      this.db
        .select()
        .from(recaps)
        .where(gte(recaps.recapDate, sinceDate))
        .orderBy(asc(recaps.recapDate)),
      () => []
    );
    return rows.map(toStoredRecap);
  }

  async latestRecapPostedAt(): Promise<string | null> {
    const [row] = await whereTableExists(
      this.db
        .select({ postedAt: recaps.postedAt })
        .from(recaps)
        .orderBy(desc(recaps.postedAt))
        .limit(1),
      () => []
    );
    return row ? row.postedAt.toISOString() : null;
  }

  async listRecapsWithStaleParse(version: number): Promise<StoredRecap[]> {
    const rows = await whereTableExists(
      this.db.select().from(recaps).where(lt(recaps.parserVersion, version)),
      () => []
    );
    return rows.map(toStoredRecap);
  }

  async getRecapInsight(windowDays: number): Promise<StoredRecapInsight | null> {
    const [row] = await whereTableExists(
      this.db
        .select()
        .from(recapInsights)
        .where(eq(recapInsights.windowDays, windowDays))
        .limit(1),
      () => []
    );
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
    const rows = await whereTableExists(
      this.db
        .select()
        .from(trackedCallouts)
        .where(isNull(trackedCallouts.closedAt))
        .orderBy(asc(trackedCallouts.openedAt)),
      () => []
    );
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
    const rows = await whereTableExists(
      this.db
        .select()
        .from(trackedCallouts)
        .where(
          since === null
            ? isNotNull(trackedCallouts.closedAt)
            : and(isNotNull(trackedCallouts.closedAt), gte(trackedCallouts.closedAt, since))
        )
        .orderBy(desc(trackedCallouts.closedAt)),
      () => []
    );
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

  async ensureAlpacaPaperAccount(
    userId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string },
    keys: AlpacaStoredCredentials
  ): Promise<AccountRow> {
    return this.upsertAlpacaAccount(userId, ids.externalAccountId, {
      institution: 'alpaca-paper',
      label: labelWithNumber('Alpaca Paper', ids.accountNumber),
      isPaper: true,
      adapterData: {},
      ...sealed(serializeAlpacaCredentials(keys)),
    });
  }

  async ensureFuturesTradingAccount(
    userId: string,
    ids: { readonly externalAccountId: string; readonly accountNumber: string; readonly isPaper: boolean }
  ): Promise<AccountRow> {
    return this.upsertAlpacaAccount(userId, `${ids.externalAccountId}:futures`, {
      expansion: 'futures',
      institution: ids.isPaper ? 'alpaca-futures-paper' : 'alpaca-futures',
      label: labelWithNumber(ids.isPaper ? 'Futures Paper' : 'Futures', ids.accountNumber),
      isPaper: ids.isPaper,
      adapterData: { brokerageAccountId: ids.externalAccountId },
    });
  }

  /** Writes how the account is reached and nothing else, so every setting is the default or as saved. */
  private async upsertAlpacaAccount(
    userId: string,
    externalAccountId: string,
    connection: Pick<
      typeof accounts.$inferInsert,
      'expansion' | 'institution' | 'label' | 'isPaper' | 'adapterData' | 'credentials' | 'credentialsKeyVersion'
    >
  ): Promise<AccountRow> {
    const connected = { ...connection, needsReconnect: false, disconnectedAt: null };
    const [written] = await this.db
      .insert(accounts)
      .values({ userId, adapter: ALPACA_ADAPTER, externalAccountId, ...connected })
      .onConflictDoUpdate({
        target: [accounts.userId, accounts.adapter, accounts.externalAccountId],
        set: connected,
      })
      .returning(accountColumns);
    if (!written) throw new Error('Alpaca account upsert returned no row');
    return toAccount(written);
  }

  async findPassword(email: string): Promise<StoredPassword | null> {
    const [row] = await this.db
      .select({
        id: userPasswords.id,
        hash: userPasswords.passwordHash,
        user: { id: users.id, email: users.email },
      })
      .from(userPasswords)
      .innerJoin(users, eq(users.id, userPasswords.userId))
      .where(eq(users.email, email.trim().toLowerCase()))
      .limit(1);
    return row ?? null;
  }

  async setPassword(userId: string, passwordHash: string): Promise<void> {
    // A new row rather than an update: the sessions hang off the old one's id
    // and go with it, a sign-in that is checking the old password included.
    await this.db.transaction(async (tx) => {
      await tx.delete(userPasswords).where(eq(userPasswords.userId, userId));
      await tx.insert(userPasswords).values({ userId, passwordHash });
    });
  }

  async createSession(password: StoredPassword, token: string, expiresAt: Date): Promise<void> {
    const userId = password.user.id;
    // A new sign-in is also when the user's expired sessions are cleared out.
    await this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), lt(sessions.expiresAt, new Date())));
    await this.db
      .insert(sessions)
      .values({ tokenHash: hashSessionToken(token), userId, passwordId: password.id, expiresAt })
      // Only this same insert, tried again after its answer was lost.
      .onConflictDoNothing({ target: sessions.tokenHash });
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

/** What feedVersion answers where the Discord tables are missing: the feed is empty and stays so. */
const EMPTY_FEED_VERSION = 'no-feed';

/** Kinds whose order the broker has, or may have. */
const SENT_KINDS: Decision['kind'][] = ['sending', 'submitted'];

/** What a trade says between its save and the broker's answer. */
export const SENDING_REASON = 'Sent to your broker. Waiting for its answer.';

type Transaction = Parameters<Parameters<PostgresJsDatabase['transaction']>[0]>[0];

/** One decision per account per message: a second write for the same pair is dropped. */
const ONE_PER_MESSAGE = { target: [trades.accountId, trades.messageId] };

const tradeKey = (accountId: string, messageId: string): SQL | undefined =>
  and(eq(trades.accountId, accountId), eq(trades.messageId, messageId));

/** user_id is the account's owner, read in the same statement. */
const tradeValues = (accountId: string, decision: Decision) => ({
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
});

/** After the locks, which can take a while: the lookup counts from here. */
const SENT_NOW = sql`clock_timestamp()`;

/** In id order everywhere, or two sales of the same purchases deadlock. */
const purchaseIds = (order: SubmittedOrder | null): string[] =>
  order?.side === 'sell' ? (order.lots ?? []).map((lot) => lot.lotId).sort() : [];

/**
 * The locks a trade needs before it is saved as `sending` (sql/greenfield/README.md,
 * "Selling"): a buy holds its account against a settings copy, a sale holds the
 * purchases it sells. The purchases are counted again in a second statement,
 * which sees a sale that committed while this one waited. Max Loss takes neither.
 */
async function lockForSending(tx: Transaction, accountId: string, order: SubmittedOrder | null): Promise<void> {
  if (order?.side === 'buy') {
    await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, accountId)).for('share');
  }
  const ids = purchaseIds(order);
  if (ids.length === 0) return;
  await tx.select({ id: trades.id }).from(trades).where(inArray(trades.id, ids)).orderBy(asc(trades.id)).for('no key update');
  await tx.execute(sql`update trades set open_quantity = open_quantity where ${inArray(trades.id, ids)}`);
}

/** The purchases a sale names, as rows the database checks. The order keeps its own copy until its readers move over. */
async function linkPurchases(tx: Transaction, saleId: string, order: SubmittedOrder | null): Promise<void> {
  const links = purchaseIds(order).map((id) => {
    const lot = order!.lots!.find(({ lotId }) => lotId === id)!;
    return {
      exitTradeId: saleId,
      entryTradeId: id,
      quantity: lot.quantity,
      gainPcts: lot.gainPct === undefined ? null : [String(lot.gainPct)],
    };
  });
  if (links.length > 0) await tx.insert(exitLots).values(links);
}

/** The query, or `otherwise` on a database without one of its (Discord) tables. */
async function whereTableExists<Rows>(query: PromiseLike<Rows>, otherwise: () => Rows | Promise<Rows>): Promise<Rows> {
  try {
    return await query;
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    return otherwise();
  }
}

/** A broker login as it is stored: the ciphertext, and which key made it. */
const sealed = (login: string) => ({
  credentials: encryptTokens(login, config.rhTokensVaultKey).toString('base64'),
  credentialsKeyVersion: CREDENTIALS_KEY_VERSION,
});

const labelWithNumber = (label: string, accountNumber: string): string =>
  accountNumber === '' ? label : `${label} · ${accountNumber}`;

/** The direct Robinhood account every user gets at first sign-in. */
const DIRECT_ROBINHOOD_ACCOUNT = {
  adapter: 'robinhood',
  institution: 'robinhood',
  label: 'Robinhood',
} as const;

const ALPACA_ADAPTER = 'alpaca';

/**
 * Whether an account has a connection of record: what the account list shows
 * and what the pipeline fans out over. One rule for every adapter: not
 * disconnected, not refused by its broker (needs reconnect), and holding its own
 * credentials.
 */
const CONNECTED = sql<boolean>`(${accounts.disconnectedAt} is null and not ${accounts.needsReconnect} and ${accounts.credentials} is not null)`;

const ALPACA_WITHOUT_KEYS = and(
  eq(accounts.adapter, ALPACA_ADAPTER),
  eq(accounts.expansion, 'options'),
  accounts.isPaper,
  isNull(accounts.credentials),
  isNull(accounts.disconnectedAt)
);

/** How long the save of a refreshed login waits for the account's row before it lets go of its connection. */
const REFRESHED_LOGIN_LOCK_TIMEOUT = '2s';

/** Key version for ciphertext written under RH_TOKENS_VAULT_KEY (accounts.credentials_key_version). */
const CREDENTIALS_KEY_VERSION = 1;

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
    default: {
      const unknown: never = row.adapter;
      throw new Error(`unknown adapter ${String(unknown)} on account ${row.id}`);
    }
  }
}

function toSettings(row: AccountRecord): ResolvedTradeSettings {
  return {
    executionMode: row.executionMode,
    tradingEnabled: row.tradingEnabled,
    entryPct: row.entryPct,
    maxSingleContractPct: row.maxSingleContractPct,
    maxTradesPerDay: row.maxTradesPerDay,
    cooldownSeconds: row.cooldownSeconds,
    allowedTickers: row.allowedTickers,
    blockedTickers: row.blockedTickers,
    minConfidence: row.minConfidence,
    regularHoursOnly: row.regularHoursOnly,
    allowRiskyTrades: row.allowRiskyTrades,
    riskyMaxPct: row.riskyMaxPct,
    riskyMaxUsd: row.riskyMaxUsd,
    buyUnpricedCallouts: row.buyUnpricedCallouts,
    slippagePct: row.slippagePct,
    followedCallerIds: row.followedCallerIds,
    maxLossPct: row.maxLossPct,
    maxLossUsd: row.maxLossUsd,
    maxDailyLossPct: row.maxDailyLossPct,
    maxDailyLossUsd: row.maxDailyLossUsd,
    exitMode: row.exitMode,
    closeOrTrimPct: row.closeOrTrimPct,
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
