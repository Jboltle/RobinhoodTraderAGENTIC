/**
 * The broker port over Alpaca's Trading and Market Data APIs, for one account.
 */
import { createLogger } from '../../shared/logger.js';
import type { OrderSide } from '../../shared/types.js';
import {
  BrokerAuthRefusedError,
  BrokerBusyError,
  BrokerUnavailableError,
  OrderUnconfirmedError,
  SymbolNotFoundError,
} from '../broker/errors.js';
import {
  STOCK_MIN_TICKS,
  occSymbolForOrder,
  optionOnly,
  parseOccSymbol,
  roundPremiumToTick,
} from '../broker/instrument.js';
import { livePrice } from '../broker/liveQuote.js';
import type {
  Broker,
  BrokerAccount,
  BrokerOrder,
  BrokerPosition,
  BuyQuote,
  Instrument,
  OptionInstrument,
  OrderLookup,
  OrderRequest,
  PlacedOrder,
  TimeInForce,
} from '../broker/types.js';
import { AlpacaHttpError, type AlpacaHttpClient } from './client.js';

const log = createLogger('trader:alpaca');

const UNKNOWN_STATUS = 'unknown';
const FILLED_STATUS = 'filled';
const ACCEPTED_STATUS = 'accepted';
const REFUSED_STATUSES = new Set(['rejected', 'failed', 'expired']);

const MULTI_ROOT_UNDERLYINGS = new Set(['SPX', 'NDX', 'RUT', 'VIX']);
const DEFAULT_TIME_IN_FORCE: TimeInForce = 'day';
const TIME_IN_FORCE = { day: 'day', gtc: 'gtc' } as const;

const UNAVAILABLE_HTTP = new Set([401, 403]);
/** Bad or revoked key. A 403 is not: Alpaca also answers it for buying power. */
const AUTH_REFUSED_HTTP = 401;
/** Alpaca asked us to wait. A pause, not a refused login and not an empty account. */
const BUSY_HTTP = 429;
const NOT_FOUND_HTTP = 404;
const REQUEST_TIMEOUT_HTTP = 408;
const SERVER_ERROR_HTTP = 500;
/** How Alpaca refuses a client_order_id it already has: the first send arrived. */
const DUPLICATE_ORDER_ID = /client_order_id must be unique/i;

const ORDER_STATUS: Readonly<Record<string, string>> = {
  filled: FILLED_STATUS,
  partially_filled: 'partially_filled',
  canceled: 'cancelled',
  cancelled: 'cancelled',
  expired: 'expired',
  rejected: 'rejected',
  pending_new: 'pending',
  accepted: 'accepted',
  new: 'pending',
  accepted_for_bidding: 'pending',
  stopped: 'stopped',
  pending_cancel: 'cancel_pending',
  pending_replace: 'replace_pending',
  done_for_day: 'done_for_day',
};

/** Bid and ask price, and when they were quoted. */
interface AlpacaQuote {
  readonly bp?: number;
  readonly ap?: number;
  readonly t?: string;
}

interface AlpacaOptionSnapshot {
  readonly latestTrade?: { readonly p?: number };
  readonly latestQuote?: AlpacaQuote;
}

interface AlpacaPosition {
  readonly symbol?: string;
  readonly asset_class?: string;
  readonly qty?: string;
  readonly avg_entry_price?: string;
  readonly current_price?: string;
}

interface AlpacaOrder {
  readonly id?: string;
  readonly symbol?: string;
  readonly asset_class?: string;
  readonly side?: string;
  readonly status?: string;
  readonly filled_avg_price?: string | null;
  readonly filled_qty?: string;
  readonly qty?: string;
  readonly created_at?: string;
  readonly order_class?: string;
}

export class AlpacaBroker implements Broker {
  private clientCache: AlpacaHttpClient | undefined;

  constructor(private readonly clientFor: () => Promise<AlpacaHttpClient>) {}

  private async client(): Promise<AlpacaHttpClient> {
    if (this.clientCache === undefined) {
      this.clientCache = await this.clientFor();
    }
    return this.clientCache;
  }

  /**
   * What the account can spend without borrowing: the lowest of cash, options
   * buying power and buying power, never below zero. A margin account's
   * buying_power is up to 4x its cash, and sizing a percentage of it would
   * multiply every entry past the account's settings.
   */
  async getAccount(): Promise<BrokerAccount> {
    try {
      const account = await (await this.client()).getAccount();
      const limits = [account.cash, account.options_buying_power, account.buying_power]
        .map((amount) => finiteNumber(amount))
        .filter((amount): amount is number => amount !== null);
      if (limits.length === 0) {
        throw new Error('Alpaca reported no cash or buying power for the account');
      }
      return {
        buyingPowerUsd: Math.max(0, Math.min(...limits)),
        portfolioValueUsd: positiveNumber(account.portfolio_value),
      };
    } catch (err) {
      throw brokerFailure('the account read', err);
    }
  }

