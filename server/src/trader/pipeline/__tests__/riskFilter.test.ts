/**
 * riskFilter tests — fully deterministic, no LLM or network calls.
 *
 * Tests cover:
 *   - Allowlist / blocklist enforcement
 *   - Daily trade cap
 *   - Per-ticker cooldown
 *   - Confidence threshold
 *   - Regular-hours gate
 *   - What an account must have set before it buys
 *   - The one entry amount
 *   - Options-specific guards
 */

import { describe, expect, it } from 'vitest';
import {
  NO_TRADES_YET,
  checkRisk as checkRiskWithSettings,
  isRegularUsTradingHours,
  type DerivedRiskState,
} from '../riskFilter.js';
import { TradeSettingsSchema } from '../../../shared/types.js';
import type { Callout, ResolvedTradeSettings } from '../../../shared/types.js';

// Settings come from the schema, so these tests fail if a default drifts away
// from what they assume.
const SETTINGS: ResolvedTradeSettings = TradeSettingsSchema.parse({
  executionMode: 'immediate',
  minConfidence: 0.7,
  blockedTickers: ['GME'],
  allowedTickers: [],          // empty = allow all
  regularHoursOnly: false,     // disabled by default in tests
  maxTradesPerDay: 3,
  cooldownSeconds: 60,
  tradingEnabled: true,
  entryPct: 2.5,
  maxSingleContractPct: 5,
  buyUnpricedCallouts: true,   // BASE_EQUITY states no price
});

const checkRisk = (callout: Callout, now?: Date) =>
  checkRiskWithSettings(callout, SETTINGS, NO_TRADES_YET, now);

// ---------------------------------------------------------------------------
// Base callout fixtures
// ---------------------------------------------------------------------------

const BASE_EQUITY: Callout = {
  isCallout: true,
  isAddition: false,
  assetType: 'equity',
  action: 'buy',
  ticker: 'AAPL',
  orderType: 'market',
  limitPrice: null,
  sizeHint: null,
  positionSize: null,
  option: null,
  confidence: 0.9,
  rationale: 'buy AAPL',
};

const BASE_OPTION: Callout = {
  isCallout: true,
  isAddition: false,
  assetType: 'option',
  action: 'buy',
  ticker: 'SPY',
  orderType: 'limit',
  limitPrice: 0.71,
  sizeHint: null,
  positionSize: null,
  option: { optionType: 'call', strike: 755, expiration: '2026-06-15' },
  confidence: 0.95,
  rationale: 'BTO SPY 755C',
};

// ---------------------------------------------------------------------------
// Guard rails
// ---------------------------------------------------------------------------

describe('riskFilter — guards', () => {
  it('allows a clean equity callout', async () => {
    const result = await checkRisk(BASE_EQUITY);
    expect(result.allow).toBe(true);
  });

  it('rejects when isCallout=false', async () => {
    const result = await checkRisk({ ...BASE_EQUITY, isCallout: false });
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/not a callout/);
  });

  it('rejects blocked ticker', async () => {
    const result = await checkRisk({ ...BASE_EQUITY, ticker: 'GME' });
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/blocked/);
  });

  it('rejects a buy with no stated price unless the user buys those', async () => {
    const skipping = { ...SETTINGS, buyUnpricedCallouts: false };
    const check = (callout: Callout) => checkRiskWithSettings(callout, skipping, NO_TRADES_YET);

    expect(await check(BASE_EQUITY)).toMatchObject({ allow: false, code: 'no_stated_price' });
    expect(await check({ ...BASE_EQUITY, orderType: 'limit', limitPrice: 20 })).toMatchObject({ allow: true });
    expect(await check({ ...BASE_EQUITY, action: 'sell' })).toMatchObject({ allow: true });
  });

  it('rejects low-confidence callout', async () => {
    const result = await checkRisk({ ...BASE_EQUITY, confidence: 0.5 });
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/confidence/);
  });

  it('applies minConfidence to Jev callouts the same as other engines', async () => {
    const result = await checkRisk({ ...BASE_OPTION, confidence: 0.65, engine: 'jev' });
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/confidence/);
  });

  it('rejects option callout missing contract details', async () => {
    const result = await checkRisk({ ...BASE_OPTION, option: null });
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/missing contract/);
  });

  it('rejects equity callout with contracts sizeHint', async () => {
    const result = await checkRisk({
      ...BASE_EQUITY,
      sizeHint: { kind: 'contracts', value: 5 },
    });
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/not valid for equity/);
  });
});

