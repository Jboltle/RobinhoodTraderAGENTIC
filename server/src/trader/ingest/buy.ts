/**
 * One account's decision on one RelayDesk entry (spec 0002, "One work item per
 * account"). It ends in one saved trade: bought, waiting for approval, or not
 * bought and why. When the broker or the database cannot be reached it throws
 * and is tried again, until the entry is too old to buy.
 *
 * Nothing here waits for another account, and Max Loss never waits for this.
 */
import { identifyCaller } from '../../relaydesk/callerIdentity.js';
import {
  hasSize,
  optionLabel,
  type Callout,
  type Decision,
  type OptionContract,
  type ResolvedTradeSettings,
  type SubmittedOrder,
  type TradeExecutionMode,
  type TradeOrder,
} from '../../shared/types.js';
import { BrokerUnavailableError } from '../broker/errors.js';
import { executionModeFor } from '../broker/paperAccount.js';
import type { McpRegistry } from '../broker/registry.js';
import type { Broker, BrokerAccount } from '../broker/types.js';
import { checkDailyLoss, dailyLossEnabled, dailyLossLimitUsd, type DayStartBuyingPower } from '../dailyLoss.js';
import type { EventBuyer, Holding, TraderDb } from '../db.js';
import { DatabaseError } from '../db/errors.js';
import type { TraderEvents } from '../events.js';
import { checkEntry } from '../pipeline/entryCheck.js';
import {
  CapitalConstraintError,
  NoQuoteError,
  requireBuyingPower,
  riskyLimitUsd,
  sizeOptionsOrder,
  tradeBudgetUsd,
  tradeFailure,
  withinRiskyLimit,
} from '../pipeline/execute.js';
import { checkRisk, deriveRiskState, entryRefusal, startOfDay } from '../pipeline/riskFilter.js';
import { summarize, summarizePendingApproval } from '../pipeline/summarize.js';
import { NoLivePriceError, quoteBuyLimit, withinTimeLimit } from '../pipeline/unpricedBuy.js';
import { sendOrder } from '../sendOrder.js';
import { hasMaxLoss } from '../settingsRules.js';
import { LATE_AFTER_MS } from './judge.js';
import type { BuyWork } from './queue.js';

export interface BuyDeps {
  readonly db: TraderDb;
  readonly events: TraderEvents;
  readonly brokers: McpRegistry;
  /** The deployment's TRADE_EXECUTION_MODE. */
  readonly executionMode: TradeExecutionMode;
  readonly dayStart: DayStartBuyingPower;
  readonly now: () => Date;
}

/** Nothing was sent and nothing decided: try again in a moment. The message is for the user. */
export class BuyPostponedError extends Error {
  override readonly name = 'BuyPostponedError';
}

const NOT_CONNECTED = 'This account is not connected to its broker';
const NO_ANSWER = 'Your broker could not be reached, or its answer could not be used';
const NOT_SAVED = 'This buy could not be saved, so nothing was sent';

/** Why a try was put off, safe to store and show. */
export function postponeReason(err: unknown): string {
  const isForUser = err instanceof BuyPostponedError || err instanceof DatabaseError || err instanceof BrokerUnavailableError;
  return isForUser ? err.message : NO_ANSWER;
}

type Outcome = Pick<Decision, 'kind' | 'code' | 'reason'> & { readonly order?: TradeOrder };
type Refusal = Pick<Outcome, 'code' | 'reason'>;

interface OptionBuy extends Callout {
  readonly ticker: string;
  readonly option: OptionContract;
}

interface PreparedBuy {
  /** Without a size only when the account asks first and nobody has given a price. */
  readonly order: TradeOrder;
  /** Why the user has to look at it first, whatever the account's mode. */
  readonly doubts: readonly string[];
}

