import type { TradingExpansionId } from '../../shared/expansion.js';
import type { OptionType, OrderSide } from '../../shared/types.js';

/** What an order, a position or a price refers to. */
export type Instrument =
  | { readonly kind: 'equity'; readonly symbol: string }
  | {
      readonly kind: 'option';
      readonly symbol: string;
      readonly optionType: OptionType;
      readonly strike: number;
      readonly expiration: string;
    }
  | {
      readonly kind: 'future';
      /** Root symbol, e.g. MES, ES, NQ. */
      readonly symbol: string;
      /** ISO YYYY-MM-DD contract expiry when the broker reports one; null for continuous. */
      readonly expiration: string | null;
    };

export type OptionInstrument = Extract<Instrument, { kind: 'option' }>;

export interface BrokerAccount {
  readonly buyingPowerUsd: number;
  /** Total account value; null when the broker reports none. */
  readonly portfolioValueUsd: number | null;
}

export interface BrokerPosition {
  readonly instrument: Instrument;
  /** Shares for equity, contracts for options. */
  readonly quantity: number;
  /** Per-unit average cost from the broker's own position row; null when the row carries none. */
  readonly averageEntryPrice: number | null;
  /**
   * The per-unit price the broker's own position row last carried, and when
   * that row was read from the brokerage (null when the broker gave no time).
   * It can be a day old, so it is for display alone: whatever decides an order
   * prices through getMark or the shared quote source, never this. Absent
   * where the row carries no price.
   */
  readonly lastKnownPrice?: { readonly price: number; readonly asOf: string | null };
}

export interface BrokerOrder {
  readonly orderId: string | null;
  readonly instrument: Instrument;
  readonly side: OrderSide;
  /** The broker's own state word: 'filled', 'cancelled', 'queued', … */
  readonly status: string | null;
  /**
   * Average fill price exactly as the broker reports it. Robinhood reports an
   * option fill per contract on some endpoints (159.0) and per share on others
   * (1.59); callers that need a cost basis scale it with normalizeOptionPremium,
   * unless `fillPricePerShare` says there is nothing to scale.
   */
  readonly fillPrice: number | null;
  /**
   * Set by an adapter whose fill price is always per share (SnapTrade). Such a
   * price is stored as it stands: the scale fix would take a 25.00 premium for
   * 0.25 reported per contract.
   */
  readonly fillPricePerShare?: boolean;
  readonly quantity: number;
  /**
   * Units filled so far, only when the broker's row says so. Unlike
   * `quantity`, it never falls back to the order's size.
   */
  readonly filledQuantity?: number | null;
  /** ISO timestamp; the ordering key for "most recently opened". */
  readonly createdAt: string | null;
}

export type TimeInForce = 'day' | 'gtc';

export interface OrderRequest {
  readonly instrument: Instrument;
  readonly side: OrderSide;
  /** Shares for equity, contracts for options. */
  readonly quantity: number;
  readonly type: 'market' | 'limit' | 'stop';
  /** Per-unit price; required for a limit order. */
  readonly limitPrice?: number;
  /** Trigger price; required for a stop order. */
  readonly stopPrice?: number;
  readonly timeInForce?: TimeInForce;
}

export interface PlacedOrder {
  readonly orderId: string | null;
  readonly status: string | null;
}

/**
 * The project's own broker interface. The pipeline and the monitors call only
 * this; each broker connection is an adapter behind it.
 */
export interface Broker {
  getAccount(): Promise<BrokerAccount>;
  /** Current per-unit price. Null when this broker cannot price the instrument. */
  getMark(instrument: Instrument): Promise<number | null>;
  /**
   * When set, prices every ticker in one broker request. Used by the dashboard
   * positions table so a SnapTrade account is not asked once per share.
   */
  getEquityMarks?(symbols: readonly string[]): Promise<ReadonlyMap<string, number | null>>;
  /** Rejects with SymbolNotFoundError when the broker cannot trade the instrument. */
  confirmInstrument(instrument: Instrument): Promise<void>;
  /**
   * Every position row the broker returns, equity first, zero quantities
   * included. `kind` limits the read to that kind, for brokers (Robinhood)
   * where equity and option positions are separate calls.
   */
  getPositions(kind?: Instrument['kind']): Promise<readonly BrokerPosition[]>;
  /**
   * Order history. Null when the broker offers none. `orderId` narrows the
   * read to that order where the broker can; match the id on the result,
   * since a broker that cannot narrows nothing.
   */
  getOrders(orderId?: string): Promise<readonly BrokerOrder[] | null>;
  placeOrder(order: OrderRequest): Promise<PlacedOrder>;
  cancelOrder(orderId: string): Promise<void>;
}

/** How an account is reached: the adapter that opens it. */
export type BrokerId = 'robinhood' | 'alpaca' | 'snaptrade';

/** What reaching a SnapTrade account needs beyond the shared columns. */
export interface SnapTradeAdapterData {
  /** The brokerage connection the account came from (`connection_id`). */
  readonly connectionId: string;
  /** The connection's `brokerage.slug`. */
  readonly institutionSlug: string;
  /** Last four digits only; SnapTrade gives no full number. */
  readonly maskedAccountNumber: string | null;
}

interface AccountIdentity {
  readonly id: string;
  readonly userId: string;
  /** Product line this account trades: options (default) or futures. */
  readonly expansion: TradingExpansionId;
  /** Which broker holds it: 'robinhood', 'alpaca-paper', … */
  readonly institution: string;
  /** The broker's own account id; null on a direct Robinhood account. */
  readonly externalAccountId: string | null;
  readonly label: string;
  readonly isPaper: boolean;
  readonly needsReconnect: boolean;
}

/**
 * One connected brokerage account: an `accounts` row without its settings or
 * credentials. `adapterData` is whatever that adapter needs to reach it.
 */
export type AccountRow =
  | (AccountIdentity & { readonly adapter: 'robinhood'; readonly adapterData: Record<string, never> })
  | (AccountIdentity & { readonly adapter: 'alpaca'; readonly adapterData: Record<string, never> })
  | (AccountIdentity & { readonly adapter: 'snaptrade'; readonly adapterData: SnapTradeAdapterData });

/**
 * One account's connection to its broker: exactly what the callers outside an
 * adapter ask of it. The last three are the pasted-code login (Robinhood); an
 * adapter with no such login answers that none is pending.
 */
export interface BrokerSession {
  /** Resolves once the account can be traded; rejects with BrokerUnavailableError when it needs its owner. */
  ensureReady(timeoutMs?: number): Promise<void>;
  ensureConnected(): Promise<void>;
  isConnected(): boolean;
  getPendingAuthUrl(): string | null;
  isAuthPending(): boolean;
  submitAuthCode(code: string, state: string | null): void;
}

/** One account's session and the Broker over it. */
export interface UserBroker {
  readonly session: BrokerSession;
  readonly broker: Broker;
  /** Its adapter's `quotesOptions`, stamped on by the registry. */
  readonly quotesOptions: boolean;
}

/** Opens one account's broker session; the registry holds the result per account. */
export interface BrokerAdapter {
  readonly id: BrokerId;
  /** Whether this broker can price option contracts; the shared quote source asks only these. */
  readonly quotesOptions: boolean;
  open(account: AccountRow): Omit<UserBroker, 'quotesOptions'>;
}
