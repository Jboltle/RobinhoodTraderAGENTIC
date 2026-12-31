/**
 * Trader HTTP server tests — routes exercised in-process via fastify.inject
 * against the in-memory db and stubbed broker sessions.
 *
 * Covers:
 *   - GET/PUT /api/settings round-trip and validation
 *   - GET /api/decisions ordering and ?limit=
 *   - GET /api/callouts joining judged messages with the caller's outcomes
 *   - GET /api/portfolio and /api/trades/performance, incl. the unavailable path
 *   - the Robinhood connect/callback/disconnect flow
 *   - GET /api/stream SSE framing (snapshot, live push, performance)
 *
 * Auth is covered by auth.test.ts and per-user scoping by isolation.test.ts.
 * Ingestion has no HTTP surface any more; the poller is tested in poller.test.ts.
 */

import type { ServerResponse } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Decision } from '../../shared/types.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import type { StoredCallout } from '../db.js';
import { brokerStops } from '../brokerStops.js';
import type { Broker, BrokerOrder } from '../broker/types.js';
import { BrokerBusyError } from '../broker/errors.js';
import { BUYING, callerIdOf, fakeAlpacaPaperAccount, fakeTokens, firstAccountId } from './fakeDb.js';
import { equityPosition, makeHarness, markReads, optionPosition, type Harness } from './harness.js';

const USER = { id: 'user-1', email: 'user@example.com' };
/** The account USER's routes act on; never USER's own id. */
const ACCOUNT_ID = firstAccountId(USER.id);
const TOKEN = 'a-valid-token';

const decisionFixture = (messageId: string, overrides: Partial<Decision> = {}): Decision => ({
  at: '2026-07-14T14:30:05.000Z',
  messageId,
  kind: 'submitted',
  code: null,
  reason: `fixture ${messageId}`,
  ticker: 'AAPL',
  action: 'buy',
  order: null,
  ...overrides,
});

const calloutFixture = (messageId: string, timestamp: string): StoredCallout => ({
  messageId,
  channelId: 'chan-001',
  channelName: 'alerts',
  authorId: 'author-001',
  authorName: 'Demon Alerts',
  content: `callout ${messageId}`,
  timestamp,
  embeds: [],
  parse: null,
  parseStatus: 'parsed',
});

let harness: Harness;
const get = (url: string) => harness.as(TOKEN, { method: 'GET', url });
// Names the account it acts on, as the dashboard does: a change is refused without it.
const send = (method: 'PUT' | 'POST', url: string, body: unknown) =>
  harness.as(TOKEN, {
    method,
    url,
    headers: { 'content-type': 'application/json', [VIEWED_ACCOUNT_HEADER]: ACCOUNT_ID },
    payload: JSON.stringify(body),
  });

beforeEach(() => {
  harness = makeHarness();
  harness.db.addUser(USER, TOKEN);
});

afterEach(() => {
  brokerStops.enabled = false;
});

// ---------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------

