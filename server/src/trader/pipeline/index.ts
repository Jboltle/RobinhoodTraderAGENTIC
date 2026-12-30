import { flattenEnvelope } from '../../shared/embedText.js';
import { checkDailyLoss, dailyLossEnabled, dailyLossLimitUsd, DayStartBuyingPower } from '../dailyLoss.js';
import { createLogger } from '../../shared/logger.js';
import {
  isRiskyCallout,
  optionLabel,
  type Callout,
  type CalloutParser,
  type Decision,
  type DiscordEnvelope,
  type OptionContract,
  type ResolvedTradeSettings,
  type SubmittedOrder,
  type TradeExecutionMode,
} from '../../shared/types.js';
import { trackCallout } from '../book/track.js';
import type { MessageDisposition, TraderDb } from '../db.js';
import type { TraderEvents } from '../events.js';
import { BrokerUnavailableError, OrderUnconfirmedError, SymbolNotFoundError } from '../broker/errors.js';
import { instrumentOf } from '../broker/instrument.js';
import { executionModeFor } from '../broker/paperAccount.js';
import type { QuoteSource } from '../broker/quotes.js';
import { supportedAccounts, type McpRegistry } from '../broker/registry.js';
import type { AccountRow, Broker, BrokerAccount } from '../broker/types.js';
import { databaseErrorReason, saveFailure } from '../db/errors.js';
import {
  UNKNOWN_CALLER,
  allocateFifo,
  entryMismatch,
  isFullClose,
  liveLots,
  sameOption,
  type OpenOptionLot,
} from '../lots.js';
import { stubFuturesDecisionReason } from '../expansion/futures/module.js';
import { createExpansionRegistry, type ExpansionRegistry } from '../expansion/registry.js';
import { saveSentOrder } from '../sentOrders.js';
import { cancelStops } from '../stops.js';
import { callerExitPortion } from './callerExit.js';
import { REVIEW_MIN } from './decide.js';
import {
  CapitalConstraintError,
  brokerErrorCode,
  riskyLimitUsd,
  tradeBudgetUsd,
  sizeEquityOrder,
  sizeOptionsOrder,
  submitOrder,
  tradeFailure,
  withinRiskyLimit,
  type RiskAllow,
} from './execute.js';
import { stripMarkdown } from './parseCallout.js';
import { checkRisk, deriveRiskState, startOfDay } from './riskFilter.js';
import { summarize, summarizePendingApproval } from './summarize.js';
import { quoteBuyLimit } from './unpricedBuy.js';

const log = createLogger('trader:pipeline');

// Options language in message text: "call(s)"/"put(s)" words or strike+C/P
// notation ("397.5c", "365 C"). Used to veto equity parses of option messages.
const OPTION_CONTEXT = /\bcalls?\b|\bputs?\b|\b\d+(?:\.\d+)?\s?[cp]\b/i;

/** First buying power each account showed today: the base of a percent daily loss limit. */
const dayStartBuyingPower = new DayStartBuyingPower();

/**
 * How long the next callout waits for this one's accounts. One that takes
 * longer (a broker that does not answer) finishes on its own queue meanwhile.
 */
const ACCOUNTS_WAIT_MS = 5_000;

export interface PipelineDeps {
  readonly parser: CalloutParser;
  readonly db: TraderDb;
  readonly events: TraderEvents;
  readonly brokers: McpRegistry;
  /** Prices the entry check, through whichever connected session can quote options. */
  readonly quotes: QuoteSource;
  /** The deployment's TRADE_EXECUTION_MODE; required so no wiring can forget the kill switch. */
  readonly executionMode: TradeExecutionMode;
  /** Defaults to a registry with FUTURES_CALLER_IDS from config when omitted (tests). */
  readonly expansions?: ExpansionRegistry;
  /** Defaults to ACCOUNTS_WAIT_MS; injected in tests. */
  readonly accountsWaitMs?: number;
}

export interface ProcessOptions {
  /**
   * Seen too late to trade (the poller's staleness gate). The message is
   * recorded as missed and shown in every account's feed, but no order is ever
   * placed and the LLM is never called.
   */
  readonly missed?: boolean;
  /** RelayDesk ingest: verdict from mapRelayDeskAlertToCallout, not the LLM. */
  readonly preParsed?: ParsedCallout;
  /** RelayDesk ingest: `ingest_events.caller_id`, already resolved by triggers. */
  readonly callerId?: string;
}

export interface MessageProcessor {
  process(envelope: DiscordEnvelope, options?: ProcessOptions): Promise<void>;
  /** Serialize work on one account's broker session (callouts and Max Loss). */
  enqueue<T>(accountId: string, run: () => Promise<T>): Promise<T>;
}

/**
 * Turns one Discord message into one outcome per connected account.
 *
 * The LLM parse happens once and is cached on the shared `callouts` row, so
 * adding accounts costs no extra tokens. Accounts then run CONCURRENTLY: they
 * hold separate broker sessions, so the old single-session serialization buys
 * nothing, and one account's slow broker call must not delay everyone else's
 * fill on a time-sensitive callout. Each account's own messages stay
 * serialized through a per-account chain, preserving the "never two orders in
 * flight on one session" guarantee, and a failure is isolated to the account
 * it happened to. Two accounts of one user are two accounts like any others:
 * each takes the callout under its own settings and against its own lots.
 */
