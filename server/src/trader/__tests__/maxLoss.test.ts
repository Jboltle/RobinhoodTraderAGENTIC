import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Decision, SubmittedOrder, TradeExecutionMode } from '../../shared/types.js';
import { TradeSettingsSchema } from '../../shared/types.js';
import { brokerStops } from '../brokerStops.js';
import { TraderEvents } from '../events.js';
import {
  EQUITY_MULTIPLIER,
  FLATTEN_RETRY_MS,
  OPTION_MULTIPLIER,
  lossBreached,
  lossEnabled,
  normalizeOptionPremium,
  resolveOptionEntry,
  sweepMaxLoss,
  weightedAverageEntry,
  type MaxLossDeps,
} from '../maxLoss.js';
import { BrokerUnavailableError } from '../broker/errors.js';
import type { BrokerOrder, OptionInstrument } from '../broker/types.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { createFakeDb, fakeAccount, fakeTokens, type FakeDb } from './fakeDb.js';
import {
  equityPosition,
  makeFakeBroker,
  makeFakeRegistry,
  optionPosition,
  placedOrders,
} from './harness.js';

const USER = 'user-1';

/** Tuesday 2026-09-08 10:30 ET — inside regular US hours. */
const RTH = new Date('2026-09-08T14:30:00.000Z');

// Broker-side stops are off unless a test turns them on for itself.
afterEach(() => {
  brokerStops.enabled = false;
});

describe('lossBreached', () => {
  const optionTwoLots = {
    entry: 1.5,
    mark: 0.75,
    quantity: 2,
    multiplier: OPTION_MULTIPLIER,
  };

  it('trips $150 total P&L on 2 contracts @ $1.50 → $0.75', () => {
    expect(lossBreached({ ...optionTwoLots, maxLossPct: null, maxLossUsd: 150 })).toBe(true);
  });

  it('trips −50% on the same move', () => {
    expect(lossBreached({ ...optionTwoLots, maxLossPct: 50, maxLossUsd: null })).toBe(true);
  });

  it('does not trip sibling numbers still inside both limits', () => {
    expect(
      lossBreached({
        entry: 1.5,
        mark: 1.0,
        quantity: 2,
        multiplier: OPTION_MULTIPLIER,
        maxLossPct: 50,
        maxLossUsd: 150,
      })
    ).toBe(false);
  });

  it('never trips when both settings are off', () => {
    expect(lossBreached({ ...optionTwoLots, maxLossPct: null, maxLossUsd: null })).toBe(false);
    expect(lossBreached({ ...optionTwoLots, maxLossPct: 0, maxLossUsd: 0 })).toBe(false);
  });

  it('trips equity total P&L: 10 shares @ $100 → $85 is −$150', () => {
    expect(
      lossBreached({
        entry: 100,
        mark: 85,
        quantity: 10,
        multiplier: EQUITY_MULTIPLIER,
        maxLossPct: null,
        maxLossUsd: 150,
      })
    ).toBe(true);
  });

  it('OR: percent alone is enough when the dollar side is off', () => {
    expect(lossBreached({ ...optionTwoLots, maxLossPct: 40, maxLossUsd: null })).toBe(true);
  });
});

describe('lossEnabled / normalizeOptionPremium', () => {
  it('treats null and 0 as off', () => {
    expect(lossEnabled(null, null)).toBe(false);
    expect(lossEnabled(0, 0)).toBe(false);
    expect(lossEnabled(50, null)).toBe(true);
    expect(lossEnabled(null, 150)).toBe(true);
  });

  it('divides a cents-scale average when it is ≥20× the mark', () => {
    expect(normalizeOptionPremium(159, 1.59)).toBe(1.59);
    expect(normalizeOptionPremium(1.59, 1.5)).toBe(1.59);
  });
});

describe('weightedAverageEntry', () => {
  it('averages the newest lots covering the open quantity', () => {
    // Averaged down: add 2 @ $1.00 after 2 @ $2.00 (newest-first) → basis $1.50.
    expect(
      weightedAverageEntry([{ price: 1, quantity: 2 }, { price: 2, quantity: 2 }], 4)
    ).toBe(1.5);
  });

  it('ignores lots older than the covering set', () => {
    // Only 2 contracts open: the older $2.00 lot was sold and must not dilute.
    expect(
      weightedAverageEntry([{ price: 1, quantity: 2 }, { price: 2, quantity: 2 }], 2)
    ).toBe(1);
  });

  it('averages what exists when history covers less than the open quantity', () => {
    expect(weightedAverageEntry([{ price: 1.2, quantity: 1 }], 5)).toBe(1.2);
  });

  it('returns null with no usable lots', () => {
    expect(weightedAverageEntry([], 3)).toBe(null);
    expect(weightedAverageEntry([{ price: 0, quantity: 2 }], 2)).toBe(null);
  });
});

