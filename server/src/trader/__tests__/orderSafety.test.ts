/**
 * The guard the registry puts around every broker: no call may hang, and an
 * order whose answer is lost is looked up by our id, never sent again.
 */
import { describe, expect, it, vi } from 'vitest';

import { BrokerTimeoutError, OrderUnconfirmedError } from '../broker/errors.js';
import { withOrderSafety } from '../broker/orderSafety.js';
import type { OrderRequest, PlacedOrder } from '../broker/types.js';
import { makeFakeBroker, type FakeBrokerOptions } from './harness.js';

const ORDER: OrderRequest = { instrument: { kind: 'equity', symbol: 'XYZ' }, side: 'buy', quantity: 1, type: 'market' };
const PLACED: PlacedOrder = { orderId: 'order-1', status: 'filled' };
const CALL_TIMEOUT_MS = 10;

const noAnswer = () => new Promise<never>(() => undefined);
const lostAnswer = vi.fn(async () => Promise.reject(new OrderUnconfirmedError('no answer')));

function guard(overrides: FakeBrokerOptions['overrides']) {
  const behind = makeFakeBroker({ overrides });
  return { behind, broker: withOrderSafety(behind, { callTimeoutMs: CALL_TIMEOUT_MS, lookupDelaysMs: [0, 0] }) };
}

describe('an order', () => {
  it('carries an id of ours, a new one for each', async () => {
    const { behind, broker } = guard({});
    await broker.placeOrder(ORDER);
    await broker.placeOrder(ORDER);

    const ids = behind.placeOrder.mock.calls.map(([order]) => order.clientOrderId);
    expect(ids).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(ids).size).toBe(2);
  });

  it.each([
    { name: 'never comes', placeOrder: noAnswer },
    { name: 'is lost', placeOrder: lostAnswer },
  ])('whose answer $name is looked up by that id and finished from it, not sent again', async ({ placeOrder }) => {
    const sent = vi.fn(placeOrder);
    const findOrder = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(PLACED);
    const { broker } = guard({ placeOrder: sent, findOrder });

    await expect(broker.placeOrder({ ...ORDER, clientOrderId: 'ours-1' })).resolves.toEqual(PLACED);

    expect(sent).toHaveBeenCalledOnce();
    expect(findOrder.mock.calls).toEqual([['ours-1'], ['ours-1']]);
  });

  it('nobody can find is reported as unconfirmed, also when the lookup itself fails', async () => {
    const sent = vi.fn(noAnswer);
    const findOrder = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(null);
    const { broker } = guard({ placeOrder: sent, findOrder });

    await expect(broker.placeOrder(ORDER)).rejects.toThrow(/may have been placed: check your broker account/);
    expect(sent).toHaveBeenCalledOnce();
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
