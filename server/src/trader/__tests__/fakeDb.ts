/**
 * In-memory TraderDb for route and pipeline tests.
 *
 * It stores rows the way Postgres does — keyed by account — and filters every
 * read by the `accountId` it was handed, so a route that passes the wrong
 * account (or a hardcoded one) sees the wrong data and the test fails. It also
 * records every scoped call, which is what isolation.test.ts asserts against:
 * no endpoint may query an id other than the caller's.
 *
 * An account's id is never its owner's user id, not even for a user's first
 * account: code that hands a user id where an account id belongs then reads
 * another scope and the test fails. A fixture names the account it means
 * (firstAccountId, or addUser's third argument), never the user.
 */
import { createHash, randomUUID } from 'node:crypto';

import {
  EmbedLike,
  MAX_CONTENT_LENGTH,
  assembleMessageText,
  truncateSafe,
} from '../../shared/embedText.js';
import { realizedOptionPnl } from '../dailyLoss.js';
import { openOptionLots } from '../lots.js';
import {
  TradeSettingsSchema,
  isTerminalOrderState,
  type Callout,
  type Decision,
  type ResolvedTradeSettings,
  type TradeSettings,
} from '../../shared/types.js';
import { SENDING_REASON } from '../db.js';
import { SETTINGS_RULES, SettingsRuleError } from '../settingsRules.js';
import type {
  ApprovalOutcome,
  AuthUser,
  Caller,
  CalloutFeedStatus,
  MessageDisposition,
  PendingMessage,
  StoredCallout,
  StoredPassword,
  StoredRecap,
  StoredRecapInsight,
  TraderDb,
} from '../db.js';
import type { PersistedState } from '../robinhood/types.js';
import { optionLabel } from '../../shared/types.js';
import type { TrackedPosition } from '../book/ladder.js';
import type { AccountRow } from '../broker/types.js';

/** An in-memory `messages` row: capture columns + the trader's verdict marks. */
export interface FakeMessageRow {
  readonly messageId: string;
  readonly channelId: string;
  readonly channelName: string | null;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorAvatarUrl: string | null;
  readonly content: string;
  readonly embeds: readonly Record<string, unknown>[];
  readonly sentAt: string;
  readonly deletedAt: string | null;
  readonly disposition: MessageDisposition | null;
  readonly parse: Callout | null;
  readonly processedAt: string | null;
  readonly claimedAt?: string | null;
  readonly claimedBy?: string | null;
  readonly replyToMessageId?: string | null;
}

/** Seed shape for messages rows; everything optional except identity + time. */
export type SeedMessage = Partial<FakeMessageRow> &
  Pick<FakeMessageRow, 'messageId' | 'sentAt'>;

const FEED_STATUS: Record<Exclude<MessageDisposition, 'recap'>, CalloutFeedStatus> = {
  callout: 'parsed',
  not_callout: 'not_callout',
  failed: 'failed',
  missed: 'skipped',
};

const DISPOSITION_FROM_FEED_STATUS: Record<CalloutFeedStatus, MessageDisposition> = {
  parsed: 'callout',
  not_callout: 'not_callout',
  failed: 'failed',
  skipped: 'missed',
};

interface FakeTradeRow {
  readonly accountId: string;
  decision: Decision;
  readonly clientOrderId: string;
  approvedAt?: string;
  sentAt?: Date;
  isInDoubt?: boolean;
}

export interface ScopedCall {
  readonly method: string;
  /** The account id the call was scoped to. */
  readonly scopeId: string;
}

/** The id addUser gives a user's first account when the test names none. */
export const firstAccountId = (userId: string): string => `account-of-${userId}`;

