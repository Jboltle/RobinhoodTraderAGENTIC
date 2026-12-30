/**
 * Execution is two halves, and both modes use them.
 *
 * `size*` resolves how many shares or contracts to trade and touches only
 * read-only broker calls, so approval mode can run it to show the user what
 * they are about to approve. `submitOrder` is the only function here that
 * places anything, and it works from the already-sized SubmittedOrder — which
 * is what lets the approve endpoint submit a trade that was sized hours ago
 * without re-deriving it.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '../../shared/logger.js';
import {
  optionLabel,
  type Callout,
  type Decision,
  type ExitPortion,
  type OptionContract,
  type OrderSide,
  type ResolvedTradeSettings,
  type RiskCheck,
  type SubmittedOrder,
} from '../../shared/types.js';
import { BrokerUnavailableError, OrderUnconfirmedError } from '../broker/errors.js';
import { instrumentOf } from '../broker/instrument.js';
import type { Broker, BrokerAccount, BrokerPosition, PlacedOrder } from '../broker/types.js';
import { isFullClose, openOptionPosition } from '../lots.js';

const log = createLogger('trader:pipeline');

/** The allow=true branch of a risk check — the shape execution paths consume. */
export type RiskAllow = Extract<RiskCheck, { allow: true }>;

/**
 * Thrown when the current account balance makes a trade unviable (e.g. even
 * one contract would exceed the single-contract cap). Surfaces as
 * `risk_rejected` in the decision log rather than `execution_failed`.
 */
export class CapitalConstraintError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CapitalConstraintError';
  }
}

/**
 * Thrown when the parsed order contradicts market reality (e.g. an equity
 * limit price that is a small fraction of the live quote — almost certainly
 * an option premium misread as a share price). Surfaces as `risk_rejected`
 * with code `parse_inconsistent` in the decision log.
 */
export class ParseInconsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseInconsistencyError';
  }
}

/** Not even one share or contract fits what the account allows a risky trade to cost. */
export class RiskyOverLimitError extends CapitalConstraintError {
  constructor(message: string) {
    super(message);
    this.name = 'RiskyOverLimitError';
  }
}

/** Thrown when a buy has neither a stated price nor a usable quote to set one from. */
export class NoQuoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoQuoteError';
  }
}

export function brokerErrorCode(err: unknown): 'broker_unavailable' | 'order_unknown' | 'execution_error' {
  if (err instanceof OrderUnconfirmedError) return 'order_unknown';
  return err instanceof BrokerUnavailableError ? 'broker_unavailable' : 'execution_error';
}

/** How an error from sizing, pricing or placing an order is recorded on the trade. */
export function tradeFailure(err: unknown): {
  readonly kind: Extract<Decision['kind'], 'risk_rejected' | 'execution_failed'>;
  readonly code: NonNullable<Decision['code']>;
} {
  if (err instanceof RiskyOverLimitError) return { kind: 'risk_rejected', code: 'risky_over_limit' };
  if (err instanceof CapitalConstraintError) return { kind: 'risk_rejected', code: 'insufficient_capital' };
  if (err instanceof ParseInconsistencyError) return { kind: 'risk_rejected', code: 'parse_inconsistent' };
  if (err instanceof NoQuoteError) return { kind: 'risk_rejected', code: 'no_quote' };
  return { kind: 'execution_failed', code: brokerErrorCode(err) };
}

/** Throws when the account has nothing to spend. */
export function requireBuyingPower(buyingPower: number): void {
  if (!(buyingPower > 0)) {
    throw new CapitalConstraintError('buying power is zero — no capital available');
  }
}

// Equity limit buys priced below this fraction of the live quote are treated
// as misparses rather than aggressive orders.
const EQUITY_LIMIT_MIN_QUOTE_FRACTION = 0.2;

const SHARES_PER_CONTRACT = 100;

/** What an entry comes to: its size percentage of buying power. */
export function tradeBudgetUsd(risk: RiskAllow, buyingPower: number): number {
  return (buyingPower * risk.portfolioPct) / 100;
}