  async getMark(instrument: Instrument): Promise<number | null> {
    if (instrument.kind === 'equity') {
      return (await this.getEquityMarks([instrument.symbol])).get(instrument.symbol.toUpperCase()) ?? null;
    }
    return optionMarkFromSnapshot(await this.optionSnapshot(optionOnly(instrument)));
  }

  /** ponytail: Alpaca reports no price steps, so options are assumed on the standard grid, as placeOptionOrder does. */
  async getBuyQuote(instrument: Instrument): Promise<BuyQuote | null> {
    const isStock = instrument.kind === 'equity';
    const quote = isStock
      ? (await this.latestStockQuotes([instrument.symbol.toUpperCase()]))[instrument.symbol.toUpperCase()]
      : (await this.optionSnapshot(optionOnly(instrument)))?.latestQuote;
    const price = livePrice({
      bid: finiteNumber(quote?.bp),
      ask: finiteNumber(quote?.ap),
      mark: null,
      quotedAt: quote?.t ?? null,
    });
    return price === null ? null : { price, minTicks: isStock ? STOCK_MIN_TICKS : null };
  }

  private async optionSnapshot(contract: OptionInstrument): Promise<AlpacaOptionSnapshot | undefined> {
    const symbol = compactOcc(contract);
    try {
      const params = new URLSearchParams({ symbols: symbol, feed: 'indicative' });
      const body = await (await this.client()).dataGet<{ snapshots?: Record<string, AlpacaOptionSnapshot> }>(
        '/v1beta1/options/snapshots',
        params
      );
      return body.snapshots?.[symbol];
    } catch (err) {
      throw brokerFailure('the option quote read', err);
    }
  }

  private async latestStockQuotes(symbols: readonly string[]): Promise<Record<string, AlpacaQuote | undefined>> {
    try {
      const params = new URLSearchParams({ symbols: symbols.join(',') });
      const body = await (await this.client()).dataGet<{ quotes?: Record<string, AlpacaQuote> }>(
        '/v2/stocks/quotes/latest',
        params
      );
      return body.quotes ?? {};
    } catch (err) {
      throw brokerFailure('the equity quote read', err);
    }
  }

  async getEquityMarks(symbols: readonly string[]): Promise<ReadonlyMap<string, number | null>> {
    const unique = [...new Set(symbols.map((s) => s.toUpperCase()).filter((s) => s.length > 0))];
    const marks = new Map<string, number | null>();
    if (unique.length === 0) return marks;
    const quotes = await this.latestStockQuotes(unique);
    for (const ticker of unique) {
      const quote = quotes[ticker];
      const ask = positiveNumber(quote?.ap);
      const bid = positiveNumber(quote?.bp);
      marks.set(ticker, midPrice(bid, ask));
    }
    return marks;
  }

  async confirmInstrument(instrument: Instrument): Promise<void> {
    if (instrument.kind === 'option') {
      orderSymbol(instrument);
      return;
    }
    if ((await this.getMark(instrument)) === null) {
      throw new SymbolNotFoundError(`Alpaca has no quote for ${instrument.symbol}`);
    }
  }

  async getPositions(kind?: Instrument['kind']): Promise<readonly BrokerPosition[]> {
    try {
      const rows = await (await this.client()).tradingGet<AlpacaPosition[]>('/v2/positions');
      const positions = rows.flatMap((row) => brokerPosition(row) ?? []);
      return (['equity', 'option'] as const)
        .filter((wanted) => kind === undefined || kind === wanted)
        .flatMap((wanted) => positions.filter((p) => p.instrument.kind === wanted));
    } catch (err) {
      throw brokerFailure('the positions read', err);
    }
  }

  async getOrders(orderId?: string): Promise<readonly BrokerOrder[] | null> {
    try {
      if (orderId !== undefined) {
        const row = await (await this.client()).tradingGet<AlpacaOrder>(`/v2/orders/${encodeURIComponent(orderId)}`);
        const order = brokerOrder(row);
        return order === null ? [] : [order];
      }
      const params = new URLSearchParams({ status: 'all', limit: '500', direction: 'desc' });
      const rows = await (await this.client()).tradingGet<AlpacaOrder[]>('/v2/orders', params);
      return rows.flatMap((row) => brokerOrder(row) ?? []);
    } catch (err) {
      throw brokerFailure('the orders read', err);
    }
  }

