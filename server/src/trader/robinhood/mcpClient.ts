import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

import { config } from '../../shared/config.js';
import { createLogger } from '../../shared/logger.js';
import { BrokerAuthRefusedError, BrokerUnavailableError, OrderNotSentError } from '../broker/errors.js';
import { BROKER_REQUEST_TIMEOUT_MS } from '../broker/orderSafety.js';
import { awaitAuthorizationCode } from './oauthCallback.js';
import type { LoginSaver } from './loginSaver.js';
import { SupabaseOAuthProvider } from './oauthProvider.js';
import type { BrokerTokenStore, CallToolResult, TokenStatus, ToolInputSchema } from './types.js';

export type { CallToolResult } from './types.js';

const log = createLogger('trader:rh:mcp');

/** The SDK's own limit is 60 seconds, longer than a whole broker call may take. */
const REQUEST_OPTIONS = { timeout: BROKER_REQUEST_TIMEOUT_MS };

const CLIENT_INFO = { name: 'rh-discord-trader', version: '0.1.0' };

// =============================================================================
// Token presence
//
// Access tokens from Robinhood's OAuth token endpoint are opaque bearers, not
// JWTs. The token response carries `expires_in`, but that clock starts at
// issuance and we do not store issued-at, so it cannot be used later. Expiry
// is the SDK's job on 401. These helpers only answer "is anything stored?"
// =============================================================================

/** Never throws — absent token material is reported as `missing`. */
export function readTokenStatus(tokens: OAuthTokens | undefined): TokenStatus {
  const hasAccessToken = Boolean(tokens?.access_token);
  const hasRefreshToken = Boolean(tokens?.refresh_token);
  if (!hasAccessToken) {
    return {
      state: hasRefreshToken ? 'refreshable' : 'missing',
      hasRefreshToken,
    };
  }
  return { state: 'valid', hasRefreshToken };
}

/** Throws when nothing is stored that can authorize a broker call. */
export function assertTokenForTrade(status: TokenStatus): void {
  if (status.state === 'missing') {
    throw new Error('Robinhood token is missing; connect before placing a trade');
  }
}

/** A tool call the broker answered with isError — it was reached and said no. */
export class McpToolError extends Error {
  override readonly name = 'McpToolError';
}

/** How long a trade-path call waits for a (re)connect from stored tokens. */
export const READY_TIMEOUT_MS = 10_000;

interface AuthCodeSubmission {
  readonly code: string;
  readonly state: string | null;
}

export interface RobinhoodMcpClientOptions {
  /** Which account this client trades (accounts.id). One client per account. */
  readonly accountId: string;
  readonly db: BrokerTokenStore;
  /** Shared by every session of the process, so one that opens gets a login still being saved. */
  readonly logins: LoginSaver;
}

/**
 * One account's connection to the Robinhood MCP server. Pending-auth state
 * lives on the instance, so several accounts can sit in the OAuth flow at once
 * — see McpRegistry, which owns one instance per account.
 */
export class RobinhoodMcpClient {
  constructor(private readonly options: RobinhoodMcpClientOptions) {}

  private client: Client | undefined;
  private toolNames: string[] = [];
  private toolSchemas = new Map<string, ToolInputSchema>();
  private connectPromise: Promise<void> | undefined;
  /** Authorization URL awaiting user consent; null once connected. */
  private pendingAuthUrl: string | null = null;
  /**
   * Dashboard paste waiter. Armed the moment the auth URL is shown — the same
   * signal GET /api/broker/status uses — so POST /api/broker/callback cannot
   * 409 while the paste box is visible. Null when no auth is pending.
   */
  private manualAuth: {
    readonly promise: Promise<AuthCodeSubmission>;
    readonly resolve: (submission: AuthCodeSubmission) => void;
  } | null = null;

  /**
   * Idempotent: connects on first call, returns the same connection thereafter.
   * Triggers the OAuth flow (printing the auth URL and starting a one-shot
   * callback listener) the first time, when no tokens are saved.
   */
  async ensureConnected(): Promise<void> {
    if (this.client) return;
    if (!this.connectPromise) {
      this.connectPromise = this.connect().catch((err) => {
        this.connectPromise = undefined;
        this.pendingAuthUrl = null;
        this.manualAuth = null;
        throw err;
      });
    }
    await this.connectPromise;
  }