describe('/api/trades/:messageId/approve|reject', () => {
  const SIZED_ORDER = {
    symbol: 'AAPL',
    side: 'buy' as const,
    assetType: 'equity' as const,
    quantity: 4,
    orderType: 'limit' as const,
    limitPrice: 170,
    option: null,
    orderId: null,
    status: null,
  };

  const seedPending = (messageId = 'msg-pending') => {
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture(messageId, {
        kind: 'pending_approval',
        reason: 'Approval required: BUY 4 AAPL (market). No order submitted.',
        order: SIZED_ORDER,
      })
    );
    return messageId;
  };

  // Approving submits over the broker, which serves only with a stored
  // connection of record.
  beforeEach(() => {
    harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
    harness.db.seedSettings(ACCOUNT_ID, BUYING);
  });

  it('approve submits the sized order and flips the row to submitted', async () => {
    const messageId = seedPending();

    const response = await send('POST', `/api/trades/${messageId}/approve`, {});

    expect(response.statusCode).toBe(200);
    const { decision } = response.json() as { decision: Decision };
    expect(decision.kind).toBe('submitted');
    expect(decision.order).toMatchObject({ orderId: 'eq-001', status: 'queued', quantity: 4 });

    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        instrument: { kind: 'equity', symbol: 'AAPL' },
        side: 'buy',
        quantity: 4,
      })
    );
    expect((await harness.db.listDecisions(ACCOUNT_ID, 10))[0]!.kind).toBe('submitted');
  });

  it("with broker-side stops on, approving an option sell cancels the lot's resting stop, then places the sell", async () => {
    brokerStops.enabled = true;
    const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const optionOrder = {
      symbol: 'QQQ',
      assetType: 'option' as const,
      limitPrice: null,
      option: contract,
    };
    harness.db.seedMessage({ messageId: 'buy-QQQ', sentAt: '2026-07-14T14:00:00.000Z' });
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('buy-QQQ', {
        at: '2026-07-14T14:00:00.000Z',
        ticker: 'QQQ',
        order: {
          ...optionOrder,
          side: 'buy',
          quantity: 4,
          orderType: 'limit',
          limitPrice: 1,
          orderId: 'buy-1',
          status: 'filled',
          stopOrderId: 'stop-1',
        },
      })
    );
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('msg-pending-sell', {
        kind: 'pending_approval',
        ticker: 'QQQ',
        action: 'sell',
        order: {
          ...optionOrder,
          side: 'sell',
          quantity: 1,
          orderType: 'market',
          orderId: null,
          status: null,
        },
      })
    );

    const response = await send('POST', '/api/trades/msg-pending-sell/approve', {});

    expect((response.json() as { decision: Decision }).decision.kind).toBe('submitted');
    const broker = harness.fakeBroker(ACCOUNT_ID);
    expect(broker.cancelOrder.mock.calls).toEqual([['stop-1']]);
    expect(broker.placeOrder).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ side: 'sell', quantity: 1, type: 'market' })
    );
    expect(broker.cancelOrder.mock.invocationCallOrder[0]!).toBeLessThan(
      broker.placeOrder.mock.invocationCallOrder[0]!
    );
  });

  // The README's promise, now enforced: a deployment held by the kill switch
  // refuses the Approve button and leaves the row pending for later.
  it.each(['approval', 'read_only'] as const)(
    'approve 409s and keeps the trade pending when TRADE_EXECUTION_MODE=%s',
    async (executionMode) => {
      harness = makeHarness({ executionMode });
      harness.db.addUser(USER, TOKEN);
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      const messageId = seedPending();

      const response = await send('POST', `/api/trades/${messageId}/approve`, {});

      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: string }).error).toContain(executionMode);
      expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
      expect((await harness.db.listDecisions(ACCOUNT_ID, 10))[0]!.kind).toBe('pending_approval');
    }
  );

  it('reject records the outcome without touching the broker', async () => {
    const messageId = seedPending();

    const response = await send('POST', `/api/trades/${messageId}/reject`, {});

    expect(response.statusCode).toBe(200);
    expect((response.json() as { decision: Decision }).decision.kind).toBe('rejected');
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
    expect((await harness.db.listDecisions(ACCOUNT_ID, 10))[0]!.kind).toBe('rejected');
  });

  // The compare-and-set on kind='pending_approval' is what makes this safe;
  // without it an impatient double-click buys the position twice.
  it('a second approve does not submit a second order', async () => {
    const messageId = seedPending();

    await send('POST', `/api/trades/${messageId}/approve`, {});
    const second = await send('POST', `/api/trades/${messageId}/approve`, {});

    expect(second.statusCode).toBe(404);
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).toHaveBeenCalledOnce();
  });

  it('404s for a callout with no pending row', async () => {
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('msg-done', { kind: 'submitted' }));

    expect((await send('POST', '/api/trades/msg-done/approve', {})).statusCode).toBe(404);
    expect((await send('POST', '/api/trades/never-seen/approve', {})).statusCode).toBe(404);
  });

  it('a broker failure records execution_failed instead of leaving the row pending', async () => {
    const messageId = seedPending();
    harness.configureBroker(ACCOUNT_ID, {
      overrides: {
        placeOrder: vi.fn().mockRejectedValue(new Error('MCP transport closed')),
      },
    });

    const response = await send('POST', `/api/trades/${messageId}/approve`, {});

    expect(response.statusCode).toBe(200);
    const { decision } = response.json() as { decision: Decision };
    expect(decision.kind).toBe('execution_failed');
    expect(decision.reason).toContain('MCP transport closed');
  });

  // Production's stop cancels all answered 403; a stop the broker lists as dead
  // must not keep an approved sell from going out.
  it('approve sells over a stop the broker refuses to cancel but lists as cancelled', async () => {
    brokerStops.enabled = true;
    const option = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const optionOrder = { symbol: 'QQQ', assetType: 'option' as const, option, orderType: 'limit' as const };
    harness.db.seedMessage({ messageId: 'buy-lot', sentAt: '2026-06-11T13:00:00.000Z', authorId: 'caller-1' });
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('buy-lot', {
        at: '2026-06-11T13:00:00.000Z',
        ticker: 'QQQ',
        order: {
          ...optionOrder,
          side: 'buy',
          quantity: 3,
          limitPrice: 1,
          orderId: 'buy-1',
          status: 'filled',
          filledQuantity: 3,
          averageFillPrice: 1,
          stopOrderId: 'stop-1',
        },
      })
    );
    // A trim: a parked sell holds nothing back, so the lot is still open for
    // the stop cancel to find.
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('msg-exit', {
        kind: 'pending_approval',
        ticker: 'QQQ',
        action: 'sell',
        order: {
          ...optionOrder,
          side: 'sell',
          quantity: 1,
          limitPrice: 1.5,
          orderId: null,
          status: null,
          lots: [{ lotId: 'buy-lot', quantity: 1 }],
        },
      })
    );
    const deadStop: BrokerOrder = {
      orderId: 'stop-1',
      instrument: { kind: 'option', symbol: 'QQQ', ...option },
      side: 'sell',
      status: 'cancelled',
      fillPrice: null,
      quantity: 0,
      filledQuantity: 0,
      createdAt: null,
    };
    harness.configureBroker(ACCOUNT_ID, {
      overrides: {
        cancelOrder: vi
          .fn<Broker['cancelOrder']>()
          .mockRejectedValue(new Error('API error 403: {"detail":"Order cannot be cancelled at this time."}')),
        getOrders: vi.fn<Broker['getOrders']>().mockResolvedValue([deadStop]),
      },
    });

    const response = await send('POST', '/api/trades/msg-exit/approve', {});

    expect(response.statusCode).toBe(200);
    expect((response.json() as { decision: Decision }).decision.kind).toBe('submitted');
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ instrument: { kind: 'option', symbol: 'QQQ', ...option }, side: 'sell', quantity: 1, limitPrice: 1.5 })
    );
    expect(harness.fakeBroker(ACCOUNT_ID).cancelOrder).toHaveBeenCalledExactlyOnceWith('stop-1');
    const rows = await harness.db.listDecisions(ACCOUNT_ID, 10);
    expect(rows.find((row) => row.messageId === 'buy-lot')?.order?.stopOrderId).toBeNull();
  });

  describe('a parked sell whose lot was closed while it waited', () => {
    const option = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const optionOrder = { symbol: 'QQQ', assetType: 'option' as const, option, orderType: 'market' as const, limitPrice: null };
    const LOT_CONTRACTS = 3;
    const PARKED_CONTRACTS = 3;

    const seed = (closedByMaxLoss: number) => {
      harness.db.seedMessage({ messageId: 'buy-lot', sentAt: '2026-06-11T13:00:00.000Z', authorId: 'caller-1' });
      harness.db.seedDecision(
        ACCOUNT_ID,
        decisionFixture('buy-lot', {
          at: '2026-06-11T13:00:00.000Z',
          ticker: 'QQQ',
          order: {
            ...optionOrder,
            side: 'buy',
            quantity: LOT_CONTRACTS,
            orderId: 'buy-1',
            status: 'filled',
            filledQuantity: LOT_CONTRACTS,
            averageFillPrice: 1,
          },
        })
      );
      harness.db.seedDecision(
        ACCOUNT_ID,
        decisionFixture('msg-exit', {
          at: '2026-06-11T13:30:00.000Z',
          kind: 'pending_approval',
          ticker: 'QQQ',
          action: 'sell',
          order: {
            ...optionOrder,
            side: 'sell',
            quantity: PARKED_CONTRACTS,
            orderId: null,
            status: null,
            lots: [{ lotId: 'buy-lot', quantity: PARKED_CONTRACTS }],
          },
        })
      );
      harness.db.seedDecision(
        ACCOUNT_ID,
        decisionFixture('max-loss', {
          at: '2026-06-11T14:00:00.000Z',
          kind: 'max_loss_exit',
          ticker: 'QQQ',
          action: 'sell',
          order: {
            ...optionOrder,
            side: 'sell',
            quantity: closedByMaxLoss,
            orderId: 'max-loss-1',
            status: 'filled',
            filledQuantity: closedByMaxLoss,
            lots: [{ lotId: 'buy-lot', quantity: closedByMaxLoss }],
          },
        })
      );
    };

    it('still counts as open until it is placed, so Max Loss sees every contract', async () => {
      seed(0);
      const [lot] = await harness.db.listOpenOptionLots(ACCOUNT_ID);
      expect(lot?.openQty).toBe(LOT_CONTRACTS);
    });

    it('approving it sells only what the lot still holds', async () => {
      seed(2);

      const response = await send('POST', '/api/trades/msg-exit/approve', {});

      expect((response.json() as { decision: Decision }).decision).toMatchObject({
        kind: 'submitted',
        order: { quantity: 1, lots: [{ lotId: 'buy-lot', quantity: 1 }] },
      });
      expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ side: 'sell', quantity: 1 })
      );
    });

    it('approving it once the lot is gone submits nothing', async () => {
      seed(LOT_CONTRACTS);

      const response = await send('POST', '/api/trades/msg-exit/approve', {});

      expect((response.json() as { decision: Decision }).decision.kind).toBe('rejected');
      expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
    });
  });

  describe('a parked stock sell', () => {
    const PARKED_SHARES = 12;

    const parkSell = () =>
      harness.db.seedDecision(
        ACCOUNT_ID,
        decisionFixture('msg-exit', {
          kind: 'pending_approval',
          ticker: 'XYZ',
          action: 'sell',
          order: {
            symbol: 'XYZ',
            side: 'sell',
            assetType: 'equity',
            option: null,
            quantity: PARKED_SHARES,
            orderType: 'market',
            limitPrice: null,
            orderId: null,
            status: null,
          },
        })
      );
    const approve = () => send('POST', '/api/trades/msg-exit/approve', {});

    it.each([
      { held: 20, sold: PARKED_SHARES },
      { held: 5, sold: 5 },
    ])('approving it with $held shares held sells $sold', async ({ held, sold }) => {
      parkSell();
      harness.fakeBroker(ACCOUNT_ID).getPositions.mockResolvedValue([equityPosition('XYZ', held)]);

      expect((await approve()).json()).toMatchObject({ decision: { kind: 'submitted', order: { quantity: sold } } });
      expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ side: 'sell', quantity: sold })
      );
    });

    it('approving it once the shares are gone submits nothing', async () => {
      parkSell();
      harness.fakeBroker(ACCOUNT_ID).getPositions.mockResolvedValue([]);

      const closed = { kind: 'rejected', reason: expect.stringContaining('this position was already closed') };
      expect((await approve()).json()).toMatchObject({ decision: closed });
      expect((await harness.db.listDecisions(ACCOUNT_ID, 1))[0]).toMatchObject(closed);
      expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
    });

    it('stays pending when the shares held cannot be read', async () => {
      parkSell();
      harness.fakeBroker(ACCOUNT_ID).getPositions.mockRejectedValue(new Error('positions unavailable'));

      const response = await approve();

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'still_pending' });
      expect((await harness.db.listDecisions(ACCOUNT_ID, 1))[0]?.kind).toBe('pending_approval');
      expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
    });
  });

  it('with broker-side stops off: approve sells with no cancel attempt and leaves the stored stop id', async () => {
    const option = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const optionOrder = { symbol: 'QQQ', assetType: 'option' as const, option, orderType: 'limit' as const };
    harness.db.seedMessage({ messageId: 'buy-lot', sentAt: '2026-06-11T13:00:00.000Z', authorId: 'caller-1' });
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('buy-lot', {
        at: '2026-06-11T13:00:00.000Z',
        ticker: 'QQQ',
        order: {
          ...optionOrder,
          side: 'buy',
          quantity: 3,
          limitPrice: 1,
          orderId: 'buy-1',
          status: 'filled',
          filledQuantity: 3,
          averageFillPrice: 1,
          stopOrderId: 'stop-1',
        },
      })
    );
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('msg-exit', {
        kind: 'pending_approval',
        ticker: 'QQQ',
        action: 'sell',
        order: {
          ...optionOrder,
          side: 'sell',
          quantity: 1,
          limitPrice: 1.5,
          orderId: null,
          status: null,
          lots: [{ lotId: 'buy-lot', quantity: 1 }],
        },
      })
    );
    // A stop still working at the broker: its cancel would be refused and, switched on, the approve would fail.
    const cancelOrder = vi
      .fn<Broker['cancelOrder']>()
      .mockRejectedValue(new Error('API error 403: {"detail":"Order cannot be cancelled at this time."}'));
    const getOrders = vi.fn<Broker['getOrders']>().mockResolvedValue([]);
    harness.configureBroker(ACCOUNT_ID, { overrides: { cancelOrder, getOrders } });

    const response = await send('POST', '/api/trades/msg-exit/approve', {});

    expect(response.statusCode).toBe(200);
    expect((response.json() as { decision: Decision }).decision.kind).toBe('submitted');
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ instrument: { kind: 'option', symbol: 'QQQ', ...option }, side: 'sell', quantity: 1, limitPrice: 1.5 })
    );
    expect(cancelOrder).not.toHaveBeenCalled();
    expect(getOrders).not.toHaveBeenCalled();
    const rows = await harness.db.listDecisions(ACCOUNT_ID, 10);
    expect(rows.find((row) => row.messageId === 'buy-lot')?.order?.stopOrderId).toBe('stop-1');
  });

  // A stale warm session must not spend money; the row must survive so the
  // user can reconnect and approve the same trade.
  it('approve 409s and keeps the trade pending when no stored connection exists', async () => {
    const messageId = seedPending();
    await harness.db.deleteBrokerTokens(ACCOUNT_ID);
    harness.configureBroker(ACCOUNT_ID, { connected: true });

    const response = await send('POST', `/api/trades/${messageId}/approve`, {});

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: 'Robinhood is not connected' });
    expect(harness.fakeBroker(ACCOUNT_ID).placeOrder).not.toHaveBeenCalled();
    expect((await harness.db.listDecisions(ACCOUNT_ID, 10))[0]!.kind).toBe('pending_approval');
  });
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

