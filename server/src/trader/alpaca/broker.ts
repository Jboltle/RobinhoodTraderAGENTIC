/**
 * The broker port over Alpaca's Trading and Market Data APIs, for one account.
 */
import { createLogger } from '../../shared/logger.js';
import type { OrderSide } from '../../shared/types.js';
import { BrokerAuthRefusedError, BrokerUnavailableError, SymbolNotFoundError } from '../broker/errors.js';
import { occSymbol, occSymbolForOrder, optionOnly, parseOccSymbol, roundPremiumToTick } from '../broker/instrument.js';
import type {
  Broker,
  BrokerAccount,
  BrokerOrder,
  BrokerPosition,
  Instrument,
  OptionInstrument,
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
  constructor(private readonly client: AlpacaHttpClient) {}

  /**
   * What the account can spend without borrowing: the lowest of cash, options
   * buying power and buying power, never below zero. A margin account's
   * buying_power is up to 4x its cash, and sizing a percentage of it would
   * multiply every entry past the account's settings.
   */
  async getAccount(): Promise<BrokerAccount> {
    try {
      const account = await this.client.getAccount();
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
    const symbol = compactOcc(optionOnly(instrument));
    try {
      const params = new URLSearchParams({ symbols: symbol, feed: 'indicative' });
      const body = await this.client.dataGet<{ snapshots?: Record<string, unknown> }>(
        '/v1beta1/options/snapshots',
        params
      );
      return optionMarkFromSnapshot(body.snapshots?.[symbol]);
    } catch (err) {
      throw brokerFailure('the option quote read', err);
    }
  }

  async getEquityMarks(symbols: readonly string[]): Promise<ReadonlyMap<string, number | null>> {
    const unique = [...new Set(symbols.map((s) => s.toUpperCase()).filter((s) => s.length > 0))];
    const marks = new Map<string, number | null>();
    if (unique.length === 0) return marks;
    try {
      const params = new URLSearchParams({ symbols: unique.join(',') });
      const body = await this.client.dataGet<{ quotes?: Record<string, { ap?: number; bp?: number }> }>(
        '/v2/stocks/quotes/latest',
        params
      );
      for (const ticker of unique) {
        const quote = body.quotes?.[ticker];
        const ask = positiveNumber(quote?.ap);
        const bid = positiveNumber(quote?.bp);
        marks.set(ticker, midPrice(bid, ask));
      }
    } catch (err) {
      throw brokerFailure('the equity quote read', err);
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
      const rows = await this.client.tradingGet<AlpacaPosition[]>('/v2/positions');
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
        const row = await this.client.tradingGet<AlpacaOrder>(`/v2/orders/${encodeURIComponent(orderId)}`);
        const order = brokerOrder(row);
        return order === null ? [] : [order];
      }
      const params = new URLSearchParams({ status: 'all', limit: '500', direction: 'desc' });
      const rows = await this.client.tradingGet<AlpacaOrder[]>('/v2/orders', params);
      return rows.flatMap((row) => brokerOrder(row) ?? []);
    } catch (err) {
      throw brokerFailure('the orders read', err);
    }
  }

  async placeOrder(order: OrderRequest): Promise<PlacedOrder> {
    assertPlaceable(order);
    return order.instrument.kind === 'option'
      ? this.placeOptionOrder(order, order.instrument)
      : this.placeEquityOrder(order, order.instrument.symbol);
  }

  async cancelOrder(orderId: string): Promise<void> {
    try {
      await this.client.tradingDelete(`/v2/orders/${encodeURIComponent(orderId)}`);
    } catch (err) {
      throw brokerFailure('the order cancel', err);
    }
  }

  private async placeEquityOrder(order: OrderRequest, symbol: string): Promise<PlacedOrder> {
    const body: Record<string, unknown> = {
      symbol: symbol.toUpperCase(),
      qty: String(order.quantity),
      side: order.side,
      type: order.type,
      time_in_force: TIME_IN_FORCE[order.timeInForce ?? DEFAULT_TIME_IN_FORCE],
    };
    if (order.type === 'limit') body.limit_price = String(order.limitPrice);
    if (order.type === 'stop') body.stop_price = String(order.stopPrice);
    try {
      const placed = await this.client.tradingPost<AlpacaOrder>('/v2/orders', body);
      return placedOrder('equity order', placed.id, placed.status);
    } catch (err) {
      throw brokerFailure('the equity order', err);
    }
  }

  private async placeOptionOrder(order: OrderRequest, contract: OptionInstrument): Promise<PlacedOrder> {
    const symbol = orderSymbol(contract);
    const body: Record<string, unknown> = {
      symbol,
      qty: String(order.quantity),
      side: order.side,
      type: order.type,
      time_in_force: TIME_IN_FORCE[order.timeInForce ?? DEFAULT_TIME_IN_FORCE],
    };
    if (order.type === 'limit') {
      body.limit_price = String(roundPremiumToTick(order.limitPrice ?? 0, order.side, null));
    }
    try {
      const placed = await this.client.tradingPost<AlpacaOrder>('/v2/orders', body);
      return placedOrder('option order', placed.id, placed.status);
    } catch (err) {
      throw brokerFailure('the option order', err);
    }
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

function placedOrder(what: string, orderId: string | undefined, status: string | undefined): PlacedOrder {
  const state = portStatus(status);
  if (REFUSED_STATUSES.has(state)) {
    throw new Error(`Alpaca ${what} ${orderId ?? '(no id)'} was ${state} by the broker`);
  }
  if (!orderId) {
    throw new Error(`Alpaca answered the ${what} without an order id; check the account before sending it again`);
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

function optionMarkFromSnapshot(snapshot: unknown): number | null {
  if (typeof snapshot !== 'object' || snapshot === null) return null;
  const latestTrade = (snapshot as { latestTrade?: { p?: number } }).latestTrade;
  const trade = positiveNumber(latestTrade?.p);
  if (trade !== null) return trade;
  const latestQuote = (snapshot as { latestQuote?: { ap?: number; bp?: number } }).latestQuote;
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
  if (err instanceof AlpacaHttpError) {
    const message = `Alpaca failed ${what} (HTTP ${err.status}): ${err.detail}`;
    if (err.status === AUTH_REFUSED_HTTP) return new BrokerAuthRefusedError(message);
    return UNAVAILABLE_HTTP.has(err.status) ? new BrokerUnavailableError(message) : new Error(message);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`Alpaca failed ${what}: ${message}`);
}