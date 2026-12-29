import { config as loadDotenv } from 'dotenv';

import {
  DECISION_ENGINES,
  TRADE_EXECUTION_MODES,
  type DecisionEngine,
  type TradeExecutionMode,
} from './types.js';

// Env files live at the repo root (one level above server/). Resolve them
// relative to this file, not cwd, so env loads no matter where the process
// starts. In Docker the files don't exist (compose env_file injects vars) and
// dotenv silently no-ops.
const rootEnvFile = (name: string) => new URL(`../../../${name}`, import.meta.url);

// Base .env first (shared config; may set NODE_ENV), then the profile it
// selects. dotenv never overrides variables that are already set, so a
// NODE_ENV from the shell or a package.json script beats the .env line, and
// base values beat profile values on overlap.
loadDotenv({ path: rootEnvFile('.env') });
const nodeEnv = process.env.NODE_ENV === 'production' ? 'production' : 'development';
loadDotenv({ path: rootEnvFile(`.env.${nodeEnv}`) });

const env = process.env;

const OAUTH_CALLBACK_PATH = '/oauth/callback';

const list = (s: string | undefined, t: (x: string) => string = (x) => x): string[] =>
  (s ?? '')
    .split(',')
    .map((p) => t(p.trim()))
    .filter((p) => p.length > 0);