/** The id the roster gives a Discord author, always the same one, for followedCallerIds. */
export const callerIdOf = (authorId: string): string => {
  const hex = createHash('md5').update(authorId).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** What an account needs before it may buy: trading on and an entry amount, here 0.5% of buying power. */
export const BUYING = { tradingEnabled: true, entryPct: 0.5 } as const satisfies TradeSettings;

/** A direct Robinhood account row; its owner is a user of another id unless told otherwise. */
export const fakeAccount = (id: string, userId: string = `owner-of-${id}`): AccountRow => ({
  id,
  userId,
  expansion: 'options',
  adapter: 'robinhood',
  institution: 'robinhood',
  externalAccountId: null,
  label: 'Robinhood',
  isPaper: false,
  needsReconnect: false,
  adapterData: {},
});

export const fakeAlpacaPaperAccount = (id: string, userId: string): AccountRow => ({
  id,
  userId,
  expansion: 'options',
  adapter: 'alpaca',
  institution: 'alpaca-paper',
  externalAccountId: `alpaca-${id}`,
  label: 'Alpaca Paper',
  isPaper: true,
  needsReconnect: false,
  adapterData: {},
});

/** A stored broker connection, shaped like what the MCP SDK persists. */
export const fakeTokens = (accessToken: string, refreshToken?: string): PersistedState => ({
  tokens: {
    access_token: accessToken,
    token_type: 'Bearer',
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
  },
});

/** What readBuyer knows of an event: a followed Caller's own feed unless a test says otherwise. */
export interface FakeEvent {
  readonly signalId?: string | null;
  readonly isFollowing?: boolean;
  readonly isTestFeed?: boolean;
  readonly isAlwaysRisky?: boolean;
  /** The account's exceptions for the event's Caller. */
  readonly exceptions?: Partial<ResolvedTradeSettings>;
}

export interface FakeDb extends TraderDb {
  /** Every scoped query this db has served, in order. */
  readonly calls: ScopedCall[];
  /**
   * Register a user with a never-expiring session for `accessToken`, and their
   * direct Robinhood account (selected): firstAccountId(user.id) unless given.
   */
  addUser(user: AuthUser, accessToken: string, accountId?: string): void;
  /** Add a further account to its user; `select` makes it the one their routes act on. */
  addAccount(account: AccountRow, options?: { readonly select?: boolean }): void;
  /**
   * Write users.selected_account_id as a bad row would hold it: an id the
   * user does not own, or null where the selected account was deleted.
   */
  corruptSelection(userId: string, accountId: string | null): void;
  /** Make the account's row unreadable, as adapter_data its adapter cannot use would. */
  corruptAccount(accountId: string): void;
  /** The account row for an id, created as a direct Robinhood account when unknown. */
  account(accountId: string): AccountRow;
  seedSettings(accountId: string, settings: TradeSettings): void;
  seedDecision(accountId: string, decision: Decision): void;
  /** Store a RelayDesk event, or change what is known of it. */
  seedEvent(eventId: string, event?: FakeEvent): void;
  seedBrokerTokens(accountId: string, state: PersistedState): void;
  /** Connect an Alpaca account with keys of its own. */
  seedAlpacaKeys(accountId: string): void;
  /** Seed an already-judged message row from its feed shape. */
  seedCallout(callout: StoredCallout): void;
  /** Seed a raw messages row (unprocessed unless marks are given). */
  seedMessage(row: SeedMessage): void;
  /** Inspect a messages row (verdict marks included); null when unknown. */
  getMessage(messageId: string): FakeMessageRow | null;
  /** Put an email on the invite list. */
  allowEmail(email: string): void;
  /** Inspect a tracked callout row; null when unknown. */
  getTracked(messageId: string): TrackedPosition | null;
}

export function createFakeDb(): FakeDb {
  const calls: ScopedCall[] = [];
  /** Account id -> row, in creation order. */
  const accounts = new Map<string, AccountRow>();
  /** User id -> the account their routes act on. */
  const selectedAccounts = new Map<string, string>();
  /** Accounts whose row cannot be read (corruptAccount). */
  const unreadable = new Set<string>();
  const settings = new Map<string, ResolvedTradeSettings>();
  const settingsOf = (accountId: string): ResolvedTradeSettings =>
    settings.get(accountId) ?? TradeSettingsSchema.parse({});
  /** Refuses what the constraints on `accounts` refuse, with the same message. */
  const store = (accountId: string, value: ResolvedTradeSettings): ResolvedTradeSettings => {
    const isPaper = accounts.get(accountId)?.isPaper ?? false;
    const broken = SETTINGS_RULES.find((rule) => rule.isBroken(value, isPaper));
    if (broken) throw new SettingsRuleError(broken.message);
    settings.set(accountId, value);
    return value;
  };
  const trades: FakeTradeRow[] = [];
  const events = new Map<string, FakeEvent>();
  const brokerTokens = new Map<string, PersistedState>();
  const alpacaCredentials = new Map<string, import('../alpaca/credentials.js').AlpacaStoredCredentials>();
  /** Accounts with disconnected_at set: disconnected here, or found gone by a sync. */
  const disconnected = new Set<string>();
  const messages = new Map<string, FakeMessageRow>();
  /** Newest first. */
  const callerCallouts = (authorId: string, ticker: string, before: Date): Callout[] =>
    [...messages.values()]
      .filter(
        (row) =>
          row.authorId === authorId &&
          row.disposition === 'callout' &&
          row.parse?.ticker === ticker.toUpperCase() &&
          Date.parse(row.sentAt) < before.getTime()
      )
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))
      .flatMap((row) => (row.parse ? [row.parse] : []));
  const callers = new Map<string, Caller>();
  const recaps = new Map<string, StoredRecap>();
  const recapInsights = new Map<number, StoredRecapInsight>();
  const tracked = new Map<string, TrackedPosition>();
  const usersByEmail = new Map<string, AuthUser>();
  const allowedEmails = new Set<string>();
  /** Bearer token -> session; a null expiry never ends (addUser's tokens). */
  const sessions = new Map<string, { user: AuthUser; expiresAt: Date | null }>();
  /** User id -> password. */
  const passwords = new Map<string, StoredPassword>();

  const newTrade = (accountId: string, decision: Decision): FakeTradeRow => ({ accountId, decision, clientOrderId: randomUUID() });
  const tradeOf = (accountId: string, messageId: string): FakeTradeRow | undefined =>
    trades.find((row) => row.accountId === accountId && row.decision.messageId === messageId);
  const isSent = ({ kind }: Decision): boolean => kind === 'submitted' || kind === 'sending';

  const moveApproval = (
    accountId: string,
    messageId: string,
    from: (decision: Decision) => boolean,
    { kind, code, reason, order, approvedAt }: ApprovalOutcome
  ): boolean => {
    const row = trades.find(
      (r) => r.accountId === accountId && r.decision.messageId === messageId && from(r.decision)
    );
    if (row) {
      row.decision = { ...row.decision, kind, code, reason, order };
      row.approvedAt = approvedAt;
    }
    return row !== undefined;
  };

  const record = <T>(method: string, scopeId: string, value: T): T => {
    calls.push({ method, scopeId });
    return value;
  };
  const lotRows = (accountId: string) =>
    trades
      .filter((row) => row.accountId === accountId)
      .map((row) => ({
        id: row.decision.messageId,
        messageId: row.decision.messageId,
        action: row.decision.action,
        authorId: messages.get(row.decision.messageId)?.authorId ?? null,
        at: row.decision.at,
        order: row.decision.order,
        isSending: row.decision.kind === 'sending',
      }));
  const decisionsFor = (accountId: string): Decision[] =>
    trades.filter((row) => row.accountId === accountId).map((row) => row.decision);
  // The selected account, or the user's oldest readable one when that
  // selection is not theirs or cannot be read.
  const selectedAccountOf = (userId: string): AccountRow | null => {
    const readable = (account: AccountRow | undefined): account is AccountRow =>
      account?.userId === userId && !unreadable.has(account.id);
    const selected = accounts.get(selectedAccounts.get(userId) ?? '');
    if (readable(selected)) return selected;
    return [...accounts.values()].find(readable) ?? null;
  };
  // Seeding or opening an account nobody registered creates it, as the
  // pipeline and monitor tests do: they never sign a user in.
  const ensureAccount = (accountId: string): AccountRow => {
    const existing = accounts.get(accountId);
    if (existing) return existing;
    const created = fakeAccount(accountId);
    accounts.set(accountId, created);
    if (!selectedAccounts.has(created.userId)) selectedAccounts.set(created.userId, accountId);
    return created;
  };
  const hasLogin = (accountId: string): boolean => brokerTokens.has(accountId) || alpacaCredentials.has(accountId);
  const withoutKeys = (): AccountRow[] =>
    [...accounts.values()].filter(
      ({ id, adapter, isPaper }) => adapter === 'alpaca' && isPaper && !disconnected.has(id) && !hasLogin(id)
    );
  // Mirrors CONNECTED in db.ts.
  const isConnected = (account: AccountRow): boolean =>
    !disconnected.has(account.id) &&
    !account.needsReconnect && hasLogin(account.id);
  const feedRows = (limit: number): FakeMessageRow[] =>
    [...messages.values()]
      .filter((row) => row.disposition !== null && row.disposition !== 'recap')
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt))
      .slice(0, limit);

  return {
    calls,

    addUser(user, accessToken, accountId = firstAccountId(user.id)) {
      sessions.set(accessToken, { user, expiresAt: null });
      if (user.email) usersByEmail.set(user.email.toLowerCase(), user);
      accounts.set(accountId, fakeAccount(accountId, user.id));
      selectedAccounts.set(user.id, accountId);
    },
    addAccount(account, options = {}) {
      accounts.set(account.id, account);
      if (options.select || !selectedAccounts.has(account.userId)) {
        selectedAccounts.set(account.userId, account.id);
      }
    },
    corruptSelection(userId, accountId) {
      if (accountId === null) selectedAccounts.delete(userId);
      else selectedAccounts.set(userId, accountId);
    },
    corruptAccount(accountId) {
      unreadable.add(accountId);
    },
    account: ensureAccount,
    seedSettings(accountId, value) {
      ensureAccount(accountId);
      settings.set(accountId, TradeSettingsSchema.parse(value));
    },
    seedDecision(accountId, decision) {
      ensureAccount(accountId);
      trades.push(newTrade(accountId, decision));
    },
    seedBrokerTokens(accountId, state) {
      ensureAccount(accountId);
      brokerTokens.set(accountId, state);
    },
    seedAlpacaKeys(accountId) {
      alpacaCredentials.set(accountId, { apiKey: `key-${accountId}`, apiSecret: `secret-${accountId}`, paper: true });
    },
    seedCallout(callout) {
      messages.set(callout.messageId, {
        messageId: callout.messageId,
        channelId: callout.channelId,
        channelName: callout.channelName,
        authorId: callout.authorId ?? '',
        authorName: callout.authorName,
        authorAvatarUrl: null,
        content: callout.content,
        embeds: callout.embeds,
        sentAt: callout.timestamp,
        deletedAt: null,
        disposition: DISPOSITION_FROM_FEED_STATUS[callout.parseStatus],
        parse: callout.parse,
        processedAt: callout.timestamp,
      });
    },
    seedMessage(row) {
      messages.set(row.messageId, {
        channelId: 'chan-001',
        channelName: null,
        authorId: 'author-001',
        authorName: 'Demon Alerts',
        authorAvatarUrl: null,
        content: '',
        embeds: [],
        deletedAt: null,
        disposition: null,
        parse: null,
        processedAt: null,
        ...row,
      });
    },
    getMessage(messageId) {
      return messages.get(messageId) ?? null;
    },
    allowEmail(email) {
      allowedEmails.add(email.toLowerCase());
    },
    getTracked(messageId) {
      return tracked.get(messageId) ?? null;
    },

    // ---- Per-account ---------------------------------------------------------

    async getSettings(accountId) {
      return record('getSettings', accountId, settingsOf(accountId));
    },
    async saveSettings(accountId, value) {
      // Mirrors saveSettings in db.ts: what the page left out keeps its saved value.
      const { followedCallerIds, entryPct, closeOrTrimPct, tradingEnabled } = settingsOf(accountId);
      const kept = { followedCallerIds, entryPct, closeOrTrimPct };
      const parsed = TradeSettingsSchema.parse({ ...kept, ...value, tradingEnabled });
      return record('saveSettings', accountId, store(accountId, parsed));
    },
    async setTradingEnabled(accountId, tradingEnabled) {
      const saved = store(accountId, { ...settingsOf(accountId), tradingEnabled });
      return record('setTradingEnabled', accountId, saved);
    },
    async saveFollowing(accountId, followedCallerIds) {
      const updated = { ...settingsOf(accountId), followedCallerIds: [...followedCallerIds] };
      settings.set(accountId, updated);
      return record('saveFollowing', accountId, updated);
    },
    async listDecisions(accountId, limit) {
      const newestFirst = [...decisionsFor(accountId)].sort((a, b) => b.at.localeCompare(a.at));
      return record('listDecisions', accountId, newestFirst.slice(0, limit));
    },
    async listDecisionsToShow(accountId, limit) {
      const own = trades.filter((r) => r.accountId === accountId);
      const waiting = own.filter((r) => r.decision.kind === 'pending_approval');
      const shownFrom = (r: (typeof own)[number]): string => r.approvedAt ?? r.decision.at;
      const latest = own
        .filter((r) => r.decision.kind !== 'pending_approval')
        .sort((a, b) => shownFrom(b).localeCompare(shownFrom(a)))
        .slice(0, limit);
      const shown = [...waiting, ...latest].map((r) => r.decision);
      return record('listDecisionsToShow', accountId, shown.sort((a, b) => b.at.localeCompare(a.at)));
    },
    async listOpenOptionLots(accountId, options) {
      return record('listOpenOptionLots', accountId, openOptionLots(lotRows(accountId), options));
    },
    async realizedOptionPnlSince(accountId, since) {
      return record('realizedOptionPnlSince', accountId, realizedOptionPnl(lotRows(accountId), since));
    },
    async recordDecision(accountId, decision) {
      // Mirrors trades_account_message_uidx + ON CONFLICT DO NOTHING.
      if (trades.some((r) => r.accountId === accountId && r.decision.messageId === decision.messageId)) {
        return;
      }
      trades.push(newTrade(accountId, decision));
      record('recordDecision', accountId, undefined);
    },
    async saveSending(accountId, decision, clientOrderId) {
      const existing = tradeOf(accountId, decision.messageId);
      if (existing === undefined) {
        trades.push({ ...newTrade(accountId, decision), clientOrderId, sentAt: new Date() });
      }
      const isOurs = existing === undefined || (existing.clientOrderId === clientOrderId && existing.decision.kind === 'sending');
      return record('saveSending', accountId, isOurs);
    },
    async resolvePendingApproval(accountId, messageId, outcome) {
      const moved = moveApproval(accountId, messageId, (d) => d.kind === 'pending_approval', outcome);
      return record('resolvePendingApproval', accountId, moved);
    },
    async claimPendingApproval(accountId, messageId, order, approvedAt) {
      const row = tradeOf(accountId, messageId);
      const isOurs =
        row?.decision.kind === 'pending_approval' ||
        (row?.decision.kind === 'sending' && row.decision.order?.approvalId === order.approvalId);
      if (row?.decision.kind === 'pending_approval') {
        row.decision = { ...row.decision, kind: 'sending', code: null, reason: SENDING_REASON, order };
        row.approvedAt = approvedAt;
        row.sentAt = new Date();
      }
      return record('claimPendingApproval', accountId, isOurs ? row!.clientOrderId : null);
    },
    async settleSending(accountId, messageId, { kind, code, reason, order, doubt }) {
      const row = tradeOf(accountId, messageId);
      const isSending = row?.decision.kind === 'sending';
      if (isSending) {
        row.decision = { ...row.decision, kind, code, reason, order: { ...row.decision.order!, ...order } };
        row.isInDoubt = doubt !== undefined;
      }
      return record('settleSending', accountId, isSending);
    },
    async listSending(savedBefore) {
      return trades
        .filter((row) => row.decision.kind === 'sending' && (row.sentAt ?? new Date(row.decision.at)) < savedBefore)
        .map(({ accountId, decision, clientOrderId, isInDoubt }) => ({ accountId, decision, clientOrderId, isInDoubt: isInDoubt === true }));
    },
    async updateOrder(accountId, messageId, order) {
      const row = trades.find((r) => r.accountId === accountId && r.decision.messageId === messageId);
      if (row) row.decision = { ...row.decision, order };
      record('updateOrder', accountId, undefined);
    },
    async decisionsByMessageId(accountId, messageIds) {
      const wanted = new Set(messageIds);
      const found = new Map<string, Decision>();
      for (const decision of decisionsFor(accountId)) {
        if (wanted.has(decision.messageId)) found.set(decision.messageId, decision);
      }
      return record('decisionsByMessageId', accountId, found);
    },
    async feedVersion(accountId, limit) {
      const rows = feedRows(limit);
      const ids = new Set(rows.map((row) => row.messageId));
      const decisions = decisionsFor(accountId).filter((d) => ids.has(d.messageId));
      const version = createHash('md5')
        .update(JSON.stringify([accountId, rows, decisions]))
        .digest('hex');
      return record('feedVersion', accountId, version);
    },
    seedEvent(eventId, event = {}) {
      events.set(eventId, event);
    },
    async readBuyer(accountId, eventId) {
      const event = events.get(eventId);
      if (!event) return record('readBuyer', accountId, null);
      const account = ensureAccount(accountId);
      return record('readBuyer', accountId, {
        account,
        isConnected: isConnected(account),
        isFollowing: event.isFollowing ?? true,
        isTestFeed: event.isTestFeed ?? false,
        isAlwaysRisky: event.isAlwaysRisky ?? false,
        settings: { ...settingsOf(accountId), ...event.exceptions },
      });
    },
    async listHoldings(accountId, symbol, option) {
      const open = new Map(openOptionLots(lotRows(accountId)).map((lot) => [lot.lotId, lot.openQty]));
      const holdings = trades
        .filter(({ accountId: owner, decision: { action, order, kind } }) =>
          owner === accountId && action === 'buy' && (kind === 'submitted' || kind === 'sending') &&
          order?.symbol === symbol && order.option != null && optionLabel(order.option) === optionLabel(option))
        .map(({ decision: { messageId, order } }) => ({
          signalId: events.get(messageId)?.signalId ?? null,
          openQuantity: open.get(messageId) ?? 0,
          mayStillFill: order?.status !== 'filled' && !isTerminalOrderState(order?.status ?? null),
          isNotFound: false,
        }))
        .filter(({ openQuantity, mayStillFill }) => openQuantity > 0 || mayStillFill);
      return record('listHoldings', accountId, holdings);
    },
    async countEntriesSince(accountId, since) {
      const count = decisionsFor(accountId).filter(
        (d) => isSent(d) && d.action === 'buy' && Date.parse(d.at) >= since.getTime()
      ).length;
      return record('countEntriesSince', accountId, count);
    },
    async lastSubmittedAt(accountId, ticker) {
      const times = decisionsFor(accountId)
        .filter((d) => isSent(d) && d.ticker === ticker.toUpperCase())
        .map((d) => Date.parse(d.at));
      return record('lastSubmittedAt', accountId, times.length ? new Date(Math.max(...times)) : null);
    },
    async getBrokerTokens(accountId) {
      return record('getBrokerTokens', accountId, brokerTokens.get(accountId) ?? null);
    },
    async saveBrokerTokens(accountId, state) {
      brokerTokens.set(accountId, state);
      disconnected.delete(accountId);
      const account = accounts.get(accountId);
      if (account?.needsReconnect) accounts.set(accountId, { ...account, needsReconnect: false });
      record('saveBrokerTokens', accountId, undefined);
    },
    async saveRefreshedLogin(accountId, state) {
      record('saveRefreshedLogin', accountId, undefined);
      if (disconnected.has(accountId) || !brokerTokens.has(accountId)) return false;
      brokerTokens.set(accountId, state);
      const account = accounts.get(accountId);
      if (state.tokens && account) accounts.set(accountId, { ...account, needsReconnect: false });
      return true;
    },
    async deleteBrokerTokens(accountId) {
      brokerTokens.delete(accountId);
      alpacaCredentials.delete(accountId);
      disconnected.add(accountId);
      record('deleteBrokerTokens', accountId, undefined);
    },
    async getAlpacaCredentials(accountId) {
      return record('getAlpacaCredentials', accountId, alpacaCredentials.get(accountId) ?? null);
    },
    async countAlpacaAccountsWithoutKeys() {
      return withoutKeys().length;
    },
    async adoptAlpacaKeys(externalAccountId, keys) {
      const adopting = withoutKeys().filter((account) => account.externalAccountId === externalAccountId);
      for (const { id } of adopting) alpacaCredentials.set(id, keys);
      return adopting.length;
    },

    // ---- Shared --------------------------------------------------------------

    async markNeedsReconnect(accountId) {
      const account = accounts.get(accountId);
      if (account) accounts.set(accountId, { ...account, needsReconnect: true });
    },
    async listConnectedAccounts() {
      // Tokens seeded for an account nobody registered still make it one.
      for (const accountId of brokerTokens.keys()) ensureAccount(accountId);
      return [...accounts.values()].filter((account) => isConnected(account) && !unreadable.has(account.id));
    },
    async listOpenOrders(since) {
      return trades
        .filter(
          ({ decision }) =>
            (decision.kind === 'submitted' || decision.kind === 'max_loss_exit') &&
            Date.parse(decision.at) >= since.getTime() &&
            decision.order?.orderId != null &&
            !isTerminalOrderState(decision.order.status)
        )
        .sort((a, b) => a.decision.at.localeCompare(b.decision.at))
        .map(({ accountId, decision }) => ({ accountId, decision }));
    },
    async listUnprocessedMessages(limit) {
      return [...messages.values()]
        .filter((row) => row.processedAt === null)
        .sort((a, b) => a.sentAt.localeCompare(b.sentAt))
        .slice(0, limit)
        .map(
          (row): PendingMessage => ({
            messageId: row.messageId,
            channelId: row.channelId,
            channelName: row.channelName,
            authorId: row.authorId,
            authorName: row.authorName,
            authorAvatarUrl: row.authorAvatarUrl,
            content: row.content,
            embeds: row.embeds,
            sentAt: row.sentAt,
            deletedAt: row.deletedAt,
            disposition: row.disposition,
            replyToMessageId: row.replyToMessageId ?? null,
          })
        );
    },
    async latestIngestAt() {
      // The fake stores no captured_at; sentAt stands in for it.
      const newest = [...messages.values()].map((row) => row.sentAt).sort().at(-1);
      return newest === undefined ? null : new Date(newest);
    },
    async setMessageDisposition(messageId, disposition, parse) {
      // Mirrors the real UPDATE, except a missing row is created so pipeline
      // tests can process bare envelopes and still assert the verdict.
      const existing = messages.get(messageId);
      messages.set(messageId, {
        channelId: 'chan-001',
        channelName: null,
        authorId: 'author-001',
        authorName: 'Demon Alerts',
        authorAvatarUrl: null,
        content: '',
        embeds: [],
        sentAt: new Date(0).toISOString(),
        deletedAt: null,
        processedAt: null,
        messageId,
        ...existing,
        disposition,
        parse,
      });
    },
    async claimMessage(messageId, instanceId, staleBefore) {
      const existing = messages.get(messageId);
      if (!existing || existing.processedAt !== null) return false;
      const claimedAt = existing.claimedAt ?? null;
      const claimable =
        claimedAt === null ||
        existing.claimedBy === instanceId ||
        Date.parse(claimedAt) < staleBefore.getTime();
      if (!claimable) return false;
      messages.set(messageId, {
        ...existing,
        claimedAt: new Date().toISOString(),
        claimedBy: instanceId,
      });
      return true;
    },
    async getMessageClaimant(messageId) {
      return messages.get(messageId)?.claimedBy ?? null;
    },
    async markMessageProcessed(messageId) {
      const existing = messages.get(messageId);
      if (existing) {
        messages.set(messageId, {
          ...existing,
          processedAt: new Date().toISOString(),
          claimedAt: null,
        });
      }
    },
    async listenForMessages() {
      return false;
    },
    async listCallouts(limit) {
      return feedRows(limit).map(
        (row): StoredCallout => ({
          messageId: row.messageId,
          channelId: row.channelId,
          channelName: row.channelName,
          authorId: row.authorId,
          authorName: row.authorName,
          // Same read-time flatten the real listCallouts performs.
          content: truncateSafe(
            assembleMessageText({
              body: row.content,
              stickerNames: [],
              attachmentUrls: [],
              embeds: row.embeds as readonly EmbedLike[],
            }),
            MAX_CONTENT_LENGTH
          ),
          timestamp: row.sentAt,
          embeds: row.embeds,
          parse: row.parse,
          parseStatus: FEED_STATUS[row.disposition as Exclude<MessageDisposition, 'recap'>],
        })
      );
    },
    async listCallerEntries(authorId, ticker, before, limit) {
      return callerCallouts(authorId, ticker, before)
        .filter((callout) => callout.action === 'buy')
        .slice(0, limit);
    },
    async listCallerCallouts(authorId, ticker, before, limit) {
      return callerCallouts(authorId, ticker, before).slice(0, limit);
    },
    async getMessageParse(messageId) {
      const row = messages.get(messageId);
      return row?.disposition === 'callout' && row.parse ? { authorId: row.authorId, parse: row.parse } : null;
    },
    async upsertCaller(caller) {
      // Mirrors the real upsert: a null avatar never overwrites a stored one.
      const avatarUrl = caller.avatarUrl ?? callers.get(caller.authorId)?.avatarUrl ?? null;
      const id = callerIdOf(caller.authorId);
      callers.set(caller.authorId, { ...caller, id, avatarUrl });
      return id;
    },
    async listCallers() {
      return [...callers.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
    },
    async saveRecap(recap) {
      recaps.set(recap.messageId, recap);
    },
    async listRecapMetas(messageIds) {
      const metas = new Map<string, { messageId: string; contentHash: string; parserVersion: number }>();
      for (const id of messageIds) {
        const row = recaps.get(id);
        if (row) {
          metas.set(id, {
            messageId: row.messageId,
            contentHash: row.contentHash,
            parserVersion: row.parserVersion,
          });
        }
      }
      return metas;
    },
    async listRecapsSince(sinceDate) {
      return [...recaps.values()]
        .filter((r) => r.recapDate !== null && r.recapDate >= sinceDate)
        .sort((a, b) => a.recapDate!.localeCompare(b.recapDate!));
    },
    async latestRecapPostedAt() {
      const times = [...recaps.values()].map((r) => r.postedAt);
      return times.length ? times.sort().at(-1)! : null;
    },
    async listRecapsWithStaleParse(version) {
      return [...recaps.values()].filter((r) => r.parserVersion < version);
    },
    async getRecapInsight(windowDays) {
      return recapInsights.get(windowDays) ?? null;
    },
    async saveRecapInsight(insight) {
      recapInsights.set(insight.windowDays, insight);
    },
    async openTrackedCallout(position) {
      if (!tracked.has(position.messageId)) tracked.set(position.messageId, position);
    },
    async saveTrackedCallout(position) {
      if (tracked.has(position.messageId)) tracked.set(position.messageId, position);
    },
    async listTrackedOpen() {
      return [...tracked.values()]
        .filter((p) => p.closedAt === null)
        .sort((a, b) => a.openedAt.localeCompare(b.openedAt));
    },
    async findTrackedOpen(authorId, ticker, option) {
      return (
        [...tracked.values()]
          .filter(
            (p) =>
              p.closedAt === null &&
              p.authorId === authorId &&
              p.ticker === ticker.toUpperCase() &&
              optionLabel(p.option) === optionLabel(option)
          )
          .sort((a, b) => b.openedAt.localeCompare(a.openedAt))[0] ?? null
      );
    },
    async listTrackedClosedSince(since) {
      return [...tracked.values()]
        .filter((p) => p.closedAt !== null && (since === null || Date.parse(p.closedAt) >= since.getTime()))
        .sort((a, b) => b.closedAt!.localeCompare(a.closedAt!));
    },

    // ---- Auth ----------------------------------------------------------------

    async userForSignIn(email) {
      const normalized = email.trim().toLowerCase();
      const existing = usersByEmail.get(normalized);
      if (existing) return existing;
      if (!allowedEmails.has(normalized)) return null;
      const created: AuthUser = { id: `user-${usersByEmail.size + 1}`, email: normalized };
      usersByEmail.set(normalized, created);
      const accountId = firstAccountId(created.id);
      accounts.set(accountId, fakeAccount(accountId, created.id));
      selectedAccounts.set(created.id, accountId);
      return created;
    },
    async getSelectedAccount(userId) {
      return selectedAccountOf(userId);
    },
    async listAccounts(userId) {
      const owned = [...accounts.values()].filter((account) => account.userId === userId);
      return {
        accounts: owned
          .filter((account) => !unreadable.has(account.id))
          .map((account) => {
            const resolved = settingsOf(account.id);
            return {
              account,
              connected: isConnected(account),
              executionMode: resolved.executionMode,
              followedCallerIds: resolved.followedCallerIds,
            };
          }),
        unusable: owned
          .filter((account) => unreadable.has(account.id))
          .map(({ id, label, institution, isPaper }) => ({ id, label, institution, isPaper })),
      };
    },
    async ensureAlpacaPaperAccount(userId, ids, keys) {
      const existing = [...accounts.values()].find(
        (account) =>
          account.userId === userId &&
          account.adapter === 'alpaca' &&
          account.externalAccountId === ids.externalAccountId
      );
      const id = existing?.id ?? randomUUID();
      const row: AccountRow = {
        id,
        userId,
        adapter: 'alpaca',
        institution: 'alpaca-paper',
        externalAccountId: ids.externalAccountId,
        label: ids.accountNumber === '' ? 'Alpaca Paper' : `Alpaca Paper · ${ids.accountNumber}`,
        isPaper: true,
        needsReconnect: false,
        adapterData: {},
        expansion: 'options',
      };
      accounts.set(id, row);
      alpacaCredentials.set(id, keys);
      disconnected.delete(id);
      return row;
    },
    async ensureFuturesTradingAccount(userId, ids) {
      const externalAccountId = `${ids.externalAccountId}:futures`;
      const existing = [...accounts.values()].find(
        (account) =>
          account.userId === userId && account.adapter === 'alpaca' && account.externalAccountId === externalAccountId
      );
      const id = existing?.id ?? randomUUID();
      const labelBase = ids.isPaper ? 'Futures Paper' : 'Futures';
      const row: AccountRow = {
        id,
        userId,
        adapter: 'alpaca',
        institution: ids.isPaper ? 'alpaca-futures-paper' : 'alpaca-futures',
        externalAccountId,
        label: ids.accountNumber === '' ? labelBase : `${labelBase} · ${ids.accountNumber}`,
        isPaper: ids.isPaper,
        needsReconnect: false,
        adapterData: {},
        expansion: 'futures',
      };
      accounts.set(id, row);
      disconnected.delete(id);
      return row;
    },
    async selectAccount(userId, accountId) {
      // Mirrors the real UPDATE: matched among this user's own accounts only.
      if (accounts.get(accountId)?.userId !== userId) return false;
      selectedAccounts.set(userId, accountId);
      return true;
    },
    async findPassword(email) {
      const user = usersByEmail.get(email.trim().toLowerCase());
      return (user && passwords.get(user.id)) ?? null;
    },
    async setPassword(userId, passwordHash) {
      const user = [...usersByEmail.values()].find((candidate) => candidate.id === userId);
      if (!user) throw new Error(`no user ${userId}`);
      passwords.set(userId, { id: randomUUID(), hash: passwordHash, user });
      for (const [token, session] of sessions) if (session.user.id === userId) sessions.delete(token);
    },
    async createSession(password, token, expiresAt) {
      // The real insert fails on its foreign key.
      if (passwords.get(password.user.id)?.id !== password.id) throw new Error('the password was replaced');
      sessions.set(token, { user: password.user, expiresAt });
    },
    async deleteSession(token) {
      sessions.delete(token);
    },
    async findUserByEmail(email) {
      return usersByEmail.get(email.trim().toLowerCase()) ?? null;
    },
    async verifyAccessToken(token) {
      const session = sessions.get(token);
      if (!session) return null;
      if (session.expiresAt !== null && session.expiresAt <= new Date()) return null;
      return { user: session.user, account: selectedAccountOf(session.user.id) };
    },
  };
}
