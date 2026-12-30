/**
 * TradeSettingsSchema parse shapes for Following
 * (docs/specs/0001-caller-following.md) and for a new account.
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

  it('takes Caller ids, and neither "everyone" nor a Discord author id', () => {
    const followedCallerIds = ['0b6f1c52-7d0e-4c7b-9a55-3f0c1f9f2b11'];
    expect(TradeSettingsSchema.parse({ followedCallerIds }).followedCallerIds).toEqual(followedCallerIds);
    expect(TradeSettingsSchema.safeParse({ followedCallerIds: null }).success).toBe(false);
    expect(TradeSettingsSchema.safeParse({ followedCallerIds: ['author-1'] }).success).toBe(false);
  });
});

describe('TradeSettingsSchema — what a new account may buy', () => {
  it('buys nothing: trading off, no amounts, no risky trades', () => {
    expect(TradeSettingsSchema.parse({})).toMatchObject({
      tradingEnabled: false,
      entryPct: null,
      closeOrTrimPct: null,
      allowRiskyTrades: false,
      riskyMaxPct: null,
      riskyMaxUsd: null,
    });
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
