import type { TradingExpansionId } from '../../shared/expansion.js';
import type { Callout, DiscordEnvelope } from '../../shared/types.js';
import type { AccountRow } from '../broker/types.js';
import type { ParseStatus } from './parseStatus.js';

/** One installable trading line (options today, futures next). */
export interface ExpansionModule {
  readonly id: TradingExpansionId;
  /** The expansion stored on an account row. */
  ownsAccount(account: AccountRow & { readonly expansion: TradingExpansionId }): boolean;
  /** Whether this expansion should see a Discord author before parse. */
  ownsCaller(authorId: string): boolean;
  /**
   * After the shared parse step, whether this account should run the trade path.
   * `null` callout means parse did not yield an options-shaped Callout.
   */
  shouldExecute(
    account: AccountRow & { readonly expansion: TradingExpansionId },
    envelope: DiscordEnvelope,
    status: ParseStatus,
    callout: Callout | null
  ): boolean;
}