/** Resolve the share count for an equity order. Read-only broker calls. */
export async function sizeEquityOrder(
  symbol: string,
  side: OrderSide,
  risk: RiskAllow,
  callout: Callout,
  buyingPower: number,
  broker: Broker
): Promise<number> {
  if (side === 'sell') return sizeEquityExit(symbol, callout, broker);

  const price =
    risk.limitPrice !== null ? risk.limitPrice : await broker.getMark({ kind: 'equity', symbol });
  if (price === null) throw new Error(`could not determine price for ${symbol}`);

  // Same add-gate as the options path: an "averaging down" buy needs shares
  // already held, otherwise it silently becomes a fresh entry.
  if (callout.isAddition) {
    const positions = await broker.getPositions('equity');
    const held = positions.find(
      (p) => p.instrument.symbol.toUpperCase() === symbol && p.quantity > 0
    );
    if (!held) {
      throw new CapitalConstraintError(
        `averaging-down add skipped — no open ${symbol} position to add to`
      );
    }
  }

  // Sanity: an equity buy limit wildly below the live quote is a misparse
  // (e.g. an option premium taken as a share price), not a bargain order.
  // ponytail: a stale or absent quote skips the check. Upgrade path:
  // quote-check at risk-filter time.
  if (risk.limitPrice !== null) {
    const quote = await broker.getMark({ kind: 'equity', symbol });
    if (quote !== null && risk.limitPrice < quote * EQUITY_LIMIT_MIN_QUOTE_FRACTION) {
      throw new ParseInconsistencyError(
        `equity limit $${risk.limitPrice.toFixed(2)} is <${EQUITY_LIMIT_MIN_QUOTE_FRACTION * 100}% of ${symbol} quote $${quote.toFixed(2)} — likely an option premium misread as a share price`
      );
    }
  }

  const quantity = Math.floor(tradeBudgetUsd(risk, buyingPower) / price);
  requireOneShare(symbol, quantity, price, buyingPower);
  return quantity;
}

/**
 * ponytail: a stock sell still working at the broker is not taken off, because
 * stock orders have no fill read-back (see fills.ts). Upgrade path: subtract it
 * once they do.
 */
async function sizeEquityExit(symbol: string, callout: Callout, broker: Broker): Promise<number> {
  const heldShares = await sharesHeld(broker, symbol);
  if (heldShares < 1) throw new CapitalConstraintError(`no open ${symbol} shares to sell`);

  const shares = unitsForPortion(callout.exitPortion ?? { kind: 'all' }, heldShares);
  if (shares < 1) {
    throw new CapitalConstraintError(`resolved trim size was 0 for ${heldShares} open ${symbol} share(s)`);
  }
  log.info('stock exit sized from open position', { symbol, heldShares, shares });
  return shares;
}

/** Whole shares of `symbol` the account holds now. */
export async function sharesHeld(broker: Broker, symbol: string): Promise<number> {
  const positions = await broker.getPositions('equity');
  const position = positions.find(({ instrument }) => instrument.symbol.toUpperCase() === symbol.toUpperCase());
  return Math.max(Math.floor(position?.quantity ?? 0), 0);
}

/** Cut a share count to what `maxUsd` buys. Throws when not even one share fits. */
export function capShares(
  symbol: string,
  shares: number,
  price: number,
  buyingPower: number,
  maxUsd: number
): number {
  const capped = Math.min(shares, Math.floor(maxUsd / price));
  requireOneShare(symbol, capped, price, buyingPower);
  return capped;
}

function requireOneShare(symbol: string, shares: number, price: number, buyingPower: number): void {
  if (shares >= 1) return;
  const shareCostPct = (price / buyingPower * 100).toFixed(1);
  throw new CapitalConstraintError(
    `1 share of ${symbol} costs $${price.toFixed(2)} (${shareCostPct}% of $${buyingPower.toFixed(0)} buying power) ` +
    `— insufficient capital for target allocation`
  );
}

type RiskyLimits = Pick<ResolvedTradeSettings, 'riskyMaxPct' | 'riskyMaxUsd'>;

/** The most one risky trade may cost on this account: the lower of its two limits. */
export function riskyLimitUsd({ riskyMaxPct, riskyMaxUsd }: RiskyLimits, account: BrokerAccount): number {
  const accountValueUsd = account.portfolioValueUsd || account.buyingPowerUsd;
  // Neither limit set buys nothing: the settings do not allow that together with risky trades.
  if (riskyMaxPct === null) return riskyMaxUsd ?? 0;
  return Math.min((accountValueUsd * riskyMaxPct) / 100, riskyMaxUsd ?? Infinity);
}

