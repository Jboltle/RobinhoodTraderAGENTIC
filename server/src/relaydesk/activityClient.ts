/**
 * The worker's only RelayDesk HTTP call: GET /api/activity. Ingest is
 * read-only by policy, so this client has no way to send anything else.
 */
import { createLogger } from '../shared/logger.js';
import type { RelayDeskAuth } from './auth.js';
import { ActivityPageSchema, type ActivityPage } from './types.js';

const log = createLogger('relaydesk-client');

export const ACTIVITY_URL = 'https://app.relaydesk.io/api/activity';

const REQUEST_TIMEOUT_MS = 15_000;
const SECOND_MS = 1_000;
const HOUR_MS = 60 * 60 * SECOND_MS;
const UNAUTHORIZED_STATUS = 401;
export const RATE_LIMITED_STATUS = 429;

const RATE_LIMIT_HEADER = /^(?:x-)?ratelimit|^retry-after$/;
export const RATE_LIMIT_LOG_INTERVAL_MS = HOUR_MS;
/** RelayDesk's rate-limit window. No wait it asks for should be longer, and a bad header cannot stop ingest for good. */
export const REQUESTED_WAIT_MAX_MS = 15 * 60 * SECOND_MS;

/** jsonb rejects NUL and unpaired surrogates, in keys as well as values. */
const UNSTORABLE_CHARACTERS = /\0|\p{Surrogate}/gu;
const REPLACEMENT_CHARACTER = '\uFFFD';
/** Real items have a few levels. Thousands overflow the stack here or in Postgres, which would block the whole page. */
const MAX_DEPTH = 100;
export const TOO_DEEP = '[nested too deeply to store]';

export type TokenSource = Pick<RelayDeskAuth, 'getIdToken' | 'refresh'>;

export class RelayDeskRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** How long RelayDesk asked us to wait; null when it did not say. */
    readonly retryAfterMs: number | null = null
  ) {
    super(message);
    this.name = 'RelayDeskRequestError';
  }
}

export interface ActivitySource {
  /** One page of activity, newest first; `cursor` null is the newest page. */
  fetchPage(cursor: string | null, signal: AbortSignal): Promise<ActivityPage>;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const delayMs = Number.isFinite(seconds) ? seconds * SECOND_MS : Date.parse(header) - Date.now();
  return Number.isNaN(delayMs) ? null : Math.min(Math.max(0, delayMs), REQUESTED_WAIT_MAX_MS);
}

/** RelayDesk has sent this as seconds left in the window. Anything longer than the cap is some other unit. */
function parseWindowResetMs(header: string | null): number | null {
  const resetMs = header ? Number(header) * SECOND_MS : NaN;
  return resetMs >= 0 && resetMs <= REQUESTED_WAIT_MAX_MS ? resetMs : null;
}

function requestedWaitMs({ status, headers }: Response): number | null {
  const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'));
  if (retryAfterMs !== null || status !== RATE_LIMITED_STATUS) return retryAfterMs;
  return parseWindowResetMs(headers.get('ratelimit-reset'));
}

const rateLimitHeaders = (headers: Headers): Record<string, string> =>
  Object.fromEntries([...headers].filter(([name]) => RATE_LIMIT_HEADER.test(name)));

const toStorableText = (text: string): string => text.replace(UNSTORABLE_CHARACTERS, REPLACEMENT_CHARACTER);

function toStorable(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return toStorableText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return TOO_DEEP;
  if (Array.isArray(value)) return value.map((element: unknown) => toStorable(element, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [toStorableText(key), toStorable(field, depth + 1)])
  );
}

function parsePage(text: string, status: number): ActivityPage {
  let body: unknown;
  try {
    body = toStorable(JSON.parse(text));
  } catch {
    throw new RelayDeskRequestError('RelayDesk activity response is not JSON', status);
  }
  const page = ActivityPageSchema.safeParse(body);
  if (!page.success) {
    throw new RelayDeskRequestError('RelayDesk activity response has an unexpected shape', status);
  }
  return page.data;
}

interface ActivityClientDeps {
  readonly auth: TokenSource;
  /** Injected in tests. */
  readonly fetchImpl?: typeof fetch;
}

export class ActivityClient implements ActivitySource {
  private nextRateLimitLogAt = 0;

  constructor(private readonly deps: ActivityClientDeps) {}

  async fetchPage(cursor: string | null, signal: AbortSignal): Promise<ActivityPage> {
    const { auth } = this.deps;
    const url = cursor === null ? ACTIVITY_URL : `${ACTIVITY_URL}?cursor=${encodeURIComponent(cursor)}`;
    const idToken = await auth.getIdToken();
    let response = await this.get(url, idToken, signal);
    if (response.status === UNAUTHORIZED_STATUS) {
      response = await this.get(url, await auth.refresh(idToken), signal);
    }
    this.logRateLimit(response);
    if (!response.ok) {
      throw new RelayDeskRequestError(
        `RelayDesk activity request failed with HTTP ${response.status}`,
        response.status,
        requestedWaitMs(response)
      );
    }
    return parsePage(await response.text(), response.status);
  }

  /** Every failure, and one good answer an hour: enough to see how much of the limit we use. */
  private logRateLimit({ ok, status, headers }: Response): void {
    if (ok && performance.now() < this.nextRateLimitLogAt) return;
    if (ok) this.nextRateLimitLogAt = performance.now() + RATE_LIMIT_LOG_INTERVAL_MS;
    log.info('rate limit headers', { status, headers: rateLimitHeaders(headers) });
  }

  private get(url: string, idToken: string, signal: AbortSignal): Promise<Response> {
    const { fetchImpl = fetch } = this.deps;
    return fetchImpl(url, {
      headers: { accept: 'application/json', authorization: `Bearer ${idToken}` },
      // Following a redirect would hand the token to wherever it points.
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  }
}
