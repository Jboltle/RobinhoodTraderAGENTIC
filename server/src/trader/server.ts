/**
 * Trader HTTP server: the per-account REST API (feed, position performance,
 * trade settings, Robinhood connection, Alpaca paper). Message ingestion does not pass
 * through HTTP any more — the poller reads the `messages` table directly.
 *
 * Every /api route runs behind the session-token hook in auth.ts and reads or
 * writes only the acting user's selected account (requireAccount). Kept
 * separate from index.ts (which auto-runs main() on import) so routes can be
 * tested with fastify.inject and mocked deps.
 */
import { randomUUID } from 'node:crypto';

import fastifyCors from '@fastify/cors';
import fastifyEtag from '@fastify/etag';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';

import { createLogger, errorFields } from '../shared/logger.js';
import {
  FollowingSaveSchema,
  SettingsSaveSchema,
  TradingSwitchSchema,
  type AssetType,
  type Decision,
  type ExecutionMode,
  type OptionType,
  type ResolvedTradeSettings,
  type SubmittedOrder,
  type TradeOrder,
  type TradeExecutionMode,
} from '../shared/types.js';
import { bearerToken, registerAuth, requireAccount, requireUser } from './auth.js';
import { optionOnly } from './broker/instrument.js';
import { cancelStops } from './stops.js';
import {
  BOOK_PERIODS,
  isoDateEt,
  periodStartDate,
  viewOf,
  type BookPeriod,
} from './book/ladder.js';
import { type ApprovalOutcome, type AuthUser, type StoredCallout, type TraderDb, type UnusableAccount } from './db.js';
import { DatabaseError, saveFailure } from './db/errors.js';
import type { TraderEvents } from './events.js';
import { stillHeld, type OpenOptionLot } from './lots.js';
import { isSentOrder, resolveEquityEntry, resolveOptionEntry } from './maxLoss.js';
import {
  CapitalConstraintError,
  NoQuoteError,
  riskyLimitUsd,
  sharesHeld,
  tradeFailure,
  withinRiskyLimit,
} from './pipeline/execute.js';
import { summarize, summarizeApprovalChanges } from './pipeline/summarize.js';
import { refuseBuyer } from './ingest/buy.js';
import { UNPRICED_BUYS_OFF, entryRefusal } from './pipeline/riskFilter.js';
import { NoLivePriceError, liveLimitOf, needsFreshQuote, requoteHeldBuy, type LiveLimit } from './pipeline/unpricedBuy.js';
import {
  DEFAULT_RECAP_WINDOW_DAYS,
  RECAP_WINDOW_DAYS_CHOICES,
  computeRecapPerformance,
  isoDateDaysAgo,
} from './recaps/analytics.js';
import { readTokenStatus } from './robinhood/mcpClient.js';
import { sendSaved } from './sendOrder.js';
import { SettingsRuleError } from './settingsRules.js';
import { executionModeFor } from './broker/paperAccount.js';
import { BrokerBusyError, BrokerUnavailableError } from './broker/errors.js';
import type { McpRegistry } from './broker/registry.js';
import { readEquityMarks } from './broker/equityMarks.js';
import type { AccountRow, Broker, BrokerPosition, UserBroker } from './broker/types.js';
import type { TokenState } from './robinhood/types.js';
import { createAlpaca } from './alpaca/client.js';
import type { DeploymentAlpaca } from './alpaca/deploymentKeys.js';

const log = createLogger('trader:server');

const DEFAULT_DECISIONS_LIMIT = 50;
const DEFAULT_CALLOUTS_LIMIT = 100;
const ALREADY_HANDLED = 'that trade was already approved or rejected; reload to see what happened to it';
/** Tells the dashboard that nothing was sent and the trade can be approved again. */
const STILL_PENDING_CODE = 'still_pending';
const NO_SIZE_SHOWN =
  'This trade had no price when it came in, so it has no size yet. Reload the page: once your broker has a price, it shows the size to approve.';
const APPROVE_AGAIN = 'The trade is still waiting: approve it again to retry.';
/**
 * How far back the performance view looks for the order that opened a
 * position. Deeper than the feed page: a position held for weeks still needs
 * its entry price, and the feed's 50 rows would lose it.
 */
const PERFORMANCE_HISTORY_LIMIT = 500;
// ponytail: fixed cadences; make these settings if anyone ever needs to
// tune them.
const SSE_PERFORMANCE_INTERVAL_MS = 10_000;
/** One extra read after a 429, sooner than the regular tick, so the notice does not sit. */
const BROKER_BUSY_RETRY_MS = 1_000;
const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
/**
 * How often a cached connection (an open stream, the status/portfolio polls)
 * confirms its account still has stored credentials: the backstop for ones
 * removed outside this process (auth:reset).
 */
const CONNECTION_CHECK_INTERVAL_MS = 60_000;
/** How long an open stream can outlive its session (sign-out, expiry, a password reset). */
const SSE_SESSION_CHECK_INTERVAL_MS = 60_000;
/**
 * How far back GET /api/book reads closed rows for the today / week periods
 * before trimming to ET trading days in code. Wider than a week so the ET
 * day boundary never cuts a row off.
 */
const BOOK_RECENT_LOOKBACK_MS = 9 * 24 * 60 * 60 * 1000;
/** How long POST /api/broker/connect waits for Robinhood to hand us a URL. */
const AUTH_URL_TIMEOUT_MS = 15_000;
const AUTH_URL_POLL_MS = 100;
/**
 * A Robinhood account has one agent slot, so a login from a deployment that
 * never trades on Robinhood (staging) would take it away from the one that does.
 */
const NO_ROBINHOOD_LOGIN_MODES: ReadonlySet<TradeExecutionMode> = new Set(['read_only', 'paper_only']);
const robinhoodLoginRefused = (mode: TradeExecutionMode): string =>
  `Robinhood cannot be connected from this environment (TRADE_EXECUTION_MODE=${mode})`;
const NO_ROBINHOOD_ACCOUNT_ERROR = 'this user has no Robinhood account to connect';
/** One answer for "not the owner" and "no keys here": neither is told which. */
const ALPACA_UNAVAILABLE_ERROR = 'Alpaca paper is not available for this sign-in';
const ALPACA_READ_FAILED_ERROR = 'Alpaca could not be read. Nothing was changed. Try again.';
const ALPACA_KEYS_REJECTED_ERROR = 'those Alpaca keys were refused or could not be read';
const ALPACA_LIVE_KEYS_ERROR = 'only Alpaca paper keys may be connected here';
const STARTING_ERROR = 'The trader is starting and cannot answer yet. Try again in a moment.';
const UNEXPECTED_ERROR = 'That did not work. Reload the page to see what was saved, then try again.';
/** Statuses below this are the request's own fault, and their message says what is wrong with it. */
const SERVER_ERROR_STATUS = 500;
const UNUSABLE_ACCOUNT_ERROR =
  'that account cannot be used: its saved connection details cannot be read. Nothing was changed.';

/** Full redirect URL the user copied from the dead-end 127.0.0.1 tab. */
const BrokerCallbackBodySchema = z.object({ redirectUrl: z.string() });

/** `force` tears down the current session first — the settings Reconnect. */
const BrokerConnectBodySchema = z.object({ force: z.boolean().optional() });
const AlpacaConnectBodySchema = z.object({
  apiKey: z.string().trim().min(1),
  apiSecret: z.string().trim().min(1),
});

const SelectAccountBodySchema = z.object({ accountId: z.string().min(1) });

/** One account in GET /api/accounts: what the account menu shows about it. */
export interface AccountSummary {
  readonly id: string;
  readonly label: string;
  readonly institution: string;
  readonly isPaper: boolean;
  readonly connected: boolean;
  readonly needsReconnect: boolean;
  readonly executionMode: ExecutionMode;
  readonly followedCallerCount: number;
}

export interface AlpacaAccountSummary extends AccountSummary {
  readonly externalAccountId: string;
}

/** A later adapter adds one variant. */
export type BrokerEntry =
  | { readonly adapter: 'robinhood'; readonly account: AccountSummary }
  | {
      readonly adapter: 'alpaca';
      /** Keyed by our own account id. */
      readonly accounts: Record<string, AlpacaAccountSummary>;
    };

