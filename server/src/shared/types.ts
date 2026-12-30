import { z } from 'zod';

// =============================================================================
// Trading vocabulary — the single source of truth for every string union.
//
// Zod schemas consume the tuples and everything else imports the named types,
// so adding a member updates the schema, the types, and every exhaustive
// switch in one edit.
// =============================================================================

export const ORDER_SIDES = ['buy', 'sell'] as const;
export type OrderSide = (typeof ORDER_SIDES)[number];

export const ORDER_TYPES = ['market', 'limit'] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

export const ASSET_TYPES = ['equity', 'option'] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const OPTION_TYPES = ['call', 'put'] as const;
export type OptionType = (typeof OPTION_TYPES)[number];

export const POSITION_SIZES = ['small', 'medium', 'full'] as const;
export type PositionSize = (typeof POSITION_SIZES)[number];

export const SIZE_HINT_KINDS = ['shares', 'usd', 'contracts'] as const;
export type SizeHintKind = (typeof SIZE_HINT_KINDS)[number];

export const EXECUTION_MODES = ['immediate', 'approval'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

/**
 * Deployment-wide execution policy (TRADE_EXECUTION_MODE). It can only tighten
 * a user's own `executionMode`: `approval` parks every callout-driven trade and
 * refuses the Approve button; `read_only` additionally stops every broker
 * write, Max Loss included, so a staging deployment can never place an order.
 * `paper_only` is `read_only` for every account except a paper one, which
 * trades as under `immediate` (broker/paperAccount.ts decides which is which).
 */
export const TRADE_EXECUTION_MODES = ['immediate', 'approval', 'read_only', 'paper_only'] as const;
export type TradeExecutionMode = (typeof TRADE_EXECUTION_MODES)[number];

/** Who decides whether a message is a trade: hosted Jev, or the LLM parser it replaced. */
export const DECISION_ENGINES = ['jev', 'parser'] as const;
export type DecisionEngine = (typeof DECISION_ENGINES)[number];

// =============================================================================
// Discord envelope — the internal shape between the poller and the pipeline
//
// The trader's poller builds one from a raw `messages` row (which the Listener
// wrote) and hands it to the pipeline. It carries RAW parts — `content` as the
// message text (attachment URLs appended by the Listener) and `embeds` as raw
// embed JSON. The pipeline flattens exactly once at its entry (flattenEnvelope
// in shared/embedText.ts). Nothing external produces envelopes any more: the
// database is the ingestion boundary, so this is a plain type, not a schema.
// =============================================================================

export interface DiscordEnvelope {
  readonly messageId: string;
  readonly channelId: string;
  /** Discord channel name; null when the Listener could not resolve one. */
  readonly channelName?: string | null;
  /** Retained for fixture/test provenance; nothing routes or filters by it. */
  readonly guildId: string | null;
  readonly authorId: string;
  readonly authorName: string;
  /** Resolved CDN avatar URL, recovered from the raw snapshot; null when absent. */
  readonly authorAvatarUrl: string | null;
  /**
   * Raw message text, plus attachment URLs serialized as text. May be empty
   * for embed-only messages. Contains flattened embed text only after
   * flattenEnvelope has run.
   */
  readonly content: string;
  /** Original message ISO timestamp — drives expiration parsing and staleness. */
  readonly timestamp: string;
  /** Raw Discord embed JSON; flattened into content at the pipeline entry. */
  readonly embeds?: Record<string, unknown>[];
  /** The message this one replies to (raw.reference_id); null or absent when it is not a reply. */
  readonly replyToMessageId?: string | null;
}

// =============================================================================
// Callout — the structured trade signal extracted from a Discord message
// =============================================================================

export const validateTicker = (ticker: string): boolean => /^[A-Z][A-Z0-9]{0,5}$/.test(ticker.toUpperCase());

export const OptionContractSchema = z.object({
  optionType: z.enum(OPTION_TYPES),
  strike: z.number().positive(),
  expiration: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { error: 'expiration must be ISO YYYY-MM-DD' }),
});

export type OptionContract = z.infer<typeof OptionContractSchema>;

/** Strike + C/P + expiration, e.g. `397.5C 2026-06-11` — the one contract label. */
export function optionLabel(option: OptionContract): string {
  return `${option.strike}${option.optionType[0]?.toUpperCase()} ${option.expiration}`;
}

/**
 * How much of a held position an exit sells: the caller's stated fraction
 * ("Sold 4 of 20", "half"), everything but one runner, or all of it.
 */
