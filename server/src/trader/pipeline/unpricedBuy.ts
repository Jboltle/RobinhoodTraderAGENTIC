/**
 * Buys whose callout states no price, on accounts that take those
 * (buyUnpricedCallouts). They never go out at market: the limit is a live quote
 * read just before the order plus at most the account's slippage, and with no
 * usable quote no order is placed. Exits never come through here.
 */
import { createLogger } from '../../shared/logger.js';
import { optionLabel, type ResolvedTradeSettings, type SubmittedOrder, type TradeOrder } from '../../shared/types.js';
import { BrokerUnavailableError } from '../broker/errors.js';
import { floorToTick, instrumentOf } from '../broker/instrument.js';
import type { Broker, BuyQuote } from '../broker/types.js';
import {
  NoQuoteError,
  capContracts,
  capShares,
  requireBuyingPower,
  riskyLimitUsd,
  withinRiskyLimit,
} from './execute.js';
import { dollars } from './summarize.js';

const log = createLogger('trader:pipeline');

/** How long a buy waits for the broker before it is given up: the price is moving meanwhile. */
export const BROKER_READ_TIMEOUT_MS = 10_000;

/** The broker has no price at the moment, so a later try may find one. */
export class NoLivePriceError extends NoQuoteError {}

export interface LiveLimit {
  readonly quantity: number;
  readonly limitPrice: number;
}

type OrderedInstrument = Pick<TradeOrder, 'symbol' | 'assetType' | 'option'>;

/**
 * The most an unpriced buy may pay per unit, from a quote read now: the highest
 * price the broker accepts for this instrument within the slippage. Throws
 * NoQuoteError without a quote, or when that price is below the quote.
 */
export async function quoteBuyLimit(
  order: OrderedInstrument,
  slippagePct: number,
  broker: Broker
): Promise<number> {
  const { price, minTicks } = await readUsableQuote(order, broker);
  const highest = price * (1 + slippagePct / 100);
  const limit = floorToTick(highest, minTicks);
  if (limit < price) {
    throw new NoQuoteError(
      `${label(order)}: the live price is ${dollars(price)}, and no price the broker accepts fits between that and ` +
        `your ${slippagePct}% slippage limit of ${dollars(highest)}, so no order was placed`
    );
  }
  return limit;
}

/**
 * True for a held buy that must be priced again on approval. One held at market
 * is from before unpriced buys had a limit.
 */
export function needsFreshQuote(order: TradeOrder): boolean {
  return order.side === 'buy' && (order.limitFromQuote === true || order.orderType === 'market' || order.limitPrice === null);
}

/**
 * The held buy at a new limit, cut to what the trade's own budget and the caps
 * allow at that price, and never raised above the quantity the user approved.
 */
export async function requoteHeldBuy(
  order: SubmittedOrder,
  settings: ResolvedTradeSettings,
  broker: Broker
): Promise<SubmittedOrder & LiveLimit> {
  const account = await withinTimeLimit(broker.getAccount(), 'the account');
  const { buyingPowerUsd } = account;
  requireBuyingPower(buyingPowerUsd);
  const limitPrice = await quoteBuyLimit(order, settings.slippagePct, broker);
  const budgetUsd = Math.min(order.budgetUsd ?? Infinity, (buyingPowerUsd * (settings.entryPct ?? 0)) / 100);
  const quantity =
    order.assetType === 'option'
      ? capContracts(order.symbol, order.quantity, limitPrice, buyingPowerUsd, settings.maxSingleContractPct, budgetUsd)
      : capShares(order.symbol, order.quantity, limitPrice, buyingPowerUsd, budgetUsd);
  const requoted = { ...order, quantity, orderType: 'limit', limitPrice, limitFromQuote: true } as const;
  return order.isRisky === true ? withinRiskyLimit(requoted, riskyLimitUsd(settings, account)) : requoted;
}

/** What approving this held buy would send now. Reads only. */
export async function liveLimitOf(order: TradeOrder, settings: ResolvedTradeSettings, broker: Broker): Promise<LiveLimit> {
  const { quantity, limitPrice } = await requoteHeldBuy({ ...order, quantity: order.quantity ?? Infinity }, settings, broker);
  return { quantity, limitPrice };
}

async function readUsableQuote(order: OrderedInstrument, broker: Broker): Promise<BuyQuote> {
  let quote: BuyQuote | null = null;
  try {
    quote = await withinTimeLimit(broker.getBuyQuote(instrumentOf(order)), 'the quote');
  } catch (err) {
    // A dead session is the user's to fix, so it keeps its own reason.
    if (err instanceof BrokerUnavailableError) throw err;
    log.warn('quote read failed for an unpriced buy', { symbol: order.symbol, error: String(err) });
  }
  if (quote !== null && Number.isFinite(quote.price) && quote.price > 0) return quote;

  throw new NoLivePriceError(
    `${label(order)}: the callout states no price and the broker has no quote for it that is live, so no order was placed`
  );
}

/** A read that never answers would hold up the account's queue, or a trade's Approve and Reject. */
export async function withinTimeLimit<T>(read: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`the broker did not answer with ${what} within ${BROKER_READ_TIMEOUT_MS / 1000} seconds`)),
      BROKER_READ_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([read, expired]);
  } finally {
    clearTimeout(timer);
  }
}

const label = (order: OrderedInstrument): string =>
  order.option ? `${order.symbol} ${optionLabel(order.option)}` : order.symbol;