export interface AccountsResponse {
  /** The account every per-account route acts on for this user right now. */
  readonly selectedAccountId: string;
  /** One entry per adapter the user has an account through. */
  readonly brokers: BrokerEntry[];
  /**
   * Accounts whose saved details cannot be read: shown, so they do not vanish
   * from the menu, but never selectable. Absent when there are none.
   */
  readonly unusableAccounts?: UnusableAccount[];
  /** Whether this sign-in may add the deployment's Alpaca paper account. */
  readonly canConnectAlpacaPaper: boolean;
}

export interface ServerDeps {
  readonly db: TraderDb;
  readonly events: TraderEvents;
  readonly brokers: McpRegistry;
  /** The deployment's TRADE_EXECUTION_MODE: anything but immediate, for the account, refuses Approve. */
  readonly executionMode: TradeExecutionMode;
  /** Null on a deployment without Alpaca keys. */
  readonly alpaca: (DeploymentAlpaca & { readonly ownerEmail: string | null }) | null;
  /** False until the database is ready for this version: every route answers 503. Always ready when absent. */
  readonly isReady?: () => boolean;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const fastify = Fastify({ logger: false });

  // Browser dashboard (client/) calls /api/* cross-origin.
  // ponytail: registered instance-wide because @fastify/cors has no per-path
  // filter; /webhook is HMAC-protected and /health is public, so the extra
  // scope is harmless. Upgrade path: move /api routes into a prefixed scope.
  fastify.register(fastifyCors, { origin: true, methods: ['GET', 'PUT', 'POST'] });

  // Egress: hash every response so a poll that changed nothing returns a 304
  // with an empty body instead of re-sending 100 callouts. `no-cache` means
  // "store, but revalidate every time" — the browser's HTTP cache then sends
  // If-None-Match on its own and serves the cached body on 304, so the
  // dashboard code never sees anything but a normal 200.
  fastify.register(fastifyEtag);
  fastify.addHook('onSend', async (request, reply) => {
    if (request.method === 'GET' && request.url.startsWith('/api/') && !reply.getHeader('cache-control')) {
      reply.header('cache-control', 'private, no-cache');
    }
  });

  fastify.addHook('onRequest', async (_request, reply) => {
    if (deps.isReady?.() === false) return reply.status(503).send({ error: STARTING_ERROR });
  });
  answerErrorsPlainly(fastify);

  registerAuth(fastify, deps.db);

  const connections = createConnectionCache(deps);

  // ---- Public -----------------------------------------------------------------

  // Keep-alive target for the supervisor's self-ping (src/index.ts) and the
  // platform health check. Its liveness signal is whether it answers at all,
  // not what it says: src/index.ts runs the Listener in the same process tree
  // and tears the tree down if it dies, so a dead Gateway means this stops
  // responding. executionMode is per-user (settings.payload), not process-wide.
  fastify.get('/health', async (_request, reply) => {
    return reply.send({ ok: true });
  });

  // ---- Accounts ---------------------------------------------------------------

  // The user's own accounts and which of them the dashboard and Settings show.
  fastify.get('/api/accounts', async (request, reply) => {
    const selected = requireAccount(request);
    return reply.send(await listAccounts(deps, requireUser(request), selected));
  });

