/**
 * Trader REST API client. Response shapes mirror src/trader/server.ts and
 * src/shared/types.ts in the parent repo.
 *
 * Every request carries the caller's session token; the server derives the
 * acting user from it, so no request ever names a user.
 *
 * ponytail: types are hand-copied, not imported from ../src (the client is a
 * standalone package with its own tsconfig). Upgrade path: extract a shared
 * types package or generate from the zod schemas.
 */

declare global {
  interface Window {
    /** Injected by server.ts from runtime API_URL so Railway does not need a rebuild. */
    __API_URL__?: string
  }
}

function resolveTraderUrl(): string {
  const runtime =
    typeof window !== 'undefined' ? window.__API_URL__?.replace(/\/$/, '') : ''
  if (runtime) return runtime
  return (
    import.meta.env.API_URL ||
    (import.meta.env.DEV ? 'http://localhost:3000' : '')
  )
}

// Empty = same origin. `bun server.ts` proxies /api to the trader.
export const TRADER_URL: string = resolveTraderUrl()

// Both set once by lib/auth.tsx. A getter rather than a value so a new
// session is picked up without re-wiring anything.
let accessToken: () => string | null = () => null
let onUnauthorized: () => void = () => {}

export function setAccessTokenSource(source: () => string | null): void {
  accessToken = source
}

/** Called on any 401: the server no longer accepts this browser's session. */
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler
}

/** For the stream, which does not go through `request` below. */
export function reportUnauthorized(): void {
  onUnauthorized()
}

/**
 * Mirrors VIEWED_ACCOUNT_HEADER, ACCOUNT_CHANGED_CODE and
 * ACCOUNT_NOT_NAMED_CODE in server/src/trader/auth.ts.
 */
const VIEWED_ACCOUNT_HEADER = 'x-viewed-account'
/**
 * The `code` of a refusal that means this page no longer matches the server:
 * the account it names is not the selected one, or it named none. Either way
 * the answer is to read the account list again.
 */
const STALE_PAGE_CODES = new Set(['account_changed', 'account_not_named'])

// The account this page is showing, as the server last named it, and the
// session it was named for (a different sign-in starts without one).
let viewedAccount: { token: string; accountId: string } | null = null
let onAccountChanged: () => void = () => {}

function rememberViewedAccount(accountId: string): void {
  const token = accessToken()
  if (token) viewedAccount = { token, accountId }
}

/**
 * Called when the server refuses a request because the selected account is no
 * longer the one this page is showing (it was switched in another tab), or
 * because the request named no account at all.
 */
export function setAccountChangedHandler(handler: () => void): void {
  onAccountChanged = handler
}

/**
 * Headers for the current session; throws when signed out. Besides the token
 * they name the account this page is showing: the server acts on the selected
 * account whatever this says, and refuses the request when the two differ, so
 * nothing done here lands on an account that is not on screen.
 */
export function authHeaders(): Record<string, string> {
  const token = accessToken()
  if (!token) throw new Error('not signed in')
  return {
    authorization: `Bearer ${token}`,
    ...(viewedAccount?.token === token && { [VIEWED_ACCOUNT_HEADER]: viewedAccount.accountId }),
  }
}

/**
 * Headers for a request that changes something on one account. They name the
 * account the control was rendered under, not the one this module last heard
 * of: the two differ for the moment between the account list arriving and the
 * previous account's rows leaving the screen, and an Approve clicked in that
 * moment must be refused, not carried out on the other account.
 */
export function authHeadersFor(accountId: string): Record<string, string> {
  return { ...authHeaders(), [VIEWED_ACCOUNT_HEADER]: accountId }
}

export interface OptionContract {
  optionType: 'call' | 'put'
  strike: number
  expiration: string
}

export interface SubmittedOrder {
  symbol: string
  side: 'buy' | 'sell'
  assetType: 'equity' | 'option'
  /** Null while a buy without a price waits, or when it ended before it had one. */
  quantity: number | null
  orderType: 'market' | 'limit'
  limitPrice: number | null
  option: OptionContract | null
  orderId: string | null
  /** Broker order state, kept current by the server's fill monitor until terminal. */
  status: string | null
  /** Filled units; present once the monitor has seen a (partial) fill. */
  filledQuantity?: number | null
  /** Per-unit fill price (premium scale for options). */
  averageFillPrice?: number | null
  filledAt?: string | null
  /** The Caller stated a price and the account's broker gave none to compare it with. */
  isUnchecked?: boolean
}