describe('sweepMaxLoss', () => {
  it('reconnects a cold session from stored tokens before scanning', async () => {
    const ensureReady = vi.fn().mockResolvedValue(undefined);
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
      ],
      markFor: () => 0.75,
      ensureReady,
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, { optionType: 'call', strike: 707, expiration: '2026-06-11' }));

    await sweepMaxLoss(deps, flattening);

    expect(ensureReady).toHaveBeenCalled();
    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  // The deployment kill switch: a read-only process observes the breach and
  // never reaches the broker. Max Loss is protection the user opted into, so
  // `approval` does not hold it — only `read_only` does.
  it('read_only deployment logs the breach and places nothing', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
      ],
      markFor: () => 0.75,
      executionMode: 'read_only',
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, { optionType: 'call', strike: 707, expiration: '2026-06-11' }));

    await sweepMaxLoss(deps, flattening);
    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
    expect((await db.listDecisions(USER, 10)).filter((d) => d.kind === 'max_loss_exit')).toHaveLength(0);
    // The in-flight key stays set, so the breach is not re-logged every sweep.
    expect(flattening.size).toBe(1);
  });

  it('approval deployment still flattens: Max Loss is protection, not an entry', async () => {
    const { broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
      ],
      markFor: () => 0.75,
      executionMode: 'approval',
    });
    deps.db.seedDecision(USER, submittedBuy('QQQ', 1.5, { optionType: 'call', strike: 707, expiration: '2026-06-11' }));

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  it('skips a user whose session needs OAuth consent', async () => {
    const { broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      ensureReady: vi.fn().mockRejectedValue(new BrokerUnavailableError('authorization required')),
    });

    await sweepMaxLoss(deps, flattening);

    expect(broker.getPositions).not.toHaveBeenCalled();
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('market-sells a 50% down option and leaves a sibling position untouched', async () => {
    const { db, broker, enqueue, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
        { symbol: 'NVDA', optionType: 'call', strike: 180, expiration: '2026-06-20', quantity: 3 },
      ],
      markFor: (symbol) => (symbol === 'QQQ' ? 0.75 : 4.5),
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, { optionType: 'call', strike: 707, expiration: '2026-06-11' }));
    db.seedDecision(USER, submittedBuy('NVDA', 5, { optionType: 'call', strike: 180, expiration: '2026-06-20' }));

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(1);
    expect(broker.placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        instrument: {
          kind: 'option',
          symbol: 'QQQ',
          optionType: 'call',
          strike: 707,
          expiration: '2026-06-11',
        },
        quantity: 2,
        side: 'sell',
        type: 'market',
      }),
      expect.any(Function)
    );
    expect(placedOrders(broker, 'equity')).toHaveLength(0);
    const rows = await db.listDecisions(USER, 10);
    expect(rows.some((d) => d.kind === 'max_loss_exit' && d.ticker === 'QQQ')).toBe(true);
    expect(enqueue).toHaveBeenCalled();
  });

  it('with broker-side stops on, skips a position whose lot has a resting stop, so it is not closed twice', async () => {
    brokerStops.enabled = true;
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
        { symbol: 'NVDA', optionType: 'call', strike: 180, expiration: '2026-06-20', quantity: 3 },
      ],
      // Both are down 50% or more; only QQQ's lot has a stop resting at the broker.
      markFor: (symbol) => (symbol === 'QQQ' ? 0.75 : 2),
    });
    const stopped = submittedBuy('QQQ', 1.5, { optionType: 'call', strike: 707, expiration: '2026-06-11' });
    db.seedMessage({ messageId: stopped.messageId, sentAt: stopped.at });
    db.seedDecision(USER, { ...stopped, order: { ...stopped.order!, stopOrderId: 'stop-1' } });
    db.seedDecision(USER, submittedBuy('NVDA', 5, { optionType: 'call', strike: 180, expiration: '2026-06-20' }));

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toMatchObject([
      { instrument: { symbol: 'NVDA' }, side: 'sell', quantity: 3 },
    ]);
    const exits = (await db.listDecisions(USER, 10)).filter((d) => d.kind === 'max_loss_exit');
    expect(exits.map((d) => d.ticker)).toEqual(['NVDA']);
  });

  describe('entry price from broker fills', () => {
    const SPY_CALL = { kind: 'option', symbol: 'SPY', optionType: 'call', strike: 772, expiration: '2026-10-21' } as const;
    const buyOrder = (order: Pick<BrokerOrder, 'orderId' | 'status' | 'fillPrice' | 'createdAt'>): BrokerOrder => ({
      instrument: SPY_CALL,
      side: 'buy',
      quantity: 2,
      ...order,
    });
    // Robinhood reports this fill per contract: the premium paid was 1.59.
    const FILLED = buyOrder({ orderId: 'ord-1', status: 'filled', fillPrice: 159, createdAt: '2026-09-08T14:00:00Z' });
    // Newer, never filled, and priced where it would look like a 90% loss if counted.
    const UNFILLED = [
      buyOrder({ orderId: 'ord-2', status: 'cancelled', fillPrice: 15, createdAt: '2026-09-08T14:10:00Z' }),
      buyOrder({ orderId: 'ord-3', status: 'queued', fillPrice: 15, createdAt: '2026-09-08T14:20:00Z' }),
    ];
    const held = [{ symbol: 'SPY', optionType: 'call' as const, strike: 772, expiration: '2026-10-21', quantity: 2 }];

    it('reads a fill reported as 159 as 1.59, ignores unfilled buys, and does not sell inside the limit', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: 50,
        optionPositions: held,
        markFor: () => 1.5,
        orders: [...UNFILLED, FILLED],
      });

      await sweepMaxLoss(deps, flattening);

      expect(broker.getOrders).toHaveBeenCalledOnce();
      expect(placedOrders(broker, 'option')).toHaveLength(0);
      expect((await db.listDecisions(USER, 10)).some((d) => d.kind === 'max_loss_exit')).toBe(false);
    });

    it('sells on that 1.59 entry once the mark is 50% below it', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: 50,
        optionPositions: held,
        markFor: () => 0.75,
        orders: [...UNFILLED, FILLED],
      });

      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
      const [exit] = (await db.listDecisions(USER, 10)).filter((d) => d.kind === 'max_loss_exit');
      expect(exit!.reason).toContain('(entry $1.59)');
    });
  });

  it('does not sell when entry is unknown', async () => {
    const { broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
      ],
      markFor: () => 0.3,
    });

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('writes nothing when both thresholds are off', async () => {
    const { broker, flattening, deps } = setupMonitor({
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
      ],
      markFor: () => 0.3,
    });

    await sweepMaxLoss(deps, flattening);

    expect(broker.getPositions).not.toHaveBeenCalled();
    expect(placedOrders(broker, 'option')).toHaveLength(0);
    expect(placedOrders(broker, 'equity')).toHaveLength(0);
  });

  it('does not double-fire a position already flattening', async () => {
    const { broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', optionType: 'call', strike: 707, expiration: '2026-06-11', quantity: 2 },
      ],
      markFor: () => 0.75,
    });
    deps.db.seedDecision(
      USER,
      submittedBuy('QQQ', 1.5, { optionType: 'call', strike: 707, expiration: '2026-06-11' })
    );

    await sweepMaxLoss(deps, flattening);
    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });

  it('stops out on the averaged-down basis, not the latest add price', async () => {
    const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 4 }],
      markFor: () => 0.7,
    });
    db.seedDecision(
      USER,
      submittedBuy('QQQ', 2.0, contract, { messageId: 'buy-QQQ-entry', at: '2026-09-08T13:00:00.000Z' })
    );
    db.seedDecision(
      USER,
      submittedBuy('QQQ', 1.0, contract, { messageId: 'buy-QQQ-add', at: '2026-09-08T14:00:00.000Z' })
    );

    await sweepMaxLoss(deps, flattening);

    // Basis is (2×$2 + 2×$1)/4 = $1.50, so mark $0.70 is −53%. From the $1.00
    // add alone the move is only −30% and the stop would never have fired.
    expect(broker.placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        instrument: expect.objectContaining({ kind: 'option', symbol: 'QQQ' }),
        quantity: 4,
        side: 'sell',
        type: 'market',
      }),
      expect.any(Function)
    );
  });

  it('stops an equity out on the broker average cost, not the latest add limit', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 40,
      equityPositions: [{ symbol: 'PLTR', quantity: 10, averageEntryPrice: 2 }],
      quoteFor: () => 1.05,
    });
    db.seedDecision(USER, submittedBuy('PLTR', 1.0, null, { quantity: 10 }));

    await sweepMaxLoss(deps, flattening);

    // Broker basis $2.00 → mark $1.05 is −47.5%; from the $1.00 add alone the
    // position would look up 5% and never stop out.
    expect(broker.placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        instrument: { kind: 'equity', symbol: 'PLTR' },
        side: 'sell',
        type: 'market',
        quantity: 10,
      }),
      expect.any(Function)
    );
  });

  it('re-protects a position re-entered after an earlier max-loss exit', async () => {
    const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 2 }],
      markFor: () => 0.75,
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, contract));

    await sweepMaxLoss(deps, flattening); // flattens; in-flight key set
    expect(flattening.size).toBe(1);

    broker.getPositions.mockResolvedValueOnce([]);
    await sweepMaxLoss(deps, flattening); // exit filled, position gone → key pruned
    expect(flattening.size).toBe(0);

    await sweepMaxLoss(deps, flattening); // same contract re-entered and down again

    expect(placedOrders(broker, 'option')).toHaveLength(2);
  });

  it('records no exit for a rejected close and retries it on the next sweep', async () => {
    const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 2 }],
      markFor: () => 0.75,
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, contract));
    broker.placeOrder.mockResolvedValueOnce({ orderId: 'opt-dead', status: 'rejected' });

    await sweepMaxLoss(deps, flattening);
    const afterReject = await db.listDecisions(USER, 10);
    expect(afterReject.some((d) => d.kind === 'max_loss_exit')).toBe(false);

    await sweepMaxLoss(deps, flattening);
    expect(placedOrders(broker, 'option')).toHaveLength(2);
    const afterRetry = await db.listDecisions(USER, 10);
    expect(afterRetry.filter((d) => d.kind === 'max_loss_exit')).toHaveLength(1);
  });

  it('puts a failed close on the feed with its reason, once per retry window, and keeps retrying', async () => {
    const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 2 }],
      markFor: () => 0.75,
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, contract));
    broker.placeOrder.mockRejectedValue(new Error('insufficient contracts available'));

    await sweepMaxLoss(deps, flattening);
    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(2);
    const failed = (await db.listDecisions(USER, 10)).filter((d) => d.messageId.startsWith('max-loss-failed:'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ kind: 'execution_failed', ticker: 'QQQ', action: 'sell' });
    expect(failed[0]!.reason).toContain('insufficient contracts available');
  });

  it('re-sells after the retry TTL when the close died but the position is still open', async () => {
    const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
    const { db, broker, flattening, deps, nowRef } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 2 }],
      markFor: () => 0.75,
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, contract));

    await sweepMaxLoss(deps, flattening);
    await sweepMaxLoss(deps, flattening); // in-flight close still fresh → skip
    expect(placedOrders(broker, 'option')).toHaveLength(1);

    nowRef.value = new Date(RTH.getTime() + FLATTEN_RETRY_MS + 1_000);
    await sweepMaxLoss(deps, flattening); // guard went stale → close re-sent

    expect(placedOrders(broker, 'option')).toHaveLength(2);
  });
});