// ---------------------------------------------------------------------------
// Rejection codes — every guard carries a machine-readable code
// ---------------------------------------------------------------------------

describe('riskFilter — rejection codes', () => {
  const codeOf = async (
    callout: Callout,
    settings = SETTINGS,
    now?: Date,
    state: DerivedRiskState = NO_TRADES_YET
  ) => {
    const result = checkRiskWithSettings(callout, settings, state, now);
    expect(result.allow).toBe(false);
    return (result as { code: string }).code;
  };

  it('not_callout when isCallout=false', async () => {
    expect(await codeOf({ ...BASE_EQUITY, isCallout: false })).toBe('not_callout');
  });

  it('missing_contract for optionless option callout', async () => {
    expect(await codeOf({ ...BASE_OPTION, option: null })).toBe('missing_contract');
  });

  it('invalid_sizing for equity with contracts hint', async () => {
    expect(
      await codeOf({ ...BASE_EQUITY, sizeHint: { kind: 'contracts', value: 5 } })
    ).toBe('invalid_sizing');
  });

  it('low_confidence below threshold', async () => {
    expect(await codeOf({ ...BASE_EQUITY, confidence: 0.5 })).toBe('low_confidence');
  });

  it('ticker_blocked for blocklisted ticker', async () => {
    expect(await codeOf({ ...BASE_EQUITY, ticker: 'GME' })).toBe('ticker_blocked');
  });

  it('ticker_not_allowed when allowlist excludes the ticker', async () => {
    expect(
      await codeOf(BASE_EQUITY, { ...SETTINGS, allowedTickers: ['TSLA'] })
    ).toBe('ticker_not_allowed');
  });

  it.each([{ isLotto: true }, { isRisky: true }])('risky_blocked for %j while risky trades are off', async (label) => {
    expect(await codeOf({ ...BASE_OPTION, ...label })).toBe('risky_blocked');
  });

  it('entry_size_required without an entry amount, whether trading is on or off', async () => {
    expect(await codeOf(BASE_OPTION, { ...SETTINGS, entryPct: null })).toBe('entry_size_required');
    expect(await codeOf(BASE_OPTION, { ...SETTINGS, entryPct: null, tradingEnabled: false })).toBe('entry_size_required');
  });

  it('trading_off while trading is off', async () => {
    expect(await codeOf(BASE_OPTION, { ...SETTINGS, tradingEnabled: false })).toBe('trading_off');
  });

  it('outside_market_hours when the gate is on', async () => {
    // Saturday noon UTC — never regular hours.
    expect(
      await codeOf(BASE_EQUITY, { ...SETTINGS, regularHoursOnly: true }, new Date('2026-07-11T12:00:00Z'))
    ).toBe('outside_market_hours');
  });

  it('daily_cap_reached when maxTradesPerDay is 0', async () => {
    expect(await codeOf(BASE_EQUITY, { ...SETTINGS, maxTradesPerDay: 0 })).toBe('daily_cap_reached');
  });

  it('lets an exit through when the daily cap is reached', () => {
    const exit = checkRiskWithSettings({ ...BASE_EQUITY, action: 'sell' }, { ...SETTINGS, maxTradesPerDay: 0 }, {
      entriesToday: 5,
      lastSubmittedForTicker: null,
    });
    expect(exit.allow).toBe(true);
  });

  it('cooldown_active right after a submitted order for the same ticker', async () => {
    const now = new Date('2026-06-15T14:00:00Z');
    expect(
      await codeOf(BASE_EQUITY, SETTINGS, now, {
        entriesToday: 1,
        lastSubmittedForTicker: new Date(now.getTime() - 30_000),
      })
    ).toBe('cooldown_active');
  });

  it('lets an exit through right after an entry on the same ticker', () => {
    const now = new Date('2026-06-15T14:00:00Z');
    const exit = checkRiskWithSettings({ ...BASE_EQUITY, action: 'sell' }, SETTINGS, {
      entriesToday: 1,
      lastSubmittedForTicker: new Date(now.getTime() - 30_000),
    }, now);
    expect(exit.allow).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Settings override — the same callout flips outcome with different settings
// ---------------------------------------------------------------------------

describe('riskFilter — per-user settings', () => {
  it("a stricter minConfidence rejects a callout the baseline user's settings allow", async () => {
    const baseline = checkRiskWithSettings(BASE_EQUITY, SETTINGS);
    expect(baseline.allow).toBe(true);

    const strict = checkRiskWithSettings(BASE_EQUITY, { ...SETTINGS, minConfidence: 0.95 });
    expect(strict.allow).toBe(false);
    expect((strict as { reason: string }).reason).toMatch(/confidence 0\.90 < threshold 0\.95/);
  });

  it("one user's blocklist rejects a ticker another user can trade", async () => {
    const result = checkRiskWithSettings(BASE_EQUITY, {
      ...SETTINGS,
      blockedTickers: ['AAPL'],
    });
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/AAPL is blocked/);
  });
});

// ---------------------------------------------------------------------------
// Risky callouts and exits
// ---------------------------------------------------------------------------

describe('riskFilter — what never stops an exit', () => {
  it('no entry amount, trading off and risky trades off', () => {
    const exit: Callout = { ...BASE_OPTION, isLotto: true, action: 'sell', orderType: 'market', limitPrice: null };
    const result = checkRiskWithSettings(exit, { ...SETTINGS, entryPct: null, tradingEnabled: false });

    expect(result).toMatchObject({ allow: true, orderType: 'market', limitPrice: null });
  });
});

// ---------------------------------------------------------------------------
// Entry amount
// ---------------------------------------------------------------------------

describe('riskFilter — entry amount', () => {
  it.each([
    { name: 'stock', callout: BASE_EQUITY },
    { name: 'an option', callout: BASE_OPTION },
    { name: 'a size word', callout: { ...BASE_OPTION, positionSize: 'full' } },
    { name: 'a stated count', callout: { ...BASE_OPTION, sizeHint: { kind: 'contracts', value: 3 } } },
    { name: 'a stated dollar amount', callout: { ...BASE_EQUITY, sizeHint: { kind: 'usd', value: 250 } } },
  ] as const)('is the same percentage for $name', ({ callout }) => {
    expect(checkRisk(callout)).toMatchObject({ allow: true, portfolioPct: 2.5 });
  });

  it('is the same for a risky callout the account takes', () => {
    const result = checkRiskWithSettings(
      { ...BASE_OPTION, isLotto: true },
      { ...SETTINGS, allowRiskyTrades: true, riskyMaxUsd: 100 }
    );
    expect(result).toMatchObject({ allow: true, portfolioPct: 2.5 });
  });

  it('limit order sets limitPrice from callout', async () => {
    const result = await checkRisk(BASE_OPTION); // limitPrice=0.71
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.limitPrice).toBe(0.71);
    expect(result.orderType).toBe('limit');
  });

  it('market order clears limitPrice', async () => {
    const result = await checkRisk({ ...BASE_OPTION, orderType: 'market', limitPrice: null });
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.limitPrice).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Trading hours
// ---------------------------------------------------------------------------

describe('isRegularUsTradingHours', () => {
  const at = (dateStr: string) => new Date(dateStr);

  it('09:31 ET Mon → true', () => {
    expect(isRegularUsTradingHours(at('2026-06-15T13:31:00Z'))).toBe(true);
  });

  it('09:29 ET Mon → false (pre-market)', () => {
    expect(isRegularUsTradingHours(at('2026-06-15T13:29:00Z'))).toBe(false);
  });

  it('16:00 ET Mon → false (after close)', () => {
    expect(isRegularUsTradingHours(at('2026-06-15T20:00:00Z'))).toBe(false);
  });

  it('15:59 ET Mon → true', () => {
    expect(isRegularUsTradingHours(at('2026-06-15T19:59:00Z'))).toBe(true);
  });

  it('Saturday → false', () => {
    expect(isRegularUsTradingHours(at('2026-06-13T15:00:00Z'))).toBe(false);
  });

  it('Sunday → false', () => {
    expect(isRegularUsTradingHours(at('2026-06-14T15:00:00Z'))).toBe(false);
  });
});
