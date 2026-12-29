/**
 * The worker's only RelayDesk HTTP call: GET /api/activity. Ingest is
 * read-only by policy, so this client has no way to send anything else.
 */
import type { RelayDeskAuth } from './auth.js';
import { ActivityPageSchema, type ActivityPage } from './types.js';

export const ACTIVITY_URL = 'https://app.relaydesk.io/api/activity';

const REQUEST_TIMEOUT_MS = 15_000;
const SECOND_MS = 1_000;
const UNAUTHORIZED_STATUS = 401;

/** jsonb rejects NUL and unpaired surrogates, and one bad string would fail the whole insert. */
const UNSTORABLE_CHARACTERS = /\0|\p{Surrogate}/gu;
const REPLACEMENT_CHARACTER = '\uFFFD';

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

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const delayMs = Number.isFinite(seconds) ? seconds * SECOND_MS : Date.parse(header) - Date.now();
  return Number.isNaN(delayMs) ? null : Math.max(0, delayMs);
}

const parseStorableJson = (text: string): unknown =>
  JSON.parse(text, (_key, value: unknown) =>
    typeof value === 'string' ? value.replace(UNSTORABLE_CHARACTERS, REPLACEMENT_CHARACTER) : value
  );

function parsePage(text: string, status: number): ActivityPage {
  let body: unknown;
  try {
    body = parseStorableJson(text);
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
  /** RelayDesk accepted our login and answered with activity. Never called for a 401 or an error. */
  readonly onContact: () => void;
  /** Injected in tests. */
  readonly fetchImpl?: typeof fetch;
}

export class ActivityClient implements ActivitySource {
  constructor(private readonly deps: ActivityClientDeps) {}

  async fetchPage(cursor: string | null, signal: AbortSignal): Promise<ActivityPage> {
    const { auth, onContact } = this.deps;
    const url = cursor === null ? ACTIVITY_URL : `${ACTIVITY_URL}?cursor=${encodeURIComponent(cursor)}`;
    const idToken = await auth.getIdToken();
    let response = await this.get(url, idToken, signal);
    if (response.status === UNAUTHORIZED_STATUS) {
      response = await this.get(url, await auth.refresh(idToken), signal);
    }
    if (!response.ok) {
      throw new RelayDeskRequestError(
        `RelayDesk activity request failed with HTTP ${response.status}`,
        response.status,
        parseRetryAfter(response.headers.get('retry-after'))
      );
    }
    const page = parsePage(await response.text(), response.status);
    onContact();
    return page;
  }

  private get(url: string, idToken: string, signal: AbortSignal): Promise<Response> {
    const { fetchImpl = fetch } = this.deps;
    return fetchImpl(url, {
      headers: { accept: 'application/json', authorization: `Bearer ${idToken}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  }
}
