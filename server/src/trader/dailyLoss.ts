/**
 * Daily loss limit: once an account has lost a set amount today, it opens no
 * new positions until tomorrow. Exits still run, so open positions can close.
 *
 * The limit is a dollar amount, a percent of the day's starting buying power,
 * or both (whichever is hit first). Today's loss is the realized P&L of the
 * option contracts this system bought and sold today, from its own ledger:
 * every sell that closed a lot, priced at its fill against the lot's entry.
 *
 * ponytail: realized only. An open position that is underwater does not count
 * until it is sold; a same-day option that expires unsold counts on no day.
 * Upgrade path: add the open lots' unrealized P&L from the marks Max Loss
 * already reads.
 * ponytail: share sells are not counted. Upgrade path: an equity lot ledger.
 */
import type { ResolvedTradeSettings, SubmittedOrder } from '../shared/types.js';
import type { LotRow } from './lots.js';

/** Option contracts are 100 shares. */
const OPTION_MULTIPLIER = 100;

const FILLED = new Set(['filled', 'partially_filled']);

function filledQty(order: SubmittedOrder): number {
  const status = order.status?.toLowerCase() ?? '';
  if (!FILLED.has(status)) return 0;
  if (order.filledQuantity != null && order.filledQuantity > 0) return Math.floor(order.filledQuantity);
  return status === 'filled' ? Math.floor(order.quantity) : 0;
}

function entryPrice(order: SubmittedOrder | null): number | null {
  if (!order) return null;
  return order.averageFillPrice ?? order.limitPrice ?? null;
}

/**
 * Realized dollars on option lots closed by sells that filled at or after
 * `since`. Negative is a loss. A sell with no fill price yet, or whose lot has
 * no entry price, is skipped rather than guessed.
 */
export function realizedOptionPnl(rows: readonly LotRow[], since: Date): number {
  const buys = new Map<string, SubmittedOrder | null>();
  for (const row of rows) if (row.action === 'buy') buys.set(row.id, row.order);

  let pnl = 0;
  for (const row of rows) {
    const order = row.order;
    if (row.action !== 'sell' || !order?.lots?.length || order.assetType !== 'option') continue;
    const exit = order.averageFillPrice;
    if (exit == null) continue;
    const filledAt = new Date(order.filledAt ?? row.at);
    if (filledAt < since) continue;
    let left = filledQty(order);
    for (const link of order.lots) {
      if (left <= 0) break;
      const quantity = Math.min(link.quantity, left);
      left -= quantity;
      const entry = entryPrice(buys.get(link.lotId) ?? null);
      if (entry == null) continue;
      pnl += (exit - entry) * quantity * OPTION_MULTIPLIER;
    }
  }
  return Math.round(pnl * 100) / 100;
}

/** The limit in dollars, or null when it is off. The smaller side wins when both are set. */
export function dailyLossLimitUsd(
  settings: Pick<ResolvedTradeSettings, 'maxDailyLossPct' | 'maxDailyLossUsd'>,
  startBuyingPowerUsd: number
): number | null {
  const limits: number[] = [];
  if (settings.maxDailyLossUsd != null && settings.maxDailyLossUsd > 0) limits.push(settings.maxDailyLossUsd);
  if (settings.maxDailyLossPct != null && settings.maxDailyLossPct > 0 && startBuyingPowerUsd > 0) {
    limits.push((startBuyingPowerUsd * settings.maxDailyLossPct) / 100);
  }
  return limits.length > 0 ? Math.min(...limits) : null;
}

export function dailyLossEnabled(
  settings: Pick<ResolvedTradeSettings, 'maxDailyLossPct' | 'maxDailyLossUsd'>
): boolean {
  return (
    (settings.maxDailyLossPct != null && settings.maxDailyLossPct > 0) ||
    (settings.maxDailyLossUsd != null && settings.maxDailyLossUsd > 0)
  );
}

/**
 * Each account's buying power the first time an entry was checked today: the
 * base a percent limit is taken of. Later reads are lower once money is in
 * positions or lost, which would shrink the limit as the day goes on.
 *
 * ponytail: held in memory, so a restart mid-day re-bases on the buying power
 * at the next entry (a smaller base, so a tighter limit, never a looser one
 * unless the account recovered). Upgrade path: a per-day row in the database.
 */
export class DayStartBuyingPower {
  private readonly bases = new Map<string, number>();

  remember(accountId: string, dayStart: Date, buyingPowerUsd: number): number {
    const key = `${accountId}:${dayStart.toISOString()}`;
    const known = this.bases.get(key);
    if (known !== undefined) return known;
    // Drop other days' entries for this account so the map never grows.
    for (const other of this.bases.keys()) if (other.startsWith(`${accountId}:`)) this.bases.delete(other);
    this.bases.set(key, buyingPowerUsd);
    return buyingPowerUsd;
  }
}

export type DailyLossVerdict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly lossUsd: number; readonly limitUsd: number };

/** Blocked once today's realized loss has reached the limit. */
export function checkDailyLoss(realizedPnlUsd: number, limitUsd: number | null): DailyLossVerdict {
  if (limitUsd === null) return { blocked: false };
  const lossUsd = Math.max(0, -realizedPnlUsd);
  return lossUsd >= limitUsd ? { blocked: true, lossUsd, limitUsd } : { blocked: false };
}