const num = (s: string | undefined, fallback: number): number => {
  const parsed = Number(s);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const requiredString = (name: string): string => {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required. Set it in .env (see .env.example).`);
  }
  return value;
};

/** Unset means Jev; `parser` is the one-setting rollback to the LLM parser. */
const decisionEngine = (raw: string | undefined): DecisionEngine => {
  const value = raw?.trim() || 'jev';
  if (!(DECISION_ENGINES as readonly string[]).includes(value)) {
    throw new Error(`DECISION_ENGINE must be one of ${DECISION_ENGINES.join(', ')}, got "${value}".`);
  }
  return value as DecisionEngine;
};

/** Unset means the per-user settings decide; `approval`, `read_only` and `paper_only` only ever tighten. */
const tradeExecutionMode = (raw: string | undefined): TradeExecutionMode => {
  const value = raw?.trim() || 'immediate';
  if (!(TRADE_EXECUTION_MODES as readonly string[]).includes(value)) {
    throw new Error(
      `TRADE_EXECUTION_MODE must be one of ${TRADE_EXECUTION_MODES.join(', ')}, got "${value}".`
    );
  }
  return value as TradeExecutionMode;
};

/** Null when unset, which turns that alert off. The error never echoes the value: it is a secret. */
const pingUrl = (name: string, raw: string | undefined): string | null => {
  const value = raw?.trim();
  if (!value) return null;
  if (!/^https?:\/\//.test(value) || !URL.canParse(value)) {
    throw new Error(`${name} must be an http(s) URL.`);
  }
  return value;
};

const DEFAULT_INGEST_STALE_MINUTES = 60;
/** 9:30 to 16:00 ET. A window this long never fits in a session, so it would never alert. */
const TRADING_SESSION_MINUTES = 390;

const ingestStaleMinutes = (raw: string | undefined): number => {
  const minutes = Number(raw?.trim() || DEFAULT_INGEST_STALE_MINUTES);
  if (!(minutes > 0 && minutes < TRADING_SESSION_MINUTES)) {
    throw new Error(
      `INGEST_STALE_AFTER_MINUTES must be above 0 and below ${TRADING_SESSION_MINUTES}, got "${raw}".`
    );
  }
  return minutes;
};

// OAuth: the browser is redirected to `redirectUri`; the local listener binds
// `callbackHost:callbackPort`. `redirectUri` defaults to the redirect host so
// it need not be set explicitly, but stays overridable for WSL/remote setups.
const traderPort = num(env.PORT ?? env.TRADER_PORT, 3000);
const oauthCallbackPort = num(env.ROBINHOOD_OAUTH_CALLBACK_PORT, 8788);
const oauthRedirectHost = env.ROBINHOOD_OAUTH_REDIRECT_HOST?.trim() || '127.0.0.1';
const oauthRedirectUri =
  env.ROBINHOOD_OAUTH_REDIRECT_URI?.trim() ||
  `http://${oauthRedirectHost}:${oauthCallbackPort}${OAUTH_CALLBACK_PATH}`;

export const config = {
  // ---- Discord ----------------------------------------------------------------
  // Capture-side channel/author allowlists (DISCORD_ALLOWED_CHANNEL_IDS,
  // DISCORD_ALLOWED_AUTHOR_IDS, DISCORD_USER_TOKEN) are read by the Listener
  // (server/listener) from the same .env; the trader only needs to know which
  // captured channels are recaps.
  /**
   * Channels carrying daily trade-recap posts. The poller routes their
   * `messages` rows to the recaps table; structurally isolated from trading.
   */
  discordRecapChannelIds: list(env.DISCORD_RECAP_CHANNEL_IDS),

  // ---- Execution policy -------------------------------------------------------
  /**
   * The deployment's kill switch. Enforced at the one broker write path
   * (pipeline/execute.ts#submitOrder) and at the callout gates that lead to
   * it; see TRADE_EXECUTION_MODES in types.ts for what each value holds back.
   */
  tradeExecutionMode: tradeExecutionMode(env.TRADE_EXECUTION_MODE),

  // ---- Decision engine ---------------------------------------------------------
  /** Who decides whether a message is a trade: hosted Jev, or the LLM parser it replaced. */
  decisionEngine: decisionEngine(env.DECISION_ENGINE),
  /** TypeSafe key; sent to api.typesafe.ai only. Required when the engine is jev. */
  jevApiKey: env.JEV_API_KEY?.trim() ?? '',
  /** Unset keeps the pinned jev-1.13.0 the cutoffs were measured on. */
  jevModel: env.JEV_MODEL?.trim() || undefined,

  // ---- LLM -------------------------------------------------------------------
  // Backend is inferred from this id in llm.ts. Optional `openai/`,
  // `anthropic/`, or `ollama/` prefix overrides the heuristic. Still required
  // on the Jev engine: recap insights and the rollback parser use it.
  llmModel: requiredString('LLM_MODEL'),
  ollamaBaseUrl: env.OLLAMA_BASE_URL ?? 'http://localhost:11434',
  anthropicApiKey: env.ANTHROPIC_API_KEY ?? '',
  openaiApiKey: env.OPENAI_API_KEY ?? '',

  // ---- Robinhood MCP ---------------------------------------------------------
  robinhoodMcpUrl: env.ROBINHOOD_MCP_URL ?? 'https://agent.robinhood.com/mcp/trading',
  // Constant, not env-driven: OAuth client display name for dynamic registration.
  // Lives here (not at the consumer in trader/robinhood/) so it stays next to the other
  // Robinhood OAuth settings.
  //
  // Robinhood's DCR endpoint maps this name to a pre-provisioned client_id whose
  // redirect-URI allowlist is fixed server-side (the redirect_uris we submit are
  // ignored). Only its blessed clients allowlist loopback (loose on port AND
  // path, verified via Codex CLI's working flow). Unknown names (e.g.
  // "rh-discord-trader") get a generic client whose consent flow never
  // redirects back. "Claude Code" -> ...-claude is used here instead of
  // "Codex CLI" -> ...-chatgpt because the consent page short-circuits (no
  // redirect) when the account already has an active connection for that
  // client, and this account is already connected via Codex.
  // ponytail: piggybacking on a blessed client id is the only unauthenticated
  // way to get loopback allowlisted. Ceiling: if Robinhood ever locks per-client
  // redirect shapes or the user connects Claude, register a first-party client.
  robinhoodOAuthClientName: 'Claude Code',
  robinhoodOAuthRedirectUri: oauthRedirectUri,
  robinhoodOAuthCallbackPort: oauthCallbackPort,
  robinhoodOAuthCallbackHost: env.ROBINHOOD_OAUTH_CALLBACK_HOST ?? '0.0.0.0',

  // ---- Alpaca (direct paper trading) ------------------------------------------
  // Optional: while either key is absent, Alpaca paper is off (trader/alpaca/client.ts).
  alpacaApiKey: env.ALPACA_API_KEY?.trim() || null,
  alpacaApiSecret: env.ALPACA_API_SECRET?.trim() || null,
  /** Unset defaults to paper (true). Set ALPACA_PAPER=false for a live key. */
  alpacaPaper: env.ALPACA_PAPER === undefined || env.ALPACA_PAPER === '' ? true : env.ALPACA_PAPER !== 'false',
  /** When set, only this dashboard sign-in may provision the shared Alpaca paper account. */
  alpacaOwnerEmail: env.ALPACA_OWNER_EMAIL?.trim() || null,
  /**
   * Discord author ids for futures-only callers (Stormzy, Mitro, …). Messages
   * from these authors fan out only to accounts with expansion=futures.
   */
  futuresCallerIds: env.FUTURES_CALLER_IDS?.trim() ?? '',
  /**
   * Optional dedicated Alpaca key pair for the futures expansion; when absent,
   * the main ALPACA_* keys are used (same brokerage login, separate account row).
   */
  alpacaFuturesApiKey: env.ALPACA_FUTURES_API_KEY?.trim() || null,
  alpacaFuturesApiSecret: env.ALPACA_FUTURES_API_SECRET?.trim() || null,
  alpacaFuturesPaper:
    env.ALPACA_FUTURES_PAPER === undefined || env.ALPACA_FUTURES_PAPER === ''
      ? true
      : env.ALPACA_FUTURES_PAPER !== 'false',

  // ---- Fill read-back ----------------------------------------------------------
  /**
   * How far back the fill monitor (trader/fills.ts) re-checks placed orders
   * against the broker. One day covers live operation, since a day order dies
   * at the close; set it higher for one boot to backfill older rows' fills.
   */
  fillLookbackMs: num(env.FILL_LOOKBACK_DAYS, 1) * 24 * 60 * 60 * 1000,

  // ---- Ingest health alerts (docs/ops/ingest-health-alerts.md) -----------------
  /** Healthchecks check the trader reports ingest freshness to. */
  healthchecksIngestUrl: pingUrl('HEALTHCHECKS_INGEST_URL', env.HEALTHCHECKS_INGEST_URL),
  /** Healthchecks check the ingest worker reports upstream contact to. */
  healthchecksWorkerUrl: pingUrl('HEALTHCHECKS_WORKER_URL', env.HEALTHCHECKS_WORKER_URL),
  /** Market-hours silence that counts as stale ingest. */
  ingestStaleAfterMs: ingestStaleMinutes(env.INGEST_STALE_AFTER_MINUTES) * 60 * 1000,

  // ---- HTTP ------------------------------------------------------------------
  // 127.0.0.1 by default; every /api route verifies a session token, but a
  // loopback bind keeps a misconfigured box off the local network anyway.
  // ponytail: a set PORT env var (Render/PaaS convention) flips the default
  // to 0.0.0.0 so the platform proxy can reach us; explicit TRADER_HOST wins.
  traderHost: env.TRADER_HOST ?? (env.PORT ? '0.0.0.0' : '127.0.0.1'),
  traderPort,

  // ---- Database ---------------------------------------------------------------
  /**
   * Direct Postgres connection string; on Railway, the Postgres service's
   * private DATABASE_URL. Every query, sign-in included, goes through Drizzle
   * on this connection (see server/src/trader/db.ts).
   */
  supabaseDbUrl: env.SUPABASE_DB_URL?.trim() ?? '',
  /** AES-256-GCM key material for broker tokens at rest. */
  rhTokensVaultKey: env.RH_TOKENS_VAULT_KEY?.trim() ?? '',
} as const;

export const isAllowed = (v: string, allowlist: readonly string[]): boolean =>
  allowlist.length === 0 || allowlist.includes(v);

/**
 * Fail fast at process startup with a single message listing every missing
 * required variable, instead of surfacing cryptic runtime errors later.
 * (The Listener validates its own env — DISCORD_USER_TOKEN etc. — in Python.)
 */
export function assertConfigValid(): void {
  const missing: string[] = [];
  if (!config.supabaseDbUrl) missing.push('SUPABASE_DB_URL');
  if (!config.rhTokensVaultKey) missing.push('RH_TOKENS_VAULT_KEY');
  if (config.decisionEngine === 'jev' && !config.jevApiKey) missing.push('JEV_API_KEY');

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
        `Set them in .env (see .env.example).`
    );
  }
}