  // Switches what the screens and Settings show and edit. Which accounts trade
  // is every connected account, whatever is selected here.
  fastify.post('/api/accounts/select', async (request, reply) => {
    const user = requireUser(request);
    const parsed = SelectAccountBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'body must be { accountId: string }' });
    }
    // An unusable account is never what the screens show: the session would
    // fall back to another account while this answered that it was selected.
    const { unusable } = await deps.db.listAccounts(user.id);
    if (unusable.some((account) => account.id === parsed.data.accountId)) {
      return reply.status(409).send({ error: UNUSABLE_ACCOUNT_ERROR });
    }
    // Someone else's account answers exactly as one that does not exist.
    if (!(await deps.db.selectAccount(user.id, parsed.data.accountId))) {
      return reply.status(404).send({ error: 'no such account' });
    }
    return reply.send({ selectedAccountId: parsed.data.accountId });
  });

  // ---- Robinhood connection (per account) -------------------------------------

  fastify.get('/api/broker/status', async (request, reply) => {
    const account = requireAccount(request);
    // The connection of record is the account's stored credentials, not the
    // in-memory session: stored tokens survive restarts and are what the
    // pipeline fans out over. An account with tokens but no warm session is
    // still connected — the next broker call (RobinhoodTools → mcp.ensureReady)
    // recreates the session from those tokens. The reverse is a stale session:
    // when the credentials are gone the warm session no longer represents a
    // connection, so it is evicted and status reports
    // disconnected instead of pretending off in-memory state.
    // An Alpaca account stores no credentials: its row is its connection
    // (readConnection), and it never has a login URL to offer.
    const tokenState = await connections.state(account);
    return reply.send({
      // An account this deployment has no adapter for is not connected here,
      // whatever it has stored.
      connected: deps.brokers.supports(account) && (tokenState === 'valid' || tokenState === 'refreshable'),
      authUrl: deps.brokers.existing(account.id)?.session.getPendingAuthUrl() ?? null,
      tokenState,
      executionMode: (await deps.db.getSettings(account.id)).executionMode,
    });
  });

  // Robinhood only allows loopback redirect URIs, so on a deployed server the
  // post-consent redirect dead-ends on the user's own 127.0.0.1. The dashboard
  // opens the URL returned here, the user approves, then pastes the dead-end
  // redirect URL into POST /api/broker/callback.
  //
  // connect and callback are the Robinhood OAuth flow, so they act on the
  // user's direct Robinhood account whichever account is selected: a login
  // started while another account is being viewed must never land its tokens
  // on that account's row.
  fastify.post('/api/broker/connect', async (request, reply) => {
    const selected = requireAccount(request);
    if (NO_ROBINHOOD_LOGIN_MODES.has(deps.executionMode)) {
      return reply.status(409).send({ error: robinhoodLoginRefused(deps.executionMode) });
    }
    const parsed = BrokerConnectBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'body must be { force?: boolean }' });
    }
    const account = await directRobinhoodAccount(deps, selected);
    if (account === null) {
      return reply.status(409).send({ error: NO_ROBINHOOD_ACCOUNT_ERROR });
    }
    // Reconnect (settings page): drop the current session — connected but
    // wedged, or holding an abandoned OAuth flow — and run the flow again.
    // Stored tokens are kept: when they still refresh this reconnects with no
    // consent step, else the browser OAuth fallback issues a fresh auth URL.
    if (parsed.data.force === true) deps.brokers.drop(account.id);
    connections.invalidate(account.id);
    const broker = deps.brokers.for(account);
    if (broker.session.isConnected()) {
      return reply.send({ connected: true, authUrl: null });
    }

    // ensureConnected only resolves once the whole OAuth dance finishes, which
    // needs the paste this endpoint's caller hasn't made yet — so kick it off
    // and wait only for the authorization URL it produces on the way.
    void broker.session.ensureConnected().catch((err: unknown) =>
      log.warn('Robinhood connect failed', { accountId: account.id, error: (err as Error).message })
    );

    const authUrl = await waitForAuthUrl(broker);
    if (!authUrl) {
      return reply
        .status(504)
        .send({ error: 'Robinhood did not return an authorization URL in time' });
    }
    return reply.send({ connected: false, authUrl });
  });

  fastify.post('/api/broker/callback', async (request, reply) => {
    const selected = requireAccount(request);
    if (NO_ROBINHOOD_LOGIN_MODES.has(deps.executionMode)) {
      return reply.status(409).send({ error: robinhoodLoginRefused(deps.executionMode) });
    }
    const parsed = BrokerCallbackBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'body must be { redirectUrl: string }' });
    }
    let url: URL;
    try {
      url = new URL(parsed.data.redirectUrl.trim());
    } catch {
      return reply.status(400).send({ error: 'redirectUrl is not a valid URL' });
    }
    const code = url.searchParams.get('code');
    if (!code) {
      return reply.status(400).send({ error: 'redirectUrl has no code parameter' });
    }
    const account = await directRobinhoodAccount(deps, selected);
    const broker = account === null ? undefined : deps.brokers.existing(account.id);
    if (!broker || !broker.session.isAuthPending()) {
      return reply.status(409).send({ error: 'no OAuth authorization is pending' });
    }
    broker.session.submitAuthCode(code, url.searchParams.get('state'));
    // Token exchange happens asynchronously inside the pending connect();
    // the client polls /api/broker/status until `connected` flips.
    return reply.send({ ok: true });
  });

  fastify.post('/api/broker/disconnect', async (request, reply) => {
    const account = requireAccount(request);
    await deps.db.deleteBrokerTokens(account.id);
    deps.brokers.drop(account.id);
    connections.invalidate(account.id);
    return reply.send({ ok: true });
  });

  // ---- Alpaca paper (optional owner gate) -------------------------------------

  fastify.post('/api/alpaca/paper', async (request, reply) => {
    const account = requireAccount(request);
    const alpaca = alpacaFor(deps, requireUser(request));
    if (alpaca === null) {
      return reply.status(403).send({ error: ALPACA_UNAVAILABLE_ERROR });
    }
    let remote;
    try {
      remote = await alpaca.client.getAccount();
    } catch (err: unknown) {
      log.warn('Alpaca paper account read failed', { error: (err as Error).message });
      return reply.status(502).send({ error: ALPACA_READ_FAILED_ERROR });
    }
    const added = await deps.db.ensureAlpacaPaperAccount(
      account.userId,
      { externalAccountId: remote.id, accountNumber: remote.account_number },
      alpaca.keys
    );
    deps.brokers.drop(added.id);
    connections.invalidate(added.id);
    const summary = await alpacaSummary(deps, added, remote.id);
    log.info('Alpaca paper account provisioned', { userId: account.userId, accountId: added.id });
    return reply.send({ account: summary });
  });

  fastify.post('/api/alpaca/connect', async (request, reply) => {
    const account = requireAccount(request);
    const parsed = AlpacaConnectBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'apiKey and apiSecret are required' });
    }
    const client = createAlpaca({
      apiKey: parsed.data.apiKey,
      apiSecret: parsed.data.apiSecret,
      paper: true,
    });
    if (client === null || !client.paper) {
      return reply.status(400).send({ error: ALPACA_LIVE_KEYS_ERROR });
    }
    let remote;
    try {
      remote = await client.getAccount();
    } catch (err: unknown) {
      log.warn('Alpaca key validation failed', { error: (err as Error).message });
      return reply.status(403).send({ error: ALPACA_KEYS_REJECTED_ERROR });
    }
    const added = await deps.db.ensureAlpacaPaperAccount(
      account.userId,
      { externalAccountId: remote.id, accountNumber: remote.account_number },
      { apiKey: parsed.data.apiKey, apiSecret: parsed.data.apiSecret, paper: true }
    );
    deps.brokers.drop(added.id);
    connections.invalidate(added.id);
    const summary = await alpacaSummary(deps, added, remote.id);
    log.info('Alpaca paper account connected with user keys', { userId: account.userId, accountId: added.id });
    return reply.send({ account: summary });
  });

  // ---- Feed --------------------------------------------------------------------

  // The selected account's trade outcomes, newest-first. `limit` never drops
  // one still waiting for approval.
  fastify.get('/api/decisions', async (request, reply) => {
    const account = requireAccount(request);
    const limitRaw = (request.query as { limit?: string }).limit;
    const limit = limitRaw === undefined ? DEFAULT_DECISIONS_LIMIT : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1) {
      return reply.status(400).send({ error: 'limit must be a positive integer' });
    }
    return reply.send({ decisions: await deps.db.listDecisionsToShow(account.id, limit) });
  });

  // Every callout the pipeline has seen, each carrying THIS account's outcome.
  // The callouts themselves are shared; the decision attached to them is not.
  // Egress: the etag is the feed's version, computed in one cheap query, so a
  // poll that changed nothing answers 304 without reading a single row
  // (@fastify/etag keeps an etag the route set and does the 304 itself).
  fastify.get('/api/callouts', async (request, reply) => {
    const account = requireAccount(request);
    const etag = `"${await deps.db.feedVersion(account.id, DEFAULT_CALLOUTS_LIMIT)}"`;
    reply.header('etag', etag);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.send({ callouts: await loadFeed(deps, account.id) });
  });

  // ---- Approval ------------------------------------------------------------
  //
  // A pending_approval row is a fully-sized order that was never submitted.
  // Approving submits exactly the quantity that was sized when the callout
  // arrived: the risk rules already ran then, and re-running them here would
  // mean a trade the user explicitly said yes to could still silently vanish.
  // The exception is a buy whose callout stated no price: its limit came from a
  // quote that is old by now, so approveUnpricedBuy quotes and caps it again.
  // The trade-off is that approving a backlog can outrun maxTradesPerDay or
  // reach past the closing bell.

  fastify.post('/api/trades/:messageId/approve', async (request, reply) => {
    const account = requireAccount(request);
    const { messageId } = request.params as { messageId: string };

    const pending = await findPendingApproval(deps, account.id, messageId);
    if (pending === null) {
      return reply.status(404).send({ error: 'no trade awaiting approval for that callout' });
    }
    if (pending.order === null) {
      return reply.status(409).send({ error: 'that trade has no sized order to submit' });
    }
    const held = heldAsShown(pending.order, request.body);
    if (held === null) return reply.status(409).send({ error: NO_SIZE_SHOWN, code: STILL_PENDING_CODE });
    // The deployment's kill switch wins over the user's click: the row stays
    // pending so it can be approved once the deployment trades again.
    if (executionModeFor(deps.executionMode, account) !== 'immediate') {
      return reply.status(409).send({
        error:
          deps.executionMode === 'paper_only'
            ? 'this deployment runs TRADE_EXECUTION_MODE=paper_only and this account is not a paper account; nothing can be approved on it here'
            : `this deployment is held by TRADE_EXECUTION_MODE=${deps.executionMode}; nothing can be approved here`,
      });
    }

    // Approving spends money over the account's broker session, so it must not
    // run against a stale one. The row stays pending — reconnect, then approve.
    const broker = await connectedBrokerTools(deps, account);
    if (broker === null) {
      return reply.status(409).send({ error: notConnectedError(deps, account) });
    }

    // The settings may have changed while it waited. It goes on waiting: the
    // user is one setting away from being able to approve it.
    if (pending.order.side === 'buy') {
      const refusal = await buyRefusal(deps, account.id, messageId, held);
      if (refusal !== null && ENDS_THE_WAIT.has(refusal.code)) {
        const closed = await closeWithoutSending(deps, account.id, pending, {
          kind: 'risk_rejected',
          ...refusal,
          order: pending.order,
          approvedAt: new Date().toISOString(),
        });
        return closed === null ? reply.status(409).send({ error: ALREADY_HANDLED }) : reply.send(closed);
      }
      if (refusal !== null) {
        return reply.status(409).send({ error: `${refusal.reason}. ${APPROVE_AGAIN}`, code: STILL_PENDING_CODE });
      }
    }

    const result = needsFreshQuote(held)
      ? await approveUnpricedBuy(deps, account.id, pending, held, broker)
      : await approveAsHeld(deps, account.id, pending, held, broker);
    if (result === null) return reply.status(409).send({ error: ALREADY_HANDLED });
    return 'stillPending' in result
      ? reply.status(409).send({ error: result.stillPending, code: STILL_PENDING_CODE })
      : reply.send(result);
  });

  // The size and limit a waiting buy without a stated price would get now, from
  // the account's own broker. Saves nothing; the page asks while it shows the trade.
  fastify.get('/api/trades/:messageId/live-limit', async (request, reply) => {
    const account = requireAccount(request);
    const { messageId } = request.params as { messageId: string };
    const order = (await findPendingApproval(deps, account.id, messageId))?.order ?? null;
    if (order === null || !needsFreshQuote(order)) {
      return reply.status(404).send({ error: 'no trade waiting for a live price for that callout' });
    }
    return reply.send(await readLiveLimit(deps, account, messageId, order));
  });

  fastify.post('/api/trades/:messageId/reject', async (request, reply) => {
    const account = requireAccount(request);
    const { messageId } = request.params as { messageId: string };

    const pending = await findPendingApproval(deps, account.id, messageId);
    if (pending === null) {
      return reply.status(404).send({ error: 'no trade awaiting approval for that callout' });
    }

    const rejected = await closeWithoutSending(deps, account.id, pending, {
      kind: 'rejected',
      code: null,
      reason: 'Rejected — no order submitted.',
      order: pending.order,
      approvedAt: new Date().toISOString(),
    });
    return rejected === null ? reply.status(409).send({ error: ALREADY_HANDLED }) : reply.send(rejected);
  });

  // The Caller roster for the settings Following picker. Shared rows, same
  // for every user; auth is still required like every other /api route.
  fastify.get('/api/callers', async (request, reply) => {
    requireUser(request);
    return reply.send({ callers: await deps.db.listCallers() });
  });

  // Performance & Metrix: caller stats computed from parsed daily recaps.
  // Shared data (same for every user), auth still required. Stats are
  // recomputed per request — a year of recaps is a few thousand trades — and
  // the AI narration is read from its cache, never generated inline.
  fastify.get('/api/recaps/performance', async (request, reply) => {
    requireUser(request);
    const daysRaw = (request.query as { days?: string }).days;
    const days = daysRaw === undefined ? DEFAULT_RECAP_WINDOW_DAYS : Number(daysRaw);
    if (!RECAP_WINDOW_DAYS_CHOICES.includes(days)) {
      return reply
        .status(400)
        .send({ error: `days must be one of ${RECAP_WINDOW_DAYS_CHOICES.join(', ')}` });
    }
    const recaps = await deps.db.listRecapsSince(isoDateDaysAgo(days));
    return reply.send({
      performance: computeRecapPerformance(recaps, days),
      insight: await deps.db.getRecapInsight(days),
    });
  });

  // ---- Book ---------------------------------------------------------------------

  // The tracked-callout book: every open Caller entry with its live mark and
  // simulated ladder, plus the entries closed within the period. Shared data
  // (same for every user; the dashboard filters by Caller and attaches the
  // user's own decisions client-side), auth still required.
  fastify.get('/api/book', async (request, reply) => {
    const account = requireAccount(request);
    const periodRaw = (request.query as { period?: string }).period ?? 'today';
    if (!BOOK_PERIODS.includes(periodRaw as BookPeriod)) {
      return reply.status(400).send({ error: `period must be one of ${BOOK_PERIODS.join(', ')}` });
    }
    const period = periodRaw as BookPeriod;
    const now = new Date();
    const today = isoDateEt(now);
    const startDate = periodStartDate(period, today);
    const [open, closedRecent] = await Promise.all([
      deps.db.listTrackedOpen(),
      deps.db.listTrackedClosedSince(
        startDate === null ? null : new Date(now.getTime() - BOOK_RECENT_LOOKBACK_MS)
      ),
    ]);
    const closed = closedRecent.filter(
      (p) => startDate === null || isoDateEt(new Date(p.closedAt!)) >= startDate
    );
    const decisions = await deps.db.decisionsByMessageId(account.id, [
      ...open.map((p) => p.messageId),
      ...closed.map((p) => p.messageId),
    ]);
    const withDecision = (position: (typeof open)[number]) => ({
      ...viewOf(position),
      decision: decisions.get(position.messageId) ?? null,
    });
    return reply.send({
      period,
      today,
      asOf: now.toISOString(),
      open: open.map(withDecision),
      closed: closed.map(withDecision),
    });
  });

  // ---- Settings -----------------------------------------------------------------

  fastify.get('/api/settings', async (request, reply) => {
    const account = requireAccount(request);
    return reply.send({ settings: await deps.db.getSettings(account.id) });
  });

  fastify.put('/api/settings', async (request, reply) => {
    const account = requireAccount(request);
    // strict(): a typo'd key ("maxTradesperDay") must 400, not be silently
    // stripped and leave the user thinking they raised a limit they didn't.
    const parsed = SettingsSaveSchema.strict().safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'invalid settings', detail: parsed.error.message });
    }
    return reply.send({ settings: await deps.db.saveSettings(account.id, parsed.data) });
  });

  // Following alone, so choosing Callers never writes back settings that were
  // changed elsewhere since the page read them.
  fastify.put('/api/settings/following', async (request, reply) => {
    const account = requireAccount(request);
    const parsed = FollowingSaveSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'body must be { followedCallerIds: string[] }, each the id of a Caller' });
    }
    return reply.send({
      settings: await deps.db.saveFollowing(account.id, parsed.data.followedCallerIds),
    });
  });

  // The trading switch alone: it works without a save, and a save never moves it.
  fastify.post('/api/settings/trading', async (request, reply) => {
    const account = requireAccount(request);
    const parsed = TradingSwitchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'body must be { enabled: boolean }' });
    }
    return reply.send({ settings: await deps.db.setTradingEnabled(account.id, parsed.data.enabled) });
  });

  // ---- Portfolio ------------------------------------------------------------------

  // Account snapshot for the dashboard header: total portfolio value plus a
  // count of open (quantity > 0) equity + option positions.
  fastify.get('/api/portfolio', async (request, reply) => {
    const account = requireAccount(request);
    const broker = await connections.tools(account);
    if (broker === null) {
      return reply.status(409).send({ error: notConnectedError(deps, account) });
    }
    try {
      return reply.send(await readPortfolio(broker));
    } catch (err) {
      const failure = brokerReadFailure(account, err);
      return reply.status(failure.statusCode).send(failure.body);
    }
  });

  fastify.get('/api/trades/performance', async (request, reply) => {
    const account = requireAccount(request);
    const tools = await connectedBrokerTools(deps, account);
    if (tools === null) {
      return reply.status(409).send({ error: notConnectedError(deps, account) });
    }
    try {
      const history = deps.db.listDecisions(account.id, PERFORMANCE_HISTORY_LIMIT);
      const lots = deps.db.listOpenOptionLots(account.id);
      return reply.send({
        positions: await collectPerformance(tools, history, lots),
      });
    } catch (err) {
      const failure = brokerReadFailure(account, err);
      return reply.status(failure.statusCode).send(failure.body);
    }
  });

  // ---- Live stream ------------------------------------------------------------------

  // SSE stream for the dashboard: replaces client-side polling of
  // /api/decisions and /api/trades/performance (both kept for curl/fallback).
  // Events: `decisions` (snapshot on connect + on every append, newest-first),
  // `performance` ({ positions, error } every 10s while connected), `stage`
  // (live trade lifecycle: received → parsing → risk_check → executing → done),
  // and `book` ({ at }: the shared tracked-callout book changed; refetch it).
  //
  // Read with fetch, not EventSource, so it carries the same Authorization
  // header as every other route (see client/src/lib/stream.ts).
  //
  // The stream follows the account that was selected when it opened.
  fastify.get('/api/stream', (request, reply) => {
    const account = requireAccount(request);
    const accountId = account.id;

    // Raw SSE writing bypasses Fastify's send path, so @fastify/cors headers
    // are lost — reflect the origin manually.
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': request.headers.origin ?? '*',
    });

    // A failed write used to be only a log line. The response then stayed open
    // with no decisions snapshot, and the page said live updates were down
    // even though a new stream would work. Closing it is what lets the client
    // reconnect. One log, then the response ends.
    let finished = false;
    const timers: ReturnType<typeof setInterval>[] = [];
    let busyRetry: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = (): void => undefined;
    let unsubscribeBook = (): void => undefined;
    const stop = (): void => {
      if (finished) return;
      finished = true;
      for (const timer of timers) clearInterval(timer);
      clearTimeout(busyRetry);
      unsubscribe();
      unsubscribeBook();
      try {
        reply.raw.end();
      } catch {
        // The socket is already gone.
      }
    };
    const failWrite = (err: unknown): void => {
      if (finished) return;
      const message = err instanceof Error ? err.message : 'write failed';
      log.warn('live stream write failed', { error: message });
      stop();
    };
    reply.raw.on('error', failWrite);

    const writeFrame = (frame: string): void => {
      if (finished) return;
      try {
        reply.raw.write(frame);
      } catch (err) {
        failWrite(err);
      }
    };

    const send = (event: string, data: unknown): void => {
      writeFrame(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const pushDecisions = (): void => {
      void deps.db
        .listDecisionsToShow(accountId, DEFAULT_DECISIONS_LIMIT)
        .then((decisions) => send('decisions', decisions))
        .catch((err: unknown) => {
          // No snapshot is coming on this response. End it so the client opens
          // another one instead of waiting on a stream that will never say so.
          log.warn('could not push decisions frame', { error: (err as Error).message });
          stop();
        });
    };

    // Egress: quotes barely move between 10s ticks (and not at all overnight),
    // so a frame identical to the last one is not worth the bytes.
    let lastPerformanceFrame = '';
    const sendPerformance = (data: { positions: unknown; error: string | null }): void => {
      const frame = JSON.stringify(data);
      if (frame === lastPerformanceFrame) return;
      lastPerformanceFrame = frame;
      writeFrame(`event: performance\ndata: ${frame}\n\n`);
    };

    // Egress: the connection row, the trade history and the open lots only
    // change on a (dis)connect or a logged decision, so all three are read on
    // connect and after each decision, and a tick re-fetches only live broker
    // data. Undefined = read on the next tick.
    let connection: Broker | null | undefined;
    let history: Promise<Decision[]> | undefined;
    let lots: Promise<OpenOptionLot[]> | undefined;

    // The registry is the in-memory disconnect signal: disconnect, Reconnect
    // and stale-session eviction drop or replace the session, and a finished
    // OAuth adds a connected one. Any of those re-checks the row.
    const sessionChanged = (cached: Broker | null): boolean => {
      const live = deps.brokers.existing(accountId);
      return cached === null ? live?.session.isConnected() === true : live?.broker !== cached;
    };

    let retriedBusy = false;
    const pushPerformance = async (): Promise<void> => {
      try {
        let tools = connection;
        if (tools === undefined || sessionChanged(tools)) {
          tools = await connectedBrokerTools(deps, account);
          connection = tools;
        }
        if (tools === null) {
          // No connection of record (disconnected, or the row was removed):
          // an error frame, never data from a session that outlived its row.
          sendPerformance({ positions: null, error: notConnectedError(deps, account) });
          return;
        }
        // A failed read is not kept: the next tick tries again.
        history ??= deps.db
          .listDecisions(accountId, PERFORMANCE_HISTORY_LIMIT)
          .catch((err: unknown) => {
            history = undefined;
            throw err;
          });
        lots ??= deps.db.listOpenOptionLots(accountId).catch((err: unknown) => {
          lots = undefined;
          throw err;
        });
        const read = { tools, history, lots };
        const positions = await collectPerformance(read.tools, read.history, read.lots);
        retriedBusy = false;
        clearTimeout(busyRetry);
        busyRetry = undefined;
        sendPerformance({ positions, error: null });
      } catch (err) {
        // Keep the stream alive with an error shape. A 429 names no broker
        // and carries no positions, so the page does not zero the card or
        // blame Robinhood. One sooner read follows; the regular tick keeps
        // trying after that, and a good read clears the notice.
        sendPerformance({ positions: null, error: readFailure(account, err) });
        if (err instanceof BrokerBusyError && !retriedBusy && !finished) {
          retriedBusy = true;
          busyRetry = setTimeout(() => {
            busyRetry = undefined;
            void pushPerformance();
          }, BROKER_BUSY_RETRY_MS);
        }
      }
    };

    pushDecisions();
    void pushPerformance();
    unsubscribe = deps.events.subscribe(accountId, {
      onDecision: () => {
        pushDecisions();
        connection = undefined;
        history = undefined;
        lots = undefined;
      },
      onStage: (event) => send('stage', event),
    });
    // The book is shared and the client chooses its own period, so the frame
    // is a change notice (the client refetches GET /api/book), not a snapshot.
    unsubscribeBook = deps.events.subscribeBook((event) => send('book', event));

    // ponytail: per-connection timers — N clients means N× Robinhood quote
    // traffic. Fine at invite-only scale; upgrade path is one shared broadcast
    // loop per account gated on client count. Zero clients = zero timers either way.
    timers.push(setInterval(() => void pushPerformance(), SSE_PERFORMANCE_INTERVAL_MS));
    timers.push(setInterval(() => writeFrame(': heartbeat\n\n'), SSE_HEARTBEAT_INTERVAL_MS));
    // A row removed out of process (auth:reset) leaves the registry alone, so
    // an id-only existence check, which never fetches the token blob, backs
    // the in-memory signal up at a slower cadence.
    // ponytail: lists every connected account to test one; fine at
    // invite-only scale. Upgrade path: a per-account existence query.
    timers.push(setInterval(() => {
      if (!connection) return;
      void deps.db
        .listConnectedAccounts()
        .then((connected) => {
          if (!connected.some((candidate) => candidate.id === accountId)) connection = undefined;
        })
        .catch((err: unknown) =>
          log.warn('could not check broker connection', { error: (err as Error).message })
        );
    }, CONNECTION_CHECK_INTERVAL_MS));

    // The auth hook ran once, when the stream opened. Ending it sends the
    // dashboard back through the hook, which answers 401.
    const token = bearerToken(request) ?? '';
    timers.push(setInterval(() => {
      void deps.db
        .verifyAccessToken(token)
        .then((session) => {
          if (!session) stop();
        })
        .catch((err: unknown) => log.warn('could not check a stream session', { error: (err as Error).message }));
    }, SSE_SESSION_CHECK_INTERVAL_MS));

    request.raw.on('close', () => {
      stop();
    });
  });

  return fastify;
}

