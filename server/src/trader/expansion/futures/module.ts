import type { TradingExpansionId } from '../../../shared/expansion.js';
import type { Callout, DiscordEnvelope } from '../../../shared/types.js';
import type { AccountRow } from '../../broker/types.js';
import type { ExpansionModule } from '../types.js';
import type { ParseStatus } from '../parseStatus.js';
import { futuresCallerIds } from './callers.js';

export function createFuturesExpansion(futuresCallerIdList: string | undefined): ExpansionModule {
  const callers = futuresCallerIds(futuresCallerIdList);
  return {
    id: 'futures' satisfies TradingExpansionId,
    ownsAccount(account) {
      return account.expansion === 'futures';
    },
    ownsCaller(authorId) {
      return callers.has(authorId);
    },
    shouldExecute(account, envelope, status, callout) {
      if (!this.ownsAccount(account)) return false;
      if (!this.ownsCaller(envelope.authorId)) return false;
      if (status === 'not_callout') return false;
      // ponytail: futures parse/execute is not wired yet; still record stages for
      // followed futures accounts once the decider lands. Until then, only
      // non-callout paths are suppressed — callout-shaped messages get a stub
      // decision in runForAccount (expansion gate returns true, executor TBD).
      void callout;
      return status === 'callout' || status === 'failed' || status === 'missed';
    },
  };
}

type AccountWithExpansion = AccountRow & { readonly expansion: TradingExpansionId };

export function stubFuturesDecisionReason(
  account: AccountWithExpansion,
  envelope: DiscordEnvelope
): string | null {
  if (account.expansion !== 'futures') return null;
  return `Futures trading for ${envelope.authorName} is provisioned on this account; order execution is not enabled yet on this deployment.`;
}