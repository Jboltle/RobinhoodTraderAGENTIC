/**
 * Approving a held buy whose callout stated no price: the limit is set again
 * from a quote read at that moment and the account's slippage. Contracts and prices are invented.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Decision, SubmittedOrder, TradeOrder } from '../../shared/types.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { BrokerUnavailableError } from '../broker/errors.js';
import type { BuyQuote } from '../broker/types.js';
import { BUYING, fakeTokens, firstAccountId } from './fakeDb.js';
import { BROKER_READ_TIMEOUT_MS } from '../pipeline/unpricedBuy.js';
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
/** Neither the Caller nor the broker gave a price when the callout came in. */
const HELD_WITHOUT_PRICE: TradeOrder = { ...HELD_OPTION, quantity: null, limitPrice: null, budgetUsd: 200 };
const HELD_STOCK: SubmittedOrder = { ...HELD_OPTION, assetType: 'equity', option: null, quantity: 10, limitPrice: 21 };

let harness: Harness;

beforeEach(() => {
  harness = makeHarness();
  harness.db.addUser(USER, TOKEN);
  harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
  harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: true });
});

const post = (verb: 'approve' | 'reject' = 'approve', body: unknown = {}) =>
  harness.as(TOKEN, {
    method: 'POST',
    url: `/api/trades/${MESSAGE_ID}/${verb}`,
    headers: { 'content-type': 'application/json', [VIEWED_ACCOUNT_HEADER]: ACCOUNT_ID },
    payload: JSON.stringify(body),
  });