export type DecisionKind =
  | 'not_callout'
  | 'parser_error'
  | 'risk_rejected'
  | 'pending_approval'
  | 'rejected'
  /** Saved before its order goes out; the broker's answer is not known yet. */
  | 'sending'
  | 'submitted'
  | 'execution_failed'
  | 'missed'
  | 'max_loss_exit'

/** Machine-readable rejection code; mirrors RejectionCode in server/src/shared/types.ts. */
export type RejectionCode =
  | 'parse_failed'
  | 'not_callout'
  | 'missing_contract'
  | 'invalid_sizing'
  | 'low_confidence'
  | 'parse_inconsistent'
  | 'ticker_blocked'
  | 'ticker_not_allowed'
  | 'entry_size_required'
  | 'trading_off'
  | 'risky_blocked'
  | 'risky_over_limit'
  | 'no_stated_price'
  | 'ticker_invalid'
  | 'no_quote'
  | 'price_mismatch'
  | 'unfollowed'
  | 'renamed_to_test'
  | 'max_loss_required'
  | 'close_or_trim_required'
  | 'own_targets'
  | 'ambiguous_exit'
  | 'broker_unavailable'
  | 'outside_market_hours'
  | 'daily_cap_reached'
  | 'cooldown_active'
  | 'insufficient_capital'
  | 'futures_not_enabled'
  | 'daily_loss_limit'
  | 'order_unknown'
  | 'execution_error'

/** Live trade lifecycle event from the trader's `stage` SSE frames. */
export interface StageEvent {
  messageId: string
  ticker: string | null
  stage: 'received' | 'parsing' | 'risk_check' | 'executing' | 'done'
  at: string
}

export interface DiscordEmbed {
  title?: string
  description?: string
  [key: string]: unknown
}

/** One row of the caller's `trades` table: their outcome for one callout. */
export interface Decision {
  at: string
  messageId: string
  kind: DecisionKind
  code: RejectionCode | null
  reason: string
  ticker: string | null
  action: 'buy' | 'sell' | null
  order: SubmittedOrder | null
}

/**
 * One item from GET /api/callouts: a Discord message the pipeline has seen,
 * carrying the caller's own outcome. `decision` is null when nothing was
 * recorded for this user — the message arrived before they connected.
 */
export interface CalloutItem {
  messageId: string
  channelId: string
  channelName: string | null
  /** The Caller's Discord author ID; null on rows stored before author identity was kept. */
  authorId: string | null
  authorName: string
  timestamp: string
  content: string
  embeds: DiscordEmbed[]
  parseStatus: 'parsed' | 'not_callout' | 'failed' | 'skipped'
  /** The shared verdict's trade fields; null unless parseStatus is 'parsed'. */
  parse: { action: 'buy' | 'sell' | null; limitPrice: number | null } | null
  decision: Decision | null
}

export interface PerformanceRow {
  assetType: 'equity' | 'option'
  symbol: string
  quantity: number
  optionType?: 'call' | 'put'
  strike?: number
  expiration?: string
  entryPrice: number | null
  currentPrice: number | null
  /**
   * Set when currentPrice is no live mark but the price the broker's own
   * position row last carried: when that row was read from the brokerage,
   * null when the broker gave no time. Absent on a live mark.
   */
  priceAsOf?: string | null
  pctChange: number | null
}

/** GET /api/portfolio: account totals for the dashboard header. */
export interface PortfolioSummary {
  /** Null when Robinhood's account payload omits a total-value field. */
  portfolioValueUsd: number | null
  /** What position sizing percentages are taken of. */
  buyingPowerUsd: number
  openPositions: number
}

/**
 * Settings saved via PUT /api/settings. Mirrors SettingsSaveSchema: an absent
 * field takes the schema default, except whom the account follows and the two
 * amounts without a default, which stay as saved. The trading switch is not
 * part of a save (setTradingEnabled).
 */
export type TradeSettingsInput = Partial<Omit<TradeSettings, 'tradingEnabled'>>