// =============================================================================
// Errors
// =============================================================================

/** Whatever a route throws reaches the page as a sentence. What went wrong inside goes to the log alone. */
function answerErrorsPlainly(fastify: FastifyInstance): void {
  fastify.setErrorHandler((err: Error & { readonly statusCode?: number }, request, reply) => {
    if (err instanceof SettingsRuleError) return reply.status(400).send({ error: err.message });
    if (err instanceof DatabaseError) return reply.status(503).send({ error: err.message });
    if (err.statusCode !== undefined && err.statusCode < SERVER_ERROR_STATUS) {
      return reply.status(err.statusCode).send({ error: err.message });
    }
    log.error('request failed', { method: request.method, route: request.routeOptions.url, ...errorFields(err) });
    return reply.status(SERVER_ERROR_STATUS).send({ error: UNEXPECTED_ERROR });
  });
}

/** Why an account's figures could not be read, for the page. A broker's raw answer stays in the log. */
function readFailure(account: AccountRow, err: unknown): string {
  if (err instanceof DatabaseError || err instanceof BrokerUnavailableError || err instanceof BrokerBusyError) {
    return err.message;
  }
  log.warn('account could not be read', { accountId: account.id, error: errorText(err) });
  return `${account.label} did not answer. Its figures come back on their own once it does.`;
}

