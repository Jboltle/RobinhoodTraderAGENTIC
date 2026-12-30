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
  /** Which of the user's logins `cachedState` came from. */
  private version = 0;
  /** The user has been sent to Robinhood: the next tokens are a new login, not a refresh. */
  private isNewLogin = false;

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
    this.saveConnected(state);
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.load()).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const state = await this.load();
    state.tokens = tokens;
    if (this.isNewLogin) {
      // Waited for: the user is told they are connected once this is through.
      this.version = await this.opts.logins.saveNow(this.opts.accountId, state);
      this.isNewLogin = false;
    } else {
      this.saveSoon(state);
    }
    log.info('got Robinhood OAuth tokens', { accountId: this.opts.accountId });
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    this.isNewLogin = true;
    await this.opts.onAuthorizationUrl(url);
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    const state = await this.load();
    state.codeVerifier = verifier;
    this.saveConnected(state);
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
    this.saveSoon(state);
    log.warn('invalidated credentials', { scope, accountId: this.opts.accountId });
  }

  private async load(): Promise<PersistedState> {
    if (this.cachedState) return this.cachedState;
    this.loadPromise ??= this.opts.logins
      .current(this.opts.accountId)
      .then(({ state, version }) => {
        this.version = version;
        return state;
      })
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
  private saveConnected(state: PersistedState): void {
    if (state.tokens) this.saveSoon(state);
  }

  private saveSoon(state: PersistedState): void {
    this.opts.logins.saveSoon(this.opts.accountId, state, this.version);
  }
}