/** Resolved settings from GET /api/settings: every field populated. */
export interface TradeSettings {
  executionMode: 'immediate' | 'approval'
  /** Whether this account may buy. Off never stops a sale. */
  tradingEnabled: boolean
  /** What one trade may use, in % of buying power. null = not set yet: nothing is bought. */
  entryPct: number | null
  maxSingleContractPct: number
  maxTradesPerDay: number
  cooldownSeconds: number
  allowedTickers: string[]
  blockedTickers: string[]
  minConfidence: number
  regularHoursOnly: boolean
  /** Take risky callouts, up to the lower of the two limits below. Off = skipped as risky_blocked. */
  allowRiskyTrades: boolean
  /** In % of the account's total value. */
  riskyMaxPct: number | null
  riskyMaxUsd: number | null
  /** Buy callouts that state no price, at the live price. Off = skipped as no_stated_price. */
  buyUnpricedCallouts: boolean
  /** How far above the live price a buy with no stated price may go, in % (0-10). */
  slippagePct: number
  /** The `id` of every Caller this account copies; [] = no one. */
  followedCallerIds: string[]
  /** Flatten that position at this % drop from entry. null = off. */
  maxLossPct: number | null
  /** Flatten that position at this dollar loss (options × 100). null = off. */
  maxLossUsd: number | null
  /** Stop new entries once today's realized loss reaches this % of the day's starting buying power. null = off. */
  maxDailyLossPct: number | null
  /** Stop new entries once today's realized loss reaches this many dollars. null = off. */
  maxDailyLossUsd: number | null
  /** caller copies the Caller's trims; ladder sells trimLevels and ignores those trims; both does whichever comes first. */
  exitMode: 'caller' | 'ladder' | 'both'
  /** How much of what is left each copied trim sells, in %. null = not set yet. */
  closeOrTrimPct: number | null
  /** Own-target rungs. Portion is a percent of the original lot. */
  trimLevels: { gainPct: number; portionPct: number }[]
}

/** One row from GET /api/callers: a Caller known to the roster. */
export interface Caller {
  /** What followedCallerIds holds. */
  id: string
  /** The Discord id their messages carry; null for a Caller known only from RelayDesk. */
  authorId: string | null
  displayName: string
  avatarUrl: string | null
  lastSeenAt: string
}

/** One options trade parsed out of a daily recap post. */
export interface RecapTrade {
  /** Recap section name ("Demon"), not a Discord identity. */
  caller: string
  ticker: string
  /** Raw expiration token as posted ("8/19", "0DTE"). */
  expiration: string | null
  strike: number | null
  optionType: 'call' | 'put' | null
  entryPrice: number | null
  exitPrice: number | null
  pctGain: number
  isWin: boolean
  /** Hedged by the recap itself ("if held") — excluded from all stats. */
  isSoft: boolean
  note: string | null
  lineRaw: string
  recapDate: string
}

/** One leaderboard row from GET /api/recaps/performance. */
export interface RecapCallerStats {
  caller: string
  trades: number
  wins: number
  losses: number
  winRatePct: number
  avgPct: number
  medianPct: number
  totalPct: number
  bestPct: number
  worstPct: number
  stdDevPct: number
  /** Meets the award floor (trades >= minTradesForAwards). */
  qualifies: boolean
}

/** One chart row: { date: '2026-08-19', Demon: 1029.2, Waxui: 105, ... }. */
export type RecapSeriesPoint = Record<string, number | string>

export interface RecapPerformanceData {
  windowDays: number
  minTradesForAwards: number
  fromDate: string | null
  toDate: string | null
  recapCount: number
  tradeCount: number
  softExcluded: number
  trades: RecapTrade[]
  totals: {
    wins: number
    losses: number
    winRatePct: number
    avgPct: number
    totalPct: number
  }
  leaderboard: RecapCallerStats[]
  awards: {
    bestPerformer: RecapCallerStats | null
    worstPerformer: RecapCallerStats | null
    mostWins: RecapCallerStats | null
    highestWinRate: RecapCallerStats | null
    mostConsistent: RecapCallerStats | null
    bestTrade: RecapTrade | null
  }
  topTrades: RecapTrade[]
  series: RecapSeriesPoint[]
  parseHealth: {
    parsed: number
    partial: number
    failed: number
    lastPostedAt: string | null
  }
}

