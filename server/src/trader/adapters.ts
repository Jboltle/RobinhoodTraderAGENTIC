/**
 * The broker adapters a deployment has, for the registry (broker/registry.ts)
 * that every broker is opened and write-guarded through.
 */
import type { BrokerAdapter } from './broker/types.js';
import { createRobinhoodAdapter } from './robinhood/adapter.js';
import type { BrokerTokenStore } from './robinhood/types.js';
import { createAlpacaAdapter } from './alpaca/adapter.js';
import type { AlpacaHttpClient } from './alpaca/client.js';

/**
 * Robinhood always. Alpaca only with a client (trader/alpaca/client.ts): without
 * it an Alpaca account is left out of trading on this deployment.
 */
export function deployedAdapters(db: BrokerTokenStore, alpacaClient: AlpacaHttpClient | null): BrokerAdapter[] {
  return [createRobinhoodAdapter(db), ...(alpacaClient === null ? [] : [createAlpacaAdapter(alpacaClient)])];
}