export function createMessageProcessor(deps: PipelineDeps): MessageProcessor {
  const expansions = deps.expansions ?? createExpansionRegistry();
  // ponytail: unbounded map of settled promises, one entry per account seen
  // this process lifetime. Upgrade path is dropping the entry once its chain idles.
  const chains = new Map<string, Promise<unknown>>();

  const queueForAccount = <T>(accountId: string, run: () => Promise<T>): Promise<T> => {
    const chain = (chains.get(accountId) ?? Promise.resolve()).then(run, run);
    chains.set(accountId, chain);
    return chain as Promise<T>;
  };

  return {
    enqueue: queueForAccount,
    async process(rawEnvelope: DiscordEnvelope, options: ProcessOptions = {}): Promise<void> {
      // The one flatten site on the trade path: producers send raw content +
      // embeds (envelope contract in shared/types.ts). Everything downstream
      // — parser, option-context guard, stored feed content — reads the
      // flattened text; `embeds` stay raw for storage/display.
      const envelope = flattenEnvelope(rawEnvelope);

      const connected = await supportedAccounts(deps.db, deps.brokers);
      const accounts = expansions.filterAccounts(connected, envelope);
      for (const account of accounts) {
        deps.events.emitStage(account.id, {
          messageId: envelope.messageId,
          ticker: null,
          stage: 'received',
        });
      }

      const callerId =
        options.callerId ??
        (await deps.db.upsertCaller({
          authorId: envelope.authorId,
          displayName: envelope.authorName,
          avatarUrl: envelope.authorAvatarUrl,
          lastSeenAt: envelope.timestamp,
        }));

      const judged = options.preParsed ?? (await resolveCallout(envelope, deps, options));

      // Channel chatter: the outcome is identical for everyone and is already
      // recorded on the shared callouts row, so there is nothing to fan out
      // and no reason to write the same "not a callout" to N trade rows.
      if (judged.status === 'not_callout') {
        for (const account of accounts) {
          deps.events.emitStage(account.id, {
            messageId: envelope.messageId,
            ticker: null,
            stage: 'done',
          });
        }
        return;
      }

      const runs = accounts.map((account) =>
        queueForAccount(account.id, () => runForAccount(account, envelope, callerId, judged, deps)).catch(
          (err: unknown) =>
            log.error('account pipeline crashed', {
              accountId: account.id,
              messageId: envelope.messageId,
              error: errMsg(err),
            })
        )
      );
      await settledWithin(runs, deps.accountsWaitMs ?? ACCOUNTS_WAIT_MS);
    },
  };
}

async function settledWithin(runs: readonly Promise<unknown>[], limitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  await Promise.race([Promise.all(runs), limit]);
  clearTimeout(timer);
}

// =============================================================================
// Parse — once per Discord message, the verdict recorded on the messages row
// =============================================================================

type ParseStatus = Exclude<MessageDisposition, 'recap'>;

interface ParsedCallout {
  readonly status: ParseStatus;
  /** Only ever set when status is 'callout' — see the messages table constraint. */
  readonly callout: Callout | null;
  /** Set when the LLM itself failed, as opposed to producing a non-callout. */
  readonly parseError: string | null;
}

/**
 * Judge the message and stamp its disposition. No cache read: the poller only
 * feeds unprocessed rows, and its disposition guard handles crash replays, so
 * a message reaches this function at most once per verdict. 'failed' is
 * terminal — retry is an operator action (reset processed_at on the row).
 */
