/**
 * Keeps a RelayDesk ID token fresh without a browser. RelayDesk signs in with
 * Firebase Auth: its API takes a Bearer ID token that lives about an hour, and
 * the web app silently trades a long-lived refresh token for the next one at
 * Google's securetoken endpoint. This module makes that same exchange.
 *
 * Tokens stay in memory and never reach a log line or an error message: only
 * status and error codes are reported, never text from a server or from fetch.
 * When Google rotates the refresh token, the new one is used until the process
 * exits; a restart begins again from RELAYDESK_FIREBASE_REFRESH_TOKEN.
 */
import { z } from 'zod';

import { config } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('relaydesk-auth');

export const SECURE_TOKEN_URL = 'https://securetoken.googleapis.com/v1/token';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const DAY_S = 24 * 60 * 60;

export const REFRESH_INTERVAL_MIN_MS = 45 * MINUTE_MS;
export const REFRESH_INTERVAL_MAX_MS = 50 * MINUTE_MS;
/** Refresh at least this long before expiry, should Google ever issue shorter-lived tokens. */
const REFRESH_LEAD_MS = 5 * MINUTE_MS;
const REFRESH_DELAY_FLOOR_MS = 30 * SECOND_MS;
/** A token this close to expiry could lapse before the request carrying it lands. */
export const EXPIRY_MARGIN_MS = MINUTE_MS;
/** If RelayDesk refuses the replacement too, the token is not the problem: don't hammer Google. */
export const FORCED_REFRESH_GAP_MS = 30 * SECOND_MS;

export const RETRY_MIN_MS = 5 * SECOND_MS;
/** Alerts cannot be read without a token, and an entry is refused at two minutes old. */
export const RETRY_MAX_MS = 30 * SECOND_MS;
/** For a wait Google asks for. A bad header must not disable auth. */
export const RETRY_AFTER_MAX_MS = 15 * MINUTE_MS;
export const REQUEST_TIMEOUT_MS = 15 * SECOND_MS;

const REJECTION_STATUS = 400;
/**
 * Google's documented answers that no retry can fix. Any other failure, a 403
 * from a proxy included, may pass and is retried.
 * https://firebase.google.com/docs/reference/rest/auth#section-refresh-token
 */
const REJECTION_CODES: ReadonlySet<string> = new Set([
  'TOKEN_EXPIRED',
  'USER_DISABLED',
  'USER_NOT_FOUND',
  'INVALID_REFRESH_TOKEN',
  'MISSING_REFRESH_TOKEN',
  'PROJECT_NUMBER_MISMATCH',
  'API_KEY_INVALID',
]);
/** The underscore keeps prose ("API key not valid") and tokens from passing as a code. */
const LEADING_ERROR_CODE = /^[A-Z]+(?:_[A-Z]+)+\b/;

/** `rejected` needs new credentials from the operator; `unavailable` is worth retrying. */
export type RelayDeskAuthErrorKind = 'rejected' | 'unavailable';