describe('sweepMaxLoss — a position whose lot carries a stored stop id', () => {
  const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };

  /** A 50% down QQQ position of 2, bought by this system, with `stop-1` stored on the buy. */
  function setupStopped(): ReturnType<typeof setupMonitor> {
    const monitor = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 2 }],
      markFor: () => 0.75,
    });
    const buy = submittedBuy('QQQ', 1.5, contract);
    monitor.db.seedMessage({ messageId: buy.messageId, sentAt: buy.at, authorId: 'caller-1' });
    monitor.db.seedDecision(USER, {
      ...buy,
      order: { ...buy.order!, filledQuantity: 2, averageFillPrice: 1.5, stopOrderId: 'stop-1' },
    });
    return monitor;
  }

  it('stops off (production): evaluates it like any other position and sells the breach', async () => {
    const { db, broker, flattening, deps } = setupStopped();

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toMatchObject([
      { instrument: { symbol: 'QQQ', ...contract }, quantity: 2, side: 'sell', type: 'market' },
    ]);
    expect((await db.listDecisions(USER, 10)).some((d) => d.kind === 'max_loss_exit')).toBe(true);
  });

  it('stops on: leaves the position to its stop', async () => {
    brokerStops.enabled = true;
    const { db, broker, flattening, deps } = setupStopped();

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
    expect((await db.listDecisions(USER, 10)).some((d) => d.kind === 'max_loss_exit')).toBe(false);
  });
});

describe("Max Loss entry — a per-contract fill of the system's own limit buy", () => {
  const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
  const QQQ_CALL: OptionInstrument = { kind: 'option', symbol: 'QQQ', ...contract };
  const HELD = 2;
  /** Paid 1.59 on a 1.60 limit; Robinhood's order history reports the fill per contract. */
  const LIMIT = 1.6;
  const PER_CONTRACT_FILL = 159;

  const fill = (orderId: string | null, fillPrice: number, overrides: Partial<BrokerOrder> = {}): BrokerOrder => ({
    orderId,
    instrument: QQQ_CALL,
    side: 'buy',
    status: 'filled',
    fillPrice,
    quantity: HELD,
    createdAt: '2026-09-08T14:00:00.000Z',
    ...overrides,
  });

  /** What the rebuild computed for one filled buy before its own limit was consulted. */
  const productionEntry = (fillPrice: number, mark: number | null): number => normalizeOptionPremium(fillPrice, mark);

  /** The entry rebuilt from broker history: no lot of the ledger describes the position here. */
  const rebuilt = (
    submitted: readonly Decision[],
    orders: readonly BrokerOrder[],
    mark: number | null,
    held = HELD
  ): number | null => resolveOptionEntry([], submitted, QQQ_CALL, held, orders, mark);

  async function sweepWith(opts: {
    mark: number;
    orders: BrokerOrder[];
    buy?: Decision | null;
  }): Promise<{ sells: unknown[]; reasons: string[] }> {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: HELD }],
      markFor: () => opts.mark,
      orders: opts.orders,
    });
    if (opts.buy !== null) db.seedDecision(USER, opts.buy ?? submittedBuy('QQQ', LIMIT, contract));

    await sweepMaxLoss(deps, flattening);

    const exits = (await db.listDecisions(USER, 10)).filter((d) => d.kind === 'max_loss_exit');
    return { sells: placedOrders(broker, 'option'), reasons: exits.map((d) => d.reason) };
  }

  it('does not sell a winner whose own limit buy is reported per contract', async () => {
    // 159 / 8.00 is under 20, so the mark alone no longer gives the scale away.
    const { sells } = await sweepWith({ mark: 8, orders: [fill('buy-1', PER_CONTRACT_FILL)] });

    expect(sells).toHaveLength(0);
  });

  it('still sells a true loss from 1.59, with the same order as before', async () => {
    const { sells, reasons } = await sweepWith({ mark: 0.7, orders: [fill('buy-1', PER_CONTRACT_FILL)] });

    expect(sells).toEqual([expect.objectContaining({ instrument: QQQ_CALL, quantity: HELD, side: 'sell', type: 'market' })]);
    expect(reasons).toEqual(['Max loss: sold 2 QQQ 707C 2026-06-11 at mark $0.70 (entry $1.59)']);
  });

  it('still sells a collapse from 1.59: the corrected figure is not divided a second time', async () => {
    // 1.59 / 0.05 is itself over 20; treated as a scale error again it would read 0.0159.
    const { sells, reasons } = await sweepWith({ mark: 0.05, orders: [fill('buy-1', PER_CONTRACT_FILL)] });

    expect(sells).toHaveLength(1);
    expect(reasons).toEqual(['Max loss: sold 2 QQQ 707C 2026-06-11 at mark $0.05 (entry $1.59)']);
  });

  it('is identical to production when no recorded decision has that order id', async () => {
    const { sells, reasons } = await sweepWith({ mark: 8, orders: [fill('bought-in-the-app', PER_CONTRACT_FILL)] });

    expect(sells).toHaveLength(1);
    expect(reasons[0]).toContain('(entry $159.00)');
  });

  it('is identical to production for a market buy, even one that carries a limit', async () => {
    const buy = submittedBuy('QQQ', LIMIT, contract);
    const { sells, reasons } = await sweepWith({
      mark: 8,
      orders: [fill('buy-1', PER_CONTRACT_FILL)],
      buy: { ...buy, order: { ...buy.order!, orderType: 'market' } },
    });

    expect(sells).toHaveLength(1);
    expect(reasons[0]).toContain('(entry $159.00)');
  });

  it.each([
    ['a genuine per-share fill', 1.59],
    ['a fill just under 20 times the limit', 31.99],
    ['a limit that is not positive', PER_CONTRACT_FILL],
  ])('is identical to production for %s', (label, fillPrice) => {
    const buy = submittedBuy('QQQ', label === 'a limit that is not positive' ? 0 : LIMIT, contract);

    for (const mark of [0.7, 7.9, 8, null]) {
      expect(rebuilt([buy], [fill('buy-1', fillPrice)], mark)).toBe(productionEntry(fillPrice, mark));
    }
  });

  it('is identical to production when the recorded order with that id is a sell', () => {
    const buy = submittedBuy('QQQ', LIMIT, contract);
    const sell: Decision = { ...buy, action: 'sell', order: { ...buy.order!, side: 'sell' } };

    expect(rebuilt([sell], [fill('buy-1', PER_CONTRACT_FILL)], 8)).toBe(159);
  });

  it('corrects at exactly 20 times the limit', () => {
    const buy = submittedBuy('QQQ', LIMIT, contract);

    expect(rebuilt([buy], [fill('buy-1', 32)], 8)).toBeCloseTo(0.32);
  });

  it("corrects only the system's own order when two orders opened the contract", () => {
    const buy = submittedBuy('QQQ', LIMIT, contract);
    const orders = [
      fill('buy-1', PER_CONTRACT_FILL, { createdAt: '2026-09-08T14:05:00.000Z' }),
      fill('bought-in-the-app', PER_CONTRACT_FILL, { createdAt: '2026-09-08T14:00:00.000Z' }),
    ];

    expect(rebuilt([buy], orders, 8, 4)).toBeCloseTo((1.59 * 2 + 159 * 2) / 4);
  });

  it('never matches a broker order that has no id', () => {
    const buy = submittedBuy('QQQ', LIMIT, contract);
    const unplaced: Decision = { ...buy, order: { ...buy.order!, orderId: null } };

    expect(rebuilt([unplaced], [fill(null, PER_CONTRACT_FILL)], 8)).toBe(159);
  });

  it('property: the entry is never above what production computes', () => {
    // Deterministic pseudo-random numbers: the same cases on every run.
    let seed = 20261112;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const CASES = 5000;
    let corrected = 0;
    for (let i = 0; i < CASES; i += 1) {
      const paid = 0.01 + random() * 40;
      const limit = paid * (1 + random() * 0.2);
      const fillPrice = random() < 0.5 ? paid : paid * 100;
      const mark = random() < 0.1 ? null : 0.01 + random() * paid * 30;
      const own = random() < 0.7;
      const buy = submittedBuy('QQQ', Number(limit.toFixed(2)), contract);
      const order = fill(own ? 'buy-1' : 'bought-in-the-app', fillPrice);

      const entry = rebuilt([buy], [order], mark)!;
      const production = productionEntry(fillPrice, mark);

      expect(entry).toBeLessThanOrEqual(production);
      if (!own) expect(entry).toBe(production);
      if (entry !== production) {
        corrected += 1;
        expect(entry).toBeCloseTo(production / 100);
      }
    }
    // The rule did fire: this is not a test of two identical functions.
    expect(corrected).toBeGreaterThan(0);
  });
});

describe('sweepMaxLoss entry history', () => {
  const contract = { optionType: 'call' as const, strike: 707, expiration: '2026-06-11' };
  const historyReads = (db: FakeDb): number =>
    db.calls.filter((call) => call.method === 'listDecisions').length;

  it('reads the history once and still stops out from the cached basis', async () => {
    let mark = 1.2;
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [
        { symbol: 'QQQ', ...contract, quantity: 2 },
        // Opened by hand: no history prices it, which must not re-read every sweep.
        { symbol: 'NVDA', optionType: 'call', strike: 180, expiration: '2026-06-20', quantity: 1 },
      ],
      markFor: () => mark,
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, contract));
    const entries = new Map();

    await sweepMaxLoss(deps, flattening, entries);
    await sweepMaxLoss(deps, flattening, entries);
    mark = 0.75;
    await sweepMaxLoss(deps, flattening, entries);

    expect(historyReads(db)).toBe(1);
    expect(placedOrders(broker, 'option')).toHaveLength(1);
    expect(broker.placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        instrument: expect.objectContaining({ kind: 'option', symbol: 'QQQ' }),
        quantity: 2,
        side: 'sell',
        type: 'market',
      }),
      expect.any(Function)
    );
  });

  it('re-reads after a decision, so an add re-averages the stop', async () => {
    const position = { symbol: 'QQQ', ...contract };
    let mark = 1.1;
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ ...position, quantity: 2 }],
      markFor: () => mark,
    });
    db.seedDecision(
      USER,
      submittedBuy('QQQ', 2.0, contract, { messageId: 'buy-QQQ-entry', at: '2026-09-08T13:00:00.000Z' })
    );
    const entries = new Map();
    await sweepMaxLoss(deps, flattening, entries); // $2.00 basis, mark $1.10: −45%, held

    const add = submittedBuy('QQQ', 0.6, contract, {
      messageId: 'buy-QQQ-add',
      at: '2026-09-08T14:00:00.000Z',
    });
    await db.recordDecision(USER, add);
    deps.events.emitDecision(USER, add);
    broker.getPositions.mockResolvedValue(optionPositions([{ ...position, quantity: 4 }]));
    mark = 0.9;
    await sweepMaxLoss(deps, flattening, entries);

    // Same position, so only the event can refresh it. The basis is now
    // (2×$0.60 + 2×$2.00)/4 = $1.30, and $0.90 is −31%: held. The cached
    // $2.00 basis would read −55% and sell at a loss the user never set.
    expect(historyReads(db)).toBe(2);
    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('re-reads for a newly held position even when no decision event arrives', async () => {
    const nvda = { optionType: 'call' as const, strike: 180, expiration: '2026-06-20' };
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 2 }],
      markFor: (symbol) => (symbol === 'QQQ' ? 1.4 : 2.0),
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, contract));
    const entries = new Map();
    await sweepMaxLoss(deps, flattening, entries);

    // NVDA was bought and logged, but no event reached the monitor.
    db.seedDecision(USER, submittedBuy('NVDA', 5, nvda));
    broker.getPositions.mockResolvedValue(
      optionPositions([
        { symbol: 'QQQ', ...contract, quantity: 2 },
        { symbol: 'NVDA', ...nvda, quantity: 2 },
      ])
    );
    await sweepMaxLoss(deps, flattening, entries);

    expect(historyReads(db)).toBe(2);
    expect(placedOrders(broker, 'option')).toHaveLength(1);
    expect(broker.placeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        instrument: expect.objectContaining({ kind: 'option', symbol: 'NVDA', strike: 180 }),
        quantity: 2,
        side: 'sell',
      }),
      expect.any(Function)
    );
  });

  it('does not keep a failed read: the next sweep reads again and stops out', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: 50,
      optionPositions: [{ symbol: 'QQQ', ...contract, quantity: 2 }],
      markFor: () => 0.75,
    });
    db.seedDecision(USER, submittedBuy('QQQ', 1.5, contract));
    const listDecisions = vi.spyOn(db, 'listDecisions').mockRejectedValueOnce(new Error('db down'));
    const entries = new Map();

    await sweepMaxLoss(deps, flattening, entries);
    expect(placedOrders(broker, 'option')).toHaveLength(0);

    await sweepMaxLoss(deps, flattening, entries);
    expect(listDecisions).toHaveBeenCalledTimes(2);
    expect(placedOrders(broker, 'option')).toHaveLength(1);
  });
});

