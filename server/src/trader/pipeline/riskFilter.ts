import { isAllowed } from '../../shared/config.js';
import type {
  Callout,
  PositionSize,
  ResolvedTradeSettings,
  RiskCheck,
} from '../../shared/types.js';

// =============================================================================
// Sizing — keyword → portfolio percentage
//
// Every size setting is already a plain percentage of available buying power,
// so resolving a keyword is a lookup, not a calculation. There is exactly one
// rule to remember: `full` is the per-trade ceiling. Small and Medium clamp to
// it, and so do explicit dollar / share / contract counts, so no callout can
// ever deploy more than Full no matter how the other fields are set.
//
// Equity:   portfolioPct → notional = buyingPower × pct/100 → shares via quote
// Options:  portfolioPct → notional = buyingPower × pct/100 → contracts via premium
//
// The pipeline fetches buying power once and does the dollar conversion.
// =============================================================================

function sizePct(
  size: PositionSize,
  isOption: boolean,
  settings: ResolvedTradeSettings
): number {
  const ceiling = isOption ? settings.optionsFullPct : settings.equityFullPct;
  // Nothing may exceed the ceiling, including a Small or Medium that the user
  // typed above it. Without this a "medium size" callout would quietly deploy
  // more than a "full size" one.
  switch (size) {
    case 'small':  return Math.min(isOption ? settings.optionsSmallPct  : settings.equitySmallPct,  ceiling);
    case 'medium': return Math.min(isOption ? settings.optionsMediumPct : settings.equityMediumPct, ceiling);
    case 'full':   return ceiling;
  }
}

function resolveSize(
  callout: Callout,
  settings: ResolvedTradeSettings
): { portfolioPct: number; quantityHint: number | null } {
  const isOption = callout.assetType === 'option';
  const ceilingPct = sizePct('full', isOption, settings);

  // Explicit share / contract count bypasses percentage sizing entirely.
  if (callout.sizeHint?.kind === 'shares') {
    return { portfolioPct: ceilingPct, quantityHint: Math.floor(callout.sizeHint.value) };
  }
  if (callout.sizeHint?.kind === 'contracts') {
    return { portfolioPct: ceilingPct, quantityHint: Math.floor(callout.sizeHint.value) };
  }

  // Explicit USD amount: honour it up to the ceiling (pipeline enforces it).
  // We still return portfolioPct = ceilingPct so the pipeline knows the limit.
  // The pipeline reads callout.sizeHint.kind === 'usd' and uses min(usdAmt, notional_from_ceiling).
  if (callout.sizeHint?.kind === 'usd') {
    return { portfolioPct: ceilingPct, quantityHint: null };
  }

  // A lotto has its own size. The label outranks any size word riding along
  // with it: "Super Lotto … Trim Targets:" once sized medium off "trim".
  if (isOption && callout.isLotto) {
    return { portfolioPct: Math.min(settings.optionsLottoPct, ceilingPct), quantityHint: null };
  }

  const size: PositionSize = callout.positionSize ?? (isOption ? 'small' : 'medium');
  return { portfolioPct: sizePct(size, isOption, settings), quantityHint: null };
}

// =============================================================================
// Daily state, derived from the trades table
//
// Nothing is cached in the process: the counters ARE the trade rows, so the
// daily cap and cooldowns survive a restart. They previously lived in a
// module-level object backed by state/risk.json, which meant every deploy
// silently reset the daily cap to zero.
// =============================================================================

/** The refusal for a buy with no stated price on an account that skips those. */
export const UNPRICED_BUYS_OFF = {
  code: 'no_stated_price',
  reason: 'the callout states no price, and buying those is off in your settings',
} as const;

/** One user's trading history, reduced to what the guards below need. */
export interface DerivedRiskState {
  /** Entries (buys) this account has submitted since the start of the local day; exits never count. */
  readonly entriesToday: number;
  /** When this user last submitted an order for the callout's ticker. */
  readonly lastSubmittedForTicker: Date | null;
}

export const NO_TRADES_YET: DerivedRiskState = {
  entriesToday: 0,
  lastSubmittedForTicker: null,
};

/** Source of the two count queries behind DerivedRiskState. */
export interface RiskHistory {
  countEntriesSince(accountId: string, since: Date): Promise<number>;
  lastSubmittedAt(accountId: string, ticker: string): Promise<Date | null>;
}

/** Local midnight — the daily cap resets with the trading day, not with UTC. */
export function startOfDay(now: Date = new Date()): Date {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight;
}