export class RelayDeskAuthError extends Error {
  constructor(
    message: string,
    readonly kind: RelayDeskAuthErrorKind,
    /** How long Google asked us to wait; 0 when it did not say. */
    readonly retryAfterMs = 0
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

/** Until `until` (on the performance.now clock), callers get `error` instead of a new exchange. */
interface Hold {
  readonly error: unknown;
  readonly until: number;
}

const TokenResponseSchema = z.object({
  id_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.coerce.number().positive().max(DAY_S),
});

const ErrorResponseSchema = z.object({
  error: z.object({
    message: z.string(),
    details: z.array(z.object({ reason: z.string().optional() })).catch([]),
  }),
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Google puts its code at the start of the message, or for API key problems only in `details`. */
function readErrorCode(body: unknown): string | null {
  const parsed = ErrorResponseSchema.safeParse(body);
  if (!parsed.success) return null;
  const { message, details } = parsed.data.error;
  for (const text of [message, ...details.map(({ reason }) => reason ?? '')]) {
    const code = LEADING_ERROR_CODE.exec(text)?.[0];
    if (code) return code;
  }
  return null;
}

/** The header is either seconds or an HTTP date. */
function parseRetryAfterMs(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header);
  const delayMs = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * SECOND_MS;
  return Number.isNaN(delayMs) ? 0 : Math.max(0, delayMs);
}

/** A code or error name only: fetch's messages can quote the URL, which holds the API key. */
function describeNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const { cause } = err;
  if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') return cause.code;
  return err.name;
}

function toHttpError(response: Response, body: unknown): RelayDeskAuthError {
  const code = readErrorCode(body);
  const isRejected = response.status === REJECTION_STATUS && code !== null && REJECTION_CODES.has(code);
  return new RelayDeskAuthError(
    `Firebase token refresh failed with HTTP ${response.status}${code ? `: ${code}` : ''}`,
    isRejected ? 'rejected' : 'unavailable',
    parseRetryAfterMs(response.headers.get('retry-after'))
  );
}

async function requestTokenGrant({
  apiKey,
  refreshToken,
  fetchImpl = fetch,
}: RelayDeskAuthOptions): Promise<TokenGrant> {
  const requestedAt = Date.now();

  let response: Response;
  let body: unknown;
  try {
    response = await fetchImpl(`${SECURE_TOKEN_URL}?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
      // Following a redirect would hand the refresh token to wherever it points.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = parseJson(await response.text());
  } catch (err) {
    throw new RelayDeskAuthError(
      `Firebase token refresh got no answer: ${describeNetworkError(err)}`,
      'unavailable'
    );
  }

  if (!response.ok) throw toHttpError(response, body);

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

const retryDelayMs = (consecutiveFailures: number, retryAfterMs: number): number =>
  Math.max(
    Math.min(RETRY_MIN_MS * 2 ** (consecutiveFailures - 1), RETRY_MAX_MS),
    Math.min(retryAfterMs, RETRY_AFTER_MAX_MS)
  );

/** Its fields are #private so that printing the object cannot print the credentials. */
export class RelayDeskAuth {
  readonly #options: RelayDeskAuthOptions;
  #refreshToken: string;
  #grant: TokenGrant | null = null;
  #inFlight: Promise<string> | null = null;
  #hold: Hold | null = null;
  #nextForcedRefreshAt = 0;
  #consecutiveFailures = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #isRunning = false;

  constructor(options: RelayDeskAuthOptions) {
    this.#options = options;
    this.#refreshToken = options.refreshToken;
  }

  /**
   * Fetch a token now and keep refreshing it in the background until stop().
   * Asks Google even if it rejected the credentials before the last stop().
   */
  start(): void {
    if (this.#isRunning) return;
    this.#isRunning = true;
    this.#refreshInBackground();
  }

  stop(): void {
    this.#isRunning = false;
    clearTimeout(this.#timer);
  }

  /**
   * The Bearer value for RelayDesk's REST and WebSocket calls, refreshed first
   * if it has lapsed. After a failed exchange, callers get that error at once
   * until the next retry is due; after a rejection, until start() runs again.
   */
  async getIdToken(): Promise<string> {
    return this.#liveToken() ?? this.#exchangeUnlessHeld();
  }

  /**
   * The token to retry with after RelayDesk answered 401 to `refusedToken`.
   * Asks Google only if that is still the current token; a late 401 for one
   * already replaced gets the current token.
   */
  async refresh(refusedToken: string): Promise<string> {
    if (this.#liveToken() !== refusedToken) return this.getIdToken();
    if (!this.#inFlight && performance.now() < this.#nextForcedRefreshAt) {
      throw new RelayDeskAuthError('RelayDesk refused an ID token that was just replaced', 'unavailable');
    }
    const idToken = await this.#exchangeUnlessHeld();
    this.#nextForcedRefreshAt = performance.now() + FORCED_REFRESH_GAP_MS;
    return idToken;
  }

  #liveToken(): string | null {
    const grant = this.#grant;
    return grant && Date.now() < grant.expiresAt - EXPIRY_MARGIN_MS ? grant.idToken : null;
  }

  #exchangeUnlessHeld(): Promise<string> {
    if (!this.#inFlight && this.#hold && performance.now() < this.#hold.until) throw this.#hold.error;
    return this.#exchangeOnce();
  }

  /** Concurrent callers share one exchange. */
  #exchangeOnce(): Promise<string> {
    this.#inFlight ??= this.#exchange().finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  async #exchange(): Promise<string> {
    try {
      const grant = await requestTokenGrant({ ...this.#options, refreshToken: this.#refreshToken });
      this.#grant = grant;
      this.#refreshToken = grant.refreshToken;
      this.#hold = null;
      this.#consecutiveFailures = 0;
      this.#schedule(refreshDelayMs(grant.expiresAt));
      log.info('id token refreshed', { expiresAt: new Date(grant.expiresAt).toISOString() });
      return grant.idToken;
    } catch (err) {
      this.#handleFailure(err);
      throw err;
    }
  }

  #handleFailure(err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    if (err instanceof RelayDeskAuthError && err.kind === 'rejected') {
      this.#hold = { error: err, until: Infinity };
      clearTimeout(this.#timer);
      log.error('credentials rejected; set new RELAYDESK_FIREBASE_* values and restart', { error });
      return;
    }
    this.#consecutiveFailures += 1;
    const retryAfterMs = err instanceof RelayDeskAuthError ? err.retryAfterMs : 0;
    const retryInMs = retryDelayMs(this.#consecutiveFailures, retryAfterMs);
    this.#hold = { error: err, until: performance.now() + retryInMs };
    this.#schedule(retryInMs);
    log.warn('id token refresh failed', { error, consecutiveFailures: this.#consecutiveFailures, retryInMs });
  }

  #schedule(delayMs: number): void {
    clearTimeout(this.#timer);
    if (!this.#isRunning) return;
    this.#timer = setTimeout(() => this.#refreshInBackground(), delayMs);
    this.#timer.unref();
  }

  #refreshInBackground(): void {
    // #exchange() has already logged the failure and scheduled any retry.
    this.#exchangeOnce().catch(() => undefined);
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