async function resolveCallout(
  envelope: DiscordEnvelope,
  deps: PipelineDeps,
  options: ProcessOptions
): Promise<ParsedCallout> {
  if (options.missed) {
    await setDisposition(deps, envelope.messageId, 'missed');
    return { status: 'missed', callout: null, parseError: null };
  }

  let callout: Callout;
  try {
    callout = await deps.parser.parse(envelope);
  } catch (err) {
    await setDisposition(deps, envelope.messageId, 'failed');
    return { status: 'failed', callout: null, parseError: errMsg(err) };
  }

  if (!callout.isCallout) {
    // The parse is dropped on purpose: a row only retains one when it
    // describes a trade, and nothing downstream reads a non-callout parse.
    await setDisposition(deps, envelope.messageId, 'not_callout');
    return { status: 'not_callout', callout: null, parseError: null };
  }

  // A sell that names no contract: "out of NBIS", or a Jev Trim/Sell.
  if (callout.action === 'sell' && callout.option === null && (callout.engine === 'jev' || callout.tickerOnlyExit)) {
    callout = await resolveCallerContract(callout, envelope, deps);
  }

  const hasPortion = callout.engine === 'jev' || callout.tickerOnlyExit || callout.exitPortion;
  if (callout.action === 'sell' && !hasPortion) {
    callout = await withCallerPortion(callout, envelope, deps);
  }

  // A buy still without a contract is not a trade. A sell that names a ticker
  // and matches nothing is the same. A ticker-less sell, and a sell whose
  // caller has several live entries, go to each account: its lots decide.
  const unnamedSell = callout.action === 'sell' && callout.ticker === null;
  const ambiguous = Boolean(callout.reviewReason) && callout.option === null;
  if (callout.engine === 'jev' && callout.option === null && !unnamedSell && !ambiguous) {
    log.info('jev trade has no options contract; skipped', {
      messageId: envelope.messageId,
      ticker: callout.ticker,
      rationale: callout.rationale,
    });
    await setDisposition(deps, envelope.messageId, 'not_callout');
    return { status: 'not_callout', callout: null, parseError: null };
  }

  const mismatch =
    callout.action === 'buy' && callout.option && callout.ticker
      ? await entryMismatchReason(callout, envelope.messageId, deps)
      : null;
  if (mismatch) {
    callout = { ...callout, reviewReason: [callout.reviewReason, mismatch].filter(Boolean).join('; ') };
  }

  // Not setDisposition: once an account trades, only this saved verdict keeps a
  // later pass from trading the message again, so without it nothing goes on.
  await deps.db.setMessageDisposition(envelope.messageId, 'callout', callout);
  // The shared book records the Caller's entry or exit once per message,
  // before the per-account fan-out: tracking never depends on anyone trading.
  // A buy whose contract failed the mismatch check is not tracked.
  const belowBookFloor = callout.engine === 'jev' && callout.confidence < REVIEW_MIN;
  if (!mismatch && !belowBookFloor) await trackCallout(deps, envelope, callout);
  return { status: 'callout', callout, parseError: null };
}

/** Recent entries a contract-less exit may be closing; far more than one Caller holds at once. */
const CALLER_ENTRY_LOOKBACK = 20;

/**
 * An exit that names no contract can only mean the Caller's own position,
 * never another Caller's entry that followers also hold. In order: the
 * Caller's card the exit replies to, then the Caller's one live entry in the
 * ticker; several live entries pick the newest and wait for approval. With
 * none, option stays null: the Jev path skips the message, and the parser path
 * rejects it per account as missing_contract — a visible miss, never a guess.
 */
async function resolveCallerContract(
  callout: Callout,
  envelope: DiscordEnvelope,
  deps: PipelineDeps
): Promise<Callout> {
  const card = await replyCard(envelope, deps);
  if (card && (callout.ticker === null || card.ticker === callout.ticker)) {
    return withContract(callout, card.ticker, card.option, 'the card it replies to');
  }
  const { ticker } = callout;
  if (ticker === null) return callout;

  const entries = await deps.db
    .listCallerEntries(envelope.authorId, ticker, new Date(envelope.timestamp), CALLER_ENTRY_LOOKBACK)
    .catch((err: unknown) => {
      log.error('could not load caller entries for a contract-less exit', {
        messageId: envelope.messageId,
        error: errMsg(err),
      });
      return [];
    });

  const live = liveCallerContracts(entries, envelope.timestamp);
  const [newest] = live;
  if (!newest) {
    log.warn('contract-less exit matched no open entry from its caller', {
      messageId: envelope.messageId,
      authorId: envelope.authorId,
      ticker,
    });
    return callout;
  }

  if (live.length === 1) return withContract(callout, ticker, newest, `${envelope.authorName}'s entry`);
  const listed = live.map((option) => optionLabel(option)).join(', ');
  const several = `${envelope.authorName} has ${live.length} open ${ticker} entries (${listed}); none chosen`;
  return { ...callout, reviewReason: [callout.reviewReason, several].filter(Boolean).join('; ') };
}

/** Callouts in one ticker read back to find what the Caller has left; far more than one position takes. */
const CALLER_POSITION_LOOKBACK = 50;

/** The exit with the portion of the Caller's own position it sells, for each account to apply to its own. */
async function withCallerPortion(callout: Callout, envelope: DiscordEnvelope, deps: PipelineDeps): Promise<Callout> {
  const earlier =
    callout.ticker === null || callout.sizeHint === null
      ? []
      : await deps.db
          .listCallerCallouts(envelope.authorId, callout.ticker, new Date(envelope.timestamp), CALLER_POSITION_LOOKBACK)
          .catch((err: unknown) => {
            log.error("could not load the caller's position for an exit; sizing it as if they stated no number", {
              messageId: envelope.messageId,
              error: errMsg(err),
            });
            return [];
          });
  const exitPortion = callerExitPortion(callout, stripMarkdown(envelope.content), [...earlier].reverse());
  return exitPortion === null ? callout : { ...callout, exitPortion };
}

/** The Caller's own card this message replies to, when it names a contract. */
async function replyCard(
  envelope: DiscordEnvelope,
  deps: PipelineDeps
): Promise<{ ticker: string; option: OptionContract } | null> {
  if (!envelope.replyToMessageId) return null;
  const card = await deps.db.getMessageParse(envelope.replyToMessageId).catch((err: unknown) => {
    log.error('could not load the replied-to card', { messageId: envelope.messageId, error: errMsg(err) });
    return null;
  });
  if (!card || card.authorId !== envelope.authorId) return null;
  const { ticker, option } = card.parse;
  return ticker && option ? { ticker, option } : null;
}

