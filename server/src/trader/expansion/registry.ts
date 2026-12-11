import { config } from '../../shared/config.js';
import type { Callout, DiscordEnvelope } from '../../shared/types.js';
import type { TradingExpansionId } from '../../shared/expansion.js';
import type { AccountRow } from '../broker/types.js';
import { createFuturesExpansion } from './futures/module.js';
import { createOptionsExpansion } from './options/module.js';
import type { ExpansionModule } from './types.js';
import type { ParseStatus } from './parseStatus.js';

export type AccountWithExpansion = AccountRow & { readonly expansion: TradingExpansionId };

export interface ExpansionRegistry {
  readonly modules: readonly ExpansionModule[];
  expansionOf(account: AccountWithExpansion): ExpansionModule;
  filterAccounts(accounts: readonly AccountWithExpansion[], envelope: DiscordEnvelope): AccountWithExpansion[];
  shouldExecute(
    account: AccountWithExpansion,
    envelope: DiscordEnvelope,
    status: ParseStatus,
    callout: Callout | null
  ): boolean;
  futuresCallersConfigured(): boolean;
}

export function createExpansionRegistry(): ExpansionRegistry {
  const futures = createFuturesExpansion(config.futuresCallerIds);
  const options = createOptionsExpansion((authorId) => futures.ownsCaller(authorId));
  const modules = [options, futures] as const;

  // A row read before the expansion column existed has none: it is an options
  // account, the column's default. Throwing would drop the message for every account.
  const expansionOf = (account: AccountWithExpansion): ExpansionModule =>
    modules.find((module) => module.ownsAccount(account)) ?? options;

  return {
    modules,
    expansionOf,
    filterAccounts(accounts, envelope) {
      const futuresCaller = futures.ownsCaller(envelope.authorId);
      return accounts.filter((account) => {
        const module = expansionOf(account);
        if (futuresCaller) return module.id === 'futures';
        return module.id === 'options';
      });
    },
    shouldExecute(account, envelope, status, callout) {
      return expansionOf(account).shouldExecute(account, envelope, status, callout);
    },
    futuresCallersConfigured() {
      return config.futuresCallerIds.trim().length > 0;
    },
  };
}