export async function buyForAccount(deps: BuyDeps, accountId: string, work: BuyWork): Promise<void> {
  // An earlier run saved its decision. If that was an order, it is followed up from there and never sent again.
  if ((await deps.db.decisionsByMessageId(accountId, [work.eventId])).has(work.eventId)) return;

  const outcome = await decide(deps, accountId, work);
  if (outcome === null) return;
  const { ticker, action } = work.callout;
  const decision: Decision = {
    at: deps.now().toISOString(),
    messageId: work.eventId,
    ticker,
    action,
    kind: outcome.kind,
    code: outcome.code,
    reason: outcome.reason,
    order: outcome.order ?? null,
  };
  await deps.db.recordDecision(accountId, decision);
  deps.events.emitDecision(accountId, decision);
}

/** What to record; null when the order went out, which saves its own trade. */
async function decide(deps: BuyDeps, accountId: string, work: BuyWork): Promise<Outcome | null> {
  if (isTooLate(deps, work)) return missed(work);
  const buyer = await deps.db.readBuyer(accountId, work.eventId);
  if (buyer === null) return null;
  const callout = asOptionBuy(work.callout, buyer);
  if (callout === null) return refused({ code: 'missing_contract', reason: 'Only option buys are copied from RelayDesk' });

  const holdings = await deps.db.listHoldings(accountId, callout.ticker, callout.option);
  const refusal = refuseBuyer(buyer, callout) ?? (await refuseCallout(deps, accountId, buyer, callout, holdings));
  if (refusal !== null) return refused(refusal);
  if (!buyer.isConnected) throw new BuyPostponedError(NOT_CONNECTED);

  const { broker } = deps.brokers.for(buyer.account);
  const prepared = await prepareBuy(deps, buyer, callout, broker).catch((err: unknown): Outcome => {
    if (!(err instanceof CapitalConstraintError || err instanceof NoQuoteError)) throw err;
    return { ...tradeFailure(err), reason: err.message };
  });
  if ('kind' in prepared) return prepared;

  const { order } = prepared;
  const doubts = [...calledAgain(work, holdings), ...prepared.doubts];
  if (!hasSize(order) || doubts.length > 0 || asksFirst(deps, buyer)) return waiting(deps, buyer, order, doubts);
  return (await refuseAtTheLastMoment(deps, accountId, work, callout)) ?? (await send(deps, accountId, work, order, broker));
}

// =============================================================================
// May this account buy it?
// =============================================================================

/** RelayDesk callouts are options. Anything else would need rules of its own. */
function asOptionBuy(callout: Callout, { isAlwaysRisky }: EventBuyer): OptionBuy | null {
  const { ticker, option } = callout;
  if (callout.action !== 'buy' || callout.assetType !== 'option' || ticker === null || option === null) return null;
  return { ...callout, ticker: ticker.toUpperCase(), option, isRisky: callout.isRisky === true || isAlwaysRisky };
}

/** What the account's own state rules out, whatever the callout says. */
export function refuseBuyer(
  { account, settings, isFollowing, isTestFeed }: EventBuyer,
  { isRisky }: Pick<Callout, 'isRisky'>
): Refusal | null {
  if (!isFollowing) return { code: 'unfollowed', reason: 'You no longer follow this Caller' };
  if (isTestFeed) return { code: 'renamed_to_test', reason: 'This feed is a test feed now, so nothing is bought from it' };
  return entryRefusal(settings, isRisky === true) ?? missingProtection(settings, account.isPaper === true);
}

/** The settings rules as they come out with the Caller's exceptions, which the database checks for the account alone. */
function missingProtection(settings: ResolvedTradeSettings, isPaper: boolean): Refusal | null {
  if ((!isPaper || settings.exitMode !== 'caller') && !hasMaxLoss(settings)) {
    return { code: 'max_loss_required', reason: 'This account buys nothing from this Caller until it has a Max Loss' };
  }
  if (settings.exitMode !== 'ladder' && settings.closeOrTrimPct === null) {
    return { code: 'close_or_trim_required', reason: 'This account buys nothing until you set how much each trim sells' };
  }
  return null;
}