  async findOrder(clientOrderId: string): Promise<OrderLookup> {
    const params = new URLSearchParams({ client_order_id: clientOrderId });
    try {
      const row = await (await this.client()).tradingGet<AlpacaOrder>('/v2/orders:by_client_order_id', params);
      return row.id
        ? { kind: 'found', order: { orderId: row.id, status: portStatus(row.status) } }
        : { kind: 'cannot_tell' };
    } catch (err) {
      if (err instanceof AlpacaHttpError && err.status === NOT_FOUND_HTTP) return { kind: 'not_found' };
      throw brokerFailure('the order lookup', err);
    }
  }

  async placeOrder(order: OrderRequest, beforeSend: () => void = () => undefined): Promise<PlacedOrder> {
    assertPlaceable(order);
    return order.instrument.kind === 'option'
      ? this.placeOptionOrder(order, order.instrument, beforeSend)
      : this.placeEquityOrder(order, order.instrument.symbol, beforeSend);
  }

  async cancelOrder(orderId: string): Promise<void> {
    try {
      await (await this.client()).tradingDelete(`/v2/orders/${encodeURIComponent(orderId)}`);
    } catch (err) {
      throw brokerFailure('the order cancel', err);
    }
  }

  private async placeEquityOrder(order: OrderRequest, symbol: string, beforeSend: () => void): Promise<PlacedOrder> {
    const body: Record<string, unknown> = {
      symbol: symbol.toUpperCase(),
      qty: String(order.quantity),
      side: order.side,
      type: order.type,
      time_in_force: TIME_IN_FORCE[order.timeInForce ?? DEFAULT_TIME_IN_FORCE],
      client_order_id: order.clientOrderId,
    };
    if (order.type === 'limit') body.limit_price = String(order.limitPrice);
    if (order.type === 'stop') body.stop_price = String(order.stopPrice);
    return this.send('equity order', body, beforeSend);
  }

  private async placeOptionOrder(
    order: OrderRequest,
    contract: OptionInstrument,
    beforeSend: () => void
  ): Promise<PlacedOrder> {
    const symbol = orderSymbol(contract);
    const body: Record<string, unknown> = {
      symbol,
      qty: String(order.quantity),
      side: order.side,
      type: order.type,
      time_in_force: TIME_IN_FORCE[order.timeInForce ?? DEFAULT_TIME_IN_FORCE],
      client_order_id: order.clientOrderId,
    };
    if (order.type === 'limit') {
      body.limit_price = String(roundPremiumToTick(order.limitPrice ?? 0, order.side, null));
    }
    return this.send('option order', body, beforeSend);
  }

  private async send(what: string, body: Record<string, unknown>, beforeSend: () => void): Promise<PlacedOrder> {
    const client = await this.client();
    beforeSend();
    let placed: AlpacaOrder;
    try {
      placed = await client.tradingPost<AlpacaOrder>('/v2/orders', body);
    } catch (err) {
      const failure = brokerFailure(`the ${what}`, err);
      throw mayHaveArrived(err) ? new OrderUnconfirmedError(failure.message, { cause: err }) : failure;
    }
    return placedOrder(what, placed.id, placed.status);
  }
}

function brokerPosition(row: AlpacaPosition): BrokerPosition | null {
  const symbol = row.symbol;
  if (!symbol) return null;
  const qty = finiteNumber(row.qty) ?? 0;
  let instrument: Instrument | null = null;
  if (row.asset_class === 'us_option') {
    instrument = optionFromSymbol(symbol);
  } else {
    instrument = { kind: 'equity', symbol: symbol.toUpperCase() };
  }
  if (instrument === null) return null;
  const price = positiveNumber(row.current_price);
  return {
    instrument,
    quantity: qty,
    averageEntryPrice: positiveNumber(row.avg_entry_price),
    ...(price === null ? {} : { lastKnownPrice: { price, asOf: null } }),
  };
}

function brokerOrder(row: AlpacaOrder): BrokerOrder | null {
  const symbol = row.symbol;
  if (!symbol) return null;
  const instrument =
    row.asset_class === 'us_option' ? optionFromSymbol(symbol) : { kind: 'equity' as const, symbol: symbol.toUpperCase() };
  if (instrument === null) return null;
  const side = orderSide(row.side);
  if (side === null) return null;
  return {
    orderId: row.id ?? null,
    instrument,
    side,
    status: portStatus(row.status),
    fillPrice: positiveNumber(row.filled_avg_price),
    fillPricePerShare: instrument.kind === 'option',
    quantity: finiteNumber(row.filled_qty) ?? finiteNumber(row.qty) ?? 0,
    filledQuantity: finiteNumber(row.filled_qty),
    createdAt: row.created_at ?? null,
  };
}

