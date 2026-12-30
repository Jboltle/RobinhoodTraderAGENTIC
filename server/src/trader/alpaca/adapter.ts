/**
 * The Alpaca adapter: opens an account's Alpaca session as the broker port.
 */
import { BrokerUnavailableError } from '../broker/errors.js';
import type { BrokerAdapter, BrokerSession } from '../broker/types.js';
import { AlpacaBroker } from './broker.js';
import type { AlpacaStoredCredentials } from './credentials.js';
import { createAlpaca, type AlpacaHttpClient } from './client.js';

const NO_USABLE_KEYS = 'This account has no usable Alpaca keys. Connect Alpaca again.';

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
    throw new Error('an Alpaca account is reached by API keys, not with an authorization code');
  }
}

export interface AlpacaCredentialStore {
  getAlpacaCredentials(accountId: string): Promise<AlpacaStoredCredentials | null>;
}

export function createAlpacaAdapter(credentialsFor: AlpacaCredentialStore['getAlpacaCredentials']): BrokerAdapter {
  return {
    id: 'alpaca',
    open(account) {
      if (account.adapter !== 'alpaca') {
        throw new BrokerUnavailableError('this account is not an Alpaca account');
      }
      // The account's own keys or none: any others would trade someone else's account.
      const clientFor = async (): Promise<AlpacaHttpClient> => {
        const stored = await credentialsFor(account.id);
        const own = stored && createAlpaca(stored);
        if (!own) throw new BrokerUnavailableError(NO_USABLE_KEYS);
        return own;
      };
      return {
        session: new AlpacaSession(),
        broker: new AlpacaBroker(clientFor),
      };
    },
  };
}