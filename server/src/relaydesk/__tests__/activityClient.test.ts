import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ACTIVITY_URL, ActivityClient } from '../activityClient.js';

const signal = new AbortController().signal;
const fetchMock = vi.fn<typeof fetch>();
const auth = { getIdToken: vi.fn(async () => 'stale-token'), refresh: vi.fn(async () => 'fresh-token') };
const onContact = vi.fn();
let client: ActivityClient;

const page = (body: unknown): Response => new Response(JSON.stringify(body));
const sentToken = (call: number): string | undefined =>
  (fetchMock.mock.calls[call]?.[1]?.headers as Record<string, string>).authorization;

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  client = new ActivityClient({ auth, onContact, fetchImpl: fetchMock });
});

describe('ActivityClient', () => {
  it('only ever sends a GET with the bearer token', async () => {
    fetchMock.mockResolvedValueOnce(page({ items: [{ id: 1 }], nextCursor: 'older' }));

    await expect(client.fetchPage(null, signal)).resolves.toEqual({ items: [{ id: 1 }], nextCursor: 'older' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(ACTIVITY_URL);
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
    expect(onContact).toHaveBeenCalledTimes(1);
  });

  it('gives up when the fresh token is refused too', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 401 }));

    await expect(client.fetchPage(null, signal)).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onContact).not.toHaveBeenCalled();
  });

  it('reports how long a 429 asks us to wait', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '90' } }));

    await expect(client.fetchPage(null, signal)).rejects.toMatchObject({ status: 429, retryAfterMs: 90_000 });
  });

  it.each([
    ['the HTML app shell', '<!doctype html>'],
    ['JSON without items', '{"data":[]}'],
  ])('rejects %s', async (_label, body) => {
    fetchMock.mockResolvedValueOnce(new Response(body));

    await expect(client.fetchPage(null, signal)).rejects.toThrow('RelayDesk activity response');
    expect(onContact).not.toHaveBeenCalled();
  });

  it('replaces characters jsonb cannot hold and leaves emoji alone', async () => {
    fetchMock.mockResolvedValueOnce(new Response(String.raw`{"items":[{"text":"a\u0000b\ud800c🚀"}]}`));

    const { items } = await client.fetchPage(null, signal);
    expect(items).toEqual([{ text: 'a\uFFFDb\uFFFDc🚀' }]);
  });
});