// =============================================================================
// Accounts
// =============================================================================

/**
 * The accounts of the selected account's owner, grouped by adapter. The
 * database keeps one row per account; this shape is built on read.
 */
async function listAccounts(deps: ServerDeps, user: AuthUser, selected: AccountRow): Promise<AccountsResponse> {
  const { accounts: listings, unusable } = await deps.db.listAccounts(selected.userId);

  const brokers: BrokerEntry[] = [];
  const alpacaAccounts: Record<string, AlpacaAccountSummary> = {};
  for (const { account, connected, executionMode, followedCallerIds } of listings) {
    const summary: AccountSummary = {
      id: account.id,
      label: account.label,
      institution: account.institution,
      isPaper: account.isPaper,
      // The connection of record, whether or not this deployment has the
      // account's adapter: the status route is what says it cannot be used here.
      connected,
      needsReconnect: account.needsReconnect,
      executionMode,
      followedCallerCount: followedCallerIds.length,
    };
    switch (account.adapter) {
      case 'robinhood':
        brokers.push({ adapter: 'robinhood', account: summary });
        break;
      case 'alpaca':
        alpacaAccounts[account.id] = {
          ...summary,
          externalAccountId: account.externalAccountId ?? '',
        };
        break;
    }
  }
  if (Object.keys(alpacaAccounts).length > 0) {
    brokers.push({ adapter: 'alpaca', accounts: alpacaAccounts });
  }
  return {
    selectedAccountId: selected.id,
    brokers,
    ...(unusable.length > 0 ? { unusableAccounts: unusable } : {}),
    canConnectAlpacaPaper: alpacaFor(deps, user) !== null,
  };
}

