/**
 * The broker adapters a deployment has, for the registry (broker/registry.ts)
 * that every broker is opened and write-guarded through.
 */
import type { BrokerAdapter } from './broker/types.js';
import { createRobinhoodAdapter } from './robinhood/adapter.js';
import type { LoginSaver } from './robinhood/loginSaver.js';
import type { BrokerTokenStore } from './robinhood/types.js';
import { createAlpacaAdapter, type AlpacaCredentialStore } from './alpaca/adapter.js';

export function deployedAdapters(db: BrokerTokenStore & AlpacaCredentialStore, logins: LoginSaver): BrokerAdapter[] {
  return [
    createRobinhoodAdapter(db, logins),
    createAlpacaAdapter((accountId) => db.getAlpacaCredentials(accountId)),
  ];
}