function hold(order: TradeOrder, broker: BrokerStubOptions): void {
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

  it('uses the slippage set now, not the one it was held with', async () => {
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: true, slippagePct: 10 });

    const { placed } = await approve(HELD_OPTION, { optionMark: 0.8 });

    expect(placed).toMatchObject([{ type: 'limit', limitPrice: 0.88 }]);
  });

  it.each([
    { name: 'held with a quoted limit', order: HELD_OPTION },
    { name: 'held at market before this rule', order: HELD_AT_MARKET },
    { name: 'for stock', order: HELD_STOCK },
  ])('buys nothing once the setting is off: $name', async ({ order }) => {
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: false });

    const { decision, stored, placed, fake } = await approve(order, { optionMark: 0.8 });

    expect(placed).toEqual([]);
    expect(fake.getBuyQuote).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_stated_price' });
    expect(stored.reason).toMatch(/states no price.*off in your settings/);
  });

  it('cuts the quantity to the size cap when the price has risen, and says so', async () => {
    // 2% of $10,000: two contracts at $1.05, one at $4.20.
    const { stored, placed } = await approve(HELD_OPTION, { optionMark: 4 });

    expect(placed).toMatchObject([{ limitPrice: 4.2, quantity: 1 }]);
    expect(stored.order?.quantity).toBe(1);
    expect(stored.reason).toMatch(/quantity cut from 2 to 1/);
  });

  it.each([
    // The $125 a lotto was given buys one contract at $84; 2% would have allowed eleven.
    { name: 'a lotto', order: { ...HELD_OPTION, quantity: 11, limitPrice: 0.11, budgetUsd: 125 }, broker: { optionMark: 0.8 }, bought: 1 },
    { name: 'stock', order: { ...HELD_STOCK, quantity: 47, limitPrice: 10.5, budgetUsd: 500 }, broker: { equityMark: 40 }, bought: 11 },
    { name: 'a row held before budgets were stored', order: { ...HELD_OPTION, quantity: 11, limitPrice: 0.11 }, broker: { optionMark: 0.8 }, bought: 11 },
  ])('keeps to the budget the trade was given: $name', async ({ order, broker, bought }) => {
    const { placed } = await approve(order, { ...broker, buyingPowerUsd: 50_000 });

    expect(placed).toMatchObject([{ quantity: bought }]);
  });

  it('keeps to the entry amount set now when that is below the budget the trade was given', async () => {
    // 2% of the $5,000 left: one contract at $0.84.
    const { placed } = await approve({ ...HELD_OPTION, budgetUsd: 1_000 }, { optionMark: 0.8, buyingPowerUsd: 5_000 });

    expect(placed).toMatchObject([{ quantity: 1 }]);
  });

  it.each([
    { name: 'the price', order: HELD_OPTION, optionMark: 0.8, says: /limit changed from \$1\.05 to \$0\.84/ },
    { name: 'a row held at market', order: HELD_AT_MARKET, optionMark: 0.8, says: /limit changed from market to \$0\.84/ },
    {
      name: 'both',
      order: HELD_OPTION,
      optionMark: 4,
      says: /limit changed from \$1\.05 to \$4\.20, quantity cut from 2 to 1/,
    },
  ])('says on the receipt what changed from the trade the user saw: $name', async ({ order, optionMark, says }) => {
    const { stored } = await approve(order, { optionMark });

    expect(stored.reason).toMatch(says);
  });

  it('says nothing changed on the receipt when nothing did', async () => {
    const { stored } = await approve(HELD_OPTION, { optionMark: 1, buyingPowerUsd: 50_000 });

    expect(stored.reason).not.toMatch(/changed|cut/);
  });

  it('never buys more than was approved when the price has fallen', async () => {
    const { placed } = await approve(HELD_OPTION, { optionMark: 0.1 });

    expect(placed).toMatchObject([{ limitPrice: 0.1, quantity: 2 }]);
  });

  it.each([
    { name: 'one contract now breaks the single-contract cap', broker: { optionMark: 9 } },
    { name: 'the buying power is gone', broker: { optionMark: 1, buyingPowerUsd: 0 } },
  ])('is skipped with a reason when $name', async ({ broker }) => {
    const { stored, placed } = await approve(HELD_OPTION, broker);

    expect(placed).toEqual([]);
    expect(stored).toMatchObject({ kind: 'risk_rejected', code: 'insufficient_capital' });
  });

  it.each([
    { name: 'the broker has no quote', optionMark: null, says: /XYZ 100C 2030-03-15.*no quote.*approve it again/ },
    { name: 'the quote is zero', optionMark: 0, says: /no quote.*approve it again/ },
    {
      name: 'the quote read fails',
      optionMark: () => {
        throw new Error('quote read failed');
      },
      says: /no quote.*approve it again/,
    },
    {
      name: 'the session dies on the quote',
      optionMark: () => {
        throw new BrokerUnavailableError('authorization required');
      },
      says: /authorization required.*approve it again/,
    },
  ])('stays pending, places nothing and says why when $name', async ({ optionMark, says }) => {
    hold(HELD_OPTION, { optionMark });
    const [before] = await harness.db.listDecisions(ACCOUNT_ID, 10);

    const response = await post();

    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: string }).error).toMatch(says);
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
    expect(await harness.db.listDecisions(ACCOUNT_ID, 10)).toEqual([before]);
  });

  it('stays pending when no price step fits under the slippage limit', async () => {
    hold(HELD_OPTION, { optionMark: 0.145 });
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: true, slippagePct: 2 });

    const response = await post();

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'still_pending' });
    expect((response.json() as { error: string }).error).toMatch(/live price is \$0\.145.*approve it again/);
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
  });

  it.each(['account', 'settings'] as const)('stays pending when the %s read fails, and buys once it works', async (read) => {
    hold(HELD_OPTION, { optionMark: 1 });
    const broker = harness.fakeBroker(ACCOUNT_ID);
    if (read === 'account') broker.getAccount.mockRejectedValueOnce(new Error('connection reset'));
    else vi.spyOn(harness.db, 'getSettings').mockRejectedValueOnce(new Error('connection reset'));

    const failed = await post();
    expect(failed.statusCode).toBe(409);
    expect(failed.json()).toMatchObject({ code: 'still_pending' });
    expect((failed.json() as { error: string }).error).toMatch(/connection reset.*approve it again/);
    expect(broker.placeOrder).not.toHaveBeenCalled();

    expect((await post()).statusCode).toBe(200);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it.each(['getAccount', 'getBuyQuote'] as const)('stays pending, and can be rejected, when %s never answers', async (read) => {
    hold(HELD_OPTION, {});
    harness.fakeBroker(ACCOUNT_ID)[read].mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const approving = post();
      await vi.waitFor(() => expect(harness.fakeBroker(ACCOUNT_ID)[read]).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(BROKER_READ_TIMEOUT_MS);

      expect((await approving).json()).toMatchObject({ code: 'still_pending' });
    } finally {
      vi.useRealTimers();
    }
    expect((await post('reject')).statusCode).toBe(200);
  });

  it('can be approved again once the quote is back', async () => {
    hold(HELD_OPTION, { optionMark: null });
    const broker = harness.fakeBroker(ACCOUNT_ID);
    expect((await post()).statusCode).toBe(409);

    broker.getBuyQuote.mockResolvedValue({ price: 0.8, minTicks: null });
    expect((await post()).statusCode).toBe(200);

    expect(placedOrders(broker, 'option')).toMatchObject([{ type: 'limit', limitPrice: 0.84, quantity: 2 }]);
  });

  it('is not left pending when the session dies while placing the order', async () => {
    hold(HELD_OPTION, { optionMark: 1 });
    // The broker may have taken the order, so approving again could buy twice.
    harness.fakeBroker(ACCOUNT_ID).placeOrder.mockRejectedValue(new BrokerUnavailableError('connection lost'));

    expect((await post()).statusCode).toBe(200);

    const [stored] = await harness.db.listDecisions(ACCOUNT_ID, 10);
    expect(stored).toMatchObject({ kind: 'execution_failed', code: 'broker_unavailable' });
    expect((await post()).statusCode).toBe(404);
  });

  it('re-quotes stock and caps its share count', async () => {
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 5, buyUnpricedCallouts: true });
    // 5% of $10,000 at an $84 limit is 5 shares.
    const { placed } = await approve(HELD_STOCK, { equityMark: 80 });

    expect(placed).toMatchObject([{ type: 'limit', limitPrice: 84, quantity: 5 }]);
  });

  it('honours a reject that arrives while the new quote is being read', async () => {
    hold(HELD_OPTION, {});
    const broker = harness.fakeBroker(ACCOUNT_ID);
    let answerQuote = (_quote: BuyQuote): void => {};
    broker.getBuyQuote.mockImplementation(
      () => new Promise((resolve) => { answerQuote = resolve; })
    );

    const approving = post();
    await vi.waitFor(() => expect(broker.getBuyQuote).toHaveBeenCalled());
    expect((await post('reject')).statusCode).toBe(200);
    answerQuote({ price: 1, minTicks: null });

    expect((await approving).statusCode).toBe(409);
    expect(placedOrders(broker, 'option')).toEqual([]);
    const [stored] = await harness.db.listDecisions(ACCOUNT_ID, 10);
    expect(stored?.kind).toBe('rejected');
  });
});

