import { isAllowed } from '../../shared/config.js';
import {
  isRiskyCallout,
  type Callout,
  type RejectionCode,
  type ResolvedTradeSettings,
  type RiskCheck,
} from '../../shared/types.js';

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

/** Why the account's own settings buy nothing from this callout, or null. Says nothing about a sale: those never stop here. */
export function entryRefusal(
  settings: Pick<ResolvedTradeSettings, 'entryPct' | 'tradingEnabled' | 'allowRiskyTrades'>,
  isRisky: boolean
): { readonly code: RejectionCode; readonly reason: string } | null {
  // First, because it has to be fixed before trading can be turned on at all.
  if (settings.entryPct === null) {
    return { code: 'entry_size_required', reason: 'This account buys nothing until you set an entry amount in Settings' };
  }
  if (!settings.tradingEnabled) return { code: 'trading_off', reason: 'Trading is off for this account' };
  if (isRisky && !settings.allowRiskyTrades) {
    return { code: 'risky_blocked', reason: 'This is a risky callout, and this account skips those' };
  }
  return null;
}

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
  if (callout.action === 'buy') {
    const refusal = entryRefusal(settings, isRiskyCallout(callout));
    if (refusal !== null) return { allow: false, ...refusal };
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

  return {
    allow: true,
    assetType: callout.assetType,
    // A number or a size word the Caller states fits their account, not this
    // user's, so it never sizes an entry. An exit is sized from what is held.
    portfolioPct: settings.entryPct ?? 0,
    limitPrice,
    orderType: callout.orderType,
    maxSingleContractPct: settings.maxSingleContractPct,
    closeOrTrimPct: settings.closeOrTrimPct,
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