export async function deriveRiskState(
  history: RiskHistory,
  accountId: string,
  ticker: string | null,
  now: Date = new Date()
): Promise<DerivedRiskState> {
  const [entriesToday, lastSubmittedForTicker] = await Promise.all([
    history.countEntriesSince(accountId, startOfDay(now)),
    ticker ? history.lastSubmittedAt(accountId, ticker) : Promise.resolve(null),
  ]);
  return { entriesToday, lastSubmittedForTicker };
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Evaluate a callout against deterministic risk rules using the acting user's
 * settings and their trade history. Supports both equity (notional-based
 * sizing) and options (contract-count sizing).
 */
export function checkRisk(
  callout: Callout,
  settings: ResolvedTradeSettings,
  state: DerivedRiskState = NO_TRADES_YET,
  now: Date = new Date()
): RiskCheck {
  if (!callout.isCallout || !callout.action || !callout.ticker) {
    return { allow: false, code: 'not_callout', reason: 'not a callout' };
  }
  // An exit no entry of the Caller's could be matched to: never guess the contract.
  if (callout.tickerOnlyExit && !callout.option) {
    return {
      allow: false,
      code: 'missing_contract',
      reason: `exit names only ${callout.ticker} and matched no open entry from this Caller`,
    };
  }
  if (callout.assetType === 'option' && !callout.option) {
    return { allow: false, code: 'missing_contract', reason: 'option callout missing contract details' };
  }
  if (callout.assetType === 'equity' && callout.sizeHint?.kind === 'contracts') {
    return { allow: false, code: 'invalid_sizing', reason: 'contracts sizing is not valid for equity orders' };
  }
  // minConfidence in settings is the floor for both engines; approval mode is
  // the only other hold.
  if (callout.confidence < settings.minConfidence) {
    return {
      allow: false,
      code: 'low_confidence',
      reason: `confidence ${callout.confidence.toFixed(2)} < threshold ${settings.minConfidence}`,
    };
  }

  const ticker = callout.ticker.toUpperCase();

  if (settings.blockedTickers.includes(ticker)) {
    return { allow: false, code: 'ticker_blocked', reason: `${ticker} is blocked` };
  }
  if (
    settings.allowedTickers.length > 0 &&
    !settings.allowedTickers.includes('*') &&
    !isAllowed(ticker, settings.allowedTickers)
  ) {
    return { allow: false, code: 'ticker_not_allowed', reason: `${ticker} not in allowlist` };
  }
  // Entries only: a lotto the user did take still has to be sold when the
  // Caller sells it, whatever the toggle says by then.
  if (callout.action === 'buy' && callout.isLotto && !settings.allowLottoTrades) {
    return { allow: false, code: 'lotto_blocked', reason: 'lotto trades are off in your settings' };
  }
  const limitPrice = callout.orderType === 'limit' ? callout.limitPrice : null;
  if (callout.action === 'buy' && limitPrice === null && !settings.buyUnpricedCallouts) {
    return { allow: false, ...UNPRICED_BUYS_OFF };
  }
  if (settings.regularHoursOnly && !isRegularUsTradingHours(now)) {
    return { allow: false, code: 'outside_market_hours', reason: 'outside regular US trading hours' };
  }
  // Entries only: an exit must never be stranded by the cap.
  if (callout.action === 'buy' && state.entriesToday >= settings.maxTradesPerDay) {
    return { allow: false, code: 'daily_cap_reached', reason: `daily trade cap reached (${settings.maxTradesPerDay})` };
  }

  // Entries only: the cooldown stops repeated entries, and an exit right after
  // an entry is the one order that cannot wait.
  if (callout.action === 'buy' && state.lastSubmittedForTicker !== null) {
    const elapsed = now.getTime() - state.lastSubmittedForTicker.getTime();
    if (elapsed < settings.cooldownSeconds * 1000) {
      const secs = Math.ceil((settings.cooldownSeconds * 1000 - elapsed) / 1000);
      return { allow: false, code: 'cooldown_active', reason: `${ticker} cooldown active (${secs}s remaining)` };
    }
  }

  const { portfolioPct, quantityHint } = resolveSize(callout, settings);

  return {
    allow: true,
    assetType: callout.assetType,
    portfolioPct,
    quantityHint,
    limitPrice,
    orderType: callout.orderType,
    maxSingleContractPct: settings.maxSingleContractPct,
    optionsFullPct: settings.optionsFullPct,
  };
}

// =============================================================================
// Helpers
// =============================================================================

export function isRegularUsTradingHours(now: Date): boolean {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = fmt.formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const minutes = hour * 60 + minute;
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}
