/**
 * The REST client and the socket against the real RelayDeskAuth. It asks for a
 * new token only when told which one was refused, and the worker starts through
 * tsx, which would not notice a caller leaving that out.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ActivityClient } from '../activityClient.js';
import { RelayDeskAuth } from '../auth.js';
import { RECONNECT_MAX_MS, SignalSocket, TOKEN_REFRESH_GAP_MS } from '../signalSocket.js';

const HOUR_MS = 60 * 60 * 1_000;

let shutdown: AbortController;
let issuedCount: number;
let auth: RelayDeskAuth;

const issueToken = async (): Promise<Response> => {
  issuedCount += 1;
  return Response.json({ id_token: `token-${issuedCount}`, refresh_token: 'refresh', expires_in: '3600' });
};

/** Answers each sign-in at once, refusing the tokens `isAccepted` rejects. */
function startSocket(isAccepted: (token: string) => boolean): string[] {
  const offeredTokens: string[] = [];
  const createSocket = (): WebSocket => {
    const socket = new EventTarget();
    const send = (data: string): void => {
      const { type, token } = JSON.parse(data) as { type: string; token: string };
      if (type !== 'auth') return;
      offeredTokens.push(token);
      const answer = { type: isAccepted(token) ? 'authenticated' : 'auth_error' };
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(answer) }));
    };
    queueMicrotask(() => socket.dispatchEvent(new Event('open')));
    return Object.assign(socket, { send, close: () => undefined }) as unknown as WebSocket;
  };
  const ignore = (): void => undefined;
  void new SignalSocket({ auth, onConnected: ignore, onSignal: ignore, onContact: ignore, createSocket }).run(shutdown.signal);
  return offeredTokens;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  shutdown = new AbortController();
  issuedCount = 0;
  auth = new RelayDeskAuth({ apiKey: 'key', refreshToken: 'refresh', fetchImpl: issueToken });
});

afterEach(() => {
  shutdown.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('reads the feed with a new token after the current one is refused', async () => {
  const fetchImpl = async (_url: unknown, init?: RequestInit): Promise<Response> =>
    new Headers(init?.headers).get('authorization') === 'Bearer token-1'
      ? new Response(null, { status: 401 })
      : Response.json({ items: [], nextCursor: null });
  const client = new ActivityClient({ auth, onContact: () => undefined, fetchImpl });

  await expect(client.fetchPage(null, shutdown.signal)).resolves.toEqual({ items: [], nextCursor: null });
  expect(issuedCount).toBe(2);
});

it('signs the socket in with a new token after the current one is refused', async () => {
  const offeredTokens = startSocket((token) => token !== 'token-1');
  await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);

  expect(offeredTokens).toEqual(['token-1', 'token-2']);
});

it('recovers when the socket refuses the replacement too', async () => {
  const offeredTokens = startSocket((token) => token === 'token-3');
  await vi.advanceTimersByTimeAsync(TOKEN_REFRESH_GAP_MS + 2 * RECONNECT_MAX_MS);

  expect(offeredTokens.at(-1)).toBe('token-3');
  expect(issuedCount).toBe(3);
});

it('spaces out new tokens while the socket refuses all of them', async () => {
  startSocket(() => false);
  await vi.advanceTimersByTimeAsync(HOUR_MS);

  expect(issuedCount).toBeGreaterThan(2);
  expect(issuedCount).toBeLessThanOrEqual(2 + HOUR_MS / TOKEN_REFRESH_GAP_MS);
});