function withContract(callout: Callout, ticker: string, option: OptionContract, source: string): Callout {
  return {
    ...callout,
    ticker,
    assetType: 'option',
    option,
    rationale: `${callout.rationale} (contract ${optionLabel(option)} from ${source})`,
  };
}

/**
 * The distinct contracts of the Caller's entries still live on the exit's
 * day, newest first. `entries` arrive newest first. Once the Caller has Jev
 * entries in the ticker only those count, so a watchlist post the old parser
 * stored as a buy no longer competes; until then the parser's own entries
 * (adds excluded) carry positions opened before the switch.
 *
 * ponytail: an entry the Caller already sold in full still counts until it
 * expires, which at worst sends an exit to approval. Upgrade path: subtract
 * the Caller's full Sells.
 */
export function liveCallerContracts(entries: readonly Callout[], exitTimestamp: string): OptionContract[] {
  const exitDay = new Date(exitTimestamp).toISOString().slice(0, 10);
  const jevEntries = entries.filter((entry) => entry.engine === 'jev');
  const pool = jevEntries.length > 0 ? jevEntries : entries.filter((entry) => !entry.isAddition);
  const live = new Map<string, OptionContract>();
  for (const { option } of pool) {
    if (option && option.expiration >= exitDay && !live.has(optionLabel(option))) live.set(optionLabel(option), option);
  }
  return [...live.values()];
}

async function setDisposition(
  deps: PipelineDeps,
  messageId: string,
  disposition: MessageDisposition,
  parse: Callout | null = null
): Promise<void> {
  // A failed write costs the recorded verdict and the feed entry; none of these verdicts trades.
  await deps.db.setMessageDisposition(messageId, disposition, parse).catch((err: unknown) => {
    log.error('could not persist disposition', {
      messageId,
      disposition,
      error: errMsg(err),
    });
  });
}

// =============================================================================
// Per-account execution
// =============================================================================

/**
 * One account's run against an already-parsed callout:
 *  0. Following gate → a Caller this account does not follow produces nothing
 *     for it: no trade, no per-account record (silent skip, returns null)
 *  1. Risk check → deterministic guards + portfolio-percentage sizing, against
 *     this account's settings and its trade history
 *  2. Fetch buying power (always — needed for capital validation even when qty is explicit)
 *  3. Submit → place the equity or options order through this account's broker
 */