describe('/api/settings', () => {
  it('GET returns the schema defaults before anything is stored', async () => {
    const response = await get('/api/settings');
    expect(response.statusCode).toBe(200);

    const { settings } = response.json() as { settings: Record<string, unknown> };
    expect(settings.minConfidence).toBe(0.7);
    expect(settings).toMatchObject({ tradingEnabled: false, entryPct: null, closeOrTrimPct: null });
    expect(settings.allowedTickers).toEqual([]);
  });

  // A fresh account must not trade anything until its owner opts in twice:
  // once by picking Callers, once by approving each trade.
  it('GET defaults a brand-new account to approval mode following nobody', async () => {
    const { settings } = (await get('/api/settings')).json() as {
      settings: Record<string, unknown>;
    };
    expect(settings.executionMode).toBe('approval');
    expect(settings.followedCallerIds).toEqual([]);
  });

  it('PUT stores validated settings and GET returns them over the defaults', async () => {
    const put = await send('PUT', '/api/settings', { minConfidence: 0.95, maxTradesPerDay: 2 });
    expect(put.statusCode).toBe(200);

    const { settings } = (await get('/api/settings')).json() as {
      settings: Record<string, unknown>;
    };
    expect(settings.minConfidence).toBe(0.95);
    expect(settings.maxTradesPerDay).toBe(2);
    expect(settings.maxSingleContractPct).toBe(5); // default fills the rest
  });

  it('PUT rejects settings that fail schema validation', async () => {
    expect((await send('PUT', '/api/settings', { minConfidence: 5 })).statusCode).toBe(400);
  });

  it('GET defaults to skipping callouts with no stated price, with 5% slippage', async () => {
    const { settings } = (await get('/api/settings')).json() as { settings: Record<string, unknown> };
    expect(settings).toMatchObject({ buyUnpricedCallouts: false, slippagePct: 5 });
  });

  it.each([0, 2.5, 10])('PUT stores a slippage of %d%%', async (slippagePct) => {
    expect((await send('PUT', '/api/settings', { buyUnpricedCallouts: true, slippagePct })).statusCode).toBe(200);

    const { settings } = (await get('/api/settings')).json() as { settings: Record<string, unknown> };
    expect(settings).toMatchObject({ buyUnpricedCallouts: true, slippagePct });
  });

  it.each([-0.01, 10.01, 500, '5', null])('PUT rejects a slippage of %j and keeps the stored one', async (slippagePct) => {
    await send('PUT', '/api/settings', { slippagePct: 3 });

    expect((await send('PUT', '/api/settings', { slippagePct })).statusCode).toBe(400);

    const { settings } = (await get('/api/settings')).json() as { settings: Record<string, unknown> };
    expect(settings.slippagePct).toBe(3);
  });

  describe('the trading switch', () => {
    const switchTrading = (enabled: unknown) => send('POST', '/api/settings/trading', { enabled });

    it('says what is missing instead of turning on', async () => {
      const response = await switchTrading(true);

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: expect.stringMatching(/entry amount/) });
      expect((await harness.db.getSettings(ACCOUNT_ID)).tradingEnabled).toBe(false);
    });

    it('turns on once the amounts are set, and off without touching them', async () => {
      const amounts = { entryPct: 2, closeOrTrimPct: 25, maxLossPct: 20 };
      await send('PUT', '/api/settings', amounts);

      expect((await switchTrading(true)).json()).toMatchObject({ settings: { ...amounts, tradingEnabled: true } });
      expect((await switchTrading(false)).json()).toMatchObject({ settings: { ...amounts, tradingEnabled: false } });
    });

    it('is not moved by a settings save, which may not even name it', async () => {
      harness.db.seedSettings(ACCOUNT_ID, { ...BUYING, closeOrTrimPct: 25, maxLossPct: 20 });

      expect((await send('PUT', '/api/settings', { tradingEnabled: false })).statusCode).toBe(400);
      const saved = await send('PUT', '/api/settings', { entryPct: 3, closeOrTrimPct: 25, maxLossPct: 20 });
      expect(saved.json()).toMatchObject({ settings: { tradingEnabled: true, entryPct: 3 } });
    });

    it('takes only a yes or a no', async () => {
      expect((await switchTrading('on')).statusCode).toBe(400);
    });
  });

  it('PUT rejects unknown keys instead of silently stripping them', async () => {
    const response = await send('PUT', '/api/settings', { maxTradesperDay: 2 }); // typo'd casing
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'invalid settings' });
  });

  // Settings and the Callers page both save to this row. A save that does not
  // mention Following must not stop (or restart) copying anyone.
  it.each([{ followed: ['demon', 'bob'].map(callerIdOf) }, { followed: [] }])(
    'PUT without followedCallerIds keeps the saved list ($followed)',
    async ({ followed }) => {
      await send('PUT', '/api/settings', { followedCallerIds: followed });

      const put = await send('PUT', '/api/settings', { maxTradesPerDay: 2 });

      const expected = { followedCallerIds: followed, maxTradesPerDay: 2 };
      expect(put.json()).toMatchObject({ settings: expected });
      expect((await get('/api/settings')).json()).toMatchObject({ settings: expected });
    }
  );

  it('PUT /following writes the list and nothing else', async () => {
    await send('PUT', '/api/settings', { maxTradesPerDay: 1, maxLossPct: 20 });

    const put = await send('PUT', '/api/settings/following', { followedCallerIds: [callerIdOf('demon')] });

    expect(put.statusCode).toBe(200);
    const expected = { followedCallerIds: [callerIdOf('demon')], maxTradesPerDay: 1, maxLossPct: 20 };
    expect(put.json()).toMatchObject({ settings: expected });
    expect((await get('/api/settings')).json()).toMatchObject({ settings: expected });
  });

  it('PUT /following refuses a body without a list, and other settings', async () => {
    await send('PUT', '/api/settings/following', { followedCallerIds: [callerIdOf('demon')] });
    for (const body of [{}, { followedCallerIds: callerIdOf('demon') }, { followedCallerIds: ['demon'] }, { followedCallerIds: [], maxTradesPerDay: 9 }]) {
      expect((await send('PUT', '/api/settings/following', body)).statusCode).toBe(400);
    }
    expect((await get('/api/settings')).json()).toMatchObject({ settings: { followedCallerIds: [callerIdOf('demon')] } });
  });
});

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

/** Two trades waiting for approval, behind `newer` decisions made after them. */
function seedWaitingBehind(newer: number): void {
  const at = (minute: number): string => new Date(Date.UTC(2026, 6, 14, 14, minute)).toISOString();
  for (const n of [1, 2]) {
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture(`waiting-${n}`, { at: at(n), kind: 'pending_approval', reason: `waiting ${n}` })
    );
  }
  for (let n = 0; n < newer; n += 1) {
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture(`newer-${n}`, { at: at(10 + n), kind: 'risk_rejected' }));
  }
}

describe('GET /api/decisions', () => {
  it('returns the caller\u2019s decisions newest-first', async () => {
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('older', { at: '2026-07-14T10:00:00.000Z' }));
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('newer', { at: '2026-07-14T12:00:00.000Z' }));

    const response = await get('/api/decisions');
    expect(response.statusCode).toBe(200);

    const { decisions } = response.json() as { decisions: Decision[] };
    expect(decisions.map((d) => d.messageId)).toEqual(['newer', 'older']);
  });

  it('honours ?limit= and rejects invalid limits', async () => {
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('one', { at: '2026-07-14T10:00:00.000Z' }));
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('two', { at: '2026-07-14T11:00:00.000Z' }));

    const limited = await get('/api/decisions?limit=1');
    expect((limited.json() as { decisions: Decision[] }).decisions).toHaveLength(1);
    expect((await get('/api/decisions?limit=zero')).statusCode).toBe(400);
  });

  it('returns an empty feed for a user who has never traded', async () => {
    expect((await get('/api/decisions')).json()).toEqual({ decisions: [] });
  });

  it('always includes every trade waiting for approval, however old', async () => {
    seedWaitingBehind(60);

    const { decisions } = (await get('/api/decisions?limit=50')).json() as { decisions: Decision[] };

    expect(decisions).toHaveLength(52);
    expect(decisions.slice(-2).map((d) => d.messageId)).toEqual(['waiting-2', 'waiting-1']);
  });

  it('keeps showing an old waiting trade once it is answered, so its outcome is seen', async () => {
    seedWaitingBehind(60);

    await send('POST', '/api/trades/waiting-1/reject', {});

    const { decisions } = (await get('/api/decisions')).json() as { decisions: Decision[] };
    expect(decisions.find((d) => d.messageId === 'waiting-1')?.kind).toBe('rejected');
  });
});