/** Cached AI narration for one window; null until the first sweep generates it. */
export interface RecapInsight {
  windowDays: number
  generatedAt: string
  content: string
}

export interface RecapPerformanceResponse {
  performance: RecapPerformanceData
  insight: RecapInsight | null
}

/** Window filter choices; must match RECAP_WINDOW_DAYS_CHOICES server-side. */
export const RECAP_WINDOWS = [
  { days: 7, label: '7D' },
  { days: 30, label: '30D' },
  { days: 90, label: '90D' },
  { days: 180, label: '6M' },
  { days: 365, label: '1Y' },
] as const

export const fetchRecapPerformance = (
  days: number,
): Promise<RecapPerformanceResponse> =>
  request<RecapPerformanceResponse>(`/api/recaps/performance?days=${days}`)

// ---- Tracked-callout book (mirrors server/src/trader/book/ladder.ts) --------

export interface LadderLevel {
  pct: number
  qty: number
  price: number
  /** "+25%" */
  label: string
  isRunner: boolean
  filledAt: string | null
  /** What priced the fill; the server fills at the MCP mark today. */
  fillBasis: 'mark' | null
}

/** One sale out of the tracked position, simulated or Caller-stated. */
export interface TrackedFill {
  at: string
  qty: number
  price: number
  pctGain: number
  source: 'ladder' | 'caller' | 'expiry'
  messageId: string | null
}

export type TrackedResult = 'win' | 'loss' | 'be'

/** One Caller entry priced against live marks, with the dashboard's derived numbers. */
export interface TrackedPosition {
  /** The opening Buy's message id; joins to this user's Decision for it. */
  messageId: string
  authorId: string
  ticker: string
  option: OptionContract
  entryPrice: number | null
  nominalQty: number
  openedAt: string
  closedAt: string | null
  closedBy: 'caller_exit' | 'ladder' | 'expiry' | null
  exitPrice: number | null
  lastMark: number | null
  lastMarkAt: string | null
  highestPct: number | null
  highestPrice: number | null
  ladder: LadderLevel[]
  fills: TrackedFill[]
  result: TrackedResult | null
  remainingQty: number
  realizedPnl: number
  unrealizedPnl: number | null
  pctNow: number | null
  /** Present on GET /api/book rows for the selected account. */
  decision?: Decision | null
}

export type BookPeriod = 'today' | 'week' | 'all'

export interface BookResponse {
  period: BookPeriod
  /** The ET trading day the server computed the period from. */
  today: string
  asOf: string
  open: TrackedPosition[]
  /** Positions closed within the period, newest close first. */
  closed: TrackedPosition[]
}

export const fetchBook = (period: BookPeriod): Promise<BookResponse> =>
  request<BookResponse>(`/api/book?period=${period}`)

/** One of the user's brokerage accounts, as GET /api/accounts lists it. */
export interface AccountSummary {
  id: string
  label: string
  /** Which broker holds it: 'robinhood', 'alpaca-paper', … */
  institution: string
  isPaper: boolean
  connected: boolean
  needsReconnect: boolean
  executionMode: TradeSettings['executionMode']
  followedCallerCount: number
}

export interface AlpacaAccountSummary extends AccountSummary {
  externalAccountId: string
}

/** How an account is reached. A later adapter adds one variant. */
export type BrokerEntry =
  | { adapter: 'robinhood'; account: AccountSummary }
  | { adapter: 'alpaca'; accounts: Record<string, AlpacaAccountSummary> }

/** An account whose saved details the server cannot read: listed, never selectable. */
export interface UnusableAccount {
  id: string
  label: string
  institution: string
  isPaper: boolean
}

/** GET /api/accounts: the user's accounts and the one the screens show. */
export interface AccountsResponse {
  selectedAccountId: string
  brokers: BrokerEntry[]
  /** Absent when every account can be read. */
  unusableAccounts?: UnusableAccount[]
  /** Whether this sign-in may add the deployment's Alpaca paper account. */
  canConnectAlpacaPaper: boolean
}

/** GET /api/broker/status: the connection state of the account being viewed. */
export interface BrokerStatus {
  connected: boolean
  /** Authorization URL awaiting consent; null when none is pending. */
  authUrl: string | null
  tokenState: 'missing' | 'valid' | 'refreshable' | 'expired' | null
  executionMode: 'immediate' | 'approval'
}

