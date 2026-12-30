import { randomBytes } from 'node:crypto';

import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationFull,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

import { createLogger } from '../../shared/logger.js';
import type { SupabaseOAuthProviderOptions, PersistedState } from './types.js';

export type { SupabaseOAuthProviderOptions } from './types.js';

const log = createLogger('trader:rh:oauth');

/**
 * OAuthClientProvider that keeps one account's DCR client info, PKCE verifier
 * and tokens in `accounts.credentials`, encrypted at rest. Postgres rather than a
 * local file because the deployed filesystem is ephemeral: tokens written to
 * disk vanish on every spin-down, which is what forced re-auth every 30 minutes.
 */
export class SupabaseOAuthProvider implements OAuthClientProvider {
  private cachedState: PersistedState | undefined;
  private loadPromise: Promise<PersistedState> | undefined;
  private oauthState: string | undefined;

  constructor(private readonly opts: SupabaseOAuthProviderOptions) {}

  get redirectUrl(): string {
    return this.opts.redirectUri;
  }

  // Robinhood's /mcp/trading consent page requires a `state` param (its
  // working clients all send one); the SDK forwards this to the authorize URL.
  state(): string {
    this.oauthState ??= randomBytes(16).toString('base64url');
    return this.oauthState;
  }

  /** The `state` value the authorize redirect must echo back; undefined before state() is first called. */
  get expectedState(): string | undefined {
    return this.oauthState;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.opts.redirectUri],
      client_name: this.opts.clientName,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return (await this.load()).client;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    const state = await this.load();
    state.client = info as OAuthClientInformationFull;
    await this.persistConnected(state);
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.load()).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const state = await this.load();
    state.tokens = tokens;
    await this.persist();
    log.info('saved Robinhood OAuth tokens', { accountId: this.opts.accountId });
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    await this.opts.onAuthorizationUrl(url);
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    const state = await this.load();
    state.codeVerifier = verifier;
    await this.persistConnected(state);
  }

  async codeVerifier(): Promise<string> {
    const state = await this.load();
    if (!state.codeVerifier) {
      throw new Error('No PKCE code verifier saved');
    }
    return state.codeVerifier;
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'
  ): Promise<void> {
    const state = await this.load();
    if (scope === 'all' || scope === 'client') state.client = undefined;
    if (scope === 'all' || scope === 'tokens') state.tokens = undefined;
    if (scope === 'all' || scope === 'verifier') state.codeVerifier = undefined;
    await this.persist();
    log.warn('invalidated credentials', { scope, accountId: this.opts.accountId });
  }

  private async load(): Promise<PersistedState> {
    if (this.cachedState) return this.cachedState;
    this.loadPromise ??= this.opts.db
      .getBrokerTokens(this.opts.accountId)
      .then((state) => state ?? {})
      // Passed on, and read again next time. Taking a failed read for "no
      // login" would start a new one and save it over the login that is there.
      .catch((err: unknown) => {
        this.loadPromise = undefined;
        throw err;
      });
    this.cachedState = await this.loadPromise;
    return this.cachedState;
  }

  /**
   * A login in progress stays in memory until its tokens arrive: saved
   * without them it would count as a connected account, and only this process
   * can finish it anyway.
   */
  private async persistConnected(state: PersistedState): Promise<void> {
    if (state.tokens) await this.persist();
  }

  private async persist(): Promise<void> {
    if (!this.cachedState) return;
    await this.opts.db.saveBrokerTokens(this.opts.accountId, this.cachedState);
  }
}
