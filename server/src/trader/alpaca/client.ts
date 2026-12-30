/**
 * Direct Alpaca HTTP client for one deployment key pair. Built from env in
 * trader/index.ts; tests inject a fake.
 */
import { createLogger } from '../../shared/logger.js';

const log = createLogger('trader:alpaca');

const PAPER_TRADING_BASE = 'https://paper-api.alpaca.markets';
const LIVE_TRADING_BASE = 'https://api.alpaca.markets';
const DATA_BASE = 'https://data.alpaca.markets';
/** Inside BROKER_CALL_TIMEOUT_MS, so the request is really over when the call is given up. */
const REQUEST_TIMEOUT_MS = 15_000;

export interface AlpacaAccount {
  readonly id: string;
  readonly account_number: string;
  readonly buying_power: string;
  /** What Alpaca lets the account spend on options; absent on older accounts. */
  readonly options_buying_power?: string;
  readonly portfolio_value: string | null;
  readonly cash: string;
}

export interface AlpacaHttpClient {
  readonly paper: boolean;
  getAccount(): Promise<AlpacaAccount>;
  tradingGet<T>(path: string, search?: URLSearchParams): Promise<T>;
  tradingPost<T>(path: string, body: unknown): Promise<T>;
  tradingDelete(path: string): Promise<void>;
  dataGet<T>(path: string, search?: URLSearchParams): Promise<T>;
}

export interface AlpacaKeys {
  readonly apiKey: string | null;
  readonly apiSecret: string | null;
  readonly paper: boolean;
}

/** Null when either key is absent: Alpaca is off, not broken. */
export function createAlpaca(keys: AlpacaKeys): AlpacaHttpClient | null {
  const apiKey = keys.apiKey?.trim() ?? '';
  const apiSecret = keys.apiSecret?.trim() ?? '';
  if (apiKey === '' || apiSecret === '') return null;
  const tradingBase = keys.paper ? PAPER_TRADING_BASE : LIVE_TRADING_BASE;
  return createAlpacaHttpClient({ apiKey, apiSecret, tradingBase });
}

function createAlpacaHttpClient(options: {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly tradingBase: string;
}): AlpacaHttpClient {
  const headers = (): Record<string, string> => ({
    'APCA-API-KEY-ID': options.apiKey,
    'APCA-API-SECRET-KEY': options.apiSecret,
  });

  const request = async <T>(base: string, path: string, init: RequestInit): Promise<T> => {
    const res = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const detail = refusalText(text).slice(0, 300);
      log.warn('Alpaca request failed', { path, status: res.status, detail });
      throw new AlpacaHttpError(res.status, detail || res.statusText);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  };

  const paper = options.tradingBase === PAPER_TRADING_BASE;

  return {
    paper,
    async getAccount() {
      return request<AlpacaAccount>(options.tradingBase, '/v2/account', { headers: headers() });
    },
    tradingGet(path, search) {
      const query = search === undefined ? '' : `?${search}`;
      return request(options.tradingBase, `${path}${query}`, { headers: headers() });
    },
    tradingPost(path, body) {
      return request(options.tradingBase, path, {
        method: 'POST',
        headers: { ...headers(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    },
    async tradingDelete(path) {
      await request(options.tradingBase, path, { method: 'DELETE', headers: headers() });
    },
    dataGet(path, search) {
      const query = search === undefined ? '' : `?${search}`;
      return request(DATA_BASE, `${path}${query}`, { headers: headers() });
    },
  };
}

/** Alpaca answers `{ "code": …, "message": "insufficient buying power" }`; the user is shown the message alone. */
function refusalText(body: string): string {
  try {
    const { message } = JSON.parse(body) as { readonly message?: unknown };
    return typeof message === 'string' ? message : body;
  } catch {
    return body;
  }
}

export class AlpacaHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string
  ) {
    super(`Alpaca HTTP ${status}: ${detail}`);
  }
}
