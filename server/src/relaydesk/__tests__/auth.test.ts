import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRelayDeskAuth,
  EXPIRY_MARGIN_MS,
  FORCED_REFRESH_GAP_MS,
  REFRESH_INTERVAL_MAX_MS,
  REFRESH_INTERVAL_MIN_MS,
  RelayDeskAuth,
  REQUEST_TIMEOUT_MS,
  RETRY_AFTER_MAX_MS,
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  SECURE_TOKEN_URL,
} from '../auth.js';

const API_KEY = 'AIza-fake/api+key';
const REFRESH_TOKEN = 'AMf-fake/refresh+token==';
const HOUR_S = 3600;
const HOUR_MS = HOUR_S * 1000;

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers });

const granted = (idToken: string, refreshToken = REFRESH_TOKEN, expiresInS = HOUR_S): Response =>
  jsonResponse(200, { id_token: idToken, refresh_token: refreshToken, expires_in: String(expiresInS) });

const failed = (status: number, message: string, headers?: Record<string, string>): Response =>
  jsonResponse(status, { error: { code: status, message } }, headers);

/** Captured from securetoken.googleapis.com: the code is only in `details`. */
const invalidApiKey = (): Response =>
  jsonResponse(400, {
    error: {
      code: 400,
      message: 'API key not valid. Please pass a valid API key.',
      status: 'INVALID_ARGUMENT',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' },
        { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US' },
      ],
    },
  });

const fetchMock = vi.fn<typeof fetch>();
let auth: RelayDeskAuth;
let logged: string[];

const sentRefreshToken = (call: number): string | null =>
  (fetchMock.mock.calls[call]?.[1]?.body as URLSearchParams).get('refresh_token');

const grantNumberedTokens = (): void => {
  let issued = 0;
  fetchMock.mockImplementation(async () => granted(`id-${(issued += 1)}`));
};

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  logged = [];
  const capture = (chunk: unknown): boolean => {
    logged.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture);
  auth = new RelayDeskAuth({ apiKey: API_KEY, refreshToken: REFRESH_TOKEN, fetchImpl: fetchMock });
});

afterEach(() => {
  auth.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('token exchange', () => {
  it('posts the refresh grant to securetoken and returns the ID token', async () => {
    fetchMock.mockResolvedValueOnce(granted('id-1'));

    await expect(auth.getIdToken()).resolves.toBe('id-1');

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${SECURE_TOKEN_URL}?key=${encodeURIComponent(API_KEY)}`);
    expect(init?.method).toBe('POST');
    expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH_TOKEN,
    });
  });

  it('reuses a live token and replaces it just before it expires', async () => {
    grantNumberedTokens();
    await auth.getIdToken();

    vi.advanceTimersByTime(HOUR_MS - EXPIRY_MARGIN_MS - 1);
    await expect(auth.getIdToken()).resolves.toBe('id-1');
    vi.advanceTimersByTime(1);
    await expect(auth.getIdToken()).resolves.toBe('id-2');
  });

  it('shares one exchange between concurrent callers', async () => {
    grantNumberedTokens();

    await expect(Promise.all([auth.getIdToken(), auth.getIdToken()])).resolves.toEqual(['id-1', 'id-1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses a rotated refresh token for the next exchange', async () => {
    fetchMock.mockResolvedValueOnce(granted('id-1', 'rotated')).mockResolvedValueOnce(granted('id-2'));

    await auth.getIdToken();
    await auth.refresh('id-1');

    expect(sentRefreshToken(0)).toBe(REFRESH_TOKEN);
    expect(sentRefreshToken(1)).toBe('rotated');
  });

  it.each([
    ['no tokens', () => jsonResponse(200, {})],
    ['an impossible lifetime', () => granted('id-1', REFRESH_TOKEN, 1e15)],
  ])('treats a success body with %s as unavailable', async (_label, respond) => {
    fetchMock.mockResolvedValueOnce(respond());

    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('gives up on a request that is never answered', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
        })
    );

    const answer = auth.getIdToken();
    deadline.abort(new DOMException('timed out', 'TimeoutError'));

    await expect(answer).rejects.toMatchObject({ kind: 'unavailable', message: expect.stringContaining('TimeoutError') });
    expect(timeout).toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);
  });

  it('does not follow a redirect, which would resend the refresh token', async () => {
    vi.useRealTimers();
    const receivedPaths: string[] = [];
    const server = createServer((request, response) => {
      receivedPaths.push(request.url!);
      response.writeHead(307, { location: '/elsewhere' }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    fetchMock.mockImplementation((_url, init) => fetch(`http://127.0.0.1:${port}/token`, init));

    try {
      await expect(auth.getIdToken()).rejects.toMatchObject({
        kind: 'unavailable',
        message: expect.stringContaining('HTTP 307'),
      });
      expect(receivedPaths).toEqual(['/token']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('refresh after RelayDesk refuses a token', () => {
  it('replaces the refused token when it is still the current one', async () => {
    grantNumberedTokens();
    const refused = await auth.getIdToken();

    await expect(auth.refresh(refused)).resolves.toBe('id-2');
  });

  it('answers late 401s for a replaced token with the current one', async () => {
    grantNumberedTokens();
    const refused = await auth.getIdToken();
    await auth.refresh(refused);

    vi.advanceTimersByTime(FORCED_REFRESH_GAP_MS);
    await expect(auth.refresh(refused)).resolves.toBe('id-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shares one exchange between callers refused at the same time', async () => {
    grantNumberedTokens();
    const refused = await auth.getIdToken();

    await expect(Promise.all([auth.refresh(refused), auth.refresh(refused)])).resolves.toEqual(['id-2', 'id-2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('leaves a gap between exchanges when every new token is refused too', async () => {
    grantNumberedTokens();
    await auth.refresh(await auth.getIdToken());

    vi.advanceTimersByTime(FORCED_REFRESH_GAP_MS - 1);
    await expect(auth.refresh('id-2')).rejects.toMatchObject({ kind: 'unavailable' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1);
    await expect(auth.refresh('id-2')).resolves.toBe('id-3');
  });
});

describe('failure classification', () => {
  it.each([
    'TOKEN_EXPIRED',
    'USER_DISABLED',
    'USER_NOT_FOUND',
    'INVALID_REFRESH_TOKEN',
    'MISSING_REFRESH_TOKEN',
    'PROJECT_NUMBER_MISMATCH',
  ])('treats %s as rejected credentials', async (code) => {
    fetchMock.mockResolvedValueOnce(failed(400, code));

    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'rejected', message: expect.stringContaining(code) });
  });

  it('treats an invalid API key as rejected credentials', async () => {
    fetchMock.mockResolvedValueOnce(invalidApiKey());

    await expect(auth.getIdToken()).rejects.toMatchObject({
      kind: 'rejected',
      message: expect.stringContaining('API_KEY_INVALID'),
    });
  });

  it.each([
    ['400 with another code', () => failed(400, 'TOO_MANY_ATTEMPTS_TRY_LATER')],
    ['401', () => failed(401, 'UNAUTHENTICATED')],
    ['403 page from a proxy', () => new Response('<html>blocked</html>', { status: 403 })],
    ['404', () => failed(404, 'NOT_FOUND')],
    ['408', () => failed(408, 'TIMEOUT')],
    ['409', () => failed(409, 'CONFLICT')],
    ['429', () => failed(429, 'RESOURCE_EXHAUSTED')],
    ['500', () => failed(500, 'INTERNAL')],
    ['503', () => failed(503, 'UNAVAILABLE')],
  ])('recovers in the background after a %s', async (_label, respond) => {
    fetchMock.mockResolvedValueOnce(respond()).mockResolvedValueOnce(granted('id-1'));
    auth.start();

    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'unavailable' });
    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    await expect(auth.getIdToken()).resolves.toBe('id-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('background refresh', () => {
  it.each([
    ['earliest', 0, REFRESH_INTERVAL_MIN_MS],
    ['latest', 1, REFRESH_INTERVAL_MAX_MS],
  ])('refreshes at the %s point of the 45-50 minute window', async (_label, random, delayMs) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    fetchMock.mockImplementation(async () => granted('id'));
    auth.start();

    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refreshes sooner when the token is shorter-lived than the window', async () => {
    const tenMinutesS = 600;
    fetchMock.mockImplementation(async () => granted('id', REFRESH_TOKEN, tenMinutesS));
    auth.start();

    await vi.advanceTimersByTimeAsync(tenMinutesS * 1000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });

  it('retries an outage with growing waits, and starts small again after a success', async () => {
    const outage = new TypeError('fetch failed');
    fetchMock
      .mockRejectedValueOnce(outage)
      .mockRejectedValueOnce(outage)
      .mockResolvedValueOnce(granted('id-1'))
      .mockRejectedValueOnce(outage)
      .mockResolvedValueOnce(granted('id-2'));
    vi.spyOn(Math, 'random').mockReturnValue(0);
    auth.start();

    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * RETRY_MIN_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(REFRESH_INTERVAL_MIN_MS + RETRY_MIN_MS);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('backs off to the retry cap, short enough to catch an entry after an outage', async () => {
    expect(RETRY_MAX_MS).toBeLessThanOrEqual(30_000);
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    auth.start();
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    const callsAfterAnHour = fetchMock.mock.calls.length;

    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterAnHour + 1);
  });

  it('holds callers to the retry schedule during an outage', async () => {
    fetchMock.mockImplementation(async () => failed(503, 'UNAVAILABLE'));
    auth.start();

    const callerIntervalMs = 250;
    for (let elapsedMs = 0; elapsedMs < 2 * RETRY_MIN_MS; elapsedMs += callerIntervalMs) {
      await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'unavailable' });
      await vi.advanceTimersByTimeAsync(callerIntervalMs);
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('lets a caller retry once the wait is over when nothing runs in the background', async () => {
    fetchMock.mockResolvedValueOnce(failed(503, 'UNAVAILABLE')).mockResolvedValueOnce(granted('id-1'));
    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'unavailable' });

    vi.advanceTimersByTime(RETRY_MIN_MS);
    await expect(auth.getIdToken()).resolves.toBe('id-1');
  });

  it.each([
    ['seconds', () => '60', 60_000],
    ['a date', () => new Date(Date.now() + 60_000).toUTCString(), 60_000],
    ['longer than our own backoff', () => '600', 600_000],
    ['longer than its cap', () => '86400', RETRY_AFTER_MAX_MS],
  ])('waits as long as Retry-After asks: %s', async (_label, retryAfter, waitMs) => {
    vi.setSystemTime(new Date('2026-12-29T15:00:00.000Z'));
    fetchMock
      .mockResolvedValueOnce(failed(429, 'RESOURCE_EXHAUSTED', { 'retry-after': retryAfter() }))
      .mockResolvedValueOnce(granted('id-1'));
    auth.start();

    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops asking once the credentials are rejected', async () => {
    fetchMock.mockImplementation(async () => failed(400, 'TOKEN_EXPIRED'));
    auth.start();
    await vi.advanceTimersByTimeAsync(HOUR_MS);

    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'rejected' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks again when stopped and started after a rejection', async () => {
    fetchMock.mockResolvedValueOnce(failed(400, 'USER_DISABLED')).mockResolvedValueOnce(granted('id-1'));
    auth.start();
    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'rejected' });

    auth.stop();
    auth.start();
    await expect(auth.getIdToken()).resolves.toBe('id-1');
  });

  it('serves the live token until it expires when a later refresh is rejected', async () => {
    fetchMock.mockResolvedValueOnce(granted('id-1')).mockResolvedValueOnce(failed(400, 'USER_DISABLED'));
    await auth.getIdToken();

    await expect(auth.refresh('id-1')).rejects.toThrow('USER_DISABLED');
    await expect(auth.getIdToken()).resolves.toBe('id-1');
  });

  it('starts only once', async () => {
    fetchMock.mockImplementation(async () => granted('id'));
    auth.start();
    await vi.advanceTimersByTimeAsync(0);
    auth.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['with an exchange in flight', 0],
    ['with a refresh scheduled', 1],
  ])('sends nothing after stop %s', async (_label, elapsedMs) => {
    fetchMock.mockImplementation(async () => granted('id'));
    auth.start();
    if (elapsedMs > 0) await vi.advanceTimersByTimeAsync(elapsedMs);
    auth.stop();
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('secrecy', () => {
  const SECRETS = {
    apiKey: API_KEY,
    encodedApiKey: encodeURIComponent(API_KEY),
    refreshToken: REFRESH_TOKEN,
    encodedRefreshToken: encodeURIComponent(REFRESH_TOKEN),
    rotatedRefreshToken: 'AMf-rotated',
    idToken: 'eyJ-id-token',
  };
  const everySecret = Object.values(SECRETS).join(' ');
  const leakedInto = (output: string): string[] =>
    Object.entries(SECRETS).flatMap(([name, secret]) => (output.includes(secret) ? [name] : []));

  it.each([
    ['a server error', () => Promise.resolve(failed(503, everySecret))],
    ['a rejection', () => Promise.resolve(failed(400, `USER_DISABLED : ${everySecret}`))],
    ['a network error', () => Promise.reject(new TypeError(everySecret, { cause: new Error(everySecret) }))],
  ])('keeps every secret, raw or URL-encoded, out of %s', async (_label, fail) => {
    fetchMock
      .mockResolvedValueOnce(granted(SECRETS.idToken, SECRETS.rotatedRefreshToken))
      .mockImplementationOnce(fail);
    await auth.getIdToken();

    const error: unknown = await auth.refresh(SECRETS.idToken).catch((err: unknown) => err);

    expect(logged).toHaveLength(2);
    expect(leakedInto(logged.join('') + inspect(error, { showHidden: true }))).toEqual([]);
  });

  it('names the network failure by its code', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed', { cause }));

    await expect(auth.getIdToken()).rejects.toThrow('ECONNREFUSED');
  });

  it('shows no secret when the client itself is printed', async () => {
    fetchMock.mockResolvedValueOnce(granted(SECRETS.idToken));
    await auth.getIdToken();

    expect(leakedInto(inspect(auth, { showHidden: true, depth: null }) + JSON.stringify({ ...auth }))).toEqual([]);
  });
});

describe('createRelayDeskAuth', () => {
  it('names every unset variable', () => {
    expect(() => createRelayDeskAuth({ apiKey: null, refreshToken: null })).toThrow(
      'RELAYDESK_FIREBASE_API_KEY and RELAYDESK_FIREBASE_REFRESH_TOKEN'
    );
    expect(() => createRelayDeskAuth({ apiKey: API_KEY, refreshToken: null })).toThrow(
      'needs RELAYDESK_FIREBASE_REFRESH_TOKEN'
    );
  });

  it('builds a client when both are set', () => {
    expect(createRelayDeskAuth({ apiKey: API_KEY, refreshToken: REFRESH_TOKEN })).toBeInstanceOf(RelayDeskAuth);
  });
});