/**
 * A risky buy cut to what fits in `limitUsd`. Unlike an ordinary buy it is
 * never rounded up to one contract: throws when not even one fits.
 */
export function withinRiskyLimit<Order extends SubmittedOrder>(order: Order, limitUsd: number): Order {
  const isOption = order.assetType === 'option';
  const unitCostUsd = (order.limitPrice ?? Infinity) * (isOption ? SHARES_PER_CONTRACT : 1);
  const fits = Math.floor(limitUsd / unitCostUsd);
  if (fits < 1) {
    throw new RiskyOverLimitError(
      `1 ${isOption ? 'contract' : 'share'} of ${order.symbol} costs $${unitCostUsd.toFixed(2)}. ` +
        `Your risky limit is $${limitUsd.toFixed(2)}`
    );
  }
  return fits < order.quantity ? { ...order, quantity: fits } : order;
}

/**
 * Cut a contract count to `budgetUsd`, which always allows a single contract.
 * Throws when one contract alone breaks the single-contract cap: that prevents
 * tiny but over-weighted positions (e.g. a $3 premium on a $5,000 account = 6%
 * per contract).
 */
export function capContracts(
  symbol: string,
  contracts: number,
  premium: number,
  buyingPower: number,
  maxSingleContractPct: number,
  budgetUsd: number
): number {
  const contractCost = premium * SHARES_PER_CONTRACT;
  const singleContractPct = (contractCost / buyingPower) * 100;
  if (singleContractPct > maxSingleContractPct) {
    throw new CapitalConstraintError(
      `1 ${symbol} contract costs $${contractCost.toFixed(2)} ` +
      `(${singleContractPct.toFixed(1)}% of $${buyingPower.toFixed(0)} buying power), ` +
      `more than your ${maxSingleContractPct}% limit for a single contract — trade skipped`
    );
  }
  return Math.min(contracts, Math.max(1, Math.floor(budgetUsd / contractCost)));
}

/** Resolve the contract count for an options order. Read-only broker calls. */
export async function sizeOptionsOrder(
  symbol: string,
  side: OrderSide,
  risk: RiskAllow,
  callout: Callout,
  buyingPower: number,
  broker: Broker,
  /** When set, the exit is sized from these contracts and then capped by the broker position. */
  heldContracts?: number
): Promise<number> {
  const option = callout.option!;

  if (side === 'sell') {
    return sizeOptionExit(symbol, callout, broker, risk.closeOrTrimPct, heldContracts);
  }

  // Adds ("averaging down") extend a position; with none held there is
  // nothing to add to, and mirroring the caller's add would open a fresh
  // position off a status update. Mirrors the sell-side "no open position to
  // trim" guard, so the rule holds for every caller regardless of format.
  if (callout.isAddition) {
    const position = await findOpenOptionPosition(broker, symbol, option);
    if (!position || Math.floor(position.quantity) < 1) {
      throw new CapitalConstraintError(
        `averaging-down add skipped — no open ${symbol} ${optionLabel(option)} position to add to`
      );
    }
  }

  // The pipeline prices an unpriced buy from a live quote before sizing it.
  const premium = risk.limitPrice;
  if (premium === null) {
    throw new NoQuoteError(`no price to size ${symbol} ${optionLabel(option)} from — buy skipped`);
  }
  const contracts = capContracts(
    symbol,
    Infinity,
    premium,
    buyingPower,
    risk.maxSingleContractPct,
    tradeBudgetUsd(risk, buyingPower)
  );

  const actualCost = contracts * premium * SHARES_PER_CONTRACT;
  const actualPct = (actualCost / buyingPower * 100).toFixed(2);
  log.info('options position sized', {
    symbol,
    contracts,
    premium: premium.toFixed(2),
    totalCost: `$${actualCost.toFixed(2)}`,
    portfolioAllocation: `${actualPct}%`,
    buyingPower: `$${buyingPower.toFixed(0)}`,
  });

  return contracts;
}