describe('GET /api/callouts', () => {
  it('attaches the caller\u2019s outcome to each shared callout', async () => {
    harness.db.seedCallout(calloutFixture('msg-acted', '2026-07-15T14:30:00.000Z'));
    harness.db.seedCallout(calloutFixture('msg-untouched', '2026-07-15T14:00:00.000Z'));
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('msg-acted'));

    const response = await get('/api/callouts');
    expect(response.statusCode).toBe(200);

    const { callouts } = response.json() as {
      callouts: Array<{ messageId: string; decision: { kind: string } | null }>;
    };
    expect(callouts.map((c) => c.messageId)).toEqual(['msg-acted', 'msg-untouched']);
    expect(callouts[0]!.decision).toMatchObject({ kind: 'submitted' });
    // Nothing acted on it for this user, and there is no "backfill" concept:
    // the callout is simply in the feed with no decision.
    expect(callouts[1]!.decision).toBeNull();
  });

  // The 60s dashboard poll usually finds nothing new; the etag handshake makes
  // those polls cost a header instead of 100 messages of body.
  it('revalidates with 304 + empty body when nothing changed', async () => {
    harness.db.seedCallout(calloutFixture('msg-1', '2026-07-15T14:30:00.000Z'));

    const first = await get('/api/callouts');
    expect(first.statusCode).toBe(200);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();

    const unchanged = await harness.as(TOKEN, {
      method: 'GET',
      url: '/api/callouts',
      headers: { 'if-none-match': etag },
    });
    expect(unchanged.statusCode).toBe(304);
    expect(unchanged.body).toBe('');

    // New content = new etag = full body again.
    harness.db.seedCallout(calloutFixture('msg-2', '2026-07-15T15:00:00.000Z'));
    const changed = await harness.as(TOKEN, {
      method: 'GET',
      url: '/api/callouts',
      headers: { 'if-none-match': etag },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
  });

  it('a 304 reads no message or trade rows', async () => {
    harness.db.seedCallout(calloutFixture('msg-1', '2026-07-15T14:30:00.000Z'));
    const etag = (await get('/api/callouts')).headers.etag as string;
    const listCallouts = vi.spyOn(harness.db, 'listCallouts');
    harness.db.calls.length = 0;

    const unchanged = await harness.as(TOKEN, {
      method: 'GET',
      url: '/api/callouts',
      headers: { 'if-none-match': etag },
    });
    expect(unchanged.statusCode).toBe(304);
    expect(listCallouts).not.toHaveBeenCalled();
    expect(harness.db.calls.map((call) => call.method)).toEqual(['feedVersion']);
  });

  it('the etag moves with the caller\u2019s own decisions only', async () => {
    const OTHER = { id: 'user-2', email: 'other@example.com' };
    harness.db.addUser(OTHER, 'other-token');
    harness.db.seedCallout(calloutFixture('msg-1', '2026-07-15T14:30:00.000Z'));
    const etag = (await get('/api/callouts')).headers.etag as string;

    // Same shared rows, different user: never a 304 off someone else's page.
    const theirs = await harness.as('other-token', {
      method: 'GET',
      url: '/api/callouts',
      headers: { 'if-none-match': etag },
    });
    expect(theirs.statusCode).toBe(200);

    harness.db.seedDecision(firstAccountId(OTHER.id), decisionFixture('msg-1'));
    const revalidate = () =>
      harness.as(TOKEN, { method: 'GET', url: '/api/callouts', headers: { 'if-none-match': etag } });
    expect((await revalidate()).statusCode).toBe(304);

    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('msg-1'));
    const changed = await revalidate();
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ callouts: [{ decision: { kind: 'submitted' } }] });
  });
});

