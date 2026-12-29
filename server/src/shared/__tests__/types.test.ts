/**
 * TradeSettingsSchema parse shapes for Following
 * (docs/specs/0001-caller-following.md): the three semantics the spec pins.
 */
import { describe, expect, it } from 'vitest';

import { TradeSettingsSchema } from '../types.js';

describe('TradeSettingsSchema — executionMode', () => {
  it('defaults a new account to approval', () => {
    expect(TradeSettingsSchema.parse({}).executionMode).toBe('approval');
  });
});

describe('TradeSettingsSchema — followedCallerIds', () => {
  it('defaults to an empty list: follow no one until Callers are picked', () => {
    expect(TradeSettingsSchema.parse({}).followedCallerIds).toEqual([]);
  });

  it('keeps an empty list: follow no one', () => {
    expect(TradeSettingsSchema.parse({ followedCallerIds: [] }).followedCallerIds).toEqual([]);
  });

  it('keeps an explicit null: legacy rows still follow every Caller', () => {
    expect(TradeSettingsSchema.parse({ followedCallerIds: null }).followedCallerIds).toBeNull();
  });

  it('keeps an explicit list: follow exactly those author ids', () => {
    expect(
      TradeSettingsSchema.parse({ followedCallerIds: ['author-1', 'author-2'] }).followedCallerIds
    ).toEqual(['author-1', 'author-2']);
  });
});

describe('TradeSettingsSchema — allowLottoTrades', () => {
  it('defaults to off: a lotto is skipped until the user opts in', () => {
    expect(TradeSettingsSchema.parse({}).allowLottoTrades).toBe(false);
  });

  it('keeps an explicit opt-in', () => {
    expect(TradeSettingsSchema.parse({ allowLottoTrades: true }).allowLottoTrades).toBe(true);
  });

  it('skips callouts with no stated price by default, with 5% slippage for when they are on', () => {
    expect(TradeSettingsSchema.parse({})).toMatchObject({ buyUnpricedCallouts: false, slippagePct: 5 });
  });

  it.each([
    { slippagePct: -0.01, valid: false },
    { slippagePct: 0, valid: true },
    { slippagePct: 10, valid: true },
    { slippagePct: 10.01, valid: false },
  ])('slippage of $slippagePct% is valid: $valid', ({ slippagePct, valid }) => {
    expect(TradeSettingsSchema.safeParse({ slippagePct }).success).toBe(valid);
  });

  it('sizes a lotto at a quarter percent by default, under Small', () => {
    const settings = TradeSettingsSchema.parse({});
    expect(settings.optionsLottoPct).toBe(0.25);
    expect(settings.optionsLottoPct).toBeLessThan(settings.optionsSmallPct);
  });
});

describe('TradeSettingsSchema — max loss', () => {
  it('defaults both thresholds to off', () => {
    const settings = TradeSettingsSchema.parse({});
    expect(settings.maxLossPct).toBeNull();
    expect(settings.maxLossUsd).toBeNull();
  });

  it('accepts 0 (the trip function treats it as off)', () => {
    expect(TradeSettingsSchema.parse({ maxLossPct: 0, maxLossUsd: 0 })).toMatchObject({
      maxLossPct: 0,
      maxLossUsd: 0,
    });
  });

  it('keeps an explicit percent and dollar cap', () => {
    expect(TradeSettingsSchema.parse({ maxLossPct: 50, maxLossUsd: 150 })).toMatchObject({
      maxLossPct: 50,
      maxLossUsd: 150,
    });
  });
});
