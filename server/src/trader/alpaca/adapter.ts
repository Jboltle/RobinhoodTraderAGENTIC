/**
 * The Alpaca adapter: opens an account's Alpaca session as the broker port.
 */
import { BrokerUnavailableError } from '../broker/errors.js';
import type { BrokerAdapter, BrokerSession } from '../broker/types.js';
import { AlpacaBroker } from './broker.js';
import type { AlpacaStoredCredentials } from './credentials.js';
import { createAlpaca, type AlpacaHttpClient } from './client.js';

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

export function createAlpacaAdapter(options: {
  readonly deploymentClient: AlpacaHttpClient | null;
  readonly credentialsFor: AlpacaCredentialStore['getAlpacaCredentials'];
}): BrokerAdapter {
  return {
    id: 'alpaca',
    quotesOptions: true,
    open(account) {
      if (account.adapter !== 'alpaca') {
        throw new BrokerUnavailableError('this account is not an Alpaca account');
      }
      const clientFor = async (): Promise<AlpacaHttpClient> => {
        const stored = await options.credentialsFor(account.id);
        if (stored) {
          const own = createAlpaca({
            apiKey: stored.apiKey,
            apiSecret: stored.apiSecret,
            paper: stored.paper,
          });
          if (own === null) throw new BrokerUnavailableError('stored Alpaca keys could not be used');
          return own;
        }
        // The deployment's keys serve only the account they belong to: a row whose
        // own keys are missing or unreadable must never trade as someone else.
        const shared = options.deploymentClient;
        if (shared?.paper === account.isPaper && (await shared.getAccount()).id === account.externalAccountId) {
          return shared;
        }
        throw new BrokerUnavailableError('no usable Alpaca keys for this account: connect it again');
      };
      return {
        session: new AlpacaSession(),
        broker: new AlpacaBroker(clientFor),
      };
    },
  };
}