/** POST /api/broker/connect: the URL to open, or `connected` when already live. */
export interface BrokerConnectResult {
  connected: boolean
  authUrl: string | null
}

/** A request the trader answered with an error; `code` is set when it named one. */
export class ApiError extends Error {
  readonly code: string | undefined

  constructor(message: string, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.code = code
  }
}

/** An approve that sent nothing and left the trade waiting; mirrors STILL_PENDING_CODE in server/src/trader/server.ts. */
const STILL_PENDING_CODE = 'still_pending'

export const isStillPending = (error: unknown): boolean =>
  error instanceof ApiError && error.code === STILL_PENDING_CODE

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${TRADER_URL}${path}`, {
    ...init,
    headers: { ...authHeaders(), ...init.headers },
  })
  if (!res.ok) {
    if (res.status === 401) onUnauthorized()
    const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null
    if (body?.code !== undefined && STALE_PAGE_CODES.has(body.code)) onAccountChanged()
    throw new ApiError(body?.error ?? `${init.method ?? 'GET'} ${path} failed: ${res.status}`, body?.code)
  }
  return res.json() as Promise<T>
}

/** `accountId`: the account the request acts on, when it acts on one (authHeadersFor). */
const postJson = <T>(path: string, body: unknown, accountId?: string): Promise<T> =>
  sendJson('POST', path, body, accountId)

const sendJson = <T>(method: 'POST' | 'PUT', path: string, body: unknown, accountId?: string): Promise<T> =>
  request<T>(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(accountId !== undefined && authHeadersFor(accountId)),
    },
    body: JSON.stringify(body),
  })

export const fetchDecisions = (): Promise<Decision[]> =>
  request<{ decisions: Decision[] }>('/api/decisions').then((r) => r.decisions)

export const fetchPerformance = (): Promise<PerformanceRow[]> =>
  request<{ positions: PerformanceRow[] }>('/api/trades/performance').then(
    (r) => r.positions,
  )

export const fetchSettings = (): Promise<TradeSettings> =>
  request<{ settings: TradeSettings }>('/api/settings').then((r) => r.settings)

/** Save every rule on the form. `accountId`: the account the form was loaded for. */
export const putSettings = (settings: TradeSettingsInput, accountId: string): Promise<TradeSettings> =>
  sendJson<{ settings: TradeSettings }>('PUT', '/api/settings', settings, accountId).then((r) => r.settings)

/** Save only whom the account follows; the server leaves every other setting alone. */
export const putFollowing = (followedCallerIds: string[], accountId: string): Promise<TradeSettings> =>
  sendJson<{ settings: TradeSettings }>('PUT', '/api/settings/following', { followedCallerIds }, accountId).then(
    (r) => r.settings,
  )

/** Turn buying on or off for one account, at once. Sales never depend on it. */
export const setTradingEnabled = (enabled: boolean, accountId: string): Promise<TradeSettings> =>
  postJson<{ settings: TradeSettings }>('/api/settings/trading', { enabled }, accountId).then((r) => r.settings)

export const fetchCallouts = (): Promise<CalloutItem[]> =>
  request<{ callouts: CalloutItem[] }>('/api/callouts').then((r) => r.callouts)

export const fetchCallers = (): Promise<Caller[]> =>
  request<{ callers: Caller[] }>('/api/callers').then((r) => r.callers)

/** Matches BrokerBusyError. A pause, retried below; any other failure is not. */
const BROKER_BUSY_ERROR = 'the broker is busy'
const BROKER_BUSY_ATTEMPTS = 4
const BROKER_BUSY_WAIT_MS = 1_000

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A 429 is retried here, with a short backoff, so the My trades notice does
 * not stay up after the broker accepts the next read. The regular poll still
 * runs if every attempt is busy.
 */
export const fetchPortfolio = async (): Promise<PortfolioSummary> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request<PortfolioSummary>('/api/portfolio')
    } catch (err) {
      const busy = err instanceof ApiError && err.message === BROKER_BUSY_ERROR
      if (!busy || attempt >= BROKER_BUSY_ATTEMPTS) throw err
      await wait(BROKER_BUSY_WAIT_MS * 2 ** (attempt - 1))
    }
  }
}

export const fetchBrokerStatus = (): Promise<BrokerStatus> =>
  request<BrokerStatus>('/api/broker/status')

export const fetchAccounts = (): Promise<AccountsResponse> =>
  request<AccountsResponse>('/api/accounts').then((accounts) => {
    rememberViewedAccount(accounts.selectedAccountId)
    return accounts
  })

/**
 * Switch the account the screens and Settings show and edit. Which accounts
 * trade does not change: every connected account takes its callouts.
 */
export const selectAccount = (accountId: string): Promise<string> =>
  postJson<{ selectedAccountId: string }>('/api/accounts/select', { accountId }).then((r) => {
    rememberViewedAccount(r.selectedAccountId)
    return r.selectedAccountId
  })

export interface LiveLimitAnswer {
  /** What approving the trade would send now; null while it cannot be approved. */
  liveLimit: { quantity: number; limitPrice: number } | null
  /** Why there is none; null when the broker just has no price yet. */
  reason: string | null
}

/** The size and limit of a waiting buy that came without a price, from the account's own broker. */
export const fetchLiveLimit = (messageId: string, accountId: string): Promise<LiveLimitAnswer> =>
  request<LiveLimitAnswer>(`/api/trades/${encodeURIComponent(messageId)}/live-limit`, {
    headers: authHeadersFor(accountId),
  })

/**
 * Submit a trade that waits for approval. `accountId` is the account whose card
 * the button was on. `shownQuantity` is the size on screen, for a trade that
 * waited without one: the trader never buys more than that.
 */
export const approveTrade = (messageId: string, accountId: string, shownQuantity?: number): Promise<Decision> =>
  postJson<{ decision: Decision }>(
    `/api/trades/${encodeURIComponent(messageId)}/approve`,
    { quantity: shownQuantity },
    accountId,
  ).then((r) => r.decision)

/** Turn down a parked trade. Nothing is sent to the broker. */
export const rejectTrade = (messageId: string, accountId: string): Promise<Decision> =>
  postJson<{ decision: Decision }>(
    `/api/trades/${encodeURIComponent(messageId)}/reject`,
    {},
    accountId,
  ).then((r) => r.decision)

/**
 * Start the Robinhood OAuth flow and get the URL the user must approve.
 * `force` tears down the current session first (the settings Reconnect):
 * stored tokens that still refresh reconnect silently, anything else falls
 * back to a fresh consent URL.
 */
export const connectBroker = (options: { force: boolean }): Promise<BrokerConnectResult> =>
  postJson<BrokerConnectResult>('/api/broker/connect', options)

/** Sever the stored Robinhood connection. Trading stops until reconnected. */
export const disconnectBroker = (accountId: string): Promise<void> =>
  postJson<{ ok: true }>('/api/broker/disconnect', {}, accountId).then(() => undefined)

/** POST the dead-end 127.0.0.1 redirect URL the user pasted after approving. */
export const submitBrokerRedirect = (redirectUrl: string): Promise<void> =>
  postJson<{ ok: true }>('/api/broker/callback', { redirectUrl }).then(() => undefined)

/** Attach this user's Alpaca paper account row. It starts from the defaults: no setting is copied. */
export const fetchAlpacaPaper = (accountId: string): Promise<AlpacaAccountSummary> =>
  postJson<{ account: AlpacaAccountSummary }>('/api/alpaca/paper', {}, accountId).then((r) => r.account)

/** Connect Alpaca paper with this user's own API keys (encrypted on the account row). */
export const connectAlpacaPaperKeys = (
  accountId: string,
  keys: { apiKey: string; apiSecret: string }
): Promise<AlpacaAccountSummary> =>
  postJson<{ account: AlpacaAccountSummary }>('/api/alpaca/connect', keys, accountId).then((r) => r.account)

/** What POST /api/auth/login issues, and what lib/auth.tsx keeps. */
export interface Session {
  token: string
  email: string
}

/**
 * Exchange an email and its password for a session token. Unauthenticated on purpose:
 * this is where the session comes from.
 */
export async function login(email: string, password: string): Promise<Session> {
  const res = await fetch(`${TRADER_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error ?? `sign in failed: ${res.status}`)
  }
  return res.json() as Promise<Session>
}

/** End this browser's session on the server. */
export const logout = (): Promise<void> =>
  postJson<{ ok: true }>('/api/auth/logout', {}).then(() => undefined)
