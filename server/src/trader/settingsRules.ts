/**
 * The rules that tie an account's settings together. The database enforces
 * them (the accounts_* constraints in sql/greenfield/20261229200000_accounts.sql),
 * so no two saves can slip past them; this is what the user is told.
 */
import type { ResolvedTradeSettings } from '../shared/types.js';

interface SettingsRule {
  /** The table constraint that enforces it. */
  readonly constraint: string;
  readonly message: string;
  /** The same rule in code, for the in-memory database of the tests. */
  readonly isBroken: (settings: ResolvedTradeSettings, isPaper: boolean) => boolean;
}

/** 0 means off, like null. */
export const hasMaxLoss = ({ maxLossPct, maxLossUsd }: Pick<ResolvedTradeSettings, 'maxLossPct' | 'maxLossUsd'>): boolean =>
  (maxLossPct ?? 0) > 0 || (maxLossUsd ?? 0) > 0;

export const SETTINGS_RULES: readonly SettingsRule[] = [
  {
    constraint: 'accounts_trading_needs_entry',
    message: 'Set an entry amount first. Trading cannot be on without one.',
    isBroken: (s) => s.tradingEnabled && s.entryPct === null,
  },
  {
    constraint: 'accounts_trading_needs_close_or_trim',
    message:
      "Set how much each trim sells first. Trading cannot be on without it while this account copies its Callers' exits.",
    isBroken: (s) => s.tradingEnabled && s.exitMode !== 'ladder' && s.closeOrTrimPct === null,
  },
  {
    constraint: 'accounts_own_exits_need_max_loss',
    message: 'Your own exits need a Max Loss. Set one in % or in $.',
    isBroken: (s) => s.exitMode !== 'caller' && !hasMaxLoss(s),
  },
  {
    constraint: 'accounts_live_needs_max_loss',
    message: 'A real-money account needs a Max Loss while trading is on. Set one in % or in $.',
    isBroken: (s, isPaper) => s.tradingEnabled && !isPaper && !hasMaxLoss(s),
  },
  {
    constraint: 'accounts_risky_needs_limit',
    message: 'Set the most one risky trade may cost, in % or in $, before allowing risky trades.',
    isBroken: (s) => s.allowRiskyTrades && s.riskyMaxPct === null && s.riskyMaxUsd === null,
  },
];

/** A save the rules refuse. Its message is for the user; nothing was changed. */
export class SettingsRuleError extends Error {
  override readonly name = 'SettingsRuleError';
}