export async function runForAccount(
  account: AccountRow,
  envelope: DiscordEnvelope,
  /** Who posted it, as followedCallerIds names them. */
  callerId: string,
  parsed: ParsedCallout,
  deps: PipelineDeps
): Promise<Decision | null> {
  const accountId = account.id;
  const at = new Date().toISOString();
  const base = { at, messageId: envelope.messageId, order: null };
  let callout = parsed.callout;

  // ponytail: a settings DB failure here also drops missed/parser_error records
  // (they write to the same DB, so a fallback rarely helps); upgrade path is to
  // catch it and fall back to record-only default paths — never trade on defaults.
  const settings = await loadSettings(accountId, deps);
  const needsApproval = approvalRequired(settings, deps.executionMode, account);

  // ---- 0. Following gate ---------------------------------------------------
  if (!settings.followedCallerIds.includes(callerId)) {
    deps.events.emitStage(accountId, {
      messageId: envelope.messageId,
      ticker: null,
      stage: 'done',
    });
    return null;
  }

  const expansionRegistry = deps.expansions ?? createExpansionRegistry();
  if (!expansionRegistry.shouldExecute(account, envelope, parsed.status, parsed.callout)) {
    deps.events.emitStage(accountId, {
      messageId: envelope.messageId,
      ticker: null,
      stage: 'done',
    });
    return null;
  }

  const futuresStub = stubFuturesDecisionReason(account, envelope);
  if (futuresStub !== null && parsed.status === 'callout' && parsed.callout) {
    return finalize(accountId, deps, {
      ...base,
      kind: needsApproval ? 'pending_approval' : 'risk_rejected',
      code: 'futures_not_enabled',
      reason: futuresStub,
      ticker: parsed.callout.ticker,
      action: parsed.callout.action,
    });
  }

  if (parsed.status === 'missed') {
    return finalize(accountId, deps, {
      ...base,
      kind: 'missed',
      code: null,
      reason: 'callout was already stale when the trader woke up — not executed',
      ticker: null,
      action: null,
    });
  }

  if (!callout) {
    return finalize(accountId, deps, {
      ...base,
      kind: 'parser_error',
      code: 'parse_failed',
      reason: parsed.parseError ?? 'callout could not be parsed',
      ticker: null,
      action: null,
    });
  }

  // A sell that names no contract. Several of this caller's lots: park, and
  // pick none. Exactly one: that lot is the trade. None: there is nothing of
  // theirs to sell.
  if (callout.action === 'sell' && callout.option === null && callout.reviewReason) {
    if (needsApproval) {
      return finalize(accountId, deps, {
        ...base,
        kind: 'pending_approval',
        code: 'ambiguous_exit',
        reason: callout.reviewReason,
        ticker: callout.ticker,
        action: 'sell',
      });
    }
    if (reviewReasonHoldsTrade(callout.reviewReason)) {
      return finalize(accountId, deps, {
        ...base,
        kind: 'risk_rejected',
        code: 'ambiguous_exit',
        reason: callout.reviewReason,
        ticker: callout.ticker,
        action: 'sell',
      });
    }
  }
  if (callout.action === 'sell' && callout.option === null && callout.ticker === null) {
    const lots = liveLots(await deps.db.listOpenOptionLots(accountId), new Date(envelope.timestamp)).filter(
      (lot) => lot.authorId === envelope.authorId
    );
    const contracts = distinctContracts(lots);
    const only = contracts[0];
    if (contracts.length === 1 && only) {
      callout = withContract(callout, only.symbol, only.option, `${envelope.authorName}'s open lot`);
    } else if (contracts.length > 1) {
      const listed = contracts.map((lot) => `${lot.symbol} ${optionLabel(lot.option)}`).join(', ');
      const reason = `${envelope.authorName} has ${contracts.length} open lots (${listed}); none chosen`;
      if (needsApproval) {
        return finalize(accountId, deps, {
          ...base,
          kind: 'pending_approval',
          code: 'ambiguous_exit',
          reason,
          ticker: null,
          action: 'sell',
        });
      }
      return finalize(accountId, deps, {
        ...base,
        kind: 'risk_rejected',
        code: 'ambiguous_exit',
        reason,
        ticker: null,
        action: 'sell',
      });
    } else {
      return finalize(accountId, deps, {
        ...base,
        kind: 'risk_rejected',
        code: 'missing_contract',
        reason: `no open lot from ${envelope.authorName}`,
        ticker: null,
        action: 'sell',
      });
    }
  }

  const identity = { ticker: callout.ticker, action: callout.action };

  // Guardrail: a message full of options language must never execute as an
  // equity trade — the "limit price" is almost certainly an option premium
  // (e.g. buying AAPL stock at $7.70 from "aapl calls 3.38 to 7.70").
  if (callout.assetType === 'equity' && OPTION_CONTEXT.test(envelope.content)) {
    return finalize(accountId, deps, {
      ...base,
      ...identity,
      kind: 'risk_rejected',
      code: 'parse_inconsistent',
      reason:
        'message mentions options (calls/puts/strike notation) but parse says equity — refusing to trade on an inconsistent parse',
    });
  }

  // ---- 1. Risk check ------------------------------------------------------
  deps.events.emitStage(accountId, {
    messageId: envelope.messageId,
    ticker: callout.ticker,
    stage: 'risk_check',
  });
  const state = await deriveRiskState(deps.db, accountId, callout.ticker);
  const risk = checkRisk(callout, settings, state);
  if (!risk.allow) {
    return finalize(accountId, deps, {
      ...base,
      ...identity,
      kind: 'risk_rejected',
      code: risk.code,
      reason: risk.reason,
    });
  }

  const symbol = callout.ticker!.toUpperCase();
  const side = callout.action!;
  const { broker } = deps.brokers.for(account);

  // Never parked: approving a contract the broker does not list can only fail.
  if (callout.reviewReason?.includes('no such contract')) {
    return finalize(accountId, deps, {
      ...base,
      ...identity,
      kind: 'risk_rejected',
      code: 'price_mismatch',
      reason: callout.reviewReason,
    });
  }

  // Stock needs a quote, and that quote is what rejects a ticker Robinhood
  // cannot trade as stock. An option is checked on the chain. Index underlyings
  // (SPX, XSP, NDX) have no equity: the only order they accept is an options
  // order, and a failed equity quote must not block it.
  if (callout.assetType !== 'option') {
    try {
      const price = await broker.getMark({ kind: 'equity', symbol });
      if (price === null || !(price > 0)) {
        return finalize(accountId, deps, {
          ...base,
          ...identity,
          kind: 'risk_rejected',
          code: 'ticker_invalid',
          reason: `${symbol} has no tradable Robinhood quote`,
        });
      }
    } catch (err) {
      const notFound = err instanceof SymbolNotFoundError;
      return finalize(accountId, deps, {
        ...base,
        ...identity,
        kind: notFound ? 'risk_rejected' : 'execution_failed',
        code: notFound ? 'ticker_invalid' : brokerErrorCode(err),
        reason: notFound
          ? `${symbol} is not a tradable Robinhood symbol: ${errMsg(err)}`
          : `quote fetch for ${symbol} failed: ${errMsg(err)}`,
      });
    }
  }

  if (side === 'sell' && callout.assetType === 'option' && settings.exitMode === 'ladder' && !isFullClose(callout.exitPortion, callout.tickerOnlyExit)) {
    return finalize(accountId, deps, {
      ...base,
      ...identity,
      kind: 'risk_rejected',
      code: 'own_targets',
      reason: 'this account uses its own trim targets; the caller trim is not copied',
    });
  }

  deps.events.emitStage(accountId, {
    messageId: envelope.messageId,
    ticker: symbol,
    stage: 'executing',
  });

  // ---- 2. Fetch buying power ----------------------------------------------
  // Entries need capital validation. Exits are sized from current holdings,
  // so they should still work when cash is zero or unavailable.
  const needsBuyingPower = side !== 'sell';
  let buyingPower = 0;
  let brokerAccount: BrokerAccount | null = null;
  if (needsBuyingPower) {
    try {
      brokerAccount = await broker.getAccount();
      buyingPower = brokerAccount.buyingPowerUsd;
    } catch (err) {
      return finalize(accountId, deps, {
        ...base,
        ...identity,
        kind: 'execution_failed',
        code: brokerErrorCode(err),
        reason: `buying power fetch failed: ${errMsg(err)}`,
      });
    }

    if (buyingPower <= 0) {
      return finalize(accountId, deps, {
        ...base,
        ...identity,
        kind: 'risk_rejected',
        code: 'insufficient_capital',
        reason: 'buying power is zero — no capital available',
      });
    }
  }

  // ---- 2b. Daily loss limit -------------------------------------------------
  // Entries only: once today's realized loss reaches the limit, nothing new
  // opens until tomorrow. Exits never stop, so open positions can still close.
  if (side === 'buy' && dailyLossEnabled(settings)) {
    const dayStart = startOfDay(new Date());
    const startBuyingPower = dayStartBuyingPower.remember(accountId, dayStart, buyingPower);
    let realized: number;
    try {
      realized = await deps.db.realizedOptionPnlSince(accountId, dayStart);
    } catch (err) {
      return finalize(accountId, deps, {
        ...base,
        ...identity,
        kind: 'execution_failed',
        code: 'execution_error',
        reason: `daily loss check failed: ${errMsg(err)}`,
      });
    }
    const verdict = checkDailyLoss(realized, dailyLossLimitUsd(settings, startBuyingPower));
    if (verdict.blocked) {
      return finalize(accountId, deps, {
        ...base,
        ...identity,
        kind: 'risk_rejected',
        code: 'daily_loss_limit',
        reason: `daily loss limit reached: down $${verdict.lossUsd.toFixed(2)} today (limit $${verdict.limitUsd.toFixed(2)}); no new entries until tomorrow`,
      });
    }
  }

  // ---- 3. Size, then submit ------------------------------------------------
  // Sizing runs in both modes: it only reads from the broker, and a parked
  // trade that cannot say how many shares it is worth is not something anyone
  // can meaningfully approve.
  let sent: SubmittedOrder | null = null;
  try {
    if (risk.assetType === 'option' && side === 'sell' && callout.option && !needsApproval) {
      await cancelUnfilledEntries(deps, accountId, broker, symbol, callout.option);
    }
    const sellLots =
      risk.assetType === 'option' && side === 'sell' && callout.option
        ? await lotsForExit(deps, accountId, envelope.authorId, symbol, callout.option)
        : null;
    if (sellLots?.kind === 'blocked') {
      throw new CapitalConstraintError(
        `no open ${symbol} ${optionLabel(callout.option!)} lot from this caller`
      );
    }
    const quotedLimit =
      side === 'buy' && risk.limitPrice === null
        ? await quoteBuyLimit(
            { symbol, assetType: risk.assetType, option: callout.option },
            settings.slippagePct,
            broker
          )
        : null;
    const priced: RiskAllow =
      quotedLimit === null ? risk : { ...risk, orderType: 'limit', limitPrice: quotedLimit };
    const quantity =
      priced.assetType === 'option'
        ? await sizeOptionsOrder(
            symbol,
            side,
            priced,
            callout,
            buyingPower,
            broker,
            sellLots?.kind === 'sized' ? sellLots.held : undefined
          )
        : await sizeEquityOrder(symbol, side, priced, callout, buyingPower, broker);
    const links = sellLots?.kind === 'sized' ? allocateFifo(sellLots.lots, quantity) : undefined;

    const pricedLimit = side === 'sell' && callout.limitPrice !== null;
    const isRisky = side === 'buy' && isRiskyCallout(callout);
    const usual: SubmittedOrder = {
      symbol,
      side,
      assetType: risk.assetType,
      quantity,
      orderType: pricedLimit ? 'limit' : priced.orderType,
      limitPrice: pricedLimit ? callout.limitPrice : priced.limitPrice,
      option: risk.assetType === 'option' ? callout.option : null,
      orderId: null,
      status: null,
      ...(links && links.length > 0 ? { lots: links } : {}),
      ...(quotedLimit === null ? {} : { limitFromQuote: true, budgetUsd: tradeBudgetUsd(risk, buyingPower) }),
      ...(isRisky ? { isRisky } : {}),
    };
    const sized =
      isRisky && brokerAccount !== null ? withinRiskyLimit(usual, riskyLimitUsd(settings, brokerAccount)) : usual;

    // Approval is the last gate: everything above has already passed, and the
    // row carries the sized order so the dashboard can show what is at stake.
    // Approval mode and the deployment kill switch park the trade. A review
    // reason parks only when it names a parse-safety issue, not Jev's sub-0.8
    // band alone (immediate accounts follow minConfidence in the risk check).
    const heldByDeployment = executionModeFor(deps.executionMode, account) !== 'immediate';
    const reviewHold = callout.reviewReason && reviewReasonHoldsTrade(callout.reviewReason);
    if (needsApproval || reviewHold) {
      const receipt = summarizePendingApproval(sized);
      const held = heldByDeployment ? `Held by TRADE_EXECUTION_MODE=${deps.executionMode}` : null;
      const prefix = [callout.reviewReason, held].filter(Boolean).join('; ');
      return finalize(accountId, deps, {
        ...base,
        ...identity,
        kind: 'pending_approval',
        code: null,
        reason: prefix ? `${prefix}. ${receipt}` : receipt,
        order: sized,
      });
    }

    if (sized.assetType === 'option' && sized.side === 'sell') {
      await cancelStops(deps.db, accountId, broker, symbol, sized.option);
    }
    sent = sized;
    const placed = await submitOrder(sized, broker);
    const order: SubmittedOrder = {
      ...sized,
      orderId: placed.orderId,
      status: placed.status ?? 'submitted',
    };

    return finalize(accountId, deps, {
      at,
      messageId: envelope.messageId,
      ...identity,
      kind: 'submitted',
      code: null,
      reason: summarize(order, envelope.authorName),
      order,
    });
  } catch (err) {
    return finalize(accountId, deps, {
      ...base,
      ...identity,
      ...tradeFailure(err),
      reason: errMsg(err),
      // Named, so the user knows what to look for at the broker.
      ...(err instanceof OrderUnconfirmedError ? { order: sent } : {}),
    });
  }
}

// =============================================================================
// Helpers
// =============================================================================

// ponytail: one verdict per message, kept for the process. Upgrade path: a TTL.
const entryVerdicts = new Map<string, string | null>();

function distinctContracts(lots: readonly OpenOptionLot[]): OpenOptionLot[] {
  const seen = new Set<string>();
  const out: OpenOptionLot[] = [];
  for (const lot of lots) {
    const key = `${lot.symbol}|${lot.option.optionType}|${lot.option.strike}|${lot.option.expiration}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(lot);
  }
  return out;
}

const UNFILLED_ENTRY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * The Caller is out of a contract our entry order has not finished buying:
 * cancel that entry, so it cannot fill later with no exit left to sell it.
 * What already filled stays a lot and this exit sells it. A failed cancel is
 * logged and the exit carries on as before.
 * ponytail: cancels this account's working entries in the contract whoever
 * called them. Upgrade path: match the entry's Caller as lotsForExit does.
 */
async function cancelUnfilledEntries(
  deps: PipelineDeps,
  accountId: string,
  broker: Broker,
  symbol: string,
  option: OptionContract
): Promise<void> {
  const working = await deps.db.listOpenOrders(new Date(Date.now() - UNFILLED_ENTRY_LOOKBACK_MS));
  for (const row of working) {
    const order = row.decision.order;
    if (row.accountId !== accountId || order?.side !== 'buy' || !order.option || !order.orderId) continue;
    if (order.symbol.toUpperCase() !== symbol.toUpperCase()) continue;
    if (
      order.option.optionType !== option.optionType ||
      order.option.strike !== option.strike ||
      order.option.expiration !== option.expiration
    ) {
      continue;
    }
    try {
      await broker.cancelOrder(order.orderId);
      log.info('cancelled an unfilled entry: the caller exited first', {
        accountId,
        symbol,
        orderId: order.orderId,
        messageId: row.decision.messageId,
      });
    } catch (err) {
      log.warn('could not cancel an unfilled entry the caller exited', {
        accountId,
        symbol,
        orderId: order.orderId,
        error: errMsg(err),
      });
    }
  }
}

/** The contracts this exit may sell: the Caller's own, or those of a purchase whose Caller is not on record. */
async function lotsForExit(
  deps: PipelineDeps,
  accountId: string,
  authorId: string,
  symbol: string,
  option: NonNullable<Callout['option']>
): Promise<{ kind: 'fallback' } | { kind: 'blocked' } | { kind: 'sized'; held: number; lots: OpenOptionLot[] }> {
  const open = await deps.db.listOpenOptionLots(accountId, { includeUnknownCallers: true });
  const same = open.filter((lot) => sameOption(lot, symbol, option));
  if (same.length === 0) return { kind: 'fallback' };
  const hasKnownCaller = same.some((lot) => lot.authorId !== UNKNOWN_CALLER);
  const mine = hasKnownCaller ? same.filter((lot) => lot.authorId === authorId) : same;
  if (mine.length === 0) return { kind: 'blocked' };
  return { kind: 'sized', held: mine.reduce((sum, lot) => sum + lot.openQty, 0), lots: mine };
}

/** Contract exists, then strike vs spot, then premium vs mark. Null when no session can look. */
async function entryMismatchReason(
  callout: Callout,
  messageId: string,
  deps: PipelineDeps
): Promise<string | null> {
  const option = callout.option;
  const ticker = callout.ticker;
  if (!option || !ticker) return null;
  const cacheKey = `${messageId}|${ticker}|${option.optionType}|${option.strike}|${option.expiration}`;
  const cached = entryVerdicts.get(cacheKey);
  if (cached !== undefined) return cached;

  // Read live, not from the quote source's cache: this price decides whether
  // the entry is placed or held for approval. Both picks sit outside any try:
  // the quote source passes over a session that fails, so a pick that rejects
  // is the account listing failing. That fails the message, not the check:
  // nothing is written for it yet, and the poller retries it on its next tick.
  const first = await deps.quotes.broker();
  if (first === null) return null;

  let reason: string | null;
  try {
    reason = await entryMismatchOn(first, ticker, option, callout.limitPrice);
  } catch (err: unknown) {
    if (!(err instanceof BrokerUnavailableError)) return entryUnchecked(messageId, err);
    // That session was ready and then failed a call: its login was revoked
    // under it. Another account's may be healthy, so pick again without it.
    // Once only: the pick can wait a ready timeout, and exits queue behind
    // this check.
    const second = await deps.quotes.broker(first);
    if (second === null) return null;
    try {
      reason = await entryMismatchOn(second, ticker, option, callout.limitPrice);
    } catch (retryErr: unknown) {
      return entryUnchecked(messageId, retryErr);
    }
  }
  entryVerdicts.set(cacheKey, reason);
  return reason;
}

/** A session could not answer the check, so the entry goes unchecked. A dead session is routine; anything else is logged. */
function entryUnchecked(messageId: string, err: unknown): null {
  if (!(err instanceof BrokerUnavailableError)) {
    log.warn('entry check skipped', { messageId, error: errMsg(err) });
  }
  return null;
}

/** One pass of the entry check through one session's broker; rejects when that session cannot answer. */
async function entryMismatchOn(
  broker: Broker,
  ticker: string,
  option: OptionContract,
  callerPremium: number | null
): Promise<string | null> {
  const contract = instrumentOf({ symbol: ticker, assetType: 'option', option });
  let spot: number | null = null;
  try {
    const price = await broker.getMark({ kind: 'equity', symbol: ticker });
    if (price !== null && price > 0) spot = price;
  } catch (err) {
    // No equity quote (SPX, XSP) leaves spot null and the chain check runs.
    // A dead session fails the chain the same way, so it still aborts here.
    if (err instanceof BrokerUnavailableError) throw err;
  }
  try {
    await broker.confirmInstrument(contract);
  } catch (err) {
    if (err instanceof SymbolNotFoundError) return `no such contract: ${ticker} ${optionLabel(option)}`;
    throw err;
  }
  const mark = await broker.getMark(contract).catch(() => null);
  return entryMismatch({ ticker, strike: option.strike, spot, callerPremium, mark });
}

async function loadSettings(accountId: string, deps: PipelineDeps): Promise<ResolvedTradeSettings> {
  return deps.db.getSettings(accountId);
}

/** Every clause is only Jev's sub-0.8 tag; immediate mode obeys account settings, not that tag alone. */
function isJevConfidenceReviewOnly(reviewReason: string): boolean {
  const parts = reviewReason
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => /is below 0\.8/.test(part));
}

function reviewReasonHoldsTrade(reviewReason: string | undefined): boolean {
  if (!reviewReason) return false;
  return !isJevConfidenceReviewOnly(reviewReason);
}

function approvalRequired(
  settings: ResolvedTradeSettings,
  deployment: TradeExecutionMode,
  account: AccountRow
): boolean {
  return settings.executionMode === 'approval' || executionModeFor(deployment, account) !== 'immediate';
}

/** Save the decision, and return what was saved: a trade that cannot wait for approval has failed. */
async function saveDecision(accountId: string, deps: PipelineDeps, decision: Decision): Promise<Decision> {
  const { messageId } = decision;
  const save = (): Promise<void> => deps.db.recordDecision(accountId, decision);
  if (decision.kind === 'submitted' || decision.code === 'order_unknown') {
    await saveSentOrder(save, { accountId, messageId, orderId: decision.order?.orderId });
    return decision;
  }
  try {
    await save();
    return decision;
  } catch (err) {
    log.error('could not persist decision', { accountId, messageId, error: databaseErrorReason(err) });
    if (decision.kind !== 'pending_approval') return decision;
    return saveDecision(accountId, deps, {
      ...decision,
      kind: 'execution_failed',
      code: 'execution_error',
      reason: `${saveFailure(err)} No order was sent.`,
    });
  }
}

async function finalize(accountId: string, deps: PipelineDeps, made: Decision): Promise<Decision> {
  deps.events.emitStage(accountId, {
    messageId: made.messageId,
    ticker: made.ticker,
    stage: 'done',
  });
  const decision = await saveDecision(accountId, deps, made);
  deps.events.emitDecision(accountId, decision);
  log.info('pipeline complete', {
    accountId,
    messageId: decision.messageId,
    kind: decision.kind,
    reason: decision.reason,
  });
  return decision;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
