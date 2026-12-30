/**
 * Alpaca API keys stored encrypted on an account row (bring-your-own-keys connect).
 */
export interface AlpacaStoredCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly paper: boolean;
}

export function parseAlpacaCredentials(json: string): AlpacaStoredCredentials {
  const parsed = JSON.parse(json) as { apiKey?: unknown; apiSecret?: unknown; paper?: unknown };
  if (typeof parsed.apiKey !== 'string' || parsed.apiKey.trim() === '') {
    throw new Error('stored Alpaca credentials are missing apiKey');
  }
  if (typeof parsed.apiSecret !== 'string' || parsed.apiSecret.trim() === '') {
    throw new Error('stored Alpaca credentials are missing apiSecret');
  }
  if (parsed.paper !== true) {
    throw new Error('stored Alpaca credentials must be paper');
  }
  return { apiKey: parsed.apiKey.trim(), apiSecret: parsed.apiSecret.trim(), paper: true };
}

export function serializeAlpacaCredentials(creds: AlpacaStoredCredentials): string {
  return JSON.stringify(creds);
}