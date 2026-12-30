/**
 * What the registry adds to every adapter's Broker so that one call can never
 * hold up an account, and an order is never sent twice.
 *
 * - Every call gets a time limit. A broker that stops answering then costs this
 *   call, not the account's queue, Max Loss included.
 * - Every order carries an id of ours. When its answer is lost or late the
 *   order is looked up by that id and finished from what the broker says. It is
 *   never sent again from here.
 */
import { randomUUID } from 'node:crypto';

import { createLogger } from '../../shared/logger.js';
import { BrokerTimeoutError, OrderUnconfirmedError } from './errors.js';
import type { Broker, OrderRequest, PlacedOrder } from './types.js';

const log = createLogger('trader:brokers');

/**
 * Longer than any single step the adapters already limit themselves (a
 * reconnect takes up to READY_TIMEOUT_MS), with room for their own retries.
 */
export const BROKER_CALL_TIMEOUT_MS = 30_000;

/** Waits before each lookup: an order can take a moment to show up. */
const LOOKUP_DELAYS_MS: readonly number[] = [0, 1_000, 3_000];

const UNCONFIRMED =
  'The broker did not confirm this order. It may have been placed: check your broker account before trading it again.';

export interface OrderSafetyOptions {
  readonly callTimeoutMs?: number;
  readonly lookupDelaysMs?: readonly number[];
}

export function withOrderSafety(
  broker: Broker,
  { callTimeoutMs = BROKER_CALL_TIMEOUT_MS, lookupDelaysMs = LOOKUP_DELAYS_MS }: OrderSafetyOptions = {}
): Broker {
  const limited = <T>(call: () => Promise<T>): Promise<T> => withinLimit(call, callTimeoutMs);

  const placeOrder = async (request: OrderRequest): Promise<PlacedOrder> => {
    const clientOrderId = request.clientOrderId ?? randomUUID();
    try {
      return await limited(() => broker.placeOrder({ ...request, clientOrderId }));
    } catch (err) {
      if (!(err instanceof OrderUnconfirmedError || err instanceof BrokerTimeoutError)) throw err;
      log.warn('no answer to an order: looking it up', { clientOrderId, error: err.message });
      const found = await lookUp(clientOrderId);
      if (found !== null) return found;
      throw new OrderUnconfirmedError(UNCONFIRMED, { cause: err });
    }
  };

  const lookUp = async (clientOrderId: string): Promise<PlacedOrder | null> => {
    for (const delayMs of lookupDelaysMs) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        const found = await limited(() => broker.findOrder(clientOrderId));
        if (found !== null) return found;
      } catch (err) {
        log.warn('could not look an order up', { clientOrderId, error: (err as Error).message });
      }
    }
    return null;
  };

  // Spelled out like guardWrites: a method added to the port fails to compile
  // here until it has a time limit too.
  return {
    getAccount: () => limited(() => broker.getAccount()),
    getMark: (instrument) => limited(() => broker.getMark(instrument)),
    getBuyQuote: (instrument) => limited(() => broker.getBuyQuote(instrument)),
    confirmInstrument: (instrument) => limited(() => broker.confirmInstrument(instrument)),
    getPositions: (kind) => limited(() => broker.getPositions(kind)),
    getOrders: (orderId) => limited(() => broker.getOrders(orderId)),
    findOrder: (clientOrderId) => limited(() => broker.findOrder(clientOrderId)),
    placeOrder,
    cancelOrder: (orderId) => limited(() => broker.cancelOrder(orderId)),
  };
}

async function withinLimit<T>(call: () => Promise<T>, limitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrokerTimeoutError(`The broker did not answer within ${limitMs / 1000} seconds`)),
      limitMs
    );
  });
  try {
    return await Promise.race([call(), expired]);
  } finally {
    clearTimeout(timer);
  }
}