/** What an Alpaca account that was just added or connected again looks like in the account list. */
async function alpacaSummary(deps: ServerDeps, added: AccountRow, externalAccountId: string): Promise<AlpacaAccountSummary> {
  const { accounts } = await deps.db.listAccounts(added.userId);
  const listing = accounts.find(({ account }) => account.id === added.id);
  return {
    id: added.id,
    label: added.label,
    institution: added.institution,
    isPaper: added.isPaper,
    connected: listing?.connected ?? true,
    needsReconnect: added.needsReconnect,
    executionMode: listing?.executionMode ?? 'approval',
    followedCallerCount: listing?.followedCallerIds.length ?? 0,
    externalAccountId: added.externalAccountId ?? externalAccountId,
  };
}

const alpacaFor = (deps: ServerDeps, user: AuthUser): DeploymentAlpaca | null => {
  if (deps.alpaca === null) return null;
  // The account this adds is stored as paper, which paper_only lets trade: a live key must never add one.
  if (!deps.alpaca.client.paper) return null;
  const owner = deps.alpaca.ownerEmail;
  if (owner !== null && user.email?.toLowerCase() !== owner.toLowerCase()) return null;
  return deps.alpaca;
};

/** The direct Robinhood account of the selected account's owner; every user is created with one. */
async function directRobinhoodAccount(
  deps: ServerDeps,
  selected: AccountRow
): Promise<AccountRow | null> {
  if (selected.adapter === 'robinhood') return selected;
  const { accounts } = await deps.db.listAccounts(selected.userId);
  return accounts.find(({ account }) => account.adapter === 'robinhood')?.account ?? null;
}

/**
 * What a route answers when the account it was asked about cannot be served
 * here: no connection of record, or no adapter for it on this deployment.
 */
const notConnectedError = (deps: ServerDeps, account: AccountRow): string =>
  deps.brokers.supports(account)
    ? `${account.label} is not connected`
    : `${account.label} is not available on this deployment`;

/** What a portfolio or positions read answers when the broker call failed. A 429 is a pause, and the page reads again. */
function brokerReadFailure(account: AccountRow, err: unknown): { statusCode: number; body: { error: string } } {
  return { statusCode: err instanceof BrokerBusyError ? 429 : 503, body: { error: readFailure(account, err) } };
}

// =============================================================================
// Approval
// =============================================================================

/** This account's decision for a callout, but only if it is awaiting approval. */
async function findPendingApproval(
  deps: ServerDeps,
  accountId: string,
  messageId: string
): Promise<Decision | null> {
  const decisions = await deps.db.decisionsByMessageId(accountId, [messageId]);
  const decision = decisions.get(messageId);
  return decision?.kind === 'pending_approval' ? decision : null;
}

const ShownSizeSchema = z.object({ quantity: z.number().int().positive() });

/**
 * The held order at the size the user agreed to: its own, or for a buy that
 * waited without a price the one on their screen. Null when they saw none.
 */
function heldAsShown(order: TradeOrder, body: unknown): SubmittedOrder | null {
  const quantity = order.quantity ?? ShownSizeSchema.safeParse(body).data?.quantity;
  return quantity === undefined ? null : { ...order, quantity };
}

interface LiveLimitAnswer {
  /** Null while the trade cannot be approved. */
  readonly liveLimit: LiveLimit | null;
  /** Why not, for the page; null when the broker just has no price yet. */
  readonly reason: string | null;
}

async function readLiveLimit(
  deps: ServerDeps,
  account: AccountRow,
  messageId: string,
  order: TradeOrder
): Promise<LiveLimitAnswer> {
  try {
    const broker = await connectedBrokerTools(deps, account);
    if (broker === null) return { liveLimit: null, reason: notConnectedError(deps, account) };
    const settings = await settingsForBuy(deps, account.id, messageId);
    return { liveLimit: await liveLimitOf(order, settings, broker), reason: null };
  } catch (err) {
    if (err instanceof NoLivePriceError) return { liveLimit: null, reason: null };
    if (err instanceof NoQuoteError || err instanceof CapitalConstraintError || err instanceof DatabaseError || err instanceof BrokerUnavailableError) {
      return { liveLimit: null, reason: err.message };
    }
    log.warn('live limit could not be read', { accountId: account.id, error: errorText(err) });
    return { liveLimit: null, reason: `${account.label} did not answer` };
  }
}

/**
 * A parked sell does not hold its position back, so Max Loss or another exit
 * may have closed some while it waited. Cut it to what its lots still hold, or
 * for stock, which has no lots, to the shares the broker still holds; null
 * when nothing is left. Any other order is submitted as parked.
 */
async function parkedOrderStillHeld(
  deps: ServerDeps,
  accountId: string,
  order: SubmittedOrder,
  broker: Broker
): Promise<SubmittedOrder | null> {
  if (order.side === 'sell' && order.assetType === 'equity') {
    const shares = Math.min(order.quantity, await sharesHeld(broker, order.symbol));
    return shares < 1 ? null : { ...order, quantity: shares };
  }
  if (order.side !== 'sell' || !order.lots || order.lots.length === 0) return order;
  const lots = stillHeld(order.lots, await deps.db.listOpenOptionLots(accountId, { includeUnknownCallers: true }));
  const quantity = lots.reduce((sum, link) => sum + link.quantity, 0);
  return quantity < 1 ? null : { ...order, quantity, lots };
}

/** Refusals that no setting of the user's undoes for this trade: it stops waiting. */
const ENDS_THE_WAIT: ReadonlySet<Decision['code']> = new Set<Decision['code']>(['unfollowed', 'renamed_to_test']);

/** Why the account, as it is now, may not make this held buy, or why that could not be read. */
async function buyRefusal(
  { db }: ServerDeps,
  accountId: string,
  messageId: string,
  held: SubmittedOrder
): Promise<Pick<Decision, 'code' | 'reason'> | null> {
  try {
    const buyer = await db.readBuyer(accountId, messageId);
    return buyer ? refuseBuyer(buyer, held) : entryRefusal(await db.getSettings(accountId), held.isRisky === true);
  } catch (err) {
    return { code: null, reason: errorText(err).replace(/\.$/, '') };
  }
}

/** The settings a held buy goes by: with the account's exceptions for the Caller when a RelayDesk event is behind it. */
const settingsForBuy = async ({ db }: ServerDeps, accountId: string, messageId: string): Promise<ResolvedTradeSettings> =>
  (await db.readBuyer(accountId, messageId))?.settings ?? db.getSettings(accountId);

/** A held buy at its stated price. One from a risky callout is cut to the account's risky limit as it is now. */
async function buyWithinLimits(
  deps: ServerDeps,
  accountId: string,
  messageId: string,
  held: SubmittedOrder,
  broker: Broker
): Promise<SubmittedOrder> {
  if (held.isRisky !== true) return held;
  const [settings, account] = await Promise.all([settingsForBuy(deps, accountId, messageId), broker.getAccount()]);
  return withinRiskyLimit(held, riskyLimitUsd(settings, account));
}

/** Null when the trade was already approved or rejected by the time this got to it. */
type ApprovalResult = { readonly decision: Decision } | null;