describe('GET /api/callers', () => {
  it('returns the shared Caller roster', async () => {
    await harness.db.upsertCaller({
      authorId: 'author-001',
      displayName: 'Demon Alerts',
      avatarUrl: 'https://cdn.discordapp.com/avatars/author-001/abc.png',
      lastSeenAt: '2026-07-15T14:30:00.000Z',
    });

    const response = await get('/api/callers');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      callers: [
        {
          id: callerIdOf('author-001'),
          authorId: 'author-001',
          displayName: 'Demon Alerts',
          avatarUrl: 'https://cdn.discordapp.com/avatars/author-001/abc.png',
          lastSeenAt: '2026-07-15T14:30:00.000Z',
        },
      ],
    });
  });

  it('is rejected without a bearer token like every other private route', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/callers' });
    expect(response.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Book
// ---------------------------------------------------------------------------

describe('GET /api/book', () => {
  const tracked = (messageId: string, closedAt: string | null) =>
    harness.db.openTrackedCallout({
      messageId,
      authorId: 'harvey',
      ticker: 'SPY',
      option: { optionType: 'call', strike: 680, expiration: '2026-12-18' },
      entryPrice: 1,
      nominalQty: 50,
      openedAt: '2026-10-01T14:00:00.000Z',
      closedAt,
      closedBy: closedAt === null ? null : 'caller_exit',
      exitPrice: closedAt === null ? null : 2,
      lastMark: 1.5,
      lastMarkAt: '2026-10-01T15:00:00.000Z',
      highestPct: 50,
      highestPrice: 1.5,
      ladder: [],
      fills: closedAt === null ? [] : [{ at: closedAt, qty: 50, price: 2, pctGain: 100, source: 'caller', messageId: 'x' }],
      result: closedAt === null ? null : 'win',
    });

  beforeEach(() => {
    vi.useFakeTimers();
    // Wednesday 2026-10-21 10:00 ET.
    vi.setSystemTime(new Date('2026-10-21T14:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('returns open positions with derived numbers and the period\u2019s closed ones', async () => {
    await tracked('open-1', null);
    await tracked('closed-today', '2026-10-21T13:50:00.000Z');
    await tracked('closed-monday', '2026-10-19T19:00:00.000Z');
    await tracked('closed-last-week', '2026-10-15T19:00:00.000Z');

    const today = await get('/api/book');
    expect(today.statusCode).toBe(200);
    expect(today.json()).toMatchObject({ period: 'today', today: '2026-10-21' });
    expect(today.json().open.map((p: { messageId: string }) => p.messageId)).toEqual(['open-1']);
    expect(today.json().open[0]).toMatchObject({
      remainingQty: 50,
      realizedPnl: 0,
      unrealizedPnl: 2500,
      pctNow: 50,
      decision: null,
    });
    expect(today.json().closed.map((p: { messageId: string }) => p.messageId)).toEqual(['closed-today']);
    expect(today.json().closed[0]).toMatchObject({ realizedPnl: 5000, unrealizedPnl: null, decision: null });

    const week = await get('/api/book?period=week');
    expect(week.json().closed.map((p: { messageId: string }) => p.messageId)).toEqual([
      'closed-today',
      'closed-monday',
    ]);

    const all = await get('/api/book?period=all');
    expect(all.json().closed).toHaveLength(3);
  });

  it('rejects an unknown period', async () => {
    expect((await get('/api/book?period=year')).statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Portfolio / performance
// ---------------------------------------------------------------------------

describe('GET /api/trades/performance', () => {
  // Broker data serves only with a stored connection of record.
  beforeEach(() => {
    harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
  });

  it('409s instead of serving when no stored connection exists', async () => {
    await harness.db.deleteBrokerTokens(ACCOUNT_ID);
    harness.configureBroker(ACCOUNT_ID, {
      connected: true,
      positions: [equityPosition('AAPL', 10)],
    });

    const response = await get('/api/trades/performance');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: 'Robinhood is not connected' });
  });

  it('joins open positions with the caller\u2019s submitted orders and live quotes', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      positions: [equityPosition('AAPL', 10), optionPosition('QQQ', 'put', 710, '2026-06-08', 2)],
      equityMark: 165,
      optionMark: 1.94,
    });

    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('eq', {
        order: {
          symbol: 'AAPL',
          side: 'buy',
          assetType: 'equity',
          quantity: 10,
          orderType: 'limit',
          limitPrice: 150,
          option: null,
          orderId: 'eq-001',
          status: 'queued',
        },
      })
    );
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('opt', {
        ticker: 'QQQ',
        order: {
          symbol: 'QQQ',
          side: 'buy',
          assetType: 'option',
          quantity: 2,
          orderType: 'limit',
          limitPrice: 0.97,
          option: { optionType: 'put', strike: 710, expiration: '2026-06-08' },
          orderId: 'opt-001',
          status: 'queued',
        },
      })
    );

    const response = await get('/api/trades/performance');
    expect(response.statusCode).toBe(200);

    const { positions } = response.json() as {
      positions: Array<{ symbol: string; entryPrice: number; currentPrice: number; pctChange: number }>;
    };
    expect(positions).toHaveLength(2);

    const equity = positions.find((p) => p.symbol === 'AAPL')!;
    expect(equity.entryPrice).toBe(150);
    expect(equity.currentPrice).toBe(165);
    expect(equity.pctChange).toBeCloseTo(10);

    const option = positions.find((p) => p.symbol === 'QQQ')!;
    expect(option.entryPrice).toBe(0.97);
    expect(option.pctChange).toBeCloseTo(100);
  });

  it('entry price comes from the buy even when a sell decision is newer', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      positions: [equityPosition('AAPL', 5)],
      equityMark: 165,
    });

    const equityOrder = (side: 'buy' | 'sell', limitPrice: number) => ({
      symbol: 'AAPL',
      side,
      assetType: 'equity' as const,
      quantity: 5,
      orderType: 'limit' as const,
      limitPrice,
      option: null,
      orderId: `eq-${side}`,
      status: 'queued',
    });
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('buy', { at: '2026-07-14T14:00:00.000Z', order: equityOrder('buy', 150) })
    );
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('trim', { at: '2026-07-14T15:00:00.000Z', order: equityOrder('sell', 160) })
    );

    const { positions } = (await get('/api/trades/performance')).json() as {
      positions: Array<{ symbol: string; entryPrice: number }>;
    };
    expect(positions.find((p) => p.symbol === 'AAPL')!.entryPrice).toBe(150);
  });

  it('prefers the broker-reported cost basis over the submitted limit price', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      // The position row's average cost must beat the limit.
      positions: [
        equityPosition('AAPL', 10, 148.5),
        optionPosition('QQQ', 'put', 710, '2026-06-08', 2),
      ],
      equityMark: 165,
      optionMark: 1.94,
      orders: [
        {
          orderId: 'opt-fill-1',
          instrument: {
            kind: 'option',
            symbol: 'QQQ',
            optionType: 'put',
            strike: 710,
            expiration: '2026-06-08',
          },
          side: 'buy',
          status: 'filled',
          fillPrice: 0.92,
          quantity: 2,
          createdAt: '2026-07-14T14:00:00.000Z',
        },
      ],
    });

    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('eq', {
        order: {
          symbol: 'AAPL',
          side: 'buy',
          assetType: 'equity',
          quantity: 10,
          orderType: 'limit',
          limitPrice: 150,
          option: null,
          orderId: 'eq-001',
          status: 'queued',
        },
      })
    );
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('opt', {
        ticker: 'QQQ',
        order: {
          symbol: 'QQQ',
          side: 'buy',
          assetType: 'option',
          quantity: 2,
          orderType: 'limit',
          limitPrice: 0.97,
          option: { optionType: 'put', strike: 710, expiration: '2026-06-08' },
          orderId: 'opt-001',
          status: 'queued',
        },
      })
    );

    const { positions } = (await get('/api/trades/performance')).json() as {
      positions: Array<{ symbol: string; entryPrice: number; pctChange: number }>;
    };

    const equity = positions.find((p) => p.symbol === 'AAPL')!;
    expect(equity.entryPrice).toBe(148.5);
    expect(equity.pctChange).toBeCloseTo(((165 - 148.5) / 148.5) * 100);

    const option = positions.find((p) => p.symbol === 'QQQ')!;
    expect(option.entryPrice).toBe(0.92);
    expect(option.pctChange).toBeCloseTo(((1.94 - 0.92) / 0.92) * 100);
  });

  // The misread Max Loss had: above 5x the fill, a fill the order history
  // reports as 159 was taken as the entry, and a +403% position showed -95%.
  it("prices an option from the account's own ledger lot, not from order history", async () => {
    const contract = { optionType: 'call', strike: 772, expiration: '2026-10-21' } as const;
    harness.configureBroker(ACCOUNT_ID, {
      positions: [optionPosition('SPY', 'call', 772, '2026-10-21', 2)],
      optionMark: 8,
      orders: [
        {
          orderId: 'opt-001',
          instrument: { kind: 'option', symbol: 'SPY', ...contract },
          side: 'buy',
          status: 'filled',
          fillPrice: 159,
          quantity: 2,
          createdAt: '2026-07-14T14:00:00.000Z',
        },
      ],
    });
    // A filled buy whose message names its Caller is a ledger lot.
    harness.db.seedMessage({ messageId: 'lot', sentAt: '2026-07-14T14:00:00.000Z' });
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('lot', {
        ticker: 'SPY',
        order: {
          symbol: 'SPY',
          side: 'buy',
          assetType: 'option',
          quantity: 2,
          orderType: 'limit',
          limitPrice: 1.6,
          option: contract,
          orderId: 'opt-001',
          status: 'filled',
          averageFillPrice: 1.59,
        },
      })
    );

    const { positions } = (await get('/api/trades/performance')).json() as {
      positions: Array<{ symbol: string; entryPrice: number; pctChange: number }>;
    };

    const option = positions.find((p) => p.symbol === 'SPY')!;
    expect(option.entryPrice).toBe(1.59);
    expect(option.pctChange).toBeCloseTo(((8 - 1.59) / 1.59) * 100);
  });

  it('still answers when the ledger lots cannot be read, pricing options from order history', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      positions: [equityPosition('AAPL', 10, 100), optionPosition('SPY', 'call', 772, '2026-10-21', 2)],
      equityMark: 110,
      optionMark: 1.5,
      orders: [
        {
          orderId: 'opt-001',
          instrument: { kind: 'option', symbol: 'SPY', optionType: 'call', strike: 772, expiration: '2026-10-21' },
          side: 'buy',
          status: 'filled',
          fillPrice: 159,
          quantity: 2,
          createdAt: '2026-07-14T14:00:00.000Z',
        },
      ],
    });
    vi.spyOn(harness.db, 'listOpenOptionLots').mockRejectedValueOnce(new Error('db down'));

    const response = await get('/api/trades/performance');

    expect(response.statusCode).toBe(200);
    const { positions } = response.json() as {
      positions: Array<{ symbol: string; entryPrice: number; pctChange: number }>;
    };
    expect(positions.find((p) => p.symbol === 'AAPL')).toMatchObject({ entryPrice: 100, currentPrice: 110 });
    expect(positions.find((p) => p.symbol === 'SPY')).toMatchObject({ entryPrice: 1.59, currentPrice: 1.5 });
  });

  // Paid 1.59 on a 1.60 limit, now worth 8.00: order history reports the fill
  // per contract (159), and 159 / 8.00 is under the mark's own 20x test. No
  // message names the buy's Caller, so it is no ledger lot and the entry is
  // rebuilt from that history.
  it("reads a per-contract fill of the system's own limit buy as the premium it was", async () => {
    const option = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    harness.configureBroker(ACCOUNT_ID, {
      positions: [optionPosition('QQQ', option.optionType, option.strike, option.expiration, 2)],
      optionMark: 8,
      orders: [
        {
          orderId: 'opt-001',
          instrument: { kind: 'option', symbol: 'QQQ', ...option },
          side: 'buy',
          status: 'filled',
          fillPrice: 159,
          quantity: 2,
          createdAt: '2026-07-14T14:00:00.000Z',
        },
      ],
    });
    harness.db.seedDecision(
      ACCOUNT_ID,
      decisionFixture('opt', {
        ticker: 'QQQ',
        order: {
          symbol: 'QQQ',
          side: 'buy',
          assetType: 'option',
          quantity: 2,
          orderType: 'limit',
          limitPrice: 1.6,
          option,
          orderId: 'opt-001',
          status: 'filled',
        },
      })
    );

    const { positions } = (await get('/api/trades/performance')).json() as {
      positions: Array<{ symbol: string; entryPrice: number; pctChange: number }>;
    };

    expect(positions).toHaveLength(1);
    expect(positions[0]!.entryPrice).toBeCloseTo(1.59);
    expect(positions[0]!.pctChange).toBeCloseTo(((8 - 1.59) / 1.59) * 100);
  });

  it('returns a clear error payload when Robinhood MCP is unavailable', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      overrides: {
        getPositions: vi.fn().mockRejectedValue(new Error('MCP transport closed')),
      },
    });

    const response = await get('/api/trades/performance');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'Robinhood did not answer. Its figures come back on their own once it does.' });
  });
});

describe('GET /api/portfolio', () => {
  beforeEach(() => {
    harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
  });

  // The regression this guards: the broker_connections row was removed but a
  // warm in-memory session kept feeding the dashboard that user's account.
  it('409s and evicts the stale warm session when the stored connection is gone', async () => {
    await harness.db.deleteBrokerTokens(ACCOUNT_ID);
    harness.configureBroker(ACCOUNT_ID, { connected: true, portfolioValueUsd: 25_431.5 });
    harness.brokerFor(ACCOUNT_ID);

    const response = await get('/api/portfolio');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: 'Robinhood is not connected' });
    expect(harness.brokers.existing(ACCOUNT_ID)).toBeUndefined();
  });

  it('returns portfolio value and counts only open positions', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      portfolioValueUsd: 25_431.5,
      positions: [
        equityPosition('AAPL', 10),
        equityPosition('MSFT', 0), // closed — not counted
        optionPosition('QQQ', 'put', 710, '2026-06-08', 2),
      ],
    });

    const response = await get('/api/portfolio');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ portfolioValueUsd: 25_431.5, openPositions: 2 });
  });

  it('returns 503 when Robinhood MCP is unavailable', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      overrides: {
        getAccount: vi.fn().mockRejectedValue(new Error('MCP transport closed')),
      },
    });

    const response = await get('/api/portfolio');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'Robinhood did not answer. Its figures come back on their own once it does.' });
  });

  it('tells an Alpaca account the broker is busy, and never that Robinhood failed', async () => {
    harness = makeHarness({ adapters: ['robinhood', 'alpaca'] });
    harness.db.addUser(USER, TOKEN);
    const paper = fakeAlpacaPaperAccount('paper-1', USER.id);
    harness.db.addAccount(paper, { select: true });
    harness.configureBroker(paper.id, {
      overrides: {
        getAccount: vi.fn().mockRejectedValue(new BrokerBusyError()),
        getPositions: vi.fn().mockRejectedValue(new BrokerBusyError()),
      },
    });

    const portfolio = await get('/api/portfolio');
    const performance = await get('/api/trades/performance');

    expect(portfolio.statusCode).toBe(429);
    expect(performance.statusCode).toBe(429);
    expect(portfolio.json()).toEqual({ error: 'the broker is busy' });
    expect(performance.json()).toEqual({ error: 'the broker is busy' });
    expect(portfolio.body.toLowerCase()).not.toContain('robinhood');
    expect(performance.body.toLowerCase()).not.toContain('robinhood');
  });

  it('does not call an Alpaca outage a Robinhood failure', async () => {
    harness = makeHarness({ adapters: ['robinhood', 'alpaca'] });
    harness.db.addUser(USER, TOKEN);
    const paper = fakeAlpacaPaperAccount('paper-1', USER.id);
    harness.db.addAccount(paper, { select: true });
    harness.configureBroker(paper.id, {
      overrides: {
        getAccount: vi.fn().mockRejectedValue(new Error('Alpaca failed the account read (HTTP 500)')),
      },
    });

    const response = await get('/api/portfolio');
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatch(/did not answer/);
    expect(response.body.toLowerCase()).not.toContain('robinhood');
  });
});