const liveLimit = async () =>
  (
    await harness.as(TOKEN, {
      method: 'GET',
      url: `/api/trades/${MESSAGE_ID}/live-limit`,
      headers: { [VIEWED_ACCOUNT_HEADER]: ACCOUNT_ID },
    })
  ).json() as { liveLimit: { quantity: number; limitPrice: number } | null; reason: string | null };

describe('a buy that waited without a price', () => {
  const stored = async () => (await harness.db.listDecisions(ACCOUNT_ID, 10))[0]!;
  const setPrice = (price: number | null) =>
    harness.fakeBroker(ACCOUNT_ID).getBuyQuote.mockResolvedValue(price === null ? null : { price, minTicks: null });

  beforeEach(() => hold(HELD_WITHOUT_PRICE, { optionMark: null }));

  it('shows its size and limit once there is a price, and changes nothing by looking', async () => {
    const before = await stored();
    expect(await liveLimit()).toEqual({ liveLimit: null, reason: null });

    setPrice(0.8);
    // $200 at $0.84.
    expect(await liveLimit()).toEqual({ liveLimit: { quantity: 2, limitPrice: 0.84 }, reason: null });
    expect(await stored()).toEqual(before);
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
  });

  it('buys the size that was shown, at the live limit', async () => {
    setPrice(0.8);
    expect((await post('approve', { quantity: 2 })).statusCode).toBe(200);

    expect(placedOrders(harness.fakeBroker(ACCOUNT_ID), 'option')).toMatchObject([{ type: 'limit', limitPrice: 0.84, quantity: 2 }]);
    const { kind, order, reason } = await stored();
    expect({ kind, order }).toMatchObject({ kind: 'submitted', order: { quantity: 2, limitPrice: 0.84 } });
    expect(reason).not.toMatch(/market|changed|cut/);
  });

  it.each([
    { name: 'never more than was shown when the price fell', price: 0.1, shown: 2, bought: 2 },
    { name: 'fewer when the price rose past its budget, and says so', price: 1.5, shown: 2, bought: 1 },
    { name: 'no more than its budget, whatever the request says', price: 0.8, shown: 500, bought: 2 },
  ])('buys $name', async ({ price, shown, bought }) => {
    setPrice(price);
    expect((await post('approve', { quantity: shown })).statusCode).toBe(200);

    expect(placedOrders(harness.fakeBroker(ACCOUNT_ID), 'option')).toMatchObject([{ quantity: bought }]);
    expect((await stored()).reason.includes(`quantity cut from ${shown} to ${bought}`)).toBe(shown !== bought);
  });

  it('is not approved without a price, and can still be rejected', async () => {
    const before = await stored();
    const response = await post('approve', { quantity: 2 });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'still_pending', error: expect.stringMatching(/no quote.*approve it again/) });
    expect(await stored()).toEqual(before);
    expect((await post('reject')).statusCode).toBe(200);
    expect(await stored()).toMatchObject({ kind: 'rejected', order: { quantity: null } });
  });

  it.each([{}, { quantity: 0 }, { quantity: 1.5 }, { quantity: -2 }, { quantity: '2' }, null])(
    'is not approved without a usable size: %j',
    async (body) => {
      setPrice(0.8);
      const response = await post('approve', body);

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'still_pending', error: expect.stringContaining('Reload the page') });
      expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
    }
  );

  it('ends when the account has stopped buying these', async () => {
    setPrice(0.8);
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: false });
    expect((await post('approve', { quantity: 2 })).json()).toMatchObject({ decision: { kind: 'risk_rejected', code: 'no_stated_price' } });
  });

  it('says in plain words why there is no limit', async () => {
    const broker = harness.fakeBroker(ACCOUNT_ID);
    broker.getBuyQuote.mockRejectedValueOnce(new BrokerUnavailableError('Sign in to your broker again'));
    expect(await liveLimit()).toEqual({ liveLimit: null, reason: 'Sign in to your broker again' });
    setPrice(0.8);
    broker.getAccount.mockRejectedValueOnce(new Error('{"trace":"x-raw"}'));
    expect((await liveLimit()).reason).toMatch(/did not answer$/);
    setPrice(9);
    expect((await liveLimit()).reason).toMatch(/limit for a single contract/);
    harness.configureBroker(ACCOUNT_ID, { connected: false });
    await harness.db.deleteBrokerTokens(ACCOUNT_ID);
    expect((await liveLimit()).reason).toMatch(/is not connected$/);
  });

  it('has no live limit once it no longer waits', async () => {
    setPrice(0.8);
    await post('reject');
    expect(await liveLimit()).toMatchObject({ error: expect.any(String) });
  });

  it("asks no other user's broker, and shows nobody else the trade", async () => {
    const other = { id: 'user-2', email: 'other@example.com' };
    harness.db.addUser(other, 'other-token');
    harness.db.seedBrokerTokens(firstAccountId(other.id), fakeTokens('other-access'));
    harness.configureBroker(firstAccountId(other.id), { connected: true, optionMark: 0.8 });

    expect(await liveLimit()).toEqual({ liveLimit: null, reason: null });
    expect(harness.fakeBroker(firstAccountId(other.id)).getBuyQuote).not.toHaveBeenCalled();
    const peek = await harness.as('other-token', { method: 'GET', url: `/api/trades/${MESSAGE_ID}/live-limit` });
    expect(peek.statusCode).toBe(404);
  });
});

