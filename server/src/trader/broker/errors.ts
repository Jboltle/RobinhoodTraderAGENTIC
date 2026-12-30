/**
 * The user's Robinhood session cannot serve a call right now: not authorized,
 * waiting on an interactive OAuth consent, or the connect timed out. Distinct
 * from a broker that answered — callers must never read this as "bad ticker".
 */
export class BrokerUnavailableError extends Error {
  override readonly name: string = 'BrokerUnavailableError';
}

/**
 * The broker asked for a pause (HTTP 429). The read is tried again.
 * Distinct from a refused login: the account stays connected, and the
 * message must not name a different broker.
 */
export class BrokerBusyError extends Error {
  override readonly name = 'BrokerBusyError';

  constructor() {
    super('the broker is busy');
  }
}

/**
 * The broker refused the account's login: only the user reconnecting fixes
 * it, so the registry marks the account needing reconnect and it stops
 * trading. Any adapter raises it for a definite refusal, never for a timeout
 * or an outage.
 */
export class BrokerAuthRefusedError extends BrokerUnavailableError {
  override readonly name = 'BrokerAuthRefusedError';
}

/** The broker did not answer a call in time. It may still act on it. */
export class BrokerTimeoutError extends BrokerUnavailableError {
  override readonly name = 'BrokerTimeoutError';
}

/**
 * The order never left: the broker could not be reached in time, and this
 * attempt can no longer send it. Placing it again cannot buy or sell twice.
 */
export class OrderNotSentError extends BrokerUnavailableError {
  override readonly name = 'OrderNotSentError';
}

/**
 * An order was sent and nothing says whether the broker took it: the answer
 * was lost, late or unreadable. Never read this as "no order": sending it
 * again under another id could buy or sell twice.
 */
export class OrderUnconfirmedError extends Error {
  override readonly name = 'OrderUnconfirmedError';
}

/**
 * The broker was reached and has no usable quote for the symbol — the one
 * failure that really means "not a tradable ticker".
 */
export class SymbolNotFoundError extends Error {
  override readonly name = 'SymbolNotFoundError';
}

/**
 * A broker write was attempted on a read-only deployment
 * (TRADE_EXECUTION_MODE=read_only), or under paper_only on an account that is
 * not paper. Raised before any broker call, so a staging process can run the
 * whole pipeline and never place or cancel a real-money order.
 */
export class BrokerWritesDisabledError extends Error {
  override readonly name = 'BrokerWritesDisabledError';

  constructor(attempted: string) {
    super(`read-only deployment: would have ${attempted}`);
  }
}
