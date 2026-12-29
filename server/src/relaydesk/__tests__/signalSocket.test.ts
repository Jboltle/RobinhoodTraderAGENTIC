import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PING_INTERVAL_MS,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  SILENCE_TIMEOUT_MS,
  SignalSocket,
  readFrame,
} from '../signalSocket.js';

class FakeSocket extends EventTarget {
  readonly sent: Record<string, unknown>[] = [];
  readonly close = vi.fn();
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  receive(frame: unknown): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }
  open(): void {
    this.dispatchEvent(new Event('open'));
  }
  drop(): void {
    this.dispatchEvent(new Event('close'));
  }
}

let sockets: FakeSocket[];
let shutdown: AbortController;
const auth = { getIdToken: vi.fn(async () => 'token'), refresh: vi.fn(async (_refusedToken: string) => 'fresh') };
const request = vi.fn();
const announce = vi.fn(async () => undefined);
const createSocket = vi.fn((_url: string) => {
  const socket = new FakeSocket();
  sockets.push(socket);
  return socket as unknown as WebSocket;
});

const latest = (): FakeSocket => sockets.at(-1)!;
const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const authenticate = (): void => {
  latest().open();
  latest().receive({ type: 'authenticated' });
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  sockets = [];
  shutdown = new AbortController();
  void new SignalSocket({ auth, requests: { request }, signals: { announce }, createSocket }).run(shutdown.signal);
  await advance(0);
});

afterEach(() => {
  shutdown.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('readFrame', () => {
  it.each([
    ['authenticated', { type: 'authenticated' }],
    ['auth_failed', { type: 'auth_error' }],
    ['auth_failed', { type: 'auth_required' }],
    ['signal', { v: 1, event: 'signal_received', trade_id: null, ts: 1, data: {} }],
    ['signal', { v: 1, event: 'signal_rejected' }],
    ['other', { v: 1, event: 'tp_filled' }],
    ['other', { v: 2, event: 'renamed' }],
    ['other', { type: 'market_indices' }],
    ['other', { type: 'position_updates_batch' }],
    ['other', { type: 'position_updates_batch', note: 'signal_received' }],
    ['other', ['not', 'an', 'object']],
  ])('reads %s from %j', (kind, frame) => {
    expect(readFrame(JSON.stringify(frame))).toMatchObject({ kind });
  });

  it.each([
    ['XYZ', { action: 'buy', direction: 'call', symbol: 'XYZ' }],
    [null, { reason: 'risk', rule: 'max' }],
    [null, 'odd'],
  ])('takes the symbol %s from %j', (symbol, data) => {
    expect(readFrame(JSON.stringify({ v: 1, event: 'signal_received', data }))).toEqual({ kind: 'signal', symbol });
  });

  it('drops market data without parsing it', () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(readFrame('{"type":"position_updates_batch","positions":[]}')).toEqual({ kind: 'other' });
    expect(parse).not.toHaveBeenCalled();
  });

  it('ignores frames that are not JSON text', () => {
    expect(readFrame('{"signal_received')).toEqual({ kind: 'other' });
    expect(readFrame(new ArrayBuffer(1))).toEqual({ kind: 'other' });
  });
});

describe('SignalSocket', () => {
  it('signs in, asks for signal events, then reports the connection and each signal', () => {
    latest().open();
    expect(createSocket).toHaveBeenCalledWith('wss://app.relaydesk.io/ws');
    expect(latest().sent).toEqual([{ type: 'auth', token: 'token', signalEvents: true }]);
    expect(request).not.toHaveBeenCalled();

    latest().receive({ type: 'authenticated' });
    expect(request.mock.calls).toEqual([['socket_connected']]);
    latest().receive({ v: 1, event: 'signal_received', data: { symbol: 'XYZ' } });
    expect(announce).toHaveBeenCalledExactlyOnceWith('XYZ', shutdown.signal);
  });

  it('pings while connected and stays up as long as frames arrive', async () => {
    authenticate();
    for (let elapsed = 0; elapsed < 2 * SILENCE_TIMEOUT_MS; elapsed += PING_INTERVAL_MS) {
      await advance(PING_INTERVAL_MS);
      latest().receive({ type: 'pong' });
    }

    expect(latest().sent).toContainEqual({ type: 'ping' });
    expect(sockets).toHaveLength(1);
  });

  it('replaces a connection that went silent', async () => {
    authenticate();
    await advance(SILENCE_TIMEOUT_MS + PING_INTERVAL_MS + RECONNECT_MIN_MS);

    expect(sockets[0]!.close).toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
  });

  it('backs off between failed connections, up to the cap', async () => {
    latest().drop();
    await advance(RECONNECT_MIN_MS);
    expect(sockets).toHaveLength(2);

    latest().drop();
    await advance(RECONNECT_MIN_MS);
    expect(sockets).toHaveLength(2);
    await advance(RECONNECT_MIN_MS);
    expect(sockets).toHaveLength(3);

    for (let attempt = 0; attempt < 10; attempt += 1) {
      latest().drop();
      await advance(RECONNECT_MAX_MS);
    }
    expect(sockets).toHaveLength(13);
  });

  it('refreshes the token on the first refusal but not on repeats', async () => {
    latest().receive({ type: 'auth_error' });
    await advance(RECONNECT_MIN_MS);
    latest().receive({ type: 'auth_error' });
    await advance(2 * RECONNECT_MIN_MS);

    expect(sockets).toHaveLength(3);
    expect(auth.refresh.mock.calls).toEqual([['token']]);
  });

  it('keeps trying when no token is available', async () => {
    auth.getIdToken.mockRejectedValueOnce(new Error('offline'));
    latest().drop();
    await advance(3 * RECONNECT_MIN_MS);

    expect(sockets).toHaveLength(2);
  });

  it('closes on shutdown, ignores late frames and does not reconnect', async () => {
    authenticate();
    shutdown.abort();
    latest().receive({ v: 1, event: 'signal_received' });
    await advance(RECONNECT_MAX_MS);

    expect(latest().close).toHaveBeenCalledTimes(1);
    expect(announce).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
  });
});