describe('the live limit of other waiting buys', () => {
  it('is held to the risky limit when it came from a risky callout', async () => {
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: true, allowRiskyTrades: true, riskyMaxUsd: 90 });
    hold({ ...HELD_WITHOUT_PRICE, isRisky: true }, { optionMark: 0.8 });
    expect(await liveLimit()).toMatchObject({ liveLimit: { quantity: 1 } });
    harness.fakeBroker(ACCOUNT_ID).getBuyQuote.mockResolvedValue({ price: 1, minTicks: null });
    expect(await liveLimit()).toMatchObject({ liveLimit: null, reason: expect.stringContaining('Your risky limit is $90.00') });
  });

  it('is not there for one with a stated price', async () => {
    const { limitFromQuote: _, ...priced } = HELD_OPTION;
    hold(priced, { optionMark: 0.8 });
    expect(await liveLimit()).toMatchObject({ error: expect.any(String) });
  });
});

describe('approving anything else is unchanged', () => {
  it('takes no other size from the request for a trade that has one', async () => {
    hold(HELD_OPTION, { optionMark: 0.8 });
    expect((await post('approve', { quantity: 1 })).statusCode).toBe(200);
    expect(placedOrders(harness.fakeBroker(ACCOUNT_ID), 'option')).toMatchObject([{ quantity: 2 }]);
  });

  it("a priced buy goes out at the caller's price with no quote or account read, and the setting off", async () => {
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: false, slippagePct: 10 });
    const { limitFromQuote: _, ...priced } = HELD_OPTION;
    const { fake, placed } = await approve(priced, { optionMark: 4 });

    expect(placed).toMatchObject([{ type: 'limit', limitPrice: 1.05, quantity: 2 }]);
    expect(fake.getBuyQuote).not.toHaveBeenCalled();
    expect(fake.getAccount).not.toHaveBeenCalled();
  });

  it('a sell goes out at market with no quote, no cash and the setting off', async () => {
    harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, entryPct: 2, buyUnpricedCallouts: false });
    const { fake, placed } = await approve({ ...HELD_AT_MARKET, side: 'sell' }, { optionMark: null, buyingPowerUsd: 0 });

    expect(placed).toMatchObject([{ side: 'sell', type: 'market', quantity: 2 }]);
    expect(fake.getBuyQuote).not.toHaveBeenCalled();
  });
});
