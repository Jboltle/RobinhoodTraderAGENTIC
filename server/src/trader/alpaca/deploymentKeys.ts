/**
 * Gives an Alpaca account that was connected before accounts kept their own
 * keys the ones it was connected with. Until then such an account traded on
 * whatever keys the deployment had, so nobody checked whose they were: only an
 * account those keys really belong to gets them. Any other stays disconnected.
 */
import { createLogger, errorFields } from '../../shared/logger.js';
import type { TraderDb } from '../db.js';
import { createAlpaca, type AlpacaHttpClient, type AlpacaKeys } from './client.js';
import type { AlpacaStoredCredentials } from './credentials.js';

const log = createLogger('trader:alpaca');

const RETRY_MS = 30_000;

/** The deployment's own Alpaca keys, and a client over them. */
export interface DeploymentAlpaca {
  readonly client: AlpacaHttpClient;
  readonly keys: AlpacaStoredCredentials;
}

/** Null when either key is absent, as for createAlpaca. */
export function createDeploymentAlpaca({ apiKey, apiSecret, paper }: AlpacaKeys): DeploymentAlpaca | null {
  const client = createAlpaca({ apiKey, apiSecret, paper });
  if (client === null || !apiKey || !apiSecret) return null;
  return { client, keys: { apiKey: apiKey.trim(), apiSecret: apiSecret.trim(), paper } };
}

type KeyStore = Pick<TraderDb, 'countAlpacaAccountsWithoutKeys' | 'adoptAlpacaKeys'>;

/** Tried again until it works: until then Max Loss has no login to sell with. */
export async function adoptDeploymentKeys(
  db: KeyStore,
  alpaca: DeploymentAlpaca | null,
  retryMs = RETRY_MS
): Promise<void> {
  // A live key never goes on a row: every one of them is a paper account.
  if (alpaca === null || !alpaca.client.paper) return;
  for (;;) {
    try {
      if ((await db.countAlpacaAccountsWithoutKeys()) === 0) return;
      const { id } = await alpaca.client.getAccount();
      const adopted = await db.adoptAlpacaKeys(id, alpaca.keys);
      log.info('stored the keys of Alpaca accounts connected without any', { adopted });
      return;
    } catch (err) {
      log.warn('could not store the keys of older Alpaca accounts yet', errorFields(err));
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}
