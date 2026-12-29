import { describe, expect, it } from 'vitest';
import type { SubmittedOrder } from '../../shared/types.js';
import { checkDailyLoss, dailyLossEnabled, dailyLossLimitUsd, DayStartBuyingPower, realizedOptionPnl } from '../dailyLoss.js';
import type { LotRow } from '../lots.js';

const OPTION = { optionType: 'call' as const, strike: 660, expiration: '2026-12-04' };

function order(overrides: Partial<SubmittedOrder>): SubmittedOrder {
  return {
    symbol: 'QQQ',
    side: 'buy',
    assetType: 'option',
    quantity: 10,
    orderType: 'limit',
    limitPrice: 1,
    option: OPTION,
    orderId: 'o',
    status: 'filled',
    ...overrides,
  };
}

const buy = (id: string, price: number, quantity = 10): LotRow => ({
  id,
  messageId: id,
  action: 'buy',
  authorId: 'caller',
  at: '2026-12-04T14:30:00.000Z',
  order: order({ quantity, averageFillPrice: price }),
});

const sell = (id: string, lotId: string, price: number | null, quantity: number, filledAt: string): LotRow => ({
  id,
  messageId: id,
  action: 'sell',
  authorId: 'caller',
  at: filledAt,
  order: order({ side: 'sell', quantity, averageFillPrice: price, filledAt, lots: [{ lotId, quantity }] }),
});

const DAY = new Date('2026-12-04T00:00:00.000Z');

describe('realizedOptionPnl', () => {
  it('prices each sell against its lot entry, times 100', () => {
    const rows = [
      buy('b1', 1.3, 31),
      sell('s1', 'b1', 0.55, 31, '2026-12-04T15:57:00.000Z'),
      buy('b2', 1.0, 10),
      sell('s2', 'b2', 1.5, 4, '2026-12-04T16:00:00.000Z'),
    ];
    // (0.55 - 1.30) * 31 * 100 = -2325; (1.5 - 1.0) * 4 * 100 = +200
    expect(realizedOptionPnl(rows, DAY)).toBe(-2125);
  });

  it('ignores sells filled before the day started and sells with no fill price yet', () => {
    const rows = [
      buy('b1', 1, 10),
      sell('s-yesterday', 'b1', 0.5, 5, '2026-12-03T19:00:00.000Z'),
      sell('s-pending', 'b1', null, 5, '2026-12-04T15:00:00.000Z'),
    ];
    expect(realizedOptionPnl(rows, DAY)).toBe(0);
  });

  it('counts only the contracts that actually filled', () => {
    const partial = sell('s1', 'b1', 0.5, 10, '2026-12-04T15:00:00.000Z');
    const rows = [
      buy('b1', 1, 10),
      { ...partial, order: { ...partial.order!, status: 'partially_filled', filledQuantity: 3 } },
    ];
    expect(realizedOptionPnl(rows, DAY)).toBe(-150);
  });
});

describe('daily loss limit', () => {
  it('is off unless a threshold is set', () => {
    expect(dailyLossEnabled({ maxDailyLossPct: null, maxDailyLossUsd: null })).toBe(false);
    expect(dailyLossEnabled({ maxDailyLossPct: 0, maxDailyLossUsd: 0 })).toBe(false);
    expect(dailyLossLimitUsd({ maxDailyLossPct: null, maxDailyLossUsd: null }, 50_000)).toBeNull();
  });

  it('takes the smaller of the dollar and percent limits', () => {
    expect(dailyLossLimitUsd({ maxDailyLossPct: 5, maxDailyLossUsd: 3_000 }, 50_000)).toBe(2_500);
    expect(dailyLossLimitUsd({ maxDailyLossPct: 5, maxDailyLossUsd: 1_000 }, 50_000)).toBe(1_000);
    expect(dailyLossLimitUsd({ maxDailyLossPct: 5, maxDailyLossUsd: null }, 50_000)).toBe(2_500);
  });

  it('blocks once the loss reaches the limit, not before, and never on a green day', () => {
    expect(checkDailyLoss(-2_499, 2_500)).toEqual({ blocked: false });
    expect(checkDailyLoss(-2_500, 2_500)).toEqual({ blocked: true, lossUsd: 2_500, limitUsd: 2_500 });
    expect(checkDailyLoss(4_000, 2_500)).toEqual({ blocked: false });
    expect(checkDailyLoss(-10_000, null)).toEqual({ blocked: false });
  });

  it('keeps the first buying power of the day as the percent base', () => {
    const bases = new DayStartBuyingPower();
    expect(bases.remember('a', DAY, 77_000)).toBe(77_000);
    expect(bases.remember('a', DAY, 60_000)).toBe(77_000);
    expect(bases.remember('a', new Date('2026-12-05T00:00:00.000Z'), 61_000)).toBe(61_000);
  });
});
