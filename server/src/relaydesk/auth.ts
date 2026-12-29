/**
 * Keeps a RelayDesk ID token fresh without a browser. RelayDesk signs in with
 * Firebase Auth: its API takes a Bearer ID token that lives about an hour, and
 * the web app silently trades a long-lived refresh token for the next one at
 * Google's securetoken endpoint. This module makes that same exchange.
 *
 * Tokens stay in memory and never reach a log line or an error message. When
 * Google rotates the refresh token, the new one is used until the process
 * exits; a restart begins again from RELAYDESK_FIREBASE_REFRESH_TOKEN.
 */
import { z } from 'zod';

import { config } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('relaydesk-auth');

export const SECURE_TOKEN_URL = 'https://securetoken.googleapis.com/v1/token';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;

export const REFRESH_INTERVAL_MIN_MS = 45 * MINUTE_MS;
export const REFRESH_INTERVAL_MAX_MS = 50 * MINUTE_MS;
/** Refresh at least this long before expiry, should Google ever issue shorter-lived tokens. */
const REFRESH_LEAD_MS = 5 * MINUTE_MS;
const REFRESH_DELAY_FLOOR_MS = 30 * SECOND_MS;
/** A token this close to expiry could lapse before the request carrying it lands. */
const EXPIRY_MARGIN_MS = MINUTE_MS;

export const RETRY_MIN_MS = 5 * SECOND_MS;
export const RETRY_MAX_MS = 5 * MINUTE_MS;
const REQUEST_TIMEOUT_MS = 15 * SECOND_MS;

const RETRYABLE_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 429]);
const FIRST_CLIENT_ERROR_STATUS = 400;
const FIRST_SERVER_ERROR_STATUS = 500;

/** `rejected` needs new credentials from the operator; `unavailable` is worth retrying. */
export type RelayDeskAuthErrorKind = 'rejected' | 'unavailable';

export class RelayDeskAuthError extends Error {
  constructor(
    message: string,
    readonly kind: RelayDeskAuthErrorKind
  ) {
    super(message);
    this.name = 'RelayDeskAuthError';
  }
}

export interface RelayDeskCredentials {
  /** RelayDesk's Firebase web API key; it names the Firebase project to Google. */
  readonly apiKey: string | null;
  readonly refreshToken: string | null;
}

interface RelayDeskAuthOptions {
  readonly apiKey: string;
  readonly refreshToken: string;
  /** Injected in tests; defaults to the global fetch. */
  readonly fetchImpl?: typeof fetch;
}

interface TokenGrant {
  readonly idToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}

const TokenResponseSchema = z.object({
  id_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.coerce.number().positive(),
});

const ErrorResponseSchema = z.object({ error: z.object({ message: z.string() }) });

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const isRejection = (status: number): boolean =>
  status >= FIRST_CLIENT_ERROR_STATUS &&
  status < FIRST_SERVER_ERROR_STATUS &&
  !RETRYABLE_CLIENT_STATUSES.has(status);

