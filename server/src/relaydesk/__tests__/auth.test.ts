import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRelayDeskAuth,
  REFRESH_INTERVAL_MAX_MS,
  REFRESH_INTERVAL_MIN_MS,
  RelayDeskAuth,
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  SECURE_TOKEN_URL,
} from '../auth.js';

const API_KEY = 'fake-api-key';
const REFRESH_TOKEN = 'fake-refresh-token';
const HOUR_S = 3600;
const HOUR_MS = HOUR_S * 1000;

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

const granted = (idToken: string, refreshToken = REFRESH_TOKEN, expiresInS = HOUR_S): Response =>
  jsonResponse(200, { id_token: idToken, refresh_token: refreshToken, expires_in: String(expiresInS) });

const failed = (status: number, message: string): Response =>
  jsonResponse(status, { error: { code: status, message } });

const fetchMock = vi.fn<typeof fetch>();
let auth: RelayDeskAuth;
let logged: string[];

const sentRefreshToken = (call: number): string | null =>
  (fetchMock.mock.calls[call]?.[1]?.body as URLSearchParams).get('refresh_token');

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
    expect(url).toBe(`${SECURE_TOKEN_URL}?key=${API_KEY}`);
    expect(init?.method).toBe('POST');
    expect(String(init?.body)).toBe(`grant_type=refresh_token&refresh_token=${REFRESH_TOKEN}`);
  });

  it('reuses a live token and replaces one about to expire', async () => {
    fetchMock.mockResolvedValueOnce(granted('id-1')).mockResolvedValueOnce(granted('id-2'));

    await auth.getIdToken();
    await expect(auth.getIdToken()).resolves.toBe('id-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + HOUR_MS);
    await expect(auth.getIdToken()).resolves.toBe('id-2');
  });

  it('shares one exchange between concurrent callers', async () => {
    fetchMock.mockResolvedValueOnce(granted('id-1'));

    await expect(Promise.all([auth.getIdToken(), auth.refresh()])).resolves.toEqual(['id-1', 'id-1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses a rotated refresh token for the next exchange', async () => {
    fetchMock.mockResolvedValueOnce(granted('id-1', 'rotated')).mockResolvedValueOnce(granted('id-2'));

    await auth.refresh();
    await auth.refresh();

    expect(sentRefreshToken(0)).toBe(REFRESH_TOKEN);
    expect(sentRefreshToken(1)).toBe('rotated');
  });

  it('treats a success body without tokens as unavailable', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {}));

    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'unavailable' });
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

  it('retries an outage with backoff and recovers', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(failed(503, 'UNAVAILABLE'))
      .mockResolvedValueOnce(granted('id-1'));
    auth.start();

    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * RETRY_MIN_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(auth.getIdToken()).resolves.toBe('id-1');
  });

  it('never waits longer than the retry cap', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    auth.start();
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    const callsAfterAnHour = fetchMock.mock.calls.length;

    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterAnHour + 1);
  });

  it('stops asking once the credentials are rejected', async () => {
    fetchMock.mockImplementation(async () => failed(400, 'TOKEN_EXPIRED'));
    auth.start();
    await vi.advanceTimersByTimeAsync(HOUR_MS);

    await expect(auth.getIdToken()).rejects.toMatchObject({ kind: 'rejected' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serves the live token until it expires when a later refresh is rejected', async () => {
    fetchMock.mockResolvedValueOnce(granted('id-1')).mockResolvedValueOnce(failed(400, 'USER_DISABLED'));
    await auth.getIdToken();

    await expect(auth.refresh()).rejects.toThrow('USER_DISABLED');
    await expect(auth.getIdToken()).resolves.toBe('id-1');
  });

  it('schedules nothing after stop, even with an exchange in flight', async () => {
    fetchMock.mockImplementation(async () => granted('id'));
    auth.start();
    auth.stop();
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('secrecy', () => {
  it('keeps tokens and the API key out of logs and errors', async () => {
    const leaky = `bad ${REFRESH_TOKEN} for ${API_KEY}`;
    fetchMock
      .mockResolvedValueOnce(granted('secret-id-token'))
      .mockRejectedValueOnce(new TypeError(leaky))
      .mockResolvedValueOnce(failed(400, leaky));

    await auth.refresh();
    const errors = [await auth.refresh().catch(String), await auth.refresh().catch(String)];

    const output = [...logged, ...errors].join('\n');
    expect(logged).toHaveLength(3);
    expect(output).toContain('[redacted]');
    for (const secret of ['secret-id-token', REFRESH_TOKEN, API_KEY]) expect(output).not.toContain(secret);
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