async function sizeOptionExit(
  symbol: string,
  callout: Callout,
  broker: Broker,
  closeOrTrimPct: number | null,
  callerHeld?: number
): Promise<number> {
  const option = callout.option!;
  const position = await findOpenOptionPosition(broker, symbol, option);
  const brokerHeld = Math.floor(position?.quantity ?? 0);
  // The caller's own lots, never more than the account actually holds.
  const heldContracts = callerHeld === undefined ? brokerHeld : Math.min(callerHeld, brokerHeld);

  if (heldContracts < 1) {
    throw new CapitalConstraintError(
      `no open ${symbol} ${optionLabel(option)} position to trim`
    );
  }

  const requested = resolveExitContracts(callout, heldContracts, closeOrTrimPct);
  const contracts = Math.min(requested, heldContracts);

  if (contracts < 1) {
    throw new CapitalConstraintError(
      `resolved trim size was 0 for ${heldContracts} open ${symbol} contract(s)`
    );
  }

  log.info('options exit sized from open position', {
    symbol,
    strike: option.strike,
    expiration: option.expiration,
    optionType: option.optionType,
    heldContracts,
    contracts,
    positionSize: callout.positionSize ?? 'default',
  });

  return contracts;
}

/**
 * Place an already-sized order. The only thing the approve endpoint needs —
 * everything it requires is on the SubmittedOrder the sizing half produced.
 *
 * A read-only deployment is refused by the Broker itself (broker/writeGuard.ts),
 * not here; `approval` is a gate on how a trade reaches this function, not on
 * the write.
 */
export async function submitOrder(
  order: SubmittedOrder,
  broker: Broker,
  clientOrderId: string = randomUUID()
): Promise<PlacedOrder> {
  if (order.side === 'buy' && (order.orderType !== 'limit' || order.limitPrice === null)) {
    throw new Error(`refusing to buy ${order.symbol} with no limit price: a buy never goes out at market`);
  }
  return broker.placeOrder({
    instrument: instrumentOf(order),
    side: order.side,
    quantity: order.quantity,
    type: order.orderType,
    ...(order.limitPrice !== null ? { limitPrice: order.limitPrice } : {}),
    clientOrderId,
  });
}

async function findOpenOptionPosition(
  broker: Broker,
  symbol: string,
  option: OptionContract
): Promise<BrokerPosition | null> {
  return openOptionPosition(await broker.getPositions('option'), symbol, option);
}

function resolveExitContracts(callout: Callout, heldContracts: number, closeOrTrimPct: number | null): number {
  if (closeOrTrimPct !== null && !isFullClose(callout.exitPortion, callout.tickerOnlyExit)) {
    return trimContracts(heldContracts, closeOrTrimPct);
  }
  if (callout.exitPortion) return unitsForPortion(callout.exitPortion, heldContracts);
  // "Out of NBIS" is a full exit, whatever count the model also extracted.
  if (callout.tickerOnlyExit) return heldContracts;

  switch (callout.positionSize) {
    case 'full':
      return heldContracts > 1 ? heldContracts - 1 : 1;
    case 'medium':
    case 'small':
    case null:
      return 1;
  }
}

/**
 * What a trim sells at the account's own percentage: at least one contract, and
 * never the last one, which stays until the Caller is fully out.
 * ponytail: the fraction rounded away is not carried to the next trim. Upgrade
 * path: keep it on the position once caller_positions is written.
 */
export function trimContracts(held: number, closeOrTrimPct: number): number {
  return Math.min(Math.max(1, unitsForPortion({ kind: 'fraction', value: closeOrTrimPct / 100 }, held)), held - 1);
}

/** Absorbs float error: 3 × (1/3) must sell 1, not 0. */
const FRACTION_EPSILON = 1e-9;

/**
 * The caller's portion of a held position, always rounded down: a half of one
 * contract sells nothing, and "runners only" on one contract keeps it.
 */
export function unitsForPortion(portion: ExitPortion, held: number): number {
  switch (portion.kind) {
    case 'all':
      return held;
    case 'all_but_one':
      return Math.max(held - 1, 0);
    case 'fraction':
      return Math.floor(held * portion.value + FRACTION_EPSILON);
  }
}