describe('sweepMaxLoss across two accounts of one user', () => {
  const OWNER = 'user-owner';
  const PROTECTED = fakeAccount('account-protected', OWNER);
  const UNPROTECTED = fakeAccount('account-unprotected', OWNER);
  const CALL = { optionType: 'call', strike: 707, expiration: '2026-06-11' } as const;

  it('sells only on the account whose own setting is breached, and records it there', async () => {
    const db = createFakeDb();
    db.addAccount(PROTECTED);
    db.addAccount(UNPROTECTED);
    const brokers = new Map(
      [PROTECTED, UNPROTECTED].map((account) => {
        db.seedBrokerTokens(account.id, fakeTokens('tok'));
        db.seedDecision(account.id, submittedBuy('QQQ', 1.5, CALL));
        const broker = makeFakeBroker({
          positions: [optionPosition('QQQ', CALL.optionType, CALL.strike, CALL.expiration, 2)],
          optionMark: 0.75,
        });
        return [account.id, broker] as const;
      })
    );
    db.seedSettings(PROTECTED.id, TradeSettingsSchema.parse({ maxLossPct: 50 }));
    db.seedSettings(UNPROTECTED.id, TradeSettingsSchema.parse({ maxLossPct: null }));
    const session = {
      isConnected: vi.fn().mockReturnValue(true),
      ensureReady: vi.fn().mockResolvedValue(undefined),
    } as unknown as RobinhoodMcpClient;
    const enqueue = vi.fn(<T,>(_accountId: string, run: () => Promise<T>) => run());

    await sweepMaxLoss(
      {
        db,
        brokers: makeFakeRegistry((accountId) => ({ session, broker: brokers.get(accountId)! })),
        events: new TraderEvents(),
        enqueue: enqueue as MaxLossDeps['enqueue'],
        now: () => RTH,
      },
      new Map()
    );

    expect(placedOrders(brokers.get(PROTECTED.id)!, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
    expect(placedOrders(brokers.get(UNPROTECTED.id)!, 'option')).toHaveLength(0);

    const exits = (await db.listDecisions(PROTECTED.id, 10)).filter((d) => d.kind === 'max_loss_exit');
    expect(exits).toHaveLength(1);
    // The exit's synthetic message id names the owner, exactly as it did
    // before accounts existed; the row itself belongs to the account.
    expect(exits[0]!.messageId).toBe(`max-loss:${OWNER}:opt:QQQ:call:707:2026-06-11:${RTH.getTime()}`);
    expect((await db.listDecisions(UNPROTECTED.id, 10)).some((d) => d.kind === 'max_loss_exit')).toBe(false);
    expect(await db.listDecisions(OWNER, 10)).toEqual([]);
    // Each scan runs on its own account's queue, the one its callouts use.
    expect(enqueue.mock.calls.map(([accountId]) => accountId)).toEqual([PROTECTED.id, UNPROTECTED.id]);
  });

  it("one account's close in flight does not hold back the other account's", async () => {
    // Both accounts hold the same contract past the same threshold.
    const accounts = [PROTECTED, UNPROTECTED];
    const db = createFakeDb();
    const brokers = new Map(
      accounts.map((account) => {
        db.addAccount(account);
        db.seedBrokerTokens(account.id, fakeTokens('tok'));
        db.seedDecision(account.id, submittedBuy('QQQ', 1.5, CALL));
        db.seedSettings(account.id, TradeSettingsSchema.parse({ maxLossPct: 50 }));
        const broker = makeFakeBroker({
          positions: [optionPosition('QQQ', CALL.optionType, CALL.strike, CALL.expiration, 2)],
          optionMark: 0.75,
        });
        return [account.id, broker] as const;
      })
    );
    const session = {
      isConnected: vi.fn().mockReturnValue(true),
      ensureReady: vi.fn().mockResolvedValue(undefined),
    } as unknown as RobinhoodMcpClient;
    const deps: MaxLossDeps = {
      db,
      brokers: makeFakeRegistry((accountId) => ({ session, broker: brokers.get(accountId)! })),
      events: new TraderEvents(),
      enqueue: (_accountId, run) => run(),
      now: () => RTH,
    };
    const flattening = new Map<string, number>();
    const closes = (): number[] => accounts.map((account) => placedOrders(brokers.get(account.id)!, 'option').length);

    await sweepMaxLoss(deps, flattening);
    expect(closes()).toEqual([1, 1]);

    // Inside the retry window each account's own close still holds its own re-sell back.
    await sweepMaxLoss(deps, flattening);
    expect(closes()).toEqual([1, 1]);
  });
});

/**
 * An option position is priced from the account's own open lots while they
 * are its latest buy of the contract. Every test here seeds a ledger lot (a
 * filled buy whose message names its Caller); the tests above seed none and
 * describe the rebuild from broker history.
 */
describe('sweepMaxLoss entry price from the account ledger', () => {
  const CONTRACT = { optionType: 'call', strike: 772, expiration: '2026-10-21' } as const;
  const SPY_CALL = { kind: 'option', symbol: 'SPY', ...CONTRACT } as const;
  const PAID = 1.59;
  const LIMIT = 1.6;
  /** More than 5x the fill: where the rebuild reads a fill reported as 159 as the entry. */
  const WINNING_MARK = 8;
  const MAX_LOSS_PCT = 50;
  const EARLIER = '2026-09-08T13:00:00.000Z';
  const LATER = '2026-09-08T14:00:00.000Z';
  /**
   * A buy in the broker's order history, filled unless `status` says otherwise.
   * `orderId` defaults to the one submittedBuy stores; `quantity` is what the
   * order has bought so far, as Robinhood's processed_quantity reports it.
   */
  const brokerBuy = (
    fillPrice: number,
    opts: { orderId?: string; quantity?: number; createdAt?: string; status?: string } = {}
  ): BrokerOrder => ({
    orderId: opts.orderId ?? 'buy-1',
    instrument: SPY_CALL,
    side: 'buy',
    quantity: opts.quantity ?? 2,
    status: opts.status ?? 'filled',
    fillPrice,
    createdAt: opts.createdAt ?? LATER,
  });
  /** Robinhood's order history reports the 1.59 fill per contract. */
  const REPORTED_AS_159 = brokerBuy(159);
  const holding = (quantity: number): OptionRow[] => [{ symbol: 'SPY', ...CONTRACT, quantity }];
  const exitsOf = async (db: FakeDb, accountId: string): Promise<Decision[]> =>
    (await db.listDecisions(accountId, 10)).filter((d) => d.kind === 'max_loss_exit');
  /** A limit buy of the contract, placed as `orderId` at `at`. */
  const buyAt = (orderId: string, at: string, limitPrice: number, quantity = 2): Decision =>
    submittedBuy('SPY', limitPrice, CONTRACT, { messageId: orderId, at, quantity });
  const BETWEEN = '2026-09-08T13:30:00.000Z';
  const AFTER = '2026-09-08T14:20:00.000Z';
  /** A sell of `quantity` contracts linked to a lot, as the pipeline and the ladder record one. */
  const seedLinkedSell = (db: FakeDb, lotId: string, quantity: number, status: string): void => {
    const sell = buyAt(`sell-${lotId}`, AFTER, 1.5, quantity);
    db.seedDecision(USER, {
      ...sell,
      action: 'sell',
      order: { ...sell.order!, side: 'sell', orderId: sell.messageId, status, lots: [{ lotId, quantity }] },
    });
  };

  it('does not sell a winner whose lot filled at 1.59 while order history reports 159', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => WINNING_MARK,
      orders: [REPORTED_AS_159],
    });
    seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: PAID });

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
    expect(await exitsOf(db, USER)).toHaveLength(0);
  });

  it("still reads a lot's own price, and leaves the winner alone, while a sale of it has no answer yet", async () => {
    // Too far under its limit for the broker's figure alone to show it is per contract.
    const CHEAP_FILL = 0.07;
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => 1,
      orders: [brokerBuy(CHEAP_FILL * OPTION_MULTIPLIER)],
    });
    const buy = submittedBuy('SPY', LIMIT, CONTRACT);
    seedLot(db, USER, buy, { averageFillPrice: CHEAP_FILL });
    db.seedDecision(USER, {
      ...buy,
      messageId: 'unanswered-sale',
      kind: 'sending',
      action: 'sell',
      order: { ...buy.order!, side: 'sell', orderId: null, status: null, lots: [{ lotId: buy.messageId, quantity: 2 }] },
    });

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('sells shares whose buy never got an answer, at a loss against the limit it was sent with', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      equityPositions: [{ symbol: 'PLTR', quantity: 10 }],
      quoteFor: () => 0.9,
    });
    const buy = submittedBuy('PLTR', 2, null, { quantity: 10 });
    db.seedDecision(USER, { ...buy, kind: 'sending', order: { ...buy.order!, orderId: null, status: null } });

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'equity')).toMatchObject([{ side: 'sell', quantity: 10, type: 'market' }]);
  });

  it('sells that lot once the mark is 50% below its 1.59 fill, with the order it always sent', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => 0.79,
      orders: [REPORTED_AS_159],
    });
    seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: PAID });

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toEqual([
      { instrument: SPY_CALL, side: 'sell', quantity: 2, type: 'market' },
    ]);
    const [exit] = await exitsOf(db, USER);
    expect(exit!.reason).toBe('Max loss: sold 2 SPY 772C 2026-10-21 at mark $0.79 (entry $1.59)');
  });

  it("two accounts of one user holding the same contract each use their own lot's price", async () => {
    const OWNER = 'user-owner';
    const CHEAP = fakeAccount('account-cheap', OWNER);
    const DEAR = fakeAccount('account-dear', OWNER);
    const DEAR_PAID = 20;
    const db = createFakeDb();
    const lotPrices = [
      [CHEAP, PAID],
      [DEAR, DEAR_PAID],
    ] as const;
    const brokers = new Map(
      lotPrices.map(([account, paid]) => {
        db.addAccount(account);
        db.seedBrokerTokens(account.id, fakeTokens('tok'));
        db.seedSettings(account.id, TradeSettingsSchema.parse({ maxLossPct: MAX_LOSS_PCT }));
        seedLot(db, account.id, submittedBuy('SPY', paid, CONTRACT), { averageFillPrice: paid });
        const broker = makeFakeBroker({
          positions: optionPositions(holding(2)),
          optionMark: WINNING_MARK,
          // Both order histories report per contract, as Robinhood does.
          orders: [brokerBuy(paid * OPTION_MULTIPLIER)],
        });
        return [account.id, broker] as const;
      })
    );
    const session = {
      isConnected: vi.fn().mockReturnValue(true),
      ensureReady: vi.fn().mockResolvedValue(undefined),
    } as unknown as RobinhoodMcpClient;

    await sweepMaxLoss(
      {
        db,
        brokers: makeFakeRegistry((accountId) => ({ session, broker: brokers.get(accountId)! })),
        events: new TraderEvents(),
        enqueue: (_accountId, run) => run(),
        now: () => RTH,
      },
      new Map()
    );

    // 8.00 is +403% on the 1.59 lot and -60% on the 20.00 lot.
    expect(placedOrders(brokers.get(CHEAP.id)!, 'option')).toHaveLength(0);
    expect(placedOrders(brokers.get(DEAR.id)!, 'option')).toEqual([
      { instrument: SPY_CALL, side: 'sell', quantity: 2, type: 'market' },
    ]);
    expect((await exitsOf(db, DEAR.id))[0]!.reason).toContain('(entry $20.00)');
    expect(await exitsOf(db, CHEAP.id)).toHaveLength(0);
  });

  describe('position and lots disagree on quantity', () => {
    it('contracts bought outside the system before the lot take the lot price, and the position is sold whole', async () => {
      let mark = WINNING_MARK;
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(5),
        markFor: () => mark,
        orders: [
          brokerBuy(159, { orderId: 'app-buy', quantity: 3, createdAt: EARLIER }),
          REPORTED_AS_159,
        ],
      });
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: PAID });

      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toHaveLength(0);

      mark = 0.79;
      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toEqual([
        { instrument: SPY_CALL, side: 'sell', quantity: 5, type: 'market' },
      ]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.59)');
    });

    it('contracts bought outside the system after the lot: priced from broker history, as without a lot', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(5),
        markFor: () => 1.2,
        orders: [
          brokerBuy(400, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(100, { orderId: 'app-buy', quantity: 3, createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });

      // (3 x 1.00 + 2 x 4.00) / 5 = 2.20, so 1.20 is -45%. At the lot's 4.00 it would read -70%.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it('fewer contracts held than the lots hold: the newest lots are the ones still open', async () => {
      let mark = 1.2;
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => mark,
        orders: [
          brokerBuy(400, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(100, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      // The early lot's contracts were sold in the broker's app.
      seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, 1), { orderId: 'buy-late' });

      // +20% on the 1.00 lot. Averaged with the 4.00 lot it would read -52% and sell.
      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toHaveLength(0);

      mark = 0.5;
      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.00)');
    });
  });

  // A Max Loss exit leaves its lot open in the ledger, and a new buy is no
  // lot until its fill is read back.
  it('a re-entry whose fill is not read back yet is not priced at the lot it replaced', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => 1.5,
      orders: [
        brokerBuy(400, { orderId: 'buy-early', createdAt: EARLIER }),
        brokerBuy(150, { orderId: 'buy-late', createdAt: LATER }),
      ],
    });
    seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });
    db.seedDecision(USER, {
      ...buyAt('buy-late', LATER, 1.5),
      order: { ...buyAt('buy-late', LATER, 1.5).order!, orderId: 'buy-late', status: 'unconfirmed' },
    });

    // Flat on the 1.50 re-entry; -62% on the 4.00 lot that is no longer held.
    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('with no order history from the broker the position is priced as without a lot', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => 0.79,
    });
    seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: PAID });

    await sweepMaxLoss(deps, flattening);

    // The submitted limit, which is what production reads here; no fill to misread.
    expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
    expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.60)');
  });

  it("a lot whose fill was never read back is priced at its order's limit", async () => {
    let mark = WINNING_MARK;
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => mark,
      orders: [REPORTED_AS_159],
    });
    seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT));

    await sweepMaxLoss(deps, flattening);
    expect(placedOrders(broker, 'option')).toHaveLength(0);

    mark = 0.8;
    await sweepMaxLoss(deps, flattening);
    expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
    expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.60)');
  });

  describe('a lot with no price to trust', () => {
    const MARKET_BUY = { orderType: 'market', limitPrice: null } as const;

    it('no price at all: the position is priced from broker history, exactly as without a lot', async () => {
      let mark = 1.5;
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => mark,
        orders: [REPORTED_AS_159],
      });
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), MARKET_BUY);

      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toHaveLength(0);

      mark = 0.75;
      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.59)');
    });

    // A market buy has no limit to scale its fill against, so the read-back
    // keeps anything up to 20 as reported: a 0.15 premium reported per
    // contract is stored as 15.
    it('a market buy whose stored fill is at the wrong scale does not sell a fresh position', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => 0.15,
        orders: [brokerBuy(15)],
      });
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { ...MARKET_BUY, averageFillPrice: 15 });

      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it('a market re-entry is not priced at the older lot it replaced', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => 1.2,
        orders: [
          brokerBuy(400, { orderId: 'buy-early', createdAt: EARLIER }),
          // The re-entry filled at 1.00, reported per contract.
          brokerBuy(100, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      // Closed by an earlier Max Loss exit, which leaves its lot open in the ledger.
      seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, LIMIT), {
        ...MARKET_BUY,
        orderId: 'buy-late',
        averageFillPrice: 1,
      });

      // +20% on the 1.00 re-entry; -70% on the 4.00 lot that is no longer held.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    // The priced lot does not speak for the contracts the unpriced one bought,
    // so the position is priced from broker history. The limit buy's fill is
    // read against its own limit there; the market buy has none, and keeps
    // the misread above 5x.
    it('beside a priced lot: the position is priced from broker history, as without a lot', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(4),
        markFor: () => WINNING_MARK,
        orders: [
          brokerBuy(159, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(159, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, LIMIT), {
        orderId: 'buy-early',
        averageFillPrice: PAID,
      });
      seedLot(db, USER, buyAt('buy-late', LATER, LIMIT), { ...MARKET_BUY, orderId: 'buy-late' });

      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 4, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain(`(entry $${((PAID * 2 + 159 * 2) / 4).toFixed(2)})`);
    });

    it.each([
      { cap: 'a 50% limit', settings: { maxLossPct: MAX_LOSS_PCT } },
      { cap: 'a $300 cap', settings: { maxLossUsd: 300 } },
    ])('a market add below the entry is not priced at the entry ($cap)', async ({ settings }) => {
      const { db, broker, flattening, deps } = setupMonitor({
        ...settings,
        optionPositions: holding(4),
        markFor: () => 0.79,
        orders: [
          brokerBuy(159, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(80, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, LIMIT), {
        orderId: 'buy-early',
        averageFillPrice: PAID,
      });
      seedLot(db, USER, buyAt('buy-late', LATER, LIMIT), {
        ...MARKET_BUY,
        orderId: 'buy-late',
        averageFillPrice: 0.8,
      });

      // (2 x 1.59 + 2 x 0.80) / 4 = 1.195: 0.79 is -34%, a $162 loss. At the
      // entry's 1.59 for all four it would read -50.3% and $320.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it('a market add above the entry raises the basis the loss is measured from', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(4),
        markFor: () => 0.74,
        orders: [
          brokerBuy(100, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(200, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 1), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, LIMIT), {
        ...MARKET_BUY,
        orderId: 'buy-late',
        averageFillPrice: 2,
      });

      // (2 x 1.00 + 2 x 2.00) / 4 = 1.50: 0.74 is -50.7%. At the entry's 1.00 it would read -26%.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 4, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.50)');
    });

    it('an older lot with no price at all, under a priced one that does not cover the position', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(4),
        markFor: () => 0.79,
        orders: [
          brokerBuy(80, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(159, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, LIMIT), { ...MARKET_BUY, orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, LIMIT), { orderId: 'buy-late', averageFillPrice: PAID });

      // 1.195 across the four, as above; the priced lot alone would read -50.3%.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });
  });

  it('several lots at different prices are weighted by the contracts each still holds', async () => {
    let mark = 0.78;
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(4),
      markFor: () => mark,
      orders: [
        brokerBuy(200, { orderId: 'buy-early', createdAt: EARLIER }),
        brokerBuy(100, { orderId: 'buy-late', quantity: 4, createdAt: LATER }),
      ],
    });
    // Two bought at 2.00; then four at 1.00, two of which an own-target level sold.
    seedLot(db, USER, buyAt('buy-early', EARLIER, 2.1), { orderId: 'buy-early', averageFillPrice: 2 });
    seedLot(db, USER, buyAt('buy-late', LATER, 1.1, 4), { orderId: 'buy-late', averageFillPrice: 1 });
    const trim = buyAt('trim-late', '2026-09-08T14:10:00.000Z', 1.5);
    db.seedDecision(USER, {
      ...trim,
      action: 'sell',
      order: { ...trim.order!, side: 'sell', orderId: 'trim-late', lots: [{ lotId: 'buy-late', quantity: 2 }] },
    });

    // (2 x 2.00 + 2 x 1.00) / 4 = 1.50, so 0.78 is -48%: held.
    await sweepMaxLoss(deps, flattening);
    expect(placedOrders(broker, 'option')).toHaveLength(0);

    // 0.74 is -50.7% of 1.50. Weighted by what was bought (2 and 4) the basis
    // would be 1.33 and this would read -44.5%.
    mark = 0.74;
    await sweepMaxLoss(deps, flattening);
    expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 4, type: 'market' }]);
    expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.50)');
  });

  // A lot outlives its contracts when a Max Loss exit, a fired stop or a sale
  // in the broker's app closes them. In each case below an older lot of the
  // contract is such a leftover, and the account holds more contracts than
  // the newest lot still shows.
  describe('an older lot that no longer describes the position', () => {
    // Three leftover contracts leave the lots holding more than the account;
    // two leave the totals equal by coincidence.
    const LEFTOVER_CONTRACTS = [3, 2];

    it.each(LEFTOVER_CONTRACTS)(
      'a sell still working on the re-entry does not pull in a leftover lot of %i',
      async (leftover) => {
        const { db, broker, flattening, deps } = setupMonitor({
          maxLossPct: MAX_LOSS_PCT,
          optionPositions: holding(4),
          markFor: () => 1.5,
          orders: [
            brokerBuy(600, { orderId: 'buy-early', quantity: leftover, createdAt: EARLIER }),
            brokerBuy(100, { orderId: 'buy-late', quantity: 4, createdAt: LATER }),
          ],
        });
        seedLot(db, USER, buyAt('buy-early', EARLIER, 6, leftover), { orderId: 'buy-early' });
        seedLot(db, USER, buyAt('buy-late', LATER, 1, 4), { orderId: 'buy-late' });
        // An own-target limit sell of two, not filled yet: the ledger already counts them sold.
        seedLinkedSell(db, 'buy-late', 2, 'confirmed');

        // +50% on the 1.00 re-entry. With two contracts priced at the leftover's 6.00 it reads 3.50.
        await sweepMaxLoss(deps, flattening);

        expect(placedOrders(broker, 'option')).toHaveLength(0);
      }
    );

    it.each([
      { outside: 1, held: 3 },
      { outside: 3, held: 5 },
    ])(
      'a buy of $outside outside the system before the re-entry does not pull in the leftover lot',
      async ({ outside, held }) => {
        const { db, broker, flattening, deps } = setupMonitor({
          maxLossPct: MAX_LOSS_PCT,
          optionPositions: holding(held),
          markFor: () => 0.95,
          orders: [
            brokerBuy(400, { orderId: 'buy-early', quantity: 3, createdAt: EARLIER }),
            brokerBuy(105, { orderId: 'app-buy', quantity: outside, createdAt: BETWEEN }),
            brokerBuy(100, { orderId: 'buy-late', createdAt: LATER }),
          ],
        });
        seedLot(db, USER, buyAt('buy-early', EARLIER, 4, 3), { orderId: 'buy-early' });
        seedLot(db, USER, buyAt('buy-late', LATER, 1), { orderId: 'buy-late' });

        // Bought at 1.00 and 1.05: 0.95 is about -7%. With the leftover's 4.00 mixed in it reads 2.00 or more.
        await sweepMaxLoss(deps, flattening);

        expect(placedOrders(broker, 'option')).toHaveLength(0);
      }
    );

    it.each(LEFTOVER_CONTRACTS)(
      'a re-entry whose last fills are not read back yet does not pull in a leftover lot of %i',
      async (leftover) => {
        const { db, broker, flattening, deps } = setupMonitor({
          maxLossPct: MAX_LOSS_PCT,
          optionPositions: holding(4),
          markFor: () => 1,
          orders: [
            brokerBuy(400, { orderId: 'buy-early', quantity: leftover, createdAt: EARLIER }),
            brokerBuy(100, { orderId: 'buy-late', quantity: 4, createdAt: LATER }),
          ],
        });
        seedLot(db, USER, buyAt('buy-early', EARLIER, 4, leftover), { orderId: 'buy-early' });
        // Four ordered; the ledger has read back the first two.
        seedLot(db, USER, buyAt('buy-late', LATER, 1, 4), {
          orderId: 'buy-late',
          status: 'partially_filled',
          filledQuantity: 2,
        });

        // Flat on the 1.00 re-entry. With two contracts at the leftover's 4.00 it reads 2.50.
        await sweepMaxLoss(deps, flattening);

        expect(placedOrders(broker, 'option')).toHaveLength(0);
      }
    );

    it('a market re-entry plus one contract bought outside is not priced at the leftover lot', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(3),
        markFor: () => 1,
        orders: [
          brokerBuy(400, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(105, { orderId: 'app-buy', quantity: 1, createdAt: BETWEEN }),
          brokerBuy(100, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, LIMIT), {
        orderType: 'market',
        limitPrice: null,
        orderId: 'buy-late',
        averageFillPrice: 1,
      });

      // Bought at 1.00 and 1.05; the leftover's 4.00 alone would read -75%.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it('a cheap leftover lot does not hide a real loss on the re-entry', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(4),
        markFor: () => 0.95,
        orders: [
          brokerBuy(50, { orderId: 'buy-early', quantity: 3, createdAt: EARLIER }),
          brokerBuy(200, { orderId: 'buy-late', quantity: 4, createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 0.5, 3), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, 2, 4), { orderId: 'buy-late' });
      seedLinkedSell(db, 'buy-late', 2, 'confirmed');

      // -52.5% on the 2.00 re-entry. With two contracts at the leftover's 0.50 it reads 1.25, -24%.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 4, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $2.00)');
    });

    it('contracts of the older lot sold outside the system leave the lots holding more than the account', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(3),
        markFor: () => 1.5,
        orders: [
          brokerBuy(600, { orderId: 'buy-early', quantity: 3, createdAt: EARLIER }),
          brokerBuy(100, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 6, 3), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, 1), { orderId: 'buy-late' });

      // One left at 6.00 and two at 1.00: 2.67, so 1.50 is -44%. Weighted by
      // what the lots still show (3 and 2) it reads 4.00, -62.5%.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it('contracts of an earlier lot still held under a working sell are not priced at the re-entry', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(5),
        markFor: () => 1.9,
        orders: [
          brokerBuy(600, { orderId: 'buy-early', quantity: 3, createdAt: EARLIER }),
          brokerBuy(100, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 6, 3), { orderId: 'buy-early' });
      // Not filled, so the three are still held; the ledger shows that lot closed.
      seedLinkedSell(db, 'buy-early', 3, 'confirmed');
      seedLot(db, USER, buyAt('buy-late', LATER, 1), { orderId: 'buy-late' });

      // Three at 6.00 and two at 1.00: 4.00, so 1.90 is -52.5%. At the re-entry's 1.00 it reads +90%.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 5, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $4.00)');
    });

    it('a sell still working on a re-entry whose earlier lot a filled sell closed: the re-entry prices the position', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => WINNING_MARK,
        orders: [
          brokerBuy(400, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(159, { orderId: 'buy-late', createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });
      seedLinkedSell(db, 'buy-early', 2, 'filled');
      seedLot(db, USER, buyAt('buy-late', LATER, LIMIT), { orderId: 'buy-late', averageFillPrice: PAID });
      // An own-target limit sell of one, not filled yet: both contracts are still held.
      seedLinkedSell(db, 'buy-late', 1, 'confirmed');

      // The broker's own order bought both contracts held, so they are the re-entry's.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it("a newest lot whose order is not among the broker's buys is priced from broker history", async () => {
      const { db, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => 1.85,
        orders: [brokerBuy(380, { orderId: 'buy-early', createdAt: EARLIER })],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, 1), { orderId: 'buy-late', averageFillPrice: 1 });

      await sweepMaxLoss(deps, flattening);

      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $3.80)');
    });

    it('a leftover lot does not unseat the newest lot while that lot covers the position', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => 5.5,
        orders: [
          brokerBuy(600, { orderId: 'buy-early', quantity: 3, createdAt: EARLIER }),
          brokerBuy(100, { orderId: 'buy-late', quantity: 4, createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 6, 3), { orderId: 'buy-early' });
      seedLot(db, USER, buyAt('buy-late', LATER, 1, 4), { orderId: 'buy-late' });
      seedLinkedSell(db, 'buy-late', 2, 'filled');

      // +450% on the 1.00 re-entry: where broker history alone reads the fill as 100.
      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });
  });

  // A held entry approved at its original limit after the contract fell more
  // than 80% fills far under that limit, and the read-back stores a
  // per-contract fill under 20x the limit as it is reported.
  describe("a lot's stored fill against its own limit", () => {
    it('a fill stored far above the limit is not believed', async () => {
      let mark = 0.3;
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => mark,
        orders: [brokerBuy(30.4)],
      });
      // Filled at 0.304, reported as 30.4 and stored as 30.40.
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: 30.4 });

      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toHaveLength(0);

      mark = 0.15;
      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $0.30)');
    });

    it('a fill one tick above the stored limit is believed', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        // Above 5x the fill, where broker history alone reads it as 165.
        markFor: () => 8.5,
        orders: [brokerBuy(165)],
      });
      // The limit is placed rounded to the contract's tick; the stored one is not.
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: 1.65 });

      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    it('a limit stands in for a fill never stored when the broker reports that fill per share', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => 0.79,
        orders: [brokerBuy(1.55)],
      });
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT));

      await sweepMaxLoss(deps, flattening);

      // -50.6% of the 1.60 limit; -49% of the 1.55 the broker shows.
      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $1.60)');
    });

    it('a limit far above what the broker shows was paid does not stand in for a fill never stored', async () => {
      let mark = 0.3;
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => mark,
        orders: [brokerBuy(30.4)],
      });
      // Filled at 0.304 and never read back: the lot's only price is its 1.60 limit.
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT));

      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toHaveLength(0);

      mark = 0.15;
      await sweepMaxLoss(deps, flattening);
      expect(placedOrders(broker, 'option')).toMatchObject([{ side: 'sell', quantity: 2, type: 'market' }]);
      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $0.30)');
    });
  });

  describe('a later buy order of the contract that is not a lot', () => {
    it('an add cancelled before it bought anything does not unseat the lot', async () => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => WINNING_MARK,
        orders: [
          REPORTED_AS_159,
          // Robinhood reports an unfilled order's limit where a fill price would be.
          brokerBuy(1.2, { orderId: 'add', status: 'cancelled', quantity: 0, createdAt: AFTER }),
        ],
      });
      seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: PAID });

      await sweepMaxLoss(deps, flattening);

      expect(placedOrders(broker, 'option')).toHaveLength(0);
    });

    // Each of these may have added contracts the ledger does not hold as a
    // lot, so the position is priced as production prices it: from the
    // broker's 3.80 fill, not the lot's 4.00 limit.
    it.each([
      { order: 'still filling', status: 'partially_filled', quantity: 1 },
      { order: 'cancelled after a partial fill', status: 'cancelled', quantity: 1 },
      { order: 'working, nothing filled yet', status: 'queued', quantity: 0 },
    ])('an order $order keeps the position on broker history', async ({ status, quantity }) => {
      const { db, broker, flattening, deps } = setupMonitor({
        maxLossPct: MAX_LOSS_PCT,
        optionPositions: holding(2),
        markFor: () => 1.85,
        orders: [
          brokerBuy(380, { orderId: 'buy-early', createdAt: EARLIER }),
          brokerBuy(150, { orderId: 'buy-late', status, quantity, createdAt: LATER }),
        ],
      });
      seedLot(db, USER, buyAt('buy-early', EARLIER, 4), { orderId: 'buy-early' });

      await sweepMaxLoss(deps, flattening);

      expect((await exitsOf(db, USER))[0]!.reason).toContain('(entry $3.80)');
    });
  });

  it("another contract's lot does not price this one", async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => 1.5,
      orders: [REPORTED_AS_159],
    });
    seedLot(db, USER, submittedBuy('SPY', 20, { ...CONTRACT, strike: 780 }));

    // -5.7% on the 1.59 this contract cost; -92.5% on the other contract's 20.00.
    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
  });

  it('a sweep that cannot read the ledger sells no option, and still protects stock', async () => {
    const { db, broker, flattening, deps } = setupMonitor({
      maxLossPct: MAX_LOSS_PCT,
      optionPositions: holding(2),
      markFor: () => WINNING_MARK,
      orders: [REPORTED_AS_159],
      equityPositions: [{ symbol: 'PLTR', quantity: 10, averageEntryPrice: 2 }],
      quoteFor: () => 0.9,
    });
    seedLot(db, USER, submittedBuy('SPY', LIMIT, CONTRACT), { averageFillPrice: PAID });
    vi.spyOn(db, 'listOpenOptionLots').mockRejectedValueOnce(new Error('db down'));

    await sweepMaxLoss(deps, flattening);

    expect(placedOrders(broker, 'option')).toHaveLength(0);
    expect(placedOrders(broker, 'equity')).toMatchObject([{ side: 'sell', quantity: 10, type: 'market' }]);
  });
});

