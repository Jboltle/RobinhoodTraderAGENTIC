/**
 * The guard the registry puts around every broker: no call may hang, and an
 * order whose answer is lost is looked up by our id, never sent again.
 */
import { describe, expect, it, vi } from 'vitest';

import { BrokerTimeoutError, OrderNotSentError, OrderUnconfirmedError } from '../broker/errors.js';
import { withOrderSafety } from '../broker/orderSafety.js';
import type { OrderLookup, OrderRequest, PlacedOrder } from '../broker/types.js';
import { makeFakeBroker, type FakeBrokerOptions } from './harness.js';

const ORDER: OrderRequest = { instrument: { kind: 'equity', symbol: 'XYZ' }, side: 'buy', quantity: 1, type: 'market', clientOrderId: 'ours-1' };
const PLACED: PlacedOrder = { orderId: 'order-1', status: 'filled' };
const FOUND: OrderLookup = { kind: 'found', order: PLACED };
const NOT_FOUND: OrderLookup = { kind: 'not_found' };
const CALL_TIMEOUT_MS = 10;

const noAnswer = () => new Promise<never>(() => undefined);
const sentWithoutAnswer = (_order: OrderRequest, beforeSend?: () => void) => {
  beforeSend?.();
  return noAnswer();
};
const lostAnswer = vi.fn(async () => Promise.reject(new OrderUnconfirmedError('no answer')));

function guard(overrides: FakeBrokerOptions['overrides']) {
  const behind = makeFakeBroker({ overrides });
  return { behind, broker: withOrderSafety(behind, { callTimeoutMs: CALL_TIMEOUT_MS, lookupDelaysMs: [0, 0] }) };
}

describe('an order', () => {
  it.each([
    { name: 'never comes', placeOrder: sentWithoutAnswer },
    { name: 'is lost', placeOrder: lostAnswer },
  ])('whose answer $name is looked up by that id and finished from it, not sent again', async ({ placeOrder }) => {
    const sent = vi.fn(placeOrder);
    const findOrder = vi.fn().mockResolvedValueOnce(NOT_FOUND).mockResolvedValue(FOUND);
    const { broker } = guard({ placeOrder: sent, findOrder });

    await expect(broker.placeOrder(ORDER)).resolves.toEqual(PLACED);

    expect(sent).toHaveBeenCalledOnce();
    expect(findOrder.mock.calls).toEqual([['ours-1', ORDER.instrument], ['ours-1', ORDER.instrument]]);
  });

  it('nobody can find is reported as unconfirmed, also when the lookup itself fails', async () => {
    const sent = vi.fn(sentWithoutAnswer);
    const findOrder = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(NOT_FOUND);
    const { broker } = guard({ placeOrder: sent, findOrder });

    await expect(broker.placeOrder(ORDER)).rejects.toThrow(/may have been placed: check your broker account/);
    expect(sent).toHaveBeenCalledOnce();
  });

  it('the broker cannot look up is not asked about again', async () => {
    const findOrder = vi.fn().mockResolvedValue({ kind: 'cannot_tell' });
    const { broker } = guard({ placeOrder: vi.fn(sentWithoutAnswer), findOrder });

    await expect(broker.placeOrder(ORDER)).rejects.toBeInstanceOf(OrderUnconfirmedError);
    expect(findOrder).toHaveBeenCalledOnce();
  });

  it('given up while the adapter is still connecting is not sent, then or later', async () => {
    const posted = vi.fn();
    let connect = (): void => undefined;
    const connected = new Promise<void>((resolve) => {
      connect = resolve;
    });
    let late: Promise<unknown> = Promise.resolve();
    const placeOrder = vi.fn((_order: OrderRequest, beforeSend?: () => void) => {
      const placing = connected.then(() => {
        beforeSend?.();
        posted();
        return PLACED;
      });
      late = placing.catch((err: unknown) => err);
      return placing;
    });
    const { behind, broker } = guard({ placeOrder });

    await expect(broker.placeOrder(ORDER)).rejects.toThrow('The broker could not be reached in time, so this order was not sent.');
    connect();

    expect(await late).toBeInstanceOf(OrderNotSentError);
    expect(posted).not.toHaveBeenCalled();
    expect(behind.findOrder).not.toHaveBeenCalled();
  });

  it('the broker refuses is a plain failure, with nothing to look up', async () => {
    const refusal = new Error('insufficient buying power');
    const { behind, broker } = guard({ placeOrder: vi.fn().mockRejectedValue(refusal) });

    await expect(broker.placeOrder(ORDER)).rejects.toBe(refusal);
    expect(behind.findOrder).not.toHaveBeenCalled();
  });
});

it.each(['getAccount', 'getPositions', 'getOrders'] as const)('%s gives up on a broker that does not answer', async (read) => {
  const { broker } = guard({ [read]: vi.fn(noAnswer) });
  await expect(broker[read]()).rejects.toBeInstanceOf(BrokerTimeoutError);
});