// ---------------------------------------------------------------------------
// Robinhood connection
// ---------------------------------------------------------------------------

describe('/api/broker', () => {
  it('status reports the pending auth URL while disconnected', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      authUrl: 'https://robinhood.com/mcp/trading?state=abc',
      authPending: true,
    });
    harness.brokerFor(ACCOUNT_ID); // the registry only reports sessions that exist

    const response = await get('/api/broker/status');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      connected: false,
      authUrl: 'https://robinhood.com/mcp/trading?state=abc',
    });
  });

  it('status reports no session before the user has ever connected', async () => {
    expect((await get('/api/broker/status')).json()).toMatchObject({
      connected: false,
      authUrl: null,
      tokenState: 'missing',
      executionMode: 'approval',
    });
  });

  it('status reports the stored database connection when no live session exists', async () => {
    // Fresh process: tokens in broker_connections, nothing in the registry.
    harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
    expect((await get('/api/broker/status')).json()).toMatchObject({
      connected: true,
      tokenState: 'valid',
    });

    // Refresh-only material still counts: the SDK refreshes on connect.
    harness = makeHarness();
    harness.db.addUser(USER, TOKEN);
    harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('', 'refresh-token'));
    expect((await get('/api/broker/status')).json()).toMatchObject({
      connected: true,
      tokenState: 'refreshable',
    });
  });

  it('status reports disconnected and evicts the warm session when the row is gone', async () => {
    // A session that outlived its broker_connections row (operator reset,
    // disconnect made elsewhere) must not keep the dashboard looking healthy.
    harness.configureBroker(ACCOUNT_ID, { connected: true });
    harness.brokerFor(ACCOUNT_ID);

    const response = await get('/api/broker/status');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ connected: false, tokenState: 'missing' });
    expect(harness.brokers.existing(ACCOUNT_ID)).toBeUndefined();
  });

  it('status leaves a pending OAuth session alone even though no tokens are stored', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      connected: false,
      authPending: true,
      authUrl: 'https://robinhood.com/mcp/trading?state=abc',
    });
    harness.brokerFor(ACCOUNT_ID);

    const response = await get('/api/broker/status');
    expect(response.json()).toMatchObject({
      connected: false,
      authUrl: 'https://robinhood.com/mcp/trading?state=abc',
    });
    expect(harness.brokers.existing(ACCOUNT_ID)).toBeDefined();
  });

  it('connect with force tears down the current session and starts fresh', async () => {
    harness.configureBroker(ACCOUNT_ID, { connected: true });
    const before = harness.brokerFor(ACCOUNT_ID);

    const response = await send('POST', '/api/broker/connect', { force: true });

    expect(response.statusCode).toBe(200);
    expect(harness.brokers.existing(ACCOUNT_ID)).toBeDefined();
    expect(harness.brokers.existing(ACCOUNT_ID)).not.toBe(before);
  });

  it('connect 400s on a malformed force flag', async () => {
    expect((await send('POST', '/api/broker/connect', { force: 'yes' })).statusCode).toBe(400);
  });

  it('connect returns the authorization URL to open', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      authUrl: 'https://robinhood.com/mcp/trading?state=abc',
    });

    const response = await send('POST', '/api/broker/connect', {});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      connected: false,
      authUrl: 'https://robinhood.com/mcp/trading?state=abc',
    });
  });

  it('connect short-circuits when the session is already live', async () => {
    harness.configureBroker(ACCOUNT_ID, { connected: true });

    const response = await send('POST', '/api/broker/connect', {});
    expect(response.json()).toEqual({ connected: true, authUrl: null });
  });

  it('callback extracts code and state from the pasted redirect URL', async () => {
    harness.configureBroker(ACCOUNT_ID, { authPending: true });
    const broker = harness.brokerFor(ACCOUNT_ID);

    const response = await send('POST', '/api/broker/callback', {
      redirectUrl: '  http://127.0.0.1:8788/oauth/callback?code=the-code&state=the-state ',
    });

    expect(response.statusCode).toBe(200);
    expect(broker.session.submitAuthCode).toHaveBeenCalledWith('the-code', 'the-state');
  });

  it('callback 400s on an unparseable URL and on a URL without a code', async () => {
    harness.configureBroker(ACCOUNT_ID, { authPending: true });
    harness.brokerFor(ACCOUNT_ID);

    expect((await send('POST', '/api/broker/callback', { redirectUrl: 'not a url' })).statusCode).toBe(400);
    expect(
      (
        await send('POST', '/api/broker/callback', {
          redirectUrl: 'http://127.0.0.1:8788/oauth/callback?state=x',
        })
      ).statusCode
    ).toBe(400);
    expect((await send('POST', '/api/broker/callback', { wrong: 'shape' })).statusCode).toBe(400);
  });

  it('callback 409s when no auth is pending', async () => {
    const url = 'http://127.0.0.1:8788/oauth/callback?code=x&state=y';
    expect((await send('POST', '/api/broker/callback', { redirectUrl: url })).statusCode).toBe(409);

    harness.configureBroker(ACCOUNT_ID, { authPending: false });
    harness.brokerFor(ACCOUNT_ID);
    expect((await send('POST', '/api/broker/callback', { redirectUrl: url })).statusCode).toBe(409);
  });

  // Staging runs read_only with a public website: a login from there would
  // take the account's one Robinhood agent slot away from production.
  it('connect and callback 409 on a read_only deployment and never reach Robinhood', async () => {
    harness = makeHarness({ executionMode: 'read_only' });
    harness.db.addUser(USER, TOKEN);
    // A session that would otherwise hand out an auth URL and accept the code.
    harness.configureBroker(ACCOUNT_ID, {
      authUrl: 'https://robinhood.com/mcp/trading?state=abc',
      authPending: true,
    });
    const broker = harness.brokerFor(ACCOUNT_ID);

    const connect = await send('POST', '/api/broker/connect', { force: true });
    expect(connect.statusCode).toBe(409);
    expect((connect.json() as { error: string }).error).toContain(
      'cannot be connected from this environment'
    );
    expect(broker.session.ensureConnected).not.toHaveBeenCalled();
    expect(harness.brokers.existing(ACCOUNT_ID)).toBe(broker);

    const callback = await send('POST', '/api/broker/callback', {
      redirectUrl: 'http://127.0.0.1:8788/oauth/callback?code=x&state=y',
    });
    expect(callback.statusCode).toBe(409);
    expect(broker.session.submitAuthCode).not.toHaveBeenCalled();
  });

  it('disconnect drops the stored tokens and the live session', async () => {
    harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('abc'));
    harness.brokerFor(ACCOUNT_ID);

    const response = await send('POST', '/api/broker/disconnect', {});
    expect(response.statusCode).toBe(200);
    expect(await harness.db.getBrokerTokens(ACCOUNT_ID)).toBeNull();
    expect(harness.brokers.existing(ACCOUNT_ID)).toBeUndefined();
  });

  // The banner polls status on every page and the dashboard polls portfolio:
  // neither may cost a token-row read + decrypt per poll, and neither may
  // outlive the row.
  describe('polling', () => {
    const CONNECTION_CHECK_MS = 60_000;
    const reads = (method: string): number =>
      harness.db.calls.filter((call) => call.method === method).length;

    afterEach(() => {
      vi.useRealTimers();
    });

    const connect = () => {
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      harness.configureBroker(ACCOUNT_ID, { connected: true, portfolioValueUsd: 25_431.5 });
    };

    it('repeat polls read the row once', async () => {
      connect();
      for (let i = 0; i < 3; i++) {
        expect((await get('/api/broker/status')).json()).toMatchObject({ connected: true });
        expect((await get('/api/portfolio')).statusCode).toBe(200);
      }
      expect(reads('getBrokerTokens')).toBe(1);
    });

    it('a disconnect shows on the very next poll', async () => {
      connect();
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: true });
      expect((await get('/api/portfolio')).statusCode).toBe(200);

      await send('POST', '/api/broker/disconnect', {});
      expect((await get('/api/broker/status')).json()).toMatchObject({
        connected: false,
        tokenState: 'missing',
      });
      expect((await get('/api/portfolio')).statusCode).toBe(409);
    });

    it('a disconnect shows on the next poll even with no warm session to drop', async () => {
      // Fresh process: the row is known, nothing in the registry changes.
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: true });

      await send('POST', '/api/broker/disconnect', {});
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: false });
    });

    it('a finished OAuth flow shows on the next poll without a new session object', async () => {
      harness.configureBroker(ACCOUNT_ID, { authPending: true, authUrl: 'https://robinhood.com/a' });
      const broker = harness.brokerFor(ACCOUNT_ID);
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: false });
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: false });
      expect(reads('getBrokerTokens')).toBe(1);

      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      vi.mocked(broker.session.isAuthPending).mockReturnValue(false);
      vi.mocked(broker.session.isConnected).mockReturnValue(true);
      expect((await get('/api/broker/status')).json()).toMatchObject({
        connected: true,
        tokenState: 'valid',
      });
      expect((await get('/api/portfolio')).statusCode).toBe(200);
    });

    it('a row removed out of process stops serving after the connection check', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      connect();
      expect((await get('/api/portfolio')).statusCode).toBe(200);

      // auth:reset deletes the row from another process; the registry never hears of it.
      await harness.db.deleteBrokerTokens(ACCOUNT_ID);
      vi.advanceTimersByTime(CONNECTION_CHECK_MS);
      expect((await get('/api/portfolio')).statusCode).toBe(409);
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: false });
      expect(harness.brokers.existing(ACCOUNT_ID)).toBeUndefined();
    });

    it('the connection check alone does not re-read an unchanged row', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      connect();
      await get('/api/broker/status');
      vi.advanceTimersByTime(CONNECTION_CHECK_MS);
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: true });
      expect(reads('getBrokerTokens')).toBe(1);
    });

    it('a failed row read is not cached', async () => {
      connect();
      vi.spyOn(harness.db, 'getBrokerTokens').mockRejectedValueOnce(new Error('db down'));
      expect((await get('/api/broker/status')).statusCode).toBe(500);
      expect((await get('/api/broker/status')).json()).toMatchObject({ connected: true });
    });

    // Operators pause trading by editing users.execution_mode in SQL.
    it('status reports an execution mode edited straight in the database', async () => {
      expect((await get('/api/broker/status')).json()).toMatchObject({ executionMode: 'approval' });
      harness.db.seedSettings(ACCOUNT_ID, { executionMode: 'immediate' });
      expect((await get('/api/broker/status')).json()).toMatchObject({ executionMode: 'immediate' });
    });
  });
});