/** A filled buy the ledger counts as a lot: its message row names the Caller. */
function seedLot(
  db: FakeDb,
  accountId: string,
  buy: Decision,
  order: Partial<SubmittedOrder> = {}
): void {
  db.seedMessage({ messageId: buy.messageId, sentAt: buy.at });
  db.seedDecision(accountId, { ...buy, order: { ...buy.order!, ...order } });
}

interface OptionRow {
  readonly symbol: string;
  readonly optionType: 'call' | 'put';
  readonly strike: number;
  readonly expiration: string;
  readonly quantity: number;
}

const optionPositions = (rows: readonly OptionRow[]) =>
  rows.map((row) =>
    optionPosition(row.symbol, row.optionType, row.strike, row.expiration, row.quantity)
  );

function submittedBuy(
  symbol: string,
  limitPrice: number,
  option: { optionType: 'call' | 'put'; strike: number; expiration: string } | null = null,
  opts: { quantity?: number; at?: string; messageId?: string } = {}
): Decision {
  const order: SubmittedOrder = {
    symbol,
    side: 'buy',
    assetType: option ? 'option' : 'equity',
    quantity: opts.quantity ?? 2,
    orderType: 'limit',
    limitPrice,
    option,
    orderId: 'buy-1',
    status: 'filled',
  };
  return {
    at: opts.at ?? '2026-09-08T14:00:00.000Z',
    messageId: opts.messageId ?? `buy-${symbol}`,
    kind: 'submitted',
    code: null,
    reason: 'bought',
    ticker: symbol,
    action: 'buy',
    order,
  };
}