  /**
   * Trade-path connect: reuses (or starts) the shared connect from stored
   * tokens, but never waits on a human. Rejects with BrokerUnavailableError as
   * soon as the flow needs OAuth consent, or after `timeoutMs`; the connect
   * itself keeps running, so a later call picks up the finished session.
   */
  async ensureReady(timeoutMs: number = READY_TIMEOUT_MS): Promise<void> {
    if (this.client) return;
    if (this.pendingAuthUrl) {
      throw new BrokerAuthRefusedError(
        'Robinhood authorization required — reconnect Robinhood in Settings'
      );
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const connecting = this.ensureConnected().catch((err: unknown) => {
      throw new BrokerUnavailableError(
        `Robinhood connect failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
    const blocked = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new BrokerUnavailableError('Robinhood connection timed out')),
        timeoutMs
      );
      poll = setInterval(() => {
        if (this.pendingAuthUrl && !this.client) {
          reject(
            new BrokerAuthRefusedError(
              'Robinhood authorization required — reconnect Robinhood in Settings'
            )
          );
        }
      }, 100);
    });
    try {
      await Promise.race([connecting, blocked]);
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      // The losing side of the race must not surface as an unhandled rejection.
      connecting.catch(() => {});
    }
  }

  /** Stored-token state for this account, for /api/broker/status and logging. */
  async getTokenStatus(): Promise<TokenStatus> {
    const state = await this.options.db.getBrokerTokens(this.options.accountId);
    return readTokenStatus(state?.tokens);
  }

  private async connect(): Promise<void> {
    const redirectUrl = new URL(config.robinhoodOAuthRedirectUri);

    // Log the stored auth state; the SDK transport handles refresh on 401 and
    // we fall back to browser OAuth below only when that fails.
    const status = await this.getTokenStatus();
    log.info('Robinhood token status', {
      accountId: this.options.accountId,
      state: status.state,
      hasRefreshToken: status.hasRefreshToken,
    });

    const provider = new SupabaseOAuthProvider({
      accountId: this.options.accountId,
      logins: this.options.logins,
      clientName: config.robinhoodOAuthClientName,
      redirectUri: config.robinhoodOAuthRedirectUri,
      onAuthorizationUrl: (url) => {
        // Robinhood's advertised authorization_endpoint (robinhood.com/oauth)
        // loads a login shell that never redirects back for agent consent.
        // The working consent SPA (captured from Codex CLI's flow) lives at
        // robinhood.com/mcp/trading with identical query params.
        if (url.pathname === '/oauth') url.pathname = '/mcp/trading';
        this.pendingAuthUrl = url.toString();
        this.armManualAuth();
        log.info('OAuth authorization required', { accountId: this.options.accountId });
        process.stdout.write('\n========================================\n');
        process.stdout.write('Robinhood authorization required.\n');
        process.stdout.write('Open this URL in your browser to authorize:\n\n');
        process.stdout.write(`  ${url.toString()}\n`);
        process.stdout.write('\nWaiting for redirect to ');
        process.stdout.write(`${redirectUrl.origin}${redirectUrl.pathname} ...\n`);
        process.stdout.write('========================================\n\n');
      },
    });

    let transport = new StreamableHTTPClientTransport(new URL(config.robinhoodMcpUrl), {
      authProvider: provider,
    });
    let client = new Client(CLIENT_INFO);

    try {
      await client.connect(transport, REQUEST_OPTIONS);
    } catch (err) {
      // Status already advertised pendingAuthUrl (paste box is up). A wrapped
      // or non-UnauthorizedError after that must not kill the waiter — that's
      // the 409 the dashboard hit: URL set, manualAuth never armed / already
      // torn down.
      if (!(err instanceof UnauthorizedError) && !this.pendingAuthUrl) throw err;

      // Tokens missing or refresh failed — fall back to browser OAuth.
      log.info('starting OAuth callback listener');
      const callbackPath = redirectUrl.pathname || '/oauth/callback';
      const port = config.robinhoodOAuthCallbackPort;
      const host = config.robinhoodOAuthCallbackHost;

      log.info('OAuth callback listener starting', {
        listenHost: host,
        port,
        callbackPath,
        redirectUri: config.robinhoodOAuthRedirectUri,
      });
      // Race the loopback listener (local dev) against a manually pasted
      // redirect URL (deployed dashboard, POST /api/broker/callback).
      // ponytail: a listener failure (port in use — including a second user
      // authorizing concurrently — or the 30-min timeout) must not kill the
      // race while the manual path is viable, so it collapses into a
      // never-resolving promise. The manual path has no timeout: the server
      // just waits for a paste that may never come.
      const localListener = awaitAuthorizationCode(host, port, callbackPath).catch((err) => {
        log.warn('OAuth callback listener unavailable; manual paste still works', {
          error: (err as Error).message,
        });
        return new Promise<never>(() => {});
      });
      const { code, state } = await Promise.race([localListener, this.armManualAuth()]);
      this.manualAuth = null;
      if (provider.expectedState !== undefined && state !== provider.expectedState) {
        throw new Error('OAuth state mismatch on callback; aborting token exchange');
      }
      log.info('received authorization code, exchanging for tokens');
      await transport.finishAuth(code);

      // After finishAuth the transport's internal state is partly consumed;
      // create a fresh transport and client and reconnect with the saved tokens.
      transport = new StreamableHTTPClientTransport(new URL(config.robinhoodMcpUrl), {
        authProvider: provider,
      });
      client = new Client(CLIENT_INFO);
      await client.connect(transport, REQUEST_OPTIONS);
    }

    // Introspect BEFORE exposing the client: isConnected()/getToolNames() must
    // never report connected-with-zero-tools, or concurrent API calls fail with
    // 'does not advertise "get_accounts"'.
    await this.introspect(client);
    this.client = client;
    this.pendingAuthUrl = null;
  }

  /** Authorization URL awaiting user consent, or null when none is pending. */
  getPendingAuthUrl(): string | null {
    return this.pendingAuthUrl;
  }

  /**
   * Completes the OAuth flow with a code the user pasted into the dashboard
   * (the deployed alternative to the loopback listener). Throws when no auth
   * flow is waiting for a code.
   */
  submitAuthCode(code: string, state: string | null): void {
    if (!this.manualAuth) {
      throw new Error('no OAuth authorization is pending');
    }
    this.manualAuth.resolve({ code, state });
    this.manualAuth = null;
  }

  isAuthPending(): boolean {
    return this.manualAuth !== null;
  }

  private armManualAuth(): Promise<AuthCodeSubmission> {
    if (this.manualAuth) return this.manualAuth.promise;
    let resolve!: (submission: AuthCodeSubmission) => void;
    const promise = new Promise<AuthCodeSubmission>((r) => {
      resolve = r;
    });
    this.manualAuth = { promise, resolve };
    return promise;
  }

  private async introspect(client: Client): Promise<void> {
    const list = await client.listTools(undefined, REQUEST_OPTIONS);
    this.toolNames = list.tools.map((t) => t.name);
    this.toolSchemas = new Map(
      list.tools.map((t) => [t.name, t.inputSchema as ToolInputSchema])
    );
    log.info('connected to Robinhood MCP', {
      toolCount: this.toolNames.length,
      tools: this.toolNames,
      serverInfo: client.getServerVersion(),
    });
    // The server validates arguments against these schemas (e.g. quantity is
    // string-typed); log them once so type mismatches are diagnosable from logs.
    const logged = list.tools.filter((t) => /option|place_/.test(t.name));
    if (logged.length > 0) {
      log.info('option/order tool input schemas', {
        schemas: Object.fromEntries(logged.map((t) => [t.name, t.inputSchema])),
      });
    }
  }

  getToolNames(): readonly string[] {
    return this.toolNames;
  }

  /** Live `tools/list` input schema for a tool, or undefined before connect. */
  getToolInputSchema(name: string): ToolInputSchema | undefined {
    return this.toolSchemas.get(name);
  }

  isConnected(): boolean {
    return this.client !== undefined;
  }

  /** `once`: never sent a second time, not even after a refused login. For orders. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    { once = false }: { readonly once?: boolean } = {}
  ): Promise<CallToolResult> {
    if (!this.client) {
      throw new Error('MCP client not connected; call ensureConnected() first');
    }
    let result: CallToolResult;
    try {
      result = (await this.client.callTool({ name, arguments: args }, undefined, REQUEST_OPTIONS)) as CallToolResult;
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) throw err;

      // Mid-session token expiry where the SDK's silent refresh failed: reset
      // the connection and re-run connect() so its browser OAuth fallback can
      // execute, then retry the tool call once.
      log.info('unauthorized during tool call; reconnecting', { tool: name });
      this.client = undefined;
      this.connectPromise = undefined;
      // Bounded: a refresh that fails lands in the OAuth fallback, which only
      // a human can finish — a trade call must fail fast instead of hanging.
      await this.ensureReady();
      if (once) throw new OrderNotSentError('Robinhood had ended the session, so this order was not sent.');
      result = (await this.client!.callTool({ name, arguments: args }, undefined, REQUEST_OPTIONS)) as CallToolResult;
    }
    if (result.isError) {
      const text = (result.content ?? [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text ?? '')
        .join(' ')
        .trim();
      throw new McpToolError(`Tool ${name} returned error: ${text || '(no message)'}`);
    }
    return result;
  }
}