// ---------------------------------------------------------------------------
// SSE stream
// ---------------------------------------------------------------------------

describe('GET /api/stream', () => {
  // inject() can't consume a never-ending hijacked stream, so listen on an
  // ephemeral port and read real SSE frames over http.
  it('streams a decisions snapshot, live pushes, and performance frames', async () => {
    harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('seed', { reason: 'seed' }));

    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = harness.app.server.address() as { port: number };
    const abort = new AbortController();

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: abort.signal,
        headers: { origin: 'http://localhost:3001', authorization: `Bearer ${TOKEN}` },
      });
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:3001');

      const reader = response.body!.getReader();
      let buffer = '';
      const readUntil = async (predicate: (text: string) => boolean): Promise<void> => {
        while (!predicate(buffer)) {
          const { value, done } = await reader.read();
          if (done) throw new Error('stream ended early');
          buffer += new TextDecoder().decode(value);
        }
      };

      // Snapshot + first performance frame arrive on connect.
      await readUntil((t) => t.includes('event: decisions') && t.includes('event: performance'));
      expect(buffer).toContain('"reason":"seed"');
      expect(buffer).toContain('"positions":[]');

      // A new decision pushes a fresh decisions frame.
      harness.db.seedDecision(ACCOUNT_ID, decisionFixture('live', { reason: 'live-push' }));
      harness.events.emitDecision(ACCOUNT_ID, decisionFixture('live', { reason: 'live-push' }));
      await readUntil((t) => t.includes('"reason":"live-push"'));

      // Lifecycle stage events are forwarded as `stage` frames.
      harness.events.emitStage(ACCOUNT_ID, {
        messageId: 'msg-live',
        ticker: 'AAPL',
        stage: 'executing',
      });
      await readUntil((t) => t.includes('event: stage') && t.includes('"stage":"executing"'));
    } finally {
      abort.abort();
      await harness.app.close();
    }
  }, 10_000);

  it('says an Alpaca 429 is the broker being busy, then delivers the next positions read', async () => {
    harness = makeHarness({ adapters: ['robinhood', 'alpaca'] });
    harness.db.addUser(USER, TOKEN);
    const paper = fakeAlpacaPaperAccount('paper-1', USER.id);
    harness.db.addAccount(paper, { select: true });
    let reads = 0;
    harness.configureBroker(paper.id, {
      overrides: {
        getPositions: vi.fn(async () => {
          reads += 1;
          if (reads === 1) throw new BrokerBusyError();
          return [equityPosition('AAPL', 2)];
        }),
      },
    });

    const SSE_TICK_MS = 5_000;
    process.env.SSE_PERFORMANCE_INTERVAL_MS = String(SSE_TICK_MS);
    process.env.BROKER_LIVE_QUOTES_INTERVAL_MS = String(SSE_TICK_MS);
    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = harness.app.server.address() as { port: number };
    const abort = new AbortController();

    try {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: abort.signal,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const reader = response.body!.getReader();
      let buffer = '';
      const readUntil = async (predicate: (text: string) => boolean): Promise<void> => {
        while (!predicate(buffer)) {
          const { value, done } = await reader.read();
          if (done) throw new Error('stream ended early');
          buffer += new TextDecoder().decode(value);
        }
      };

      await readUntil((text) => text.includes('the broker is busy'));
      expect(buffer).toContain('"positions":null');
      expect(buffer.toLowerCase()).not.toContain('robinhood');

      await vi.advanceTimersByTimeAsync(SSE_TICK_MS);
      await readUntil(
        (text) => text.includes('"symbol":"AAPL"') && text.includes('"error":null')
      );
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
      delete process.env.SSE_PERFORMANCE_INTERVAL_MS;
      delete process.env.BROKER_LIVE_QUOTES_INTERVAL_MS;
      abort.abort();
      await harness.app.close();
    }
  }, 15_000);

  it('logs a failed stream write and the next connection still delivers decisions', async () => {
    harness.db.seedDecision(ACCOUNT_ID, decisionFixture('seed', { reason: 'after-reconnect' }));
    let stream: ServerResponse | undefined;
    harness.app.addHook('onRequest', async (_request, reply) => {
      stream = reply.raw;
    });
    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = harness.app.server.address() as { port: number };
    const abort = new AbortController();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    try {
      await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: abort.signal,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const failed = stream!;
      failed.emit('error', new Error('write failed'));

      const lines = stderr.mock.calls.map(([line]) => String(line));
      expect(lines).toContainEqual(expect.stringMatching(/"live stream write failed","error":"write failed"/));
      expect(failed.writableEnded).toBe(true);

      abort.abort();
      const again = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: again.signal,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const reader = response.body!.getReader();
      let buffer = '';
      while (!buffer.includes('after-reconnect')) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended early');
        buffer += new TextDecoder().decode(value);
      }
      expect(buffer).toContain('event: decisions');
      again.abort();
    } finally {
      stderr.mockRestore();
      abort.abort();
      await harness.app.close();
    }
  }, 10_000);

  // The stale-data regression over SSE: with no stored connection the first
  // performance frame must be the not-connected error, never account data
  // from a leftover warm session.
  it('performance frames report not-connected instead of serving a stale session', async () => {
    harness.configureBroker(ACCOUNT_ID, {
      connected: true,
      positions: [equityPosition('AAPL', 10)],
    });
    harness.brokerFor(ACCOUNT_ID);

    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = harness.app.server.address() as { port: number };
    const abort = new AbortController();

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: abort.signal,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const reader = response.body!.getReader();
      let buffer = '';
      while (!buffer.includes('event: performance')) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended early');
        buffer += new TextDecoder().decode(value);
      }
      expect(buffer).toContain('"error":"Robinhood is not connected"');
      expect(buffer).not.toContain('AAPL');
    } finally {
      abort.abort();
      await harness.app.close();
    }
  }, 10_000);

  it('sends every trade waiting for approval, however many decisions came after it', async () => {
    seedWaitingBehind(60);
    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = harness.app.server.address() as { port: number };
    const abort = new AbortController();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: abort.signal,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const reader = response.body!.getReader();
      let buffer = '';
      while (!/event: decisions\ndata: .*\n\n/.test(buffer)) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream ended early');
        buffer += new TextDecoder().decode(value);
      }
      expect(buffer).toContain('"reason":"waiting 1"');
      expect(buffer).toContain('"reason":"waiting 2"');
    } finally {
      abort.abort();
      await harness.app.close();
    }
  }, 10_000);

  it('ends once its session does, so a password reset closes the tabs already open', async () => {
    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = harness.app.server.address() as { port: number };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const abort = new AbortController();
    const SESSION_CHECK_MS = 60_000;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: abort.signal,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const received = response.text();

      // A check that could not be made is not a session that ended.
      vi.spyOn(harness.db, 'verifyAccessToken').mockRejectedValueOnce(new Error('db down'));
      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
      await harness.db.deleteSession(TOKEN);
      harness.events.emitStage(ACCOUNT_ID, { messageId: 'still-open', ticker: 'AAPL', stage: 'executing' });

      await vi.advanceTimersByTimeAsync(SESSION_CHECK_MS);
      expect(await received).toContain('still-open');
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    } finally {
      abort.abort();
      vi.useRealTimers();
      await harness.app.close();
    }
  }, 10_000);

  describe('performance ticks', () => {
    // setInterval is faked once the server listens, so each test fires the
    // performance timers and the 60s connection check by hand.
    const SSE_TICK_MS = 10_000;
    const BROKER_QUOTES_MS = 10_000;

    beforeEach(() => {
      process.env.SSE_PERFORMANCE_INTERVAL_MS = String(SSE_TICK_MS);
      process.env.BROKER_LIVE_QUOTES_INTERVAL_MS = String(BROKER_QUOTES_MS);
    });
    const CONNECTION_CHECK_MS = 60_000;
    const reads = (method: string): number =>
      harness.db.calls.filter((call) => call.method === method).length;

    afterEach(() => {
      vi.useRealTimers();
    });

    const openStream = async () => {
      await harness.app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = harness.app.server.address() as { port: number };
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      const abort = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/api/stream`, {
        signal: abort.signal,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      const reader = response.body!.getReader();
      let buffer = '';
      return {
        async readUntil(text: string): Promise<void> {
          while (!buffer.includes(text)) {
            const { value, done } = await reader.read();
            if (done) throw new Error('stream ended early');
            buffer += new TextDecoder().decode(value);
          }
        },
        async close(): Promise<void> {
          abort.abort();
          vi.useRealTimers();
          await harness.app.close();
        },
      };
    };

    it('a tick re-fetches only live prices; connect and decisions read history and the row', async () => {
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      let price = 150;
      harness.configureBroker(ACCOUNT_ID, {
        positions: [equityPosition('AAPL', 10)],
        equityMark: () => price++,
      });
      const stream = await openStream();
      try {
        // Connect: the decisions snapshot plus one history read and one row read.
        await stream.readUntil('"currentPrice":150');
        await stream.readUntil('event: decisions');
        expect(reads('getBrokerTokens')).toBe(1);
        expect(reads('listDecisions')).toBe(1);
        expect(reads('listDecisionsToShow')).toBe(1);

        for (const next of [151, 152, 153]) {
          await vi.advanceTimersByTimeAsync(BROKER_QUOTES_MS);
          await stream.readUntil(`"currentPrice":${next}`);
        }
        expect(markReads(harness.fakeBroker(ACCOUNT_ID), 'equity')).toHaveLength(4);
        expect(reads('getBrokerTokens')).toBe(1);
        expect(reads('listDecisions')).toBe(1);
        expect(reads('listDecisionsToShow')).toBe(1);

        // A logged decision pushes its snapshot now and re-reads both on the next tick.
        harness.db.seedDecision(ACCOUNT_ID, decisionFixture('live', { reason: 'live-push' }));
        harness.events.emitDecision(ACCOUNT_ID, decisionFixture('live', { reason: 'live-push' }));
        await stream.readUntil('"reason":"live-push"');
        await vi.advanceTimersByTimeAsync(BROKER_QUOTES_MS);
        await stream.readUntil('"currentPrice":154');
        expect(reads('getBrokerTokens')).toBe(2);
        expect(reads('listDecisions')).toBe(2);
        expect(reads('listDecisionsToShow')).toBe(2);
      } finally {
        await stream.close();
      }
    }, 30_000);

    it('a tick does not re-read the ledger lots; a logged decision does', async () => {
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      let price = 150;
      harness.configureBroker(ACCOUNT_ID, {
        positions: [equityPosition('AAPL', 10)],
        equityMark: () => price++,
      });
      const stream = await openStream();
      try {
        await stream.readUntil('"currentPrice":150');
        await vi.advanceTimersByTimeAsync(BROKER_QUOTES_MS);
        await stream.readUntil('"currentPrice":151');
        expect(reads('listOpenOptionLots')).toBe(1);

        harness.events.emitDecision(ACCOUNT_ID, decisionFixture('live', { reason: 'live-push' }));
        await vi.advanceTimersByTimeAsync(BROKER_QUOTES_MS);
        await stream.readUntil('"currentPrice":152');
        expect(reads('listOpenOptionLots')).toBe(2);
      } finally {
        await stream.close();
      }
    }, 30_000);

    it('a failed read of the ledger lots still sends the rows, and the next tick reads the lots again', async () => {
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      const contract = { optionType: 'call', strike: 772, expiration: '2026-10-21' } as const;
      harness.configureBroker(ACCOUNT_ID, {
        positions: [optionPosition('SPY', 'call', 772, '2026-10-21', 2)],
        optionMark: 8,
        orders: [
          {
            orderId: 'opt-001',
            instrument: { kind: 'option', symbol: 'SPY', ...contract },
            side: 'buy',
            status: 'filled',
            fillPrice: 159,
            quantity: 2,
            createdAt: '2026-07-14T14:00:00.000Z',
          },
        ],
      });
      harness.db.seedMessage({ messageId: 'lot', sentAt: '2026-07-14T14:00:00.000Z' });
      harness.db.seedDecision(
        ACCOUNT_ID,
        decisionFixture('lot', {
          ticker: 'SPY',
          order: {
            symbol: 'SPY',
            side: 'buy',
            assetType: 'option',
            quantity: 2,
            orderType: 'limit',
            limitPrice: 1.6,
            option: contract,
            orderId: 'opt-001',
            status: 'filled',
            averageFillPrice: 1.59,
          },
        })
      );
      const lots = vi.spyOn(harness.db, 'listOpenOptionLots').mockRejectedValueOnce(new Error('db down'));
      const stream = await openStream();
      try {
        // Without the lots the row is priced from order history, where the
        // fill is read against the buy's own limit: the same 1.59.
        await stream.readUntil('"entryPrice":1.59');
        expect(lots.mock.calls.length).toBe(1);
        harness.events.emitDecision(ACCOUNT_ID, decisionFixture('lot', { reason: 're-read-lots' }));
        await vi.advanceTimersByTimeAsync(SSE_TICK_MS);
        expect(lots.mock.calls.length).toBeGreaterThan(1);
      } finally {
        await stream.close();
      }
    }, 10_000);

    it('a disconnect stops performance data on the very next tick', async () => {
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      harness.configureBroker(ACCOUNT_ID, {
        connected: true,
        positions: [equityPosition('AAPL', 10)],
      });
      const broker = harness.fakeBroker(ACCOUNT_ID);
      const stream = await openStream();
      try {
        await stream.readUntil('"symbol":"AAPL"');

        await send('POST', '/api/broker/disconnect', {});
        await vi.advanceTimersByTimeAsync(SSE_TICK_MS);
        await stream.readUntil('"error":"Robinhood is not connected"');

        // The dropped session was never read again after the disconnect.
        expect(broker.getPositions).toHaveBeenCalledOnce();
      } finally {
        await stream.close();
      }
    }, 10_000);

    it('a row removed out of process stops performance data after the connection check', async () => {
      harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
      harness.configureBroker(ACCOUNT_ID, {
        connected: true,
        positions: [equityPosition('AAPL', 10)],
      });
      const stream = await openStream();
      try {
        await stream.readUntil('"symbol":"AAPL"');

        // auth:reset deletes the row from another process; the registry never hears of it.
        await harness.db.deleteBrokerTokens(ACCOUNT_ID);
        await vi.advanceTimersByTimeAsync(CONNECTION_CHECK_MS);
        await vi.advanceTimersByTimeAsync(SSE_TICK_MS);
        await stream.readUntil('"error":"Robinhood is not connected"');
        expect(harness.brokers.existing(ACCOUNT_ID)).toBeUndefined();
      } finally {
        await stream.close();
      }
    }, 10_000);

    it('a stream opened before connecting shows positions once Robinhood connects', async () => {
      harness.configureBroker(ACCOUNT_ID, { authPending: true });
      const stream = await openStream();
      try {
        await stream.readUntil('"error":"Robinhood is not connected"');
        await vi.advanceTimersByTimeAsync(SSE_TICK_MS);
        // A pending OAuth session is not a reason to re-read the row.
        expect(reads('getBrokerTokens')).toBe(1);

        // OAuth finishes: tokens stored and the session connected.
        harness.db.seedBrokerTokens(ACCOUNT_ID, fakeTokens('access-token'));
        harness.configureBroker(ACCOUNT_ID, {
          connected: true,
          positions: [equityPosition('AAPL', 10)],
        });
        await vi.advanceTimersByTimeAsync(SSE_TICK_MS);
        await stream.readUntil('"symbol":"AAPL"');
      } finally {
        await stream.close();
      }
    }, 10_000);
  });
});