function setupMonitor(opts: {
  maxLossPct?: number | null;
  maxLossUsd?: number | null;
  equityPositions?: Array<{ symbol: string; quantity: number; averageEntryPrice?: number }>;
  optionPositions?: OptionRow[];
  markFor?: (symbol: string) => number;
  quoteFor?: (symbol: string) => number;
  /** The broker's order history; the fake offers none unless given. */
  orders?: readonly BrokerOrder[];
  ensureReady?: () => Promise<void>;
  executionMode?: TradeExecutionMode;
}) {
  const db = createFakeDb();
  db.seedBrokerTokens(USER, fakeTokens('tok'));
  db.seedSettings(
    USER,
    TradeSettingsSchema.parse({
      maxLossPct: opts.maxLossPct ?? null,
      maxLossUsd: opts.maxLossUsd ?? null,
    })
  );

  const broker = makeFakeBroker({
    positions: [
      ...(opts.equityPositions ?? []).map((row) =>
        equityPosition(row.symbol, row.quantity, row.averageEntryPrice ?? null)
      ),
      ...optionPositions(opts.optionPositions ?? []),
    ],
    equityMark: (symbol) => opts.quoteFor?.(symbol) ?? 150,
    optionMark: (contract) => opts.markFor?.(contract.symbol) ?? 0.97,
    orders: opts.orders ?? null,
  });

  const mcp = {
    isConnected: vi.fn().mockReturnValue(true),
    ensureReady: opts.ensureReady ?? vi.fn().mockResolvedValue(undefined),
  } as unknown as RobinhoodMcpClient;
  const enqueue = vi.fn(<T,>(_userId: string, run: () => Promise<T>) => run());
  const flattening = new Map<string, number>();
  const nowRef = { value: RTH };
  const deps = {
    db,
    brokers: makeFakeRegistry(() => ({ session: mcp, broker }), opts.executionMode),
    events: new TraderEvents(),
    enqueue: enqueue as MaxLossDeps['enqueue'],
    now: () => nowRef.value,
  };
  return { db, broker, enqueue, flattening, deps, nowRef };
}