/** Approve a held trade as it was sized. A sell is first cut to what its lots still hold. */
async function approveAsHeld(
  deps: ServerDeps,
  accountId: string,
  pending: Decision,
  held: SubmittedOrder,
  broker: Broker
): Promise<ApprovalResult | { readonly stillPending: string }> {
  let order: SubmittedOrder | null;
  try {
    order =
      held.side === 'buy'
        ? await buyWithinLimits(deps, accountId, pending.messageId, held, broker)
        : await parkedOrderStillHeld(deps, accountId, held, broker);
  } catch (err) {
    if (err instanceof CapitalConstraintError) {
      return closeWithoutSending(deps, accountId, pending, {
        ...tradeFailure(err),
        reason: err.message,
        order: held,
        approvedAt: new Date().toISOString(),
      });
    }
    return { stillPending: `${errorText(err)}. ${APPROVE_AGAIN}` };
  }
  if (order === null) {
    return closeWithoutSending(deps, accountId, pending, {
      kind: 'rejected',
      code: null,
      reason: 'Nothing left to sell: this position was already closed. No order submitted.',
      order: held,
      approvedAt: new Date().toISOString(),
    });
  }
  return claimAndSubmit(deps, accountId, pending, held, order, broker);
}

/**
 * Approve a held buy whose callout stated no price: quote it again, apply the
 * account's slippage and caps as they are now, and record a reason when it can
 * no longer be bought, or when the account has stopped buying these.
 * With no quote nothing is sent and the row stays pending, to approve again.
 */
async function approveUnpricedBuy(
  deps: ServerDeps,
  accountId: string,
  pending: Decision,
  held: SubmittedOrder,
  broker: Broker
): Promise<ApprovalResult | { readonly stillPending: string }> {
  const approvedAt = new Date().toISOString();

  // Nothing has been claimed or sent here, so whatever goes wrong leaves the
  // trade waiting, unless the user's own money or settings refuse it.
  let requoted: SubmittedOrder;
  try {
    const settings = await settingsForBuy(deps, accountId, pending.messageId);
    if (!settings.buyUnpricedCallouts) {
      return await closeWithoutSending(deps, accountId, pending, {
        kind: 'risk_rejected',
        ...UNPRICED_BUYS_OFF,
        order: held,
        approvedAt,
      });
    }
    requoted = await requoteHeldBuy(held, settings, broker);
  } catch (err) {
    if (err instanceof CapitalConstraintError) {
      return closeWithoutSending(deps, accountId, pending, {
        ...tradeFailure(err),
        reason: err.message,
        order: held,
        approvedAt,
      });
    }
    return { stillPending: `${errorText(err)}. ${APPROVE_AGAIN}` };
  }
  return claimAndSubmit(deps, accountId, pending, held, requoted, broker);
}

/**
 * The only way an approved order reaches the broker. The claim comes first, so
 * of any number of approves, in any number of processes, one sends the order.
 * From the claim on, a failure ends the trade: the broker may have the order,
 * and approving it again could buy twice.
 */
async function claimAndSubmit(
  deps: ServerDeps,
  accountId: string,
  pending: Decision,
  held: SubmittedOrder,
  toSubmit: SubmittedOrder,
  broker: Broker
): Promise<ApprovalResult | { readonly stillPending: string }> {
  const { messageId } = pending;
  const order = { ...toSubmit, approvalId: randomUUID() };
  let clientOrderId: string | null;
  try {
    // Before the claim: a stop that already sold these contracts ends the approval here.
    if (order.assetType === 'option' && order.side === 'sell') {
      await cancelStops(deps.db, accountId, broker, order.symbol, order.option);
    }
    clientOrderId = await deps.db.claimPendingApproval(accountId, messageId, order, new Date().toISOString());
  } catch (err) {
    const why = err instanceof DatabaseError ? saveFailure(err) : errorText(err);
    return { stillPending: `${why.replace(/\.$/, '')}. ${APPROVE_AGAIN}` };
  }
  if (clientOrderId === null) return null;

  const decision = await sendSaved(
    deps,
    broker,
    {
      accountId,
      decision: pending,
      order,
      describe: (placed) =>
        `Approved — ${summarize(placed, null)}${order.limitFromQuote ? summarizeApprovalChanges(held, placed) : ''}`,
    },
    clientOrderId
  );
  return { decision };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Close a pending trade that sends no order. Null when it is no longer pending. */
async function closeWithoutSending(
  deps: ServerDeps,
  accountId: string,
  pending: Decision,
  outcome: ApprovalOutcome
): Promise<ApprovalResult> {
  const closed = await deps.db.resolvePendingApproval(accountId, pending.messageId, outcome);
  return closed ? announce(deps, accountId, pending, outcome) : null;
}

/** Push a saved outcome to the dashboard. */
function announce(
  deps: ServerDeps,
  accountId: string,
  pending: Decision,
  { kind, code, reason, order }: ApprovalOutcome
): { readonly decision: Decision } {
  const decision: Decision = { ...pending, kind, code, reason, order };
  deps.events.emitDecision(accountId, decision);
  return { decision };
}

// =============================================================================
// Feed
// =============================================================================

/** A shared callout plus the selected account's outcome for it (null = not acted on). */
export interface CalloutFeedItem extends StoredCallout {
  readonly decision: Decision | null;
}

async function loadFeed(deps: ServerDeps, accountId: string): Promise<CalloutFeedItem[]> {
  const callouts = await deps.db.listCallouts(DEFAULT_CALLOUTS_LIMIT);
  const decisions = await deps.db.decisionsByMessageId(
    accountId,
    callouts.map((c) => c.messageId)
  );
  return callouts.map((callout) => ({
    ...callout,
    decision: decisions.get(callout.messageId) ?? null,
  }));
}

// =============================================================================
// Broker connection guard
// =============================================================================

interface ConnectionOfRecord {
  readonly state: TokenState;
  /** The row to open the account's broker from. */
  readonly account: AccountRow;
}

/**
 * An account's connection of record, by its adapter's own rule.
 *
 * Whatever the adapter, an account its broker refused (needs reconnect) is
 * not connected. Past that, a Robinhood account is its stored tokens, and an
 * Alpaca account is connected exactly when the account list says so (keys of
 * its own, not disconnected), which reads as `valid`.
 * ponytail: lists every connected account to test one, as the checks below
 * do. Upgrade path: a per-account existence query.
 */
async function readConnection(deps: ServerDeps, account: AccountRow): Promise<ConnectionOfRecord> {
  if (account.needsReconnect) return { state: 'missing', account };
  if (account.adapter === 'alpaca') {
    const listed = (await deps.db.listConnectedAccounts()).find((candidate) => candidate.id === account.id);
    return listed === undefined ? { state: 'missing', account } : { state: 'valid', account: listed };
  }
  const stored = await deps.db.getBrokerTokens(account.id);
  return { state: readTokenStatus(stored?.tokens).state, account };
}

/**
 * The account's broker, gated on the connection of record (readConnection).
 * Every route that reads or trades the account goes through
 * here, so none of them can serve from a warm in-memory session whose stored
 * connection no longer exists. Null means "not connected" — callers answer
 * 409, distinct from the 503 "broker down". An account whose adapter this
 * deployment does not have is not connected here either.
 */
async function connectedBrokerTools(
  deps: ServerDeps,
  account: AccountRow
): Promise<Broker | null> {
  if (!deps.brokers.supports(account)) return null;
  const connection = await readConnection(deps, account);
  if (connection.state !== 'missing') {
    return deps.brokers.for(connection.account).broker;
  }
  dropStaleBrokerSession(deps, account.id);
  return null;
}

/**
 * Evict a warm session that outlived its stored credentials (removed by an
 * operator reset or a disconnect made elsewhere). Sessions mid-OAuth are
 * not connected yet and are left alone so the flow they hold can finish.
 */
function dropStaleBrokerSession(deps: ServerDeps, accountId: string): void {
  if (deps.brokers.existing(accountId)?.session.isConnected()) deps.brokers.drop(accountId);
}

/** What the registry held for an account when its credentials were last read. */
interface SessionSnapshot {
  readonly session: UserBroker | undefined;
  readonly connected: boolean;
}

interface ConnectionRecord extends SessionSnapshot {
  readonly state: Promise<TokenState>;
  checkedAt: number;
}

interface ConnectionCache {
  /** The state of the account's connection of record (readConnection). */
  state(account: AccountRow): Promise<TokenState>;
  /** connectedBrokerTools, from the cached read. */
  tools(account: AccountRow): Promise<Broker | null>;
  invalidate(accountId: string): void;
}

/**
 * The connection of record for the dashboard's polled routes, shared by every
 * tab a user has open, without reading and decrypting the credentials per poll.
 *
 * Every in-process (dis)connect shows in the registry — disconnect, Reconnect
 * and stale-session eviction drop or replace the session, and a finished
 * OAuth flips it to connected — so any change there re-reads the credentials.
 * Ones removed out of process (auth:reset) leave the registry alone; an
 * id-only existence check every CONNECTION_CHECK_INTERVAL_MS catches it.
 * ponytail: the check lists every connected account to test one; fine at
 * invite-only scale. Upgrade path: a per-account existence query.
 */
function createConnectionCache(deps: ServerDeps): ConnectionCache {
  const records = new Map<string, ConnectionRecord>();

  const snapshot = (accountId: string): SessionSnapshot => {
    const session = deps.brokers.existing(accountId);
    return { session, connected: session?.session.isConnected() === true };
  };

  const registryChanged = (accountId: string, record: ConnectionRecord): boolean => {
    const live = snapshot(accountId);
    return live.session !== record.session || live.connected !== record.connected;
  };

  const read = (account: AccountRow): Promise<TokenState> => {
    const accountId = account.id;
    const record: ConnectionRecord = {
      ...snapshot(accountId),
      checkedAt: Date.now(),
      state: readConnection(deps, account).then(({ state }) => {
        if (state === 'missing') dropStaleBrokerSession(deps, accountId);
        return state;
      }),
    };
    records.set(accountId, record);
    // A failed read is not kept: the next request tries again.
    record.state.catch(() => {
      if (records.get(accountId) === record) records.delete(accountId);
    });
    return record.state;
  };

  const state = async (account: AccountRow): Promise<TokenState> => {
    const accountId = account.id;
    const record = records.get(accountId);
    if (record === undefined || registryChanged(accountId, record)) return read(account);
    if (Date.now() - record.checkedAt < CONNECTION_CHECK_INTERVAL_MS) return record.state;
    const [cached, connected] = await Promise.all([record.state, deps.db.listConnectedAccounts()]);
    record.checkedAt = Date.now();
    const stillConnected = connected.some((candidate) => candidate.id === accountId);
    return stillConnected === (cached !== 'missing') ? cached : read(account);
  };

  return {
    state,
    tools: async (account) =>
      !deps.brokers.supports(account) || (await state(account)) === 'missing'
        ? null
        : deps.brokers.for(account).broker,
    invalidate: (accountId) => void records.delete(accountId),
  };
}

/** The dashboard header's figures. */
interface PortfolioSnapshot {
  readonly portfolioValueUsd: number | null;
  readonly buyingPowerUsd: number;
  /** Equity and option positions with a quantity above zero. */
  readonly openPositions: number;
}

async function readPortfolio(broker: Broker): Promise<PortfolioSnapshot> {
  const [account, positions] = await Promise.all([broker.getAccount(), broker.getPositions()]);
  return {
    portfolioValueUsd: account.portfolioValueUsd,
    buyingPowerUsd: account.buyingPowerUsd,
    openPositions: positions.filter((p) => p.quantity > 0).length,
  };
}

async function waitForAuthUrl(broker: UserBroker): Promise<string | null> {
  const deadline = Date.now() + AUTH_URL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const authUrl = broker.session.getPendingAuthUrl();
    if (authUrl) return authUrl;
    // Already-valid stored tokens finish the connect with no consent step.
    if (broker.session.isConnected()) return null;
    await new Promise((resolve) => setTimeout(resolve, AUTH_URL_POLL_MS));
  }
  return null;
}