function optionFromSymbol(compactOccSymbol: string): OptionInstrument | null {
  const parsed = parseOccSymbol(compactOccSymbol);
  if (parsed === null) {
    log.warn('option position names no contract; left out', { symbol: compactOccSymbol });
    return null;
  }
  return parsed;
}

function compactOcc(contract: OptionInstrument): string {
  return orderSymbol(contract);
}

function orderSymbol(contract: OptionInstrument): string {
  const ticker = contract.symbol.toUpperCase();
  if (MULTI_ROOT_UNDERLYINGS.has(ticker) && ticker !== 'SPX') {
    throw new SymbolNotFoundError(
      `${ticker} options are listed under more than one OCC root; this adapter cannot tell which the order means`
    );
  }
  try {
    return occSymbolForOrder(contract).replace(/\s+/g, '');
  } catch (err) {
    throw new SymbolNotFoundError(err instanceof Error ? err.message : String(err));
  }
}

function orderSide(side: string | undefined): OrderSide | null {
  const word = side?.toLowerCase() ?? '';
  if (word === 'buy') return 'buy';
  if (word === 'sell') return 'sell';
  return null;
}

function portStatus(status: string | undefined): string {
  if (status === undefined) return UNKNOWN_STATUS;
  return ORDER_STATUS[status] ?? `${UNKNOWN_STATUS}:${status.toLowerCase()}`;
}

/** Whether a failed send can still have placed the order: only a refusal in Alpaca's own words rules it out. */
function mayHaveArrived(err: unknown): boolean {
  if (!(err instanceof AlpacaHttpError)) return true;
  return err.status >= SERVER_ERROR_HTTP || err.status === REQUEST_TIMEOUT_HTTP || DUPLICATE_ORDER_ID.test(err.detail);
}

function placedOrder(what: string, orderId: string | undefined, status: string | undefined): PlacedOrder {
  const state = portStatus(status);
  if (REFUSED_STATUSES.has(state)) {
    throw new Error(`Alpaca ${what} ${orderId ?? '(no id)'} was ${state} by the broker`);
  }
  if (!orderId) {
    throw new OrderUnconfirmedError(`Alpaca answered the ${what} without an order id`);
  }
  return { orderId, status: state === FILLED_STATUS ? ACCEPTED_STATUS : state };
}

function assertPlaceable(order: OrderRequest): void {
  const contracts = order.instrument.kind === 'option';
  if (!(order.quantity > 0) || (contracts && !Number.isInteger(order.quantity))) {
    throw new Error(
      `order quantity must be a positive ${contracts ? 'whole number of contracts' : 'number of shares'}, got ${order.quantity}`
    );
  }
  if (order.type === 'limit' && !((order.limitPrice ?? 0) > 0)) {
    throw new Error(`a limit order needs a positive limit price, got ${order.limitPrice}`);
  }
  if (order.type === 'stop' && !((order.stopPrice ?? 0) > 0)) {
    throw new Error(`a stop order needs a positive stop price, got ${order.stopPrice}`);
  }
}

function optionMarkFromSnapshot(snapshot: AlpacaOptionSnapshot | undefined): number | null {
  const trade = positiveNumber(snapshot?.latestTrade?.p);
  if (trade !== null) return trade;
  const latestQuote = snapshot?.latestQuote;
  return midPrice(positiveNumber(latestQuote?.bp), positiveNumber(latestQuote?.ap));
}

function midPrice(bid: number | null, ask: number | null): number | null {
  if (bid !== null && ask !== null) return (bid + ask) / 2;
  return ask ?? bid;
}

function finiteNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function positiveNumber(value: string | number | null | undefined): number | null {
  const number = finiteNumber(value);
  return number !== null && number > 0 ? number : null;
}

function brokerFailure(what: string, err: unknown): Error {
  if (err instanceof BrokerBusyError) return err;
  if (err instanceof AlpacaHttpError) {
    if (err.status === BUSY_HTTP) return new BrokerBusyError();
    const message = `Alpaca failed ${what} (HTTP ${err.status}): ${err.detail}`;
    if (err.status === AUTH_REFUSED_HTTP) return new BrokerAuthRefusedError(message);
    return UNAVAILABLE_HTTP.has(err.status) ? new BrokerUnavailableError(message) : new Error(message);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`Alpaca failed ${what}: ${message}`);
}
