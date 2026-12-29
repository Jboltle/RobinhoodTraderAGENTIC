/**
 * Trading product lines plugged into the same dashboard. Each connected account
 * belongs to exactly one expansion; the pipeline fans a message only to accounts
 * whose expansion owns that caller.
 */
export const TRADING_EXPANSIONS = ['options', 'futures'] as const;
export type TradingExpansionId = (typeof TRADING_EXPANSIONS)[number];