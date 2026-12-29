/**
 * Approving a held buy whose callout stated no price: the limit is set again
 * from a quote read at that moment. Contracts and prices are invented.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Decision, SubmittedOrder } from '../../shared/types.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { BrokerUnavailableError } from '../broker/errors.js';
import { fakeTokens, firstAccountId } from './fakeDb.js';
import { makeHarness, placedOrders, type BrokerStubOptions, type Harness } from './harness.js';

const USER = { id: 'user-1', email: 'user@example.com' };
const ACCOUNT_ID = firstAccountId(USER.id);
const TOKEN = 'a-valid-token';
const MESSAGE_ID = 'held-buy';
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

const HELD_OPTION: SubmittedOrder = {
  symbol: 'XYZ',
  side: 'buy',
  assetType: 'option',
  quantity: 2,
  orderType: 'limit',
  limitPrice: 1.05,
  limitFromQuote: true,
  option: { optionType: 'call', strike: 100, expiration: '2030-03-15' },
  orderId: null,
  status: null,
};
/** How a buy held before this rule existed is stored. */
const HELD_AT_MARKET: SubmittedOrder = {
  ...HELD_OPTION,
  orderType: 'market',
  limitPrice: null,
  limitFromQuote: undefined,
};
const HELD_STOCK: SubmittedOrder = { ...HELD_OPTION, assetType: 'equity', option: null, quantity: 10, limitPrice: 21 };

let harness: Harness;

beforeEach(() => {
  harness = makeHarness();
  harness.db.addUser(USER, TOKEN);
  harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
});

const post = (verb: 'approve' | 'reject' = 'approve') =>
  harness.as(TOKEN, {
    method: 'POST',
    url: `/api/trades/${MESSAGE_ID}/${verb}`,
    headers: { 'content-type': 'application/json', [VIEWED_ACCOUNT_HEADER]: ACCOUNT_ID },
    payload: '{}',
  });

function hold(order: SubmittedOrder, broker: BrokerStubOptions): void {
  harness.configureBroker(ACCOUNT_ID, { connected: true, ...broker });
  harness.db.seedDecision(ACCOUNT_ID, {
    at: new Date(Date.now() - TWO_HOURS_MS).toISOString(),
    messageId: MESSAGE_ID,
    kind: 'pending_approval',
    code: null,
    reason: 'held',
    ticker: order.symbol,
    action: order.side,
    order,
  });
}

async function approve(order: SubmittedOrder, broker: BrokerStubOptions) {
  hold(order, broker);
  const response = await post();
  expect(response.statusCode).toBe(200);
  const fake = harness.fakeBroker(ACCOUNT_ID);
  const [stored] = await harness.db.listDecisions(ACCOUNT_ID, 10);
  return {
    decision: (response.json() as { decision: Decision }).decision,
    stored: stored!,
    fake,
    placed: fake.placeOrder.mock.calls.map(([placed]) => placed),
  };
}

describe('approving a held unpriced buy', () => {
  it.each([
    { name: 'held with a quoted limit', order: HELD_OPTION },
    { name: 'held at market before this rule', order: HELD_AT_MARKET },
  ])('uses a new quote for one $name', async ({ order }) => {
    const { stored, placed } = await approve(order, { optionMark: 0.8 });

    expect(placed).toMatchObject([{ side: 'buy', type: 'limit', limitPrice: 0.84, quantity: 2 }]);
    expect(stored).toMatchObject({
      kind: 'submitted',
      order: { orderType: 'limit', limitPrice: 0.84, orderId: 'opt-001' },
    });
  });

  it('cuts the quantity to the size cap when the price has risen, and says so', async () => {
    // Full is 2% of $10,000: two contracts at $1.05, one at $4.20.
    const { stored, placed } = await approve(HELD_OPTION, { optionMark: 4 });

    expect(placed).toMatchObject([{ limitPrice: 4.2, quantity: 1 }]);
    expect(stored.order?.quantity).toBe(1);
    expect(stored.reason).toMatch(/from 2 to 1/);
  });

  it('never buys more than was approved when the price has fallen', async () => {
    const { placed } = await approve(HELD_OPTION, { optionMark: 0.1 });

    expect(placed).toMatchObject([{ limitPrice: 0.11, quantity: 2 }]);
  });

  it.each([
    { name: 'one contract now breaks the single-contract cap', broker: { optionMark: 9 } },
    { name: 'the buying power is gone', broker: { optionMark: 1, buyingPowerUsd: 0 } },
  ])('is skipped with a reason when $name', async ({ broker }) => {
    const { stored, placed } = await approve(HELD_OPTION, broker);

    expect(placed).toEqual([]);
    expect(stored).toMatchObject({ kind: 'risk_rejected', code: 'insufficient_capital' });
  });

  it('is skipped with a reason when there is no quote', async () => {
    const { decision, stored, placed } = await approve(HELD_OPTION, { optionMark: null });

    expect(placed).toEqual([]);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    expect(stored.reason).toMatch(/XYZ 100C 2030-03-15.*no price.*no quote.*skipped/);
  });

  it('blames the connection when the session dies on the quote', async () => {
    const { stored, placed } = await approve(HELD_OPTION, {
      optionMark: () => {
        throw new BrokerUnavailableError('authorization required');
      },
    });

    expect(placed).toEqual([]);
    expect(stored).toMatchObject({ kind: 'execution_failed', code: 'broker_unavailable' });
  });

  it('re-quotes stock and caps its share count', async () => {
    // 5% of $10,000 at an $84 limit is 5 shares.
    const { placed } = await approve(HELD_STOCK, { equityMark: 80 });

    expect(placed).toMatchObject([{ type: 'limit', limitPrice: 84, quantity: 5 }]);
  });

  it('refuses a second approve or a reject while the new quote is being read', async () => {
    hold(HELD_OPTION, {});
    const broker = harness.fakeBroker(ACCOUNT_ID);
    let answerQuote = (_quote: number): void => {};
    broker.getMark.mockImplementation(
      () => new Promise((resolve) => { answerQuote = resolve; })
    );

    const first = post();
    await vi.waitFor(() => expect(broker.getMark).toHaveBeenCalled());
    expect((await post()).statusCode).toBe(409);
    expect((await post('reject')).statusCode).toBe(409);
    answerQuote(1);

    expect((await first).statusCode).toBe(200);
    expect(placedOrders(broker, 'option')).toHaveLength(1);
    const [stored] = await harness.db.listDecisions(ACCOUNT_ID, 10);
    expect(stored?.kind).toBe('submitted');
  });
});

describe('approving anything else is unchanged', () => {
  it("a priced buy goes out at the caller's price with no quote or account read", async () => {
    const { limitFromQuote: _, ...priced } = HELD_OPTION;
    const { fake, placed } = await approve(priced, { optionMark: 4 });

    expect(placed).toMatchObject([{ type: 'limit', limitPrice: 1.05, quantity: 2 }]);
    expect(fake.getMark).not.toHaveBeenCalled();
    expect(fake.getAccount).not.toHaveBeenCalled();
  });

  it('a sell goes out at market with no quote and no cash', async () => {
    const { fake, placed } = await approve({ ...HELD_AT_MARKET, side: 'sell' }, { optionMark: null, buyingPowerUsd: 0 });

    expect(placed).toMatchObject([{ side: 'sell', type: 'market', quantity: 2 }]);
    expect(fake.getMark).not.toHaveBeenCalled();
  });
});
