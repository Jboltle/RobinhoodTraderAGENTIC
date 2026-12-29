/**
 * RelayDesk's live feed, used only as a hint to read /api/activity early.
 * Nothing depends on it. In a live run its signal frames named no contract,
 * price or Caller and matched no activity item: they look like this account's
 * own bot actions. So frames are never stored and never count as health.
 *
 * Protocol, as RelayDesk's own client speaks it: send `auth` on open, expect
 * `authenticated`, ping every 25 s, reconnect with backoff.
 */
import { createLogger } from '../shared/logger.js';
import type { TokenSource } from './activityClient.js';
import { pause } from './pause.js';
import { SocketFrameSchema } from './types.js';

const log = createLogger('relaydesk-socket');

/** Fixed, not a setting: the login token is sent to whatever host this names. */
export const SOCKET_URL = 'wss://app.relaydesk.io/ws';

export const PING_INTERVAL_MS = 25_000;
/** Long enough to miss two pongs; also bounds connecting and authenticating. */
export const SILENCE_TIMEOUT_MS = 60_000;
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 60_000;
/**
 * Between new tokens fetched because this socket refused one. Polling may accept
 * the tokens the socket refuses, so nothing else would replace them for most of
 * an hour; asking on every reconnect would hammer Google.
 */
export const TOKEN_REFRESH_GAP_MS = 5 * 60_000;
/** A session this long was healthy, so the next drop reconnects quickly again. */
const STABLE_SESSION_MS = 60_000;

const SIGNAL_EVENTS: ReadonlySet<string> = new Set(['signal_received', 'signal_rejected']);
const AUTH_FAILURES: ReadonlySet<string> = new Set(['auth_error', 'auth_required']);
/** Most frames are market data, several a second and some large: drop them without parsing. */
const RELEVANT_FRAME = /signal_received|signal_rejected|authenticated|auth_error|auth_required/;

type FrameKind = 'authenticated' | 'auth_failed' | 'signal' | 'other';
type EndReason = 'closed' | 'silent' | 'auth_failed' | 'stopped';

interface SessionEnd {
  readonly reason: EndReason;
  readonly wasStable: boolean;
}

export function classifyFrame(data: unknown): FrameKind {
  if (typeof data !== 'string' || !RELEVANT_FRAME.test(data)) return 'other';
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return 'other';
  }
  const frame = SocketFrameSchema.safeParse(json);
  if (!frame.success) return 'other';

  const { type, event } = frame.data;
  if (type === 'authenticated') return 'authenticated';
  if (type !== undefined && AUTH_FAILURES.has(type)) return 'auth_failed';
  if (event !== undefined && SIGNAL_EVENTS.has(event)) return 'signal';
  return 'other';
}

interface SignalSocketDeps {
  readonly auth: TokenSource;
  /** Subscribed, possibly after a gap in which signals went unseen. */
  readonly onConnected: () => void;
  readonly onSignal: () => void;
  /** Injected in tests; defaults to the runtime's WebSocket. */
  readonly createSocket?: (url: string) => WebSocket;
}

export class SignalSocket {
  constructor(private readonly deps: SignalSocketDeps) {}

  /** Stay connected until `signal` aborts. Never rejects: polling covers for a dead socket. */
  async run(signal: AbortSignal): Promise<void> {
    let reconnectMs = RECONNECT_MIN_MS;
    let nextTokenRefreshAt = 0;

    while (!signal.aborted) {
      try {
        const token = await this.deps.auth.getIdToken();
        if (signal.aborted) return;
        const { reason, wasStable } = await this.runSession(token, signal);
        if (signal.aborted) return;
        if (wasStable) reconnectMs = RECONNECT_MIN_MS;
        log.warn('socket session ended', { reason, retryInMs: reconnectMs });
        if (reason === 'auth_failed' && performance.now() >= nextTokenRefreshAt) {
          await this.deps.auth.refresh(token);
          // Only after success: a failed refresh is already spaced out by auth.
          nextTokenRefreshAt = performance.now() + TOKEN_REFRESH_GAP_MS;
        }
      } catch (err) {
        log.warn('socket could not connect', {
          error: err instanceof Error ? err.message : String(err),
          retryInMs: reconnectMs,
        });
      }
      await pause(reconnectMs, signal);
      reconnectMs = Math.min(reconnectMs * 2, RECONNECT_MAX_MS);
    }
  }

  private runSession(token: string, signal: AbortSignal): Promise<SessionEnd> {
    const { onConnected, onSignal, createSocket = (url) => new WebSocket(url) } = this.deps;

    return new Promise((resolve) => {
      const socket = createSocket(SOCKET_URL);
      let authenticatedAt: number | null = null;
      let lastFrameAt = Date.now();

      const listeners = new AbortController();
      const end = (reason: EndReason): void => {
        if (listeners.signal.aborted) return;
        listeners.abort();
        clearInterval(heartbeat);
        socket.close();
        const wasStable = authenticatedAt !== null && Date.now() - authenticatedAt >= STABLE_SESSION_MS;
        resolve({ reason, wasStable });
      };
      const options = { signal: listeners.signal };

      const heartbeat = setInterval(() => {
        if (Date.now() - lastFrameAt >= SILENCE_TIMEOUT_MS) end('silent');
        else if (authenticatedAt !== null) socket.send(JSON.stringify({ type: 'ping' }));
      }, PING_INTERVAL_MS);

      socket.addEventListener(
        'open',
        () => socket.send(JSON.stringify({ type: 'auth', token, signalEvents: true })),
        options
      );
      socket.addEventListener(
        'message',
        ({ data }) => {
          lastFrameAt = Date.now();
          const kind = classifyFrame(data);
          if (kind === 'auth_failed') {
            end('auth_failed');
            return;
          }
          if (kind === 'authenticated' && authenticatedAt === null) {
            authenticatedAt = Date.now();
            log.info('socket subscribed');
            onConnected();
          }
          if (kind === 'signal') onSignal();
        },
        options
      );
      // An `error` is always followed by `close`.
      socket.addEventListener('close', () => end('closed'), options);
      signal.addEventListener('abort', () => end('stopped'), options);
    });
  }
}
