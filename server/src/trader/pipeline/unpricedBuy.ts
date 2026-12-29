/**
 * Buys whose callout states no price. They never go out at market: the limit
 * comes from a quote read just before the order, and with no usable quote no
 * order is placed. Exits never come through here.
 */
import { createLogger } from '../../shared/logger.js';
import { optionLabel, type ResolvedTradeSettings, type SubmittedOrder } from '../../shared/types.js';
import { BrokerUnavailableError } from '../broker/errors.js';
import { instrumentOf, roundPremiumToTick } from '../broker/instrument.js';
import type { Broker } from '../broker/types.js';
import type { OptionMinTicks } from '../robinhood/types.js';
import { NoQuoteError, capContracts, capShares, requireBuyingPower } from './execute.js';

const log = createLogger('trader:pipeline');

/**
 * How far above the quote the limit may sit. A quote is often the midpoint, so
 * a limit exactly on it can miss the ask; 5% reaches a normal spread and stays
 * inside the 10% gap at which Max Loss stops trusting a limit as the entry
 * price (LIMIT_STANDS_FOR_FILL_WITHIN).
 */
export const UNPRICED_BUY_ALLOWANCE = 0.05;

/** US stocks trade in cents from $1 up and in hundredths of a cent below it. */
const STOCK_MIN_TICKS: OptionMinTicks = { aboveTick: 0.01, belowTick: 0.0001, cutoffPrice: 1 };

type OrderedInstrument = Pick<SubmittedOrder, 'symbol' | 'assetType' | 'option'>;

/** The most an unpriced buy may pay per unit, from a quote read now. Throws NoQuoteError without one. */
export async function quoteBuyLimit(order: OrderedInstrument, broker: Broker): Promise<number> {
  const quote = await readUsableQuote(order, broker);
  const minTicks = order.assetType === 'option' ? null : STOCK_MIN_TICKS;
  return roundPremiumToTick(quote * (1 + UNPRICED_BUY_ALLOWANCE), 'buy', minTicks);
}

/**
 * True for a held buy that must be priced again on approval. A buy with no
 * limit was held at market by an earlier version.
 */
export function needsFreshQuote(order: SubmittedOrder): boolean {
  return order.side === 'buy' && (order.limitFromQuote === true || order.limitPrice === null);
}

/**
 * The held buy at a new limit, cut to what the caps allow at that price and
 * never raised above the quantity the user approved.
 */
export async function requoteHeldBuy(
  order: SubmittedOrder,
  settings: ResolvedTradeSettings,
  broker: Broker
): Promise<SubmittedOrder> {
  const { buyingPowerUsd } = await broker.getAccount();
  requireBuyingPower(buyingPowerUsd);
  const limitPrice = await quoteBuyLimit(order, broker);
  const quantity =
    order.assetType === 'option'
      ? capContracts(order.symbol, order.quantity, limitPrice, buyingPowerUsd, settings)
      : capShares(order.symbol, order.quantity, limitPrice, buyingPowerUsd, settings.equityFullPct);
  return { ...order, quantity, orderType: 'limit', limitPrice, limitFromQuote: true };
}

async function readUsableQuote(order: OrderedInstrument, broker: Broker): Promise<number> {
  let quote: number | null = null;
  try {
    quote = await broker.getMark(instrumentOf(order));
  } catch (err) {
    // A dead session is the user's to fix, so it keeps its own reason.
    if (err instanceof BrokerUnavailableError) throw err;
    log.warn('quote read failed for an unpriced buy', { symbol: order.symbol, error: String(err) });
  }
  if (quote !== null && Number.isFinite(quote) && quote > 0) return quote;

  const label = order.option ? `${order.symbol} ${optionLabel(order.option)}` : order.symbol;
  throw new NoQuoteError(
    `${label}: the callout states no price and the broker has no quote for it, so no order was placed`
  );
}
