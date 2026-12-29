/**
 * The Alpaca adapter: opens a deployment's Alpaca paper account as the broker port.
 */
import { BrokerUnavailableError } from '../broker/errors.js';
import type { BrokerAdapter, BrokerSession } from '../broker/types.js';
import { AlpacaBroker } from './broker.js';
import type { AlpacaHttpClient } from './client.js';

class AlpacaSession implements BrokerSession {
  async ensureReady(): Promise<void> {}

  async ensureConnected(): Promise<void> {}

  isConnected(): boolean {
    return true;
  }

  getPendingAuthUrl(): string | null {
    return null;
  }

  isAuthPending(): boolean {
    return false;
  }

  submitAuthCode(): void {
    throw new Error('an Alpaca account is reached by the deployment key, not with an authorization code');
  }
}

export function createAlpacaAdapter(client: AlpacaHttpClient): BrokerAdapter {
  return {
    id: 'alpaca',
    quotesOptions: true,
    open(account) {
      if (account.adapter !== 'alpaca') {
        throw new BrokerUnavailableError('this account is not an Alpaca account');
      }
      return {
        session: new AlpacaSession(),
        broker: new AlpacaBroker(client),
      };
    },
  };
}