export const ExitPortionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fraction'), value: z.number().gt(0).lt(1) }),
  z.object({ kind: z.literal('all_but_one') }),
  z.object({ kind: z.literal('all') }),
]);

export type ExitPortion = z.infer<typeof ExitPortionSchema>;

export const RISK_LABELS = ['High Risk', 'Speculative'] as const;
export type RiskLabel = (typeof RISK_LABELS)[number];

export const CalloutSchema = z
  .object({
    isCallout: z.boolean(),
    assetType: z.enum(ASSET_TYPES),
    action: z.enum(ORDER_SIDES).nullable(),
    ticker: z.string().refine(validateTicker, { error: 'Invalid ticker' }).nullable(),
    orderType: z.enum(ORDER_TYPES),
    /**
     * True when a buy extends a position the caller already holds
     * ("averaging down", "added 10 more"). Execution requires an open
     * position for adds, so a caller's own position management can never
     * open a fresh position for a follower who missed the entry.
     */
    isAddition: z.boolean().default(false),
    /**
     * True when a sell names only the ticker ("out of NBIS"): the Caller is
     * fully out of their own position and did not restate the contract. The
     * pipeline fills `option` from that Caller's entry before anyone trades.
     */
    tickerOnlyExit: z.boolean().optional(),
    /**
     * True when the Caller labels the trade a lotto ("Lotto", "super lotto").
     * Read deterministically from the Caller's own words by both engines. A
     * lotto counts as risky (isRiskyCallout).
     */
    isLotto: z.boolean().optional(),
    /** The feed is labelled High Risk or Speculative. */
    isRisky: z.boolean().optional(),
    /** The label behind `isRisky`, null when it is not risky. */
    riskLabel: z.enum(RISK_LABELS).nullable().optional(),
    /** The Caller stated no price. Whoever sizes the buy must set its limit from a quote; it is never a market order. */
    unpriced: z.literal(true).optional(),
    /** For options this is the per-contract premium, NOT the strike. */
    limitPrice: z.number().positive().nullable(),
    /**
     * The number the Caller stated. An entry ignores it; an exit is that
     * fraction of the Caller's own position (callerExit.ts).
     */
    sizeHint: z
      .object({
        kind: z.enum(SIZE_HINT_KINDS),
        value: z.number().positive(),
      })
      .nullable(),
    /** Qualitative size keyword extracted from the message. */
    positionSize: z.enum(POSITION_SIZES).nullable(),
    option: OptionContractSchema.nullable(),
    confidence: z.number().min(0).max(1),
    rationale: z.string(),
    /** Set by the Jev decider; absent on the parser path. */
    engine: z.enum(DECISION_ENGINES).optional(),
    /**
     * How much of the held position an exit sells. Jev always sets it; on the
     * parser path the pipeline does, except for an option Trim that states no size.
     */
    exitPortion: ExitPortionSchema.optional(),
    /** Why this trade waits for the user's approval, whatever their execution mode. */
    reviewReason: z.string().optional(),
  })
  .refine(
    (c) =>
      (c.assetType === 'option' &&
        // A Jev exit may name no contract: resolveCallout fills it from the
        // replied-to card or the Caller's open entry, or drops the message.
        (c.option !== null || c.tickerOnlyExit === true || (c.engine === 'jev' && c.action === 'sell'))) ||
      (c.assetType === 'equity' && c.option === null),
    { error: 'option fields must be present iff assetType=option' }
  )
  .refine((c) => !c.unpriced || (c.action === 'buy' && c.orderType === 'limit' && c.limitPrice === null), {
    error: 'only a limit buy without a price can be unpriced',
  });

export type Callout = z.infer<typeof CalloutSchema>;

/** Risky by its feed's label, or called a lotto by the Caller. */
export const isRiskyCallout = (callout: Pick<Callout, 'isLotto' | 'isRisky'>): boolean =>
  callout.isRisky === true || callout.isLotto === true;

// =============================================================================
// Trade settings — runtime-tunable risk parameters
//
// This schema is the single source of truth for defaults. Each user owns one
// settings row holding the full payload; parsing `{}` yields the defaults
// below, so there is no env or file layer behind it.
// =============================================================================

const pct = z.number().positive().max(100);
/**
 * When no fill was stored, Max Loss takes a buy's limit as its entry price only
 * within 10% of the broker's figure (LIMIT_STANDS_FOR_FILL_WITHIN in
 * maxLoss.ts), so slippage stops there too.
 */
export const MAX_SLIPPAGE_PCT = 10;
export const EXIT_MODES = ['caller', 'ladder', 'both'] as const;
const tickerList = z.array(z.string().transform((t) => t.toUpperCase()));

export const TradeSettingsSchema = z.object({
  /**
   * Whether this account may buy. Off never stops a sale. A switch rather than
   * a rule: a settings save cannot change it (SettingsSaveSchema).
   */
  tradingEnabled: z.boolean().default(false),
  executionMode: z.enum(EXECUTION_MODES).default('approval'),
  /**
   * What one trade may use, in % of buying power, stocks and options alike. No
   * default on purpose: null = not set yet, and nothing is bought until it is.
   */
  entryPct: pct.nullable().default(null),
  /** Skip options trades where even 1 contract exceeds this % of buying power. */
  maxSingleContractPct: pct.default(5),
  maxTradesPerDay: z.int32().nonnegative().default(10),
  cooldownSeconds: z.number().nonnegative().default(300),
  /** Empty = allow every ticker. */
  allowedTickers: tickerList.default([]),
  blockedTickers: tickerList.default([]),
  minConfidence: z.number().min(0).max(1).default(0.7),
  regularHoursOnly: z.boolean().default(true),
  /** Take risky callouts (isRiskyCallout). Off by default; on needs at least one of the two limits below. */
  allowRiskyTrades: z.boolean().default(false),
  /** The most one risky trade may cost, in % of the account's total value. With both limits set, the lower counts. */
  riskyMaxPct: pct.nullable().default(null),
  /** The most one risky trade may cost, in dollars. */
  riskyMaxUsd: z.number().positive().nullable().default(null),
  /** Buy callouts that state no price, at the live price. Off by default: without a price they are skipped. */
  buyUnpricedCallouts: z.boolean().default(false),
  /** How far above the live price a buy with no stated price may go, in %. Priced buys never use it. */
  slippagePct: z.number().min(0).max(MAX_SLIPPAGE_PCT).default(5),
  /** Following: the `callers.id` values this account copies. [] = nobody, the default. */
  followedCallerIds: z.array(z.guid()).default([]),
  /**
   * Max Loss: flatten one open position when unrealized loss hits either
   * threshold. null / 0 = that side is off. Both off (the default) = feature off.
   */
  maxLossPct: z.number().min(0).max(100).nullable().default(null),
  maxLossUsd: z.number().min(0).nullable().default(null),
  /**
   * Daily loss limit: no new entries for the rest of the day once today's
   * realized loss reaches either threshold. The percent is of the day's
   * starting buying power. null / 0 = that side is off; both off = no limit.
   */
  maxDailyLossPct: z.number().min(0).max(100).nullable().default(null),
  maxDailyLossUsd: z.number().min(0).nullable().default(null),
  /**
   * caller: copy the Caller's trims. ladder: ignore those trims and sell
   * trimLevels instead. both: whichever comes first. A Caller's full close
   * still closes what remains.
   */
  exitMode: z.enum(EXIT_MODES).default('caller'),
  /**
   * How much of what is left of a position each copied trim sells, in %. No
   * default on purpose, like entryPct.
   */
  closeOrTrimPct: pct.nullable().default(null),
  /** Own-target rungs. Portions are of the original lot and should sum to 100. */
  trimLevels: z
    .array(
      z.object({
        gainPct: z.number().positive().max(1000),
        portionPct: z.number().positive().max(100),
      })
    )
    .min(1)
    .max(8)
    .default([
      { gainPct: 25, portionPct: 25 },
      { gainPct: 50, portionPct: 25 },
      { gainPct: 75, portionPct: 25 },
      { gainPct: 100, portionPct: 25 },
    ]),
});

/**
 * A settings save. An absent field takes its default, except the three whose
 * default would undo a choice nothing else can restore: whom the account
 * follows and the two amounts that have no default. Those are left as saved.
 * The trading switch is not part of a save at all.
 */
export const SettingsSaveSchema = TradeSettingsSchema.omit({ tradingEnabled: true }).extend({
  followedCallerIds: TradeSettingsSchema.shape.followedCallerIds.unwrap().optional(),
  entryPct: TradeSettingsSchema.shape.entryPct.unwrap().optional(),
  closeOrTrimPct: TradeSettingsSchema.shape.closeOrTrimPct.unwrap().optional(),
});

/** The trading switch alone. */
export const TradingSwitchSchema = z.strictObject({ enabled: z.boolean() });

/** A save of Following alone. Required, so an empty body cannot pass for "nobody". */
export const FollowingSaveSchema = z.strictObject({
  followedCallerIds: TradeSettingsSchema.shape.followedCallerIds.unwrap(),
});

/** What a client may send: every field optional, defaults fill the rest. */
export type TradeSettings = z.input<typeof TradeSettingsSchema>;

/** Fully-resolved settings: every field populated by the schema defaults. */
export type ResolvedTradeSettings = z.output<typeof TradeSettingsSchema>;

/** The defaults, as a fresh object. */
export const defaultSettings = (): ResolvedTradeSettings => TradeSettingsSchema.parse({});

// =============================================================================
// LLM provider abstraction (implementations live in src/shared/llm.ts)
// =============================================================================

export interface ToolJsonSchema {
  readonly type: 'object';
  readonly properties: Record<string, unknown>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export interface LlmProvider {
  /**
   * Forces the LLM to emit a single structured tool/function call matching the
   * supplied JSON schema and returns the raw arguments object the model produced.
   */
  callStructured(opts: {
    system: string;
    user: string;
    tool: { name: string; description: string; schema: ToolJsonSchema };
    maxTokens?: number;
  }): Promise<unknown>;
}

export interface CalloutParser {
  parse(envelope: DiscordEnvelope): Promise<Callout>;
}

// =============================================================================
// Rejection codes — machine-readable reason for every rejected/failed trade
// =============================================================================

export type RejectionCode =
  | 'parse_failed'          // LLM parse crashed or output never validated
  | 'not_callout'           // no trade directive / ticker found in message
  | 'missing_contract'      // option callout without contract details
  | 'invalid_sizing'        // sizing hint incompatible with asset type
  | 'low_confidence'        // parser confidence below threshold
  | 'parse_inconsistent'    // parse contradicts message text or market price (e.g. options language but equity parse)
  | 'ticker_blocked'        // ticker on the blocklist
  | 'ticker_not_allowed'    // ticker missing from a non-empty allowlist
  | 'entry_size_required'   // the account has no entry amount yet
  | 'trading_off'           // the account's trading switch is off
  | 'risky_blocked'         // a risky entry, and the account skips those
  | 'risky_over_limit'      // not even one share or contract fits the account's risky limit
  | 'ticker_invalid'        // broker has no equity quote for the parsed ticker
  | 'no_stated_price'       // the callout states no price and the user does not buy those
  | 'no_quote'              // the callout states no price and no limit could be set from a live quote
  | 'price_mismatch'        // strike or premium sits outside the live-market band, or the contract does not exist
  | 'unfollowed'            // the account stopped following the Caller before the buy went out
  | 'renamed_to_test'       // the feed got a test name, so nothing is bought from it
  | 'max_loss_required'     // the account may not buy without a Max Loss
  | 'close_or_trim_required' // the account copies exits and has not set how much a trim sells
  | 'own_targets'           // account uses its own trim ladder, so this caller trim is not copied
  | 'ambiguous_exit'        // the exit matches more than one of this caller's open lots
  | 'broker_unavailable'    // user's Robinhood session not connected / needs re-authorization
  | 'outside_market_hours'  // regular-hours gate active
  | 'daily_cap_reached'     // max trades per day hit
  | 'daily_loss_limit'      // today's realized loss reached the daily loss limit
  | 'cooldown_active'       // per-ticker cooldown still running
  | 'insufficient_capital'  // buying power zero or trade unviable at current balance
  | 'futures_not_enabled'   // futures callout on an account whose futures expansion cannot execute yet
  | 'order_unknown'         // sent to the broker, but no answer came or it was not saved: it may have been placed
  | 'execution_error';      // broker/quote/order call failed

// =============================================================================
// Risk check — result of evaluating a callout against risk rules
// =============================================================================

export type RiskCheck =
  | { readonly allow: false; readonly code: RejectionCode; readonly reason: string }
  | {
      readonly allow: true;
      readonly assetType: AssetType;
      /**
       * Percentage of available buying power to deploy (0–100): the account's
       * entry amount. The pipeline fetches buying power once and computes:
       *   notionalUsd = buyingPower × portfolioPct / 100
       * Entries only: an exit is sized from what the account holds.
       */
      readonly portfolioPct: number;
      readonly limitPrice: number | null;
      readonly orderType: OrderType;
      readonly maxSingleContractPct: number;
      /** See TradeSettingsSchema.closeOrTrimPct. */
      readonly closeOrTrimPct: number | null;
    };

// =============================================================================
// Decision record
// =============================================================================

export type DecisionKind =
  | 'not_callout'
  | 'parser_error'
  | 'risk_rejected'
  /** Sized and waiting for the user to approve or reject it in the dashboard. */
  | 'pending_approval'
  /** The user turned down a pending_approval. Terminal. */
  | 'rejected'
  /** Saved before its order goes out; the broker's answer is not known yet, so the order may exist. */
  | 'sending'
  | 'submitted'
  | 'execution_failed'
  /** Seen on catch-up but too old to execute at a price that still makes sense. */
  | 'missed'
  /** Server-side Max Loss flattened this open position. Does not count as a submitted entry. */
  | 'max_loss_exit';

/** The order as a trade keeps it. */
export interface TradeOrder {
  readonly symbol: string;
  readonly side: OrderSide;
  readonly assetType: AssetType;
  /**
   * Shares for equity orders; contracts for options orders. Null only on a buy
   * that waits for approval without a price: its size comes from the live price
   * on the user's screen.
   */
  readonly quantity: number | null;
  readonly orderType: OrderType;
  readonly limitPrice: number | null;
  /** The callout stated no price: the limit came from a live quote and is set again on approval. */
  readonly limitFromQuote?: boolean;
  /**
   * With limitFromQuote: the dollars this trade was sized to, which approval
   * keeps to at the new price. Absent on trades held before it was stored.
   */
  readonly budgetUsd?: number;
  /** A buy from a risky callout: approval holds it to the account's risky limit again. */
  readonly isRisky?: boolean;
  /** The account's broker gave no price to compare the stated one with. Absent on a trade that was checked. */
  readonly isUnchecked?: boolean;
  /** Populated for options orders; null for equity. */
  readonly option: OptionContract | null;
  /** Robinhood order id (null until the broker accepts the request). */
  readonly orderId: string | null;
  /**
   * Broker-reported order state. Written at submit time (Robinhood answers
   * `unconfirmed` for a freshly accepted order) and then kept current by the
   * fill monitor (trader/fills.ts) until it reaches a terminal state.
   */
  readonly status: string | null;
  /** Contracts/shares the broker reports filled; null until the monitor sees a fill. */
  readonly filledQuantity?: number | null;
  /** Per-unit fill price as the broker reports it, premium scale for options. */
  readonly averageFillPrice?: number | null;
  /** When the monitor first saw the order filled (detection time, within one tick). */
  readonly filledAt?: string | null;
  /** Lots this sell closed. The id is the buy row's trades.id. */
  readonly lots?: readonly { readonly lotId: string; readonly quantity: number; readonly gainPct?: number }[];
  /** Resting broker stop for this buy, when Max Loss placed one. */
  readonly stopOrderId?: string | null;
  /** Which approve took this trade; see claimPendingApproval. */
  readonly approvalId?: string;
}

/** An order with a size, the only kind a broker is ever given. */
export interface SubmittedOrder extends TradeOrder {
  readonly quantity: number;
}

export const hasSize = (order: TradeOrder): order is SubmittedOrder => order.quantity !== null;

/** Broker states after which an order will never change again. */
export const TERMINAL_ORDER_STATES: ReadonlySet<string> = new Set([
  'filled',
  'cancelled',
  'canceled',
  'rejected',
  'failed',
  'expired',
]);

export const isTerminalOrderState = (status: string | null | undefined): boolean =>
  status !== null && status !== undefined && TERMINAL_ORDER_STATES.has(status.toLowerCase());

/**
 * One user's outcome for one Discord callout — a row in `trades`. Ticker and
 * action are denormalized off the callout so a decision reads standalone
 * without joining the shared `callouts` table.
 */
export interface Decision {
  readonly at: string;
  readonly messageId: string;
  readonly kind: DecisionKind;
  /** Machine-readable rejection code; null for successful/informational kinds. */
  readonly code: RejectionCode | null;
  /** Human-readable: rejection reason or success summary. Always populated. */
  readonly reason: string;
  readonly ticker: string | null;
  readonly action: OrderSide | null;
  /** Set when we attempted to submit (kind: 'submitted' or 'execution_failed'). */
  readonly order: TradeOrder | null;
}