async function refuseCallout(
  { db, now }: BuyDeps,
  accountId: string,
  { settings }: EventBuyer,
  callout: OptionBuy,
  holdings: readonly Holding[]
): Promise<Refusal | null> {
  const state = await deriveRiskState(db, accountId, callout.ticker, now());
  // Holding the contract already is decided by its feed (calledAgain), so the ticker's cooldown has no say in it.
  const lastSubmittedForTicker = holdings.length > 0 ? null : state.lastSubmittedForTicker;
  const risk = checkRisk(callout, settings, { ...state, lastSubmittedForTicker }, now());
  return risk.allow ? null : { code: risk.code, reason: risk.reason };
}

/**
 * The same feed names a contract this account still has from it. No field says
 * whether that is a new trade or the Caller averaging, which is never copied,
 * so the user decides. Another feed's entry is bought like any other.
 */
function calledAgain({ signalId, callerLabel }: BuyWork, holdings: readonly Holding[]): string[] {
  const fromThisFeed = holdings.filter((holding) => holding.signalId !== null && holding.signalId === signalId);
  if (fromThisFeed.length === 0) return [];
  const again = `${callerName(callerLabel)} called this again.`;
  const held = fromThisFeed.reduce((sum, { openQuantity }) => sum + openQuantity, 0);
  if (held > 0) return [`${again} You still hold ${held}`];
  return fromThisFeed.some(({ isNotFound }) => isNotFound)
    ? [`${again} Your first buy hasn't shown up, but it may still go through. You could end up with both`]
    : [`${again} Your first buy may still fill. You could end up with both`];
}

const callerName = (label: string | null): string => identifyCaller(label)?.displayName ?? 'This Caller';

// =============================================================================
// How much, and at what price?
// =============================================================================

async function prepareBuy(deps: BuyDeps, buyer: EventBuyer, callout: OptionBuy, broker: Broker): Promise<PreparedBuy | Outcome> {
  const { settings } = buyer;
  const account = await withinTimeLimit(broker.getAccount(), 'the account');
  requireBuyingPower(account.buyingPowerUsd);
  const lossLimit = await dailyLossRefusal(deps, buyer, account);
  if (lossLimit !== null) return refused(lossLimit);

  const { ticker: symbol, option } = callout;
  const check = await checkEntry(broker, { ticker: symbol, option, statedPrice: callout.limitPrice });
  const limitPrice = callout.limitPrice ?? (await limitFromQuote(deps, buyer, callout, broker));
  const risk = {
    allow: true,
    assetType: 'option',
    portfolioPct: settings.entryPct ?? 0,
    limitPrice,
    orderType: 'limit',
    maxSingleContractPct: settings.maxSingleContractPct,
    closeOrTrimPct: settings.closeOrTrimPct,
  } as const;
  const order: TradeOrder = {
    symbol,
    side: 'buy',
    assetType: 'option',
    quantity:
      limitPrice === null ? null : await sizeOptionsOrder(symbol, 'buy', risk, callout, account.buyingPowerUsd, broker),
    orderType: 'limit',
    limitPrice,
    option,
    orderId: null,
    status: null,
    ...(callout.limitPrice === null && { limitFromQuote: true, budgetUsd: tradeBudgetUsd(risk, account.buyingPowerUsd) }),
    ...(callout.isRisky && { isRisky: true }),
    ...(check.kind === 'ok' && check.isUnchecked && { isUnchecked: true }),
  };
  return {
    order: callout.isRisky && hasSize(order) ? withinRiskyLimit(order, riskyLimitUsd(settings, account)) : order,
    doubts: check.kind === 'ok' ? [] : [check.reason],
  };
}

/** Null when the broker has no price and the user is asked anyway: approving it takes one. */
async function limitFromQuote(
  deps: BuyDeps,
  buyer: EventBuyer,
  { ticker, option }: OptionBuy,
  broker: Broker
): Promise<number | null> {
  try {
    return await quoteBuyLimit({ symbol: ticker, assetType: 'option', option }, buyer.settings.slippagePct, broker);
  } catch (err) {
    if (err instanceof NoLivePriceError && asksFirst(deps, buyer)) return null;
    throw err;
  }
}

