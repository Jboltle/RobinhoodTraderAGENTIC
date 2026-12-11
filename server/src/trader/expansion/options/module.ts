import type { TradingExpansionId } from '../../../shared/expansion.js';
import type { Callout, DiscordEnvelope } from '../../../shared/types.js';
import type { AccountRow } from '../../broker/types.js';
import type { ExpansionModule } from '../types.js';
import type { ParseStatus } from '../parseStatus.js';

/** Default product line: Robinhood / SnapTrade / Alpaca options and equity. */
export function createOptionsExpansion(ownsFuturesCaller: (authorId: string) => boolean): ExpansionModule {
  return {
    id: 'options' satisfies TradingExpansionId,
    ownsAccount(account) {
      return account.expansion === 'options';
    },
    ownsCaller(authorId) {
      return !ownsFuturesCaller(authorId);
    },
    shouldExecute(account, envelope, status, callout) {
      if (!this.ownsAccount(account)) return false;
      if (!this.ownsCaller(envelope.authorId)) return false;
      if (status === 'not_callout') return false;
      void callout;
      return true;
    },
  };
}