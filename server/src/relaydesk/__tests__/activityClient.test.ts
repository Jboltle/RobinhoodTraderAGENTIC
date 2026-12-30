import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ACTIVITY_URL,
  ActivityClient,
  RATE_LIMIT_LOG_INTERVAL_MS,
  REQUESTED_WAIT_MAX_MS,
  TOO_DEEP,
} from '../activityClient.js';

const signal = new AbortController().signal;
const fetchMock = vi.fn<typeof fetch>();
const auth = { getIdToken: vi.fn(async () => 'stale-token'), refresh: vi.fn(async () => 'fresh-token') };
let client: ActivityClient;
let infoLog: string[];

const page = (body: unknown): Response => new Response(JSON.stringify(body));
const sentToken = (call: number): string | undefined =>
  (fetchMock.mock.calls[call]?.[1]?.headers as Record<string, string>).authorization;

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  infoLog = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((line) => {
    infoLog.push(String(line));
    return true;
  });
  client = new ActivityClient({ auth, fetchImpl: fetchMock });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ActivityClient', () => {
  it('only ever sends a GET with the bearer token', async () => {
    fetchMock.mockResolvedValueOnce(page({ items: [{ id: 1 }], nextCursor: 'older' }));

    await expect(client.fetchPage(null, signal)).resolves.toEqual({ items: [{ id: 1 }], nextCursor: 'older' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://app.relaydesk.io/api/activity');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBeUndefined();
    expect(sentToken(0)).toBe('Bearer stale-token');
  });

  it('passes the cursor on, encoded', async () => {
    fetchMock.mockResolvedValueOnce(page({ items: [] }));

    await expect(client.fetchPage('a&b=', signal)).resolves.toEqual({ items: [], nextCursor: null });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${ACTIVITY_URL}?cursor=a%26b%3D`);
  });

  it('refreshes the token once on a 401 and tries again', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 401 })).mockResolvedValueOnce(page({ items: [] }));

    await client.fetchPage(null, signal);
    expect(auth.refresh).toHaveBeenCalledWith('stale-token');
    expect(sentToken(1)).toBe('Bearer fresh-token');
  });

  it('gives up when the fresh token is refused too', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 401 }));

    await expect(client.fetchPage(null, signal)).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports how long a 429 asks us to wait', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '90' } }));

    await expect(client.fetchPage(null, signal)).rejects.toMatchObject({ status: 429, retryAfterMs: 90_000 });
  });

  it.each([
    ['the time left in the window', { 'ratelimit-reset': '548' }, 548_000],
    ['Retry-After before the window', { 'retry-after': '90', 'ratelimit-reset': '548' }, 90_000],
    ['nothing from a reset that is a date', { 'ratelimit-reset': '1798578000' }, null],
    ['no more than the cap', { 'retry-after': '999999' }, REQUESTED_WAIT_MAX_MS],
    ['nothing without headers', {}, null],
  ])('takes from a 429 %s', async (_label, headers, retryAfterMs) => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429, headers }));

    await expect(client.fetchPage(null, signal)).rejects.toMatchObject({ status: 429, retryAfterMs });
  });

  it('logs rate-limit headers on the first read, then hourly, and on every failure', async () => {
    vi.useFakeTimers();
    const headers = { 'ratelimit-remaining': '985', 'x-ratelimit-limit': '1000', 'set-cookie': 'private' };
    fetchMock.mockImplementation(async () => new Response('{"items":[]}', { headers }));
    await client.fetchPage(null, signal);
    await client.fetchPage(null, signal);
    expect(infoLog).toHaveLength(1);
    expect(infoLog[0]).toContain('"headers":{"ratelimit-remaining":"985","x-ratelimit-limit":"1000"}');

    vi.advanceTimersByTime(RATE_LIMIT_LOG_INTERVAL_MS);
    await client.fetchPage(null, signal);
    expect(infoLog).toHaveLength(2);

    fetchMock.mockImplementation(async () => new Response('', { status: 429, headers }));
    await expect(client.fetchPage(null, signal)).rejects.toThrow('429');
    await expect(client.fetchPage(null, signal)).rejects.toThrow('429');
    expect(infoLog).toHaveLength(4);
  });

  it.each([
    ['the HTML app shell', '<!doctype html>'],
    ['JSON without items', '{"data":[]}'],
  ])('rejects %s', async (_label, body) => {
    fetchMock.mockResolvedValueOnce(new Response(body));

    await expect(client.fetchPage(null, signal)).rejects.toThrow('RelayDesk activity response');
  });

  it('replaces characters jsonb cannot hold, in keys too, and leaves emoji alone', async () => {
    fetchMock.mockResolvedValueOnce(new Response(String.raw`{"items":[{"text":"a\u0000b\ud800c🚀","k\u0000":1}]}`));

    const { items } = await client.fetchPage(null, signal);
    expect(items).toEqual([{ text: 'a\uFFFDb\uFFFDc🚀', 'k\uFFFD': 1 }]);
  });

  it('keeps an item nested too deeply for the database, and the items beside it', async () => {
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const body = `{"items":[{"id":"exit","text":"sold"},{"id":"deep","text":"a\\u0000b","x":${deep}}]}`;
    fetchMock.mockResolvedValueOnce(new Response(body));

    const { items } = await client.fetchPage(null, signal);
    expect(items).toMatchObject([{ id: 'exit', text: 'sold' }, { id: 'deep', text: 'a\uFFFDb' }]);
    expect(JSON.stringify(items)).toContain(TOO_DEEP);
  });
});
