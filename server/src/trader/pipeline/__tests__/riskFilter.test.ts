/**
 * riskFilter tests — fully deterministic, no LLM or network calls.
 *
 * Tests cover:
 *   - Allowlist / blocklist enforcement
 *   - Daily trade cap
 *   - Per-ticker cooldown
 *   - Confidence threshold
 *   - Regular-hours gate
 *   - Portfolio-percentage sizing for all keywords (small / medium / full)
 *   - Explicit quantity hints (shares / contracts)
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
  // Each value is a plain % of buying power. `full` is also the ceiling.
  equitySmallPct: 1.25,
  equityMediumPct: 2.5,
  equityFullPct: 5,
  optionsSmallPct: 0.5,
  optionsMediumPct: 1,
  optionsFullPct: 2,
  optionsLottoPct: 0.25,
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

  it('lotto_blocked for a lotto entry while lotto trades are off', async () => {
    expect(await codeOf({ ...BASE_OPTION, isLotto: true })).toBe('lotto_blocked');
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

  it('sizing comes from the settings object', async () => {
    const result = checkRiskWithSettings(
      { ...BASE_EQUITY, positionSize: 'full' },
      { ...SETTINGS, equityFullPct: 8 }
    );
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(8);
  });

  it('a size keyword is read straight off its setting, not scaled by anything', async () => {
    const result = checkRiskWithSettings(
      { ...BASE_EQUITY, positionSize: 'medium' },
      { ...SETTINGS, equityMediumPct: 3, equityFullPct: 9 }
    );
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(3);
  });

  it('a Medium set above Full is clamped to Full, so no keyword outsizes a full-size callout', async () => {
    const result = checkRiskWithSettings(
      { ...BASE_EQUITY, positionSize: 'medium' },
      { ...SETTINGS, equityMediumPct: 10, equityFullPct: 5 }
    );
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(5);
  });

  it('an options Small set above the options ceiling clamps to it', async () => {
    const result = checkRiskWithSettings(
      { ...BASE_OPTION, positionSize: 'small' },
      { ...SETTINGS, optionsSmallPct: 9, optionsFullPct: 2 }
    );
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(2);
  });
});

// ---------------------------------------------------------------------------
// Lotto toggle — off by default, entries only
// ---------------------------------------------------------------------------

describe('riskFilter — lotto trades', () => {
  const lottoEntry: Callout = { ...BASE_OPTION, isLotto: true };

  it('skips a lotto entry by default', () => {
    const result = checkRiskWithSettings(lottoEntry, SETTINGS);
    expect(result.allow).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/lotto trades are off/);
  });

  it('takes the same entry once the user turns lotto trades on', () => {
    expect(checkRiskWithSettings(lottoEntry, { ...SETTINGS, allowLottoTrades: true }).allow).toBe(true);
  });

  it('never gates an exit: a lotto already held must still be sold', () => {
    const lottoExit: Callout = { ...lottoEntry, action: 'sell', orderType: 'market', limitPrice: null };
    expect(checkRiskWithSettings(lottoExit, SETTINGS).allow).toBe(true);
  });

  it('leaves an entry the Caller did not call a lotto alone', () => {
    expect(checkRiskWithSettings(BASE_OPTION, SETTINGS).allow).toBe(true);
  });

  describe('sizing', () => {
    const LOTTO_ON: ResolvedTradeSettings = { ...SETTINGS, allowLottoTrades: true };
    const pctOf = (callout: Callout, settings = LOTTO_ON) => {
      const result = checkRiskWithSettings(callout, settings);
      expect(result.allow).toBe(true);
      return result.allow ? result.portfolioPct : NaN;
    };

    it('a lotto entry deploys optionsLottoPct, not Small', () => {
      expect(pctOf(lottoEntry)).toBeCloseTo(0.25);
    });

    it('the lotto label outranks a size word in the same message', () => {
      expect(pctOf({ ...lottoEntry, positionSize: 'medium' })).toBeCloseTo(0.25);
    });

    it('a Lotto set above the options ceiling clamps to it', () => {
      expect(pctOf(lottoEntry, { ...LOTTO_ON, optionsLottoPct: 9, optionsFullPct: 2 })).toBeCloseTo(2);
    });

    it('a stated contract count does not change the lotto size', () => {
      expect(pctOf({ ...lottoEntry, sizeHint: { kind: 'contracts', value: 3 } })).toBeCloseTo(0.25);
    });
  });
});

// ---------------------------------------------------------------------------
// Portfolio-percentage sizing
// ---------------------------------------------------------------------------

describe('riskFilter — equity keyword sizing', () => {
  it('no size keyword → medium (equityMediumPct = 2.5% of portfolio)', async () => {
    const result = await checkRisk({ ...BASE_EQUITY, positionSize: null });
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(2.5);
    expect(result.quantityHint).toBeNull();
  });

  it('positionSize=small → equitySmallPct = 1.25% of portfolio', async () => {
    const result = await checkRisk({ ...BASE_EQUITY, positionSize: 'small' });
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(1.25);
  });

  it('positionSize=full → equityFullPct = 5% of portfolio', async () => {
    const result = await checkRisk({ ...BASE_EQUITY, positionSize: 'full' });
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(5);
  });

  it.each([
    { sizeHint: { kind: 'shares', value: 10 }, positionSize: null, pct: 2.5 },
    { sizeHint: { kind: 'usd', value: 250 }, positionSize: null, pct: 2.5 },
    { sizeHint: { kind: 'shares', value: 10 }, positionSize: 'small', pct: 1.25 },
  ] as const)('a buy stating $sizeHint.value $sizeHint.kind is sized by its size word ($positionSize)', async ({ sizeHint, positionSize, pct }) => {
    const result = await checkRisk({ ...BASE_EQUITY, sizeHint, positionSize });

    expect(result).toMatchObject({ allow: true, quantityHint: null, portfolioPct: pct });
  });

  it('a sell stating a share count keeps it', async () => {
    const result = await checkRisk({ ...BASE_EQUITY, action: 'sell', sizeHint: { kind: 'shares', value: 10 } });

    expect(result).toMatchObject({ allow: true, quantityHint: 10 });
  });
});

describe('riskFilter — options keyword sizing', () => {
  it('no size keyword on option → small (optionsSmallPct = 0.5% of portfolio)', async () => {
    const result = await checkRisk({ ...BASE_OPTION, positionSize: null });
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(0.5);
    expect(result.quantityHint).toBeNull();
  });

  it('positionSize=full on option → optionsFullPct = 2% of portfolio', async () => {
    const result = await checkRisk({ ...BASE_OPTION, positionSize: 'full' });
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(2);
  });

  it('a buy stating a contract count is sized as if it stated none', async () => {
    const result = await checkRisk({ ...BASE_OPTION, positionSize: 'medium', sizeHint: { kind: 'contracts', value: 3 } });

    expect(result).toEqual(await checkRisk({ ...BASE_OPTION, positionSize: 'medium' }));
  });

  it('a sell stating a contract count keeps it, floored to a whole contract', async () => {
    const result = await checkRisk({ ...BASE_OPTION, action: 'sell', sizeHint: { kind: 'contracts', value: 3.9 } });

    expect(result).toMatchObject({ allow: true, quantityHint: 3 });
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

  it('TRIM sell callout → market sell allowed with medium sizing', async () => {
    const trimSell: Callout = {
      isCallout: true,
      isAddition: false,
      assetType: 'option',
      action: 'sell',
      ticker: 'QQQ',
      orderType: 'market',
      limitPrice: null,
      sizeHint: null,
      positionSize: 'medium',
      option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
      confidence: 0.88,
      rationale: 'TRIM QQQ 707C',
    };
    const result = await checkRisk(trimSell);
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.orderType).toBe('market');
    expect(result.limitPrice).toBeNull();
    expect(result.portfolioPct).toBeCloseTo(1); // optionsMediumPct
  });

  it('RUNNERS ONLY sell → optionsFullPct sizing', async () => {
    const runnersSell: Callout = {
      ...BASE_OPTION,
      action: 'sell',
      orderType: 'market',
      limitPrice: null,
      positionSize: 'full',
      ticker: 'QQQ',
      option: { optionType: 'call', strike: 707, expiration: '2026-06-11' },
      rationale: 'RUNNERS ONLY QQQ 707C',
    };
    const result = await checkRisk(runnersSell);
    expect(result.allow).toBe(true);
    if (!result.allow) return;
    expect(result.portfolioPct).toBeCloseTo(2);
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
