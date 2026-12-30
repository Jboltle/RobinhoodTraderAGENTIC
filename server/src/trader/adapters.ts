/**
 * The broker adapters a deployment has, for the registry (broker/registry.ts)
 * that every broker is opened and write-guarded through.
 */
import type { BrokerAdapter } from './broker/types.js';
import { createRobinhoodAdapter } from './robinhood/adapter.js';
import type { BrokerTokenStore } from './robinhood/types.js';
import { createAlpacaAdapter, type AlpacaCredentialStore } from './alpaca/adapter.js';
import type { AlpacaHttpClient } from './alpaca/client.js';

/** Robinhood always; Alpaca always (deployment keys and/or per-account keys). */
export function deployedAdapters(db: BrokerTokenStore & AlpacaCredentialStore, alpacaClient: AlpacaHttpClient | null): BrokerAdapter[] {
  return [
    createRobinhoodAdapter(db),
    createAlpacaAdapter({ deploymentClient: alpacaClient, credentialsFor: (accountId) => db.getAlpacaCredentials(accountId) }),
  ];
}