async function dailyLossRefusal(
  { db, dayStart, now }: BuyDeps,
  { account: { id }, settings }: EventBuyer,
  { buyingPowerUsd }: BrokerAccount
): Promise<Refusal | null> {
  if (!dailyLossEnabled(settings)) return null;
  const today = startOfDay(now());
  const limitUsd = dailyLossLimitUsd(settings, dayStart.remember(id, today, buyingPowerUsd));
  const verdict = checkDailyLoss(await db.realizedOptionPnlSince(id, today), limitUsd);
  if (!verdict.blocked) return null;
  const { lossUsd } = verdict;
  return {
    code: 'daily_loss_limit',
    reason:
      `daily loss limit reached: down $${lossUsd.toFixed(2)} today (limit $${verdict.limitUsd.toFixed(2)}); ` +
      'no new entries until tomorrow',
  };
}

// =============================================================================
// Ask, or send
// =============================================================================

const asksFirst = ({ executionMode }: BuyDeps, { account, settings }: EventBuyer): boolean =>
  settings.executionMode === 'approval' || executionModeFor(executionMode, account) !== 'immediate';

function waiting(deps: BuyDeps, { account }: EventBuyer, order: TradeOrder, doubts: readonly string[]): Outcome {
  const isHeldByDeployment = executionModeFor(deps.executionMode, account) !== 'immediate';
  const reasons = [...doubts, ...(isHeldByDeployment ? [`Held by TRADE_EXECUTION_MODE=${deps.executionMode}`] : [])];
  return {
    kind: 'pending_approval',
    code: null,
    reason: [...reasons.map((reason) => `${reason}.`), summarizePendingApproval(order)].join(' '),
    order,
  };
}

/** Pricing took a while. Whatever stops a buy may have happened since. */
async function refuseAtTheLastMoment(
  deps: BuyDeps,
  accountId: string,
  work: BuyWork,
  callout: OptionBuy
): Promise<Outcome | null> {
  const buyer = await deps.db.readBuyer(accountId, work.eventId);
  const refusal = buyer && refuseBuyer(buyer, callout);
  if (refusal) return refused(refusal);
  return isTooLate(deps, work) ? missed(work) : null;
}

async function send(deps: BuyDeps, accountId: string, work: BuyWork, order: SubmittedOrder, broker: Broker): Promise<null> {
  await sendOrder(deps, broker, {
    accountId,
    decision: { at: deps.now().toISOString(), messageId: work.eventId, ticker: order.symbol, action: 'buy' },
    order,
    describe: (placed) => summarize(placed, identifyCaller(work.callerLabel)?.displayName ?? null),
  });
  // A trade that is not on record was not sent either, and must not be forgotten.
  if (!(await deps.db.decisionsByMessageId(accountId, [work.eventId])).has(work.eventId)) throw new BuyPostponedError(NOT_SAVED);
  return null;
}

const refused = ({ code, reason }: Refusal): Outcome => ({ kind: 'risk_rejected', code, reason });

/** An event without a time never becomes work, so one here is as old as can be. */
const isTooLate = ({ now }: BuyDeps, { occurredAt }: BuyWork): boolean =>
  now().getTime() - (occurredAt?.getTime() ?? 0) > LATE_AFTER_MS;

const missed = ({ callout, lastError }: BuyWork): Outcome => ({
  kind: 'missed',
  code: null,
  reason:
    `${callout.ticker ?? 'This callout'}${callout.option ? ` ${optionLabel(callout.option)}` : ''} was not bought: ` +
    `it could not be sent within ${LATE_AFTER_MS / 60_000} minutes.${lastError ? ` ${lastError.replace(/\.$/, '')}.` : ''}`,
});