// =============================================================================
// Position performance
// =============================================================================

interface PerformanceRow {
  readonly assetType: AssetType;
  readonly symbol: string;
  readonly quantity: number;
  readonly optionType?: OptionType;
  readonly strike?: number;
  readonly expiration?: string;
  /**
   * Entry basis matching the Robinhood app: for an option the account's own
   * open lots first; otherwise the broker's average cost when
   * the MCP reports it (equity position rows / filled option orders), else
   * the limit price of the user's most recent submitted buy. Null when
   * neither exists (e.g. a market fill on a position with no broker cost
   * data). Resolution lives in maxLoss.ts and is shared with the max-loss
   * monitor. An option none of those price shows the average cost on the
   * broker's own position row, where it carries one.
   */
  readonly entryPrice: number | null;
  readonly currentPrice: number | null;
  /**
   * Set when currentPrice is no live mark but the price the broker's own
   * position row last carried: the time that row was read from the brokerage,
   * null when the broker gave none. Absent on a live mark.
   */
  readonly priceAsOf?: string | null;
  readonly pctChange: number | null;
}

/**
 * The price a position's row shows: the live mark, else the price the broker's
 * own row last carried. That one can be a day old, so it stops here: the row
 * is for the dashboard, and nothing that places an order reads it.
 */
function shownPrice(
  mark: number | null,
  { lastKnownPrice }: BrokerPosition
): Pick<PerformanceRow, 'currentPrice' | 'priceAsOf'> {
  if (mark !== null || !lastKnownPrice) return { currentPrice: mark };
  return { currentPrice: lastKnownPrice.price, priceAsOf: lastKnownPrice.asOf };
}

async function collectPerformance(
  broker: Broker,
  history: Promise<Decision[]>,
  lots: Promise<OpenOptionLot[]>
): Promise<PerformanceRow[]> {
  const [positions, decisions, openLots] = await Promise.all([
    broker.getPositions(),
    history,
    // Lots that cannot be read price nothing: the rows still go out, options
    // priced from order history as they were before the ledger was read.
    lots.catch((err: unknown): OpenOptionLot[] => {
      log.warn('performance: ledger lots unreadable', { error: (err as Error).message });
      return [];
    }),
  ]);
  // Already newest-first, so find() picks the most recent entry for a position.
  const submitted = decisions.filter(isSentOrder);
  // Real option fills for the entry basis; degrade to the trade log when the
  // broker offers no order history or the call fails.
  const orders = await broker.getOrders().catch(() => null);

  const open = positions.filter((position) => position.quantity > 0);
  const equityMarks = await readEquityMarks(
    broker,
    open.filter((position) => position.instrument.kind === 'equity').map((position) => position.instrument.symbol)
  ).catch((err: unknown): Map<string, number | null> => {
    log.warn('performance: equity quotes unreadable', { error: (err as Error).message });
    return new Map();
  });

  const rows = await Promise.all(
    open.map(async (position): Promise<PerformanceRow> => {
      const { instrument, quantity } = position;
      let mark =
        instrument.kind === 'equity'
          ? (equityMarks.get(instrument.symbol.toUpperCase()) ?? null)
          : null;
      // A broker may carry a price on the position row; Robinhood may not.
      if (instrument.kind === 'option' && mark === null && position.lastKnownPrice === undefined) {
        mark = await broker.getMark(instrument);
      }
      const shown = shownPrice(mark, position);
      if (instrument.kind === 'equity') {
        const entryPrice = resolveEquityEntry(submitted, position);
        return {
          assetType: 'equity',
          symbol: instrument.symbol,
          quantity,
          entryPrice,
          ...shown,
          pctChange: pctChange(entryPrice, shown.currentPrice),
        };
      }
      // The entry is resolved from the live mark alone, as the Max Loss sweep
      // resolves it. A contract neither the ledger nor the order history
      // prices was bought outside the system: the broker's own average cost
      // is shown for it.
      const option = optionOnly(instrument);
      const entryPrice =
        resolveOptionEntry(openLots, submitted, option, quantity, orders, mark) ??
        position.averageEntryPrice;
      return {
        assetType: 'option',
        symbol: option.symbol,
        quantity,
        optionType: option.optionType,
        strike: option.strike,
        expiration: option.expiration,
        entryPrice,
        ...shown,
        pctChange: pctChange(entryPrice, shown.currentPrice),
      };
    })
  );

  return rows;
}

const pctChange = (entry: number | null, current: number | null): number | null =>
  entry !== null && current !== null && entry > 0 ? ((current - entry) / entry) * 100 : null;