async function requestTokenGrant({
  apiKey,
  refreshToken,
  fetchImpl = fetch,
}: RelayDeskAuthOptions): Promise<TokenGrant> {
  const redact = (text: string): string =>
    text.replaceAll(refreshToken, '[redacted]').replaceAll(apiKey, '[redacted]');
  const requestedAt = Date.now();

  let response: Response;
  let body: unknown;
  try {
    response = await fetchImpl(`${SECURE_TOKEN_URL}?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = parseJson(await response.text());
  } catch (err) {
    const reason = redact(err instanceof Error ? err.message : String(err));
    throw new RelayDeskAuthError(`Firebase token refresh got no answer: ${reason}`, 'unavailable');
  }

  if (!response.ok) {
    const parsedError = ErrorResponseSchema.safeParse(body);
    const reason = parsedError.success ? `: ${redact(parsedError.data.error.message)}` : '';
    throw new RelayDeskAuthError(
      `Firebase token refresh failed with HTTP ${response.status}${reason}`,
      isRejection(response.status) ? 'rejected' : 'unavailable'
    );
  }

  const grant = TokenResponseSchema.safeParse(body);
  if (!grant.success) {
    throw new RelayDeskAuthError('Firebase token refresh returned an unexpected body', 'unavailable');
  }
  return {
    idToken: grant.data.id_token,
    refreshToken: grant.data.refresh_token,
    expiresAt: requestedAt + grant.data.expires_in * SECOND_MS,
  };
}

/** Jittered, so restarts do not settle into a fixed beat. */
function refreshDelayMs(expiresAt: number): number {
  const jitter = Math.random() * (REFRESH_INTERVAL_MAX_MS - REFRESH_INTERVAL_MIN_MS);
  const latestSafeDelay = expiresAt - Date.now() - REFRESH_LEAD_MS;
  return Math.max(REFRESH_DELAY_FLOOR_MS, Math.min(REFRESH_INTERVAL_MIN_MS + jitter, latestSafeDelay));
}

const retryDelayMs = (consecutiveFailures: number): number =>
  Math.min(RETRY_MIN_MS * 2 ** (consecutiveFailures - 1), RETRY_MAX_MS);

export class RelayDeskAuth {
  private refreshToken: string;
  private grant: TokenGrant | null = null;
  private inFlight: Promise<string> | null = null;
  private rejection: RelayDeskAuthError | null = null;
  private consecutiveFailures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private isRunning = false;

  constructor(private readonly options: RelayDeskAuthOptions) {
    this.refreshToken = options.refreshToken;
  }

  /** Fetch the first token now and keep refreshing it in the background until stop(). */
  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.refreshInBackground();
  }

  stop(): void {
    this.isRunning = false;
    clearTimeout(this.timer);
  }

  /** The Bearer value for RelayDesk's REST and WebSocket calls, refreshed first if it has lapsed. */
  async getIdToken(): Promise<string> {
    if (this.grant && Date.now() < this.grant.expiresAt - EXPIRY_MARGIN_MS) return this.grant.idToken;
    return this.refresh();
  }

  /**
   * Replace the token even if it looks valid, for when RelayDesk answers 401.
   * Concurrent callers share one exchange. Once Google has rejected the
   * credentials, every later call fails without asking again.
   */
  async refresh(): Promise<string> {
    if (this.rejection) throw this.rejection;
    this.inFlight ??= this.exchange().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async exchange(): Promise<string> {
    try {
      const grant = await requestTokenGrant({ ...this.options, refreshToken: this.refreshToken });
      this.grant = grant;
      this.refreshToken = grant.refreshToken;
      this.consecutiveFailures = 0;
      this.schedule(refreshDelayMs(grant.expiresAt));
      log.info('id token refreshed', { expiresAt: new Date(grant.expiresAt).toISOString() });
      return grant.idToken;
    } catch (err) {
      this.handleFailure(err);
      throw err;
    }
  }

  private handleFailure(err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    if (err instanceof RelayDeskAuthError && err.kind === 'rejected') {
      this.rejection = err;
      clearTimeout(this.timer);
      log.error('credentials rejected; set new RELAYDESK_FIREBASE_* values and restart', { error });
      return;
    }
    this.consecutiveFailures += 1;
    this.schedule(retryDelayMs(this.consecutiveFailures));
    log.warn('id token refresh failed', { error, consecutiveFailures: this.consecutiveFailures });
  }

  private schedule(delayMs: number): void {
    clearTimeout(this.timer);
    if (!this.isRunning) return;
    this.timer = setTimeout(() => this.refreshInBackground(), delayMs);
    this.timer.unref();
  }

  private refreshInBackground(): void {
    // exchange() has already logged the failure and scheduled any retry.
    this.refresh().catch(() => undefined);
  }
}

/** Build the auth client from the environment; throws naming whichever variable is unset. */
export function createRelayDeskAuth(
  credentials: RelayDeskCredentials = {
    apiKey: config.relaydeskFirebaseApiKey,
    refreshToken: config.relaydeskFirebaseRefreshToken,
  }
): RelayDeskAuth {
  const { apiKey, refreshToken } = credentials;
  if (!apiKey || !refreshToken) {
    const missing = [
      ...(apiKey ? [] : ['RELAYDESK_FIREBASE_API_KEY']),
      ...(refreshToken ? [] : ['RELAYDESK_FIREBASE_REFRESH_TOKEN']),
    ];
    throw new Error(`RelayDesk auth needs ${missing.join(' and ')}. Set it in .env (see .env.example).`);
  }
  return new RelayDeskAuth({ apiKey, refreshToken });
}
