/**
 * A buy whose callout states no price, from message to recorded outcome: it is
 * skipped unless the account buys those, and then goes out as a limit set from
 * a live quote and the account's slippage, or not at all.
 *
 * Options run through the real Jev decider with a mocked Jev. Contracts and
 * prices are invented.
 */
import { describe, expect, it, vi } from 'vitest';

import type { Callout, CalloutParser, Decision, DiscordEnvelope, SubmittedOrder, TradeSettings } from '../../../shared/types.js';
import { createFakeDb, fakeTokens } from '../../__tests__/fakeDb.js';
import {
  makeFakeBroker,
  makeFakeRegistry,
  optionPosition,
  placedOrders,
  type FakeBroker,
  type FakeBrokerOptions,
} from '../../__tests__/harness.js';
import { AlpacaBroker } from '../../alpaca/broker.js';
import type { AlpacaHttpClient } from '../../alpaca/client.js';
import { BrokerUnavailableError } from '../../broker/errors.js';
import { createQuoteSource } from '../../broker/quotes.js';
import type { Broker } from '../../broker/types.js';
import { TraderEvents } from '../../events.js';
import { RobinhoodBroker } from '../../robinhood/broker.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { RobinhoodTools, TOOL_NAMES } from '../../robinhood/tools.js';
import { JevCalloutDecider } from '../decide.js';
import { submitOrder } from '../execute.js';
import { createMessageProcessor } from '../index.js';
import { ACTIONS, type Action, type JevVerdict } from '../jev.js';
import { BROKER_READ_TIMEOUT_MS } from '../unpricedBuy.js';

const ACCOUNT = 'account-1';
const CALLER = 'caller-1';
const SPOT = 100;
const CONTRACT = { optionType: 'call', strike: 100, expiration: '2030-03-15' } as const;

const UNPRICED_ENTRY = "I'm Entering\n**Option:** XYZ 100 C 3/15/2030";
const PRICED_ENTRY = `${UNPRICED_ENTRY}\n**Entry:** 1.00`;

const SETTINGS = {
  executionMode: 'immediate',
  followedCallerIds: null,
  regularHoursOnly: false,
  cooldownSeconds: 0,
  buyUnpricedCallouts: true,
} as const satisfies TradeSettings;

const jevSays = (choice: Action): CalloutParser => {
  const verdict: JevVerdict = {
    model: 'jev-1.13.0',
    choice,
    probabilities: Object.fromEntries(
      ACTIONS.map((action) => [action, action === choice ? 0.95 : 0.01])
    ) as Record<Action, number>,
    answerConfidence: 0.95,
    confidence: null,
    inputTokens: 600,
    actingNow: 0.9,
  };
  return new JevCalloutDecider({ ask: vi.fn().mockResolvedValue(verdict) });
};

const parsesTo = (callout: Callout): CalloutParser => ({ parse: vi.fn().mockResolvedValue(callout) });

const UNPRICED_STOCK: Callout = {
  isCallout: true,
  assetType: 'equity',
  action: 'buy',
  isAddition: false,
  ticker: 'XYZ',
  orderType: 'market',
  limitPrice: null,
  sizeHint: null,
  positionSize: null,
  option: null,
  confidence: 0.95,
  rationale: 'buy XYZ',
};

const UNPRICED_OPTION: Callout = { ...UNPRICED_STOCK, assetType: 'option', option: CONTRACT };

let messages = 0;

async function run(
  parser: CalloutParser,
  content: string,
  broker: FakeBrokerOptions = {},
  settings: TradeSettings = {}
): Promise<{ decision: Decision; broker: FakeBroker }> {
  const fake = makeFakeBroker({ equityMark: SPOT, optionMark: 1, ...broker });
  return { decision: await runOn(fake, parser, content, settings), broker: fake };
}

async function runOn(
  broker: Broker,
  parser: CalloutParser,
  content: string,
  settings: TradeSettings = {}
): Promise<Decision> {
  const db = createFakeDb();
  db.seedBrokerTokens(ACCOUNT, fakeTokens('token'));
  db.seedSettings(ACCOUNT, { ...SETTINGS, ...settings });
  const brokers = makeFakeRegistry(() => ({
    session: {
      isConnected: vi.fn().mockReturnValue(true),
      ensureReady: vi.fn().mockResolvedValue(undefined),
    } as unknown as RobinhoodMcpClient,
    broker,
  }));
  const envelope: DiscordEnvelope = {
    messageId: `unpriced-${++messages}`,
    channelId: 'channel-1',
    guildId: null,
    authorId: CALLER,
    authorName: 'Caller One',
    authorAvatarUrl: null,
    content,
    timestamp: '2030-03-11T15:00:00.000Z',
  };
  await createMessageProcessor({
    parser,
    db,
    events: new TraderEvents(),
    brokers,
    quotes: createQuoteSource({ db, brokers }),
    executionMode: 'immediate',
  }).process(envelope);
  const [decision] = await db.listDecisions(ACCOUNT, 10);
  return decision!;
}

const runOption = (broker?: FakeBrokerOptions, settings?: TradeSettings) =>
  run(jevSays('BUY'), UNPRICED_ENTRY, broker, settings);

const runStock = (broker?: FakeBrokerOptions, callout: Partial<Callout> = {}, settings?: TradeSettings) =>
  run(parsesTo({ ...UNPRICED_STOCK, ...callout }), 'grabbing some XYZ here', broker, settings);

const quoteFails = () => {
  throw new Error('quote read failed');
};

describe('with buying unpriced callouts off', () => {
  it.each([
    { name: 'option', settings: { buyUnpricedCallouts: false }, buy: runOption },
    {
      name: 'stock',
      settings: { buyUnpricedCallouts: false },
      buy: (broker: FakeBrokerOptions, settings: TradeSettings) => runStock(broker, {}, settings),
    },
    { name: 'option, by default', settings: { buyUnpricedCallouts: undefined }, buy: runOption },
    {
      name: 'option, in approval mode',
      settings: { buyUnpricedCallouts: false, executionMode: 'approval' },
      buy: runOption,
    },
  ] as const)('skips the buy with a reason: $name', async ({ settings, buy }) => {
    const { decision, broker } = await buy({}, settings);

    expect(broker.placeOrder).not.toHaveBeenCalled();
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_stated_price', order: null });
    expect(decision.reason).toMatch(/states no price.*off in your settings/);
  });

  it('still takes a priced buy, at the caller\'s price and whatever the slippage', async () => {
    const { broker } = await run(jevSays('BUY'), PRICED_ENTRY, {}, { buyUnpricedCallouts: false, slippagePct: 10 });

    expect(placedOrders(broker, 'option')).toMatchObject([{ type: 'limit', limitPrice: 1 }]);
  });

  it.each([
    { action: 'SELL', content: 'Out of XYZ 100C 3/15/2030' },
    { action: 'TRIM', content: 'Trimming half XYZ 100C 3/15/2030' },
  ] as const)('still sends a $action, which states no price either', async ({ action, content }) => {
    const { decision } = await run(
      jevSays(action),
      content,
      { positions: [optionPosition('XYZ', CONTRACT.optionType, CONTRACT.strike, CONTRACT.expiration, 4)] },
      { buyUnpricedCallouts: false }
    );

    expect(decision).toMatchObject({ kind: 'submitted', order: { side: 'sell', orderType: 'market' } });
  });
});

describe('the account\'s slippage', () => {
  it.each([
    { slippagePct: 0, option: 2, stock: 20 },
    { slippagePct: 2.5, option: 2.05, stock: 20.5 },
    { slippagePct: 10, option: 2.2, stock: 22 },
  ])('of $slippagePct% sets the highest price paid', async ({ slippagePct, option, stock }) => {
    const optionBuy = await runOption({ optionMark: 2 }, { slippagePct });
    const stockBuy = await runStock({ equityMark: 20 }, {}, { slippagePct });

    expect(placedOrders(optionBuy.broker, 'option')).toMatchObject([{ type: 'limit', limitPrice: option }]);
    expect(placedOrders(stockBuy.broker, 'equity')).toMatchObject([{ type: 'limit', limitPrice: stock }]);
  });

  it('counts against the size caps', async () => {
    // 5% of $2,000 is one $1.00 contract: it fits with no slippage and not with 1%.
    const broker = { optionMark: 1, buyingPowerUsd: 2_000 };

    expect((await runOption(broker, { slippagePct: 0 })).decision.kind).toBe('submitted');
    expect((await runOption(broker, { slippagePct: 1 })).decision).toMatchObject({
      kind: 'risk_rejected',
      code: 'insufficient_capital',
    });
  });
});

describe('an unpriced option buy', () => {
  it.each([
    { quote: 1, limit: 1.05 },
    { quote: 0.1, limit: 0.1 },
    { quote: 0.2, limit: 0.21 },
    { quote: 4.1, limit: 4.3 },
  ])('goes out as a limit of $limit on a $quote quote, never at market', async ({ quote, limit }) => {
    const { decision, broker } = await runOption({ optionMark: quote });

    expect(placedOrders(broker, 'option')).toMatchObject([
      { side: 'buy', type: 'limit', limitPrice: limit, instrument: { symbol: 'XYZ', ...CONTRACT } },
    ]);
    expect(decision).toMatchObject({
      kind: 'submitted',
      order: { orderType: 'limit', limitPrice: limit, limitFromQuote: true },
    });
  });

  it.each([
    { name: 'the broker has no quote', optionMark: null },
    { name: 'the quote read fails', optionMark: quoteFails },
    { name: 'the quote is zero', optionMark: 0 },
    { name: 'the quote is not a number', optionMark: Number.NaN },
  ])('is skipped with a reason when $name', async ({ optionMark }) => {
    const { decision, broker } = await runOption({ optionMark });

    expect(placedOrders(broker, 'option')).toEqual([]);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote', order: null });
    expect(decision.reason).toMatch(/XYZ 100C 2030-03-15.*no price.*no quote.*no order was placed/);
  });

  it('is skipped when no price step fits between the live price and the slippage limit', async () => {
    // At most $0.1479, and the step below that is under the $0.145 being asked for.
    const { decision, broker } = await runOption({ optionMark: 0.145 }, { slippagePct: 2 });

    expect(placedOrders(broker, 'option')).toEqual([]);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote', order: null });
    expect(decision.reason).toMatch(/live price is \$0\.145.*2% slippage.*no order was placed/);
    expect(decision.reason).not.toMatch(/no quote/);
  });

  it('is skipped when the quote never arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const broker = makeFakeBroker({ equityMark: SPOT, optionMark: 1 });
      broker.getBuyQuote.mockImplementation(() => new Promise<never>(() => {}));
      const buying = runOn(broker, jevSays('BUY'), UNPRICED_ENTRY);
      await vi.waitFor(() => expect(broker.getBuyQuote).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(BROKER_READ_TIMEOUT_MS);
      const decision = await buying;

      expect(placedOrders(broker, 'option')).toEqual([]);
      expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is skipped, not bought as one contract, on $50 of buying power with no quote', async () => {
    const { decision, broker } = await runOption({ optionMark: null, buyingPowerUsd: 50 });

    expect(placedOrders(broker, 'option')).toEqual([]);
    expect(decision.kind).toBe('risk_rejected');
  });

  it('is refused by the single-contract cap at the price it could pay, not at the quote', async () => {
    // $100 is 5% of $2,000 and passes at the quote; the $105 limit does not.
    const { decision, broker } = await runOption({ optionMark: 1, buyingPowerUsd: 2_000 });

    expect(placedOrders(broker, 'option')).toEqual([]);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'insufficient_capital' });
  });

  it('cuts a stated contract count to the options ceiling at the limit price', async () => {
    const callout: Callout = { ...UNPRICED_OPTION, sizeHint: { kind: 'contracts', value: 50 } };
    // 10% of $10,000 buys 10 contracts at the quote and 9 at the limit.
    const { broker } = await run(parsesTo(callout), 'buying 50 XYZ 100c', {}, { optionsFullPct: 10 });

    expect(placedOrders(broker, 'option')).toMatchObject([{ quantity: 9, limitPrice: 1.05 }]);
  });

  it('blames the connection, and places nothing, when the session dies on the quote', async () => {
    const { decision, broker } = await runOption({
      optionMark: () => {
        throw new BrokerUnavailableError('authorization required');
      },
    });

    expect(placedOrders(broker, 'option')).toEqual([]);
    expect(decision).toMatchObject({ kind: 'execution_failed', code: 'broker_unavailable' });
  });

  it('is held for approval as the quoted limit, marked for a new quote', async () => {
    const { decision, broker } = await runOption({}, { executionMode: 'approval' });

    expect(placedOrders(broker, 'option')).toEqual([]);
    expect(decision).toMatchObject({
      kind: 'pending_approval',
      order: { orderType: 'limit', limitPrice: 1.05, limitFromQuote: true },
    });
    expect(decision.reason).toMatch(/new quote when you approve/);
  });

  it.each([
    { name: 'Small', callout: {}, budgetUsd: 50 },
    { name: 'a lotto', callout: { isLotto: true }, budgetUsd: 25 },
    {
      name: 'a stated dollar amount',
      callout: { assetType: 'equity', option: null, sizeHint: { kind: 'usd', value: 300 } },
      budgetUsd: 300,
    },
  ] as const)('is held with its own dollar budget: $name', async ({ callout, budgetUsd }) => {
    const { decision } = await run(
      parsesTo({ ...UNPRICED_OPTION, ...callout }),
      'grabbing some XYZ here',
      { equityMark: 20, optionMark: 0.2 },
      { executionMode: 'approval', allowLottoTrades: true }
    );

    expect(decision).toMatchObject({ kind: 'pending_approval', order: { budgetUsd } });
  });

  it('is skipped rather than held when there is no quote to size it from', async () => {
    const { decision } = await runOption({ optionMark: null }, { executionMode: 'approval' });

    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
  });
});

describe('an unpriced stock buy', () => {
  it.each([
    { quote: 20, limit: 21 },
    { quote: 33.33, limit: 34.99 },
    { quote: 0.5, limit: 0.525 },
  ])('goes out as a limit of $limit on a $quote quote, never at market', async ({ quote, limit }) => {
    const { decision, broker } = await runStock({ equityMark: quote });

    expect(placedOrders(broker, 'equity')).toMatchObject([{ side: 'buy', type: 'limit', limitPrice: limit }]);
    expect(decision).toMatchObject({ kind: 'submitted', order: { limitPrice: limit, limitFromQuote: true } });
  });

  it('is sized at the limit price', async () => {
    // Medium is 2.5% of $10,000: 12 shares at the $20 quote, 11 at the $21 limit.
    const { broker } = await runStock({ equityMark: 20 });

    expect(placedOrders(broker, 'equity')).toMatchObject([{ quantity: 11 }]);
  });

  it('cuts a stated share count to the stock ceiling', async () => {
    // 5% of $10,000 at a $21 limit is 23 shares.
    const { broker } = await runStock({ equityMark: 20 }, { sizeHint: { kind: 'shares', value: 1_000 } });

    expect(placedOrders(broker, 'equity')).toMatchObject([{ quantity: 23 }]);
  });

  it('places nothing when the broker has no quote', async () => {
    const { decision, broker } = await runStock({ equityMark: () => null });

    expect(placedOrders(broker, 'equity')).toEqual([]);
    expect(decision.kind).toBe('risk_rejected');
  });

  it('is skipped with a reason when the ticker is known but has no live quote', async () => {
    const { decision, broker } = await runStock({ overrides: { getBuyQuote: vi.fn(async () => null) } });

    expect(placedOrders(broker, 'equity')).toEqual([]);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
  });
});

describe('what an unpriced buy does not change', () => {
  it("a priced buy keeps the caller's price, with or without a quote", async () => {
    for (const optionMark of [1, null]) {
      const { decision, broker } = await run(jevSays('BUY'), PRICED_ENTRY, { optionMark });

      expect(placedOrders(broker, 'option')).toMatchObject([{ type: 'limit', limitPrice: 1 }]);
      expect(decision.order).not.toHaveProperty('limitFromQuote');
    }
  });

  it.each([
    { action: 'SELL', content: 'Out of XYZ 100C 3/15/2030', sold: 4 },
    { action: 'TRIM', content: 'Trimming half XYZ 100C 3/15/2030', sold: 2 },
  ] as const)('a $action still goes out at market when quotes and cash are gone', async ({ action, content, sold }) => {
    const { decision, broker } = await run(jevSays(action), content, {
      optionMark: quoteFails,
      buyingPowerUsd: 0,
      positions: [optionPosition('XYZ', CONTRACT.optionType, CONTRACT.strike, CONTRACT.expiration, 4)],
    });

    expect(decision.kind).toBe('submitted');
    const [order] = placedOrders(broker, 'option');
    expect(order).toMatchObject({ side: 'sell', type: 'market', quantity: sold });
    expect(order).not.toHaveProperty('limitPrice');
  });
});

// =============================================================================
// The real adapters, over what their APIs answer
// =============================================================================

const BUYING_POWER = '10000';
const FULL_SIZE_ENTRY: Callout = { ...UNPRICED_OPTION, positionSize: 'full' };
const FIVE_CENT_STEPS = { above_tick: '0.10', below_tick: '0.05', cutoff_price: '3.00' };
const DAY_MS = 24 * 60 * 60 * 1000;
const yesterday = (): string => new Date(Date.now() - DAY_MS).toISOString();

interface AdapterUnderTest {
  readonly broker: Broker;
  /** The bodies of the orders that left for the broker. */
  readonly sent: Record<string, unknown>[];
}

/** Robinhood answering with these rows; `quote` is the option's. It may throw, as a dead session does. */
function robinhood({ quote, stockQuote, minTicks }: { quote?: () => unknown; stockQuote?: unknown; minTicks?: unknown }): AdapterUnderTest {
  const sent: Record<string, unknown>[] = [];
  const answers: Record<string, () => unknown> = {
    [TOOL_NAMES.accounts]: () => ({ accounts: [{ account_number: 'ACC-1', agentic_allowed: true, state: 'active' }] }),
    [TOOL_NAMES.portfolio]: () => ({ buying_power: { buying_power: BUYING_POWER } }),
    [TOOL_NAMES.quote]: () => ({ results: [stockQuote ?? { last_trade_price: String(SPOT) }] }),
    [TOOL_NAMES.optionsQuote]: () => ({ results: [quote?.()] }),
    [TOOL_NAMES.optionInstruments]: () => ({ results: [{ id: 'contract-1', min_ticks: minTicks }] }),
    [TOOL_NAMES.placeOrder]: () => ({ id: 'order-1', state: 'unconfirmed' }),
    [TOOL_NAMES.placeOptionsOrder]: () => ({ id: 'order-1', state: 'unconfirmed' }),
  };
  const mcp = {
    ensureReady: async () => undefined,
    getToolNames: () => Object.keys(answers),
    getToolInputSchema: () => undefined,
    getTokenStatus: async () => ({ state: 'valid', hasRefreshToken: true }),
    callTool: async (name: string, args: Record<string, unknown>) => {
      if (name === TOOL_NAMES.placeOrder || name === TOOL_NAMES.placeOptionsOrder) sent.push(args);
      return { content: [{ type: 'text', text: JSON.stringify(answers[name]!()) }] };
    },
  } as unknown as RobinhoodMcpClient;
  return { broker: new RobinhoodBroker(new RobinhoodTools(mcp)), sent };
}

function alpaca({ snapshot, stockQuote }: { snapshot?: unknown; stockQuote?: unknown }): AdapterUnderTest {
  const sent: Record<string, unknown>[] = [];
  const client = {
    paper: true,
    getAccount: async () => ({ cash: BUYING_POWER, buying_power: BUYING_POWER, portfolio_value: BUYING_POWER }),
    tradingPost: async (_path: string, body: Record<string, unknown>) => {
      sent.push(body);
      return { id: 'order-1', status: 'accepted' };
    },
    dataGet: async (path: string, search: URLSearchParams) =>
      path.includes('options')
        ? { snapshots: { [search.get('symbols')!]: snapshot } }
        : { quotes: { XYZ: stockQuote } },
  } as unknown as AlpacaHttpClient;
  return { broker: new AlpacaBroker(client), sent };
}

const buyOption = ({ broker }: AdapterUnderTest) => runOn(broker, parsesTo(FULL_SIZE_ENTRY), 'full size XYZ 100c');
const buyStock = ({ broker }: AdapterUnderTest) => runOn(broker, parsesTo(UNPRICED_STOCK), 'grabbing some XYZ here');

describe('a Robinhood contract with its own price steps', () => {
  it.each([
    // Full is $200: ten contracts at the $0.20 step below $0.21.
    { bid: '0.1900', ask: '0.2100', price: 0.2, contracts: 10 },
    // Full buys none at $310, and one contract is inside the single-contract cap.
    { bid: '2.9500', ask: '3.0500', price: 3.1, contracts: 1 },
  ])('is sized, recorded and sent at $price on a $bid/$ask market', async ({ bid, ask, price, contracts }) => {
    const adapter = robinhood({ quote: () => ({ bid_price: bid, ask_price: ask }), minTicks: FIVE_CENT_STEPS });

    const decision = await buyOption(adapter);

    expect(decision.order).toMatchObject({ quantity: contracts, limitPrice: price });
    expect(adapter.sent).toMatchObject([{ price: String(price), quantity: String(contracts) }]);
  });

  it('is skipped when the step below the slippage limit is under the live price', async () => {
    const adapter = robinhood({ quote: () => ({ bid_price: '0.1000', ask_price: '0.1200' }), minTicks: FIVE_CENT_STEPS });

    const decision = await buyOption(adapter);

    expect(adapter.sent).toEqual([]);
    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    expect(decision.reason).toMatch(/live price is \$0\.11/);
  });
});

describe('what counts as a live price', () => {
  const OLD = yesterday();

  it.each([
    { name: 'Robinhood bid and ask, whatever the last trade', adapter: () => robinhood({ quote: () => ({ mark_price: null, last_trade_price: '6.0000', bid_price: '0.9500', ask_price: '1.0500' }) }) },
    { name: 'a Robinhood mark with no bid or ask reported', adapter: () => robinhood({ quote: () => ({ mark_price: '1.0000' }) }) },
    { name: 'Alpaca bid and ask, whatever the last trade', adapter: () => alpaca({ snapshot: { latestTrade: { p: 5 }, latestQuote: { bp: 0.95, ap: 1.05, t: new Date().toISOString() } } }) },
  ])('an option buy uses $name', async ({ adapter }) => {
    const { broker, sent } = adapter();

    expect((await buyOption({ broker, sent })).order).toMatchObject({ limitPrice: 1.05 });
    expect(sent).toHaveLength(1);
  });

  it('an option buy with no slippage pays a midpoint that is already an accepted price', async () => {
    const { broker, sent } = robinhood({ quote: () => ({ bid_price: '0.1000', ask_price: '0.2000' }) });

    await runOn(broker, parsesTo(FULL_SIZE_ENTRY), 'full size XYZ 100c', { slippagePct: 0 });

    expect(sent).toMatchObject([{ price: '0.15' }]);
  });

  it.each([
    { name: 'a Robinhood last trade', adapter: () => robinhood({ quote: () => ({ mark_price: null, last_trade_price: '6.0000' }) }) },
    { name: 'a Robinhood ask with no bid', adapter: () => robinhood({ quote: () => ({ mark_price: '2.5000', bid_price: '0.0000', ask_price: '5.0000' }) }) },
    { name: 'a crossed Robinhood market', adapter: () => robinhood({ quote: () => ({ mark_price: '1.0000', bid_price: '1.5000', ask_price: '0.5000' }) }) },
    { name: "yesterday's Robinhood quote", adapter: () => robinhood({ quote: () => ({ mark_price: '1.0000', bid_price: '0.9500', ask_price: '1.0500', updated_at: OLD }) }) },
    { name: 'an Alpaca last trade', adapter: () => alpaca({ snapshot: { latestTrade: { p: 5 } } }) },
    { name: 'an Alpaca ask with no bid', adapter: () => alpaca({ snapshot: { latestQuote: { bp: 0, ap: 4 } } }) },
    { name: 'a crossed Alpaca market', adapter: () => alpaca({ snapshot: { latestQuote: { bp: 1.5, ap: 0.5 } } }) },
    { name: "yesterday's Alpaca quote", adapter: () => alpaca({ snapshot: { latestQuote: { bp: 0.95, ap: 1.05, t: OLD } } }) },
  ])('an option buy is skipped on $name', async ({ adapter }) => {
    const { broker, sent } = adapter();

    expect(await buyOption({ broker, sent })).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    expect(sent).toEqual([]);
  });

  it.each([
    { name: 'Robinhood', adapter: () => robinhood({ stockQuote: { last_trade_price: '30.0000', bid_price: '19.9000', ask_price: '20.1000' } }) },
    { name: 'Alpaca', adapter: () => alpaca({ stockQuote: { bp: 19.9, ap: 20.1, t: new Date().toISOString() } }) },
  ])('a stock buy uses the $name bid and ask', async ({ adapter }) => {
    const { broker, sent } = adapter();

    expect((await buyStock({ broker, sent })).order).toMatchObject({ limitPrice: 21 });
    expect(sent).toMatchObject([{ limit_price: '21' }]);
  });

  it.each([
    { name: 'a Robinhood previous close', adapter: () => robinhood({ stockQuote: { last_trade_price: null, previous_close: '100.00' } }) },
    { name: 'a Robinhood last trade', adapter: () => robinhood({ stockQuote: { last_trade_price: '100.00' } }) },
    { name: 'an Alpaca ask with no bid', adapter: () => alpaca({ stockQuote: { bp: 0, ap: 20 } }) },
    { name: "yesterday's Alpaca quote", adapter: () => alpaca({ stockQuote: { bp: 19.9, ap: 20.1, t: OLD } }) },
  ])('a stock buy is skipped on $name', async ({ adapter }) => {
    const { broker, sent } = adapter();

    expect(await buyStock({ broker, sent })).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    expect(sent).toEqual([]);
  });

  it.each([
    { name: 'a Robinhood option last trade', adapter: () => robinhood({ quote: () => ({ mark_price: null, last_trade_price: '6.0000' }) }), instrument: { kind: 'option', symbol: 'XYZ', ...CONTRACT }, mark: 6 },
    { name: 'a Robinhood previous close', adapter: () => robinhood({ stockQuote: { last_trade_price: null, previous_close: '100.00' } }), instrument: { kind: 'equity', symbol: 'XYZ' }, mark: 100 },
    { name: 'an Alpaca option last trade', adapter: () => alpaca({ snapshot: { latestTrade: { p: 5 }, latestQuote: { bp: 0.95, ap: 1.05, t: OLD } } }), instrument: { kind: 'option', symbol: 'XYZ', ...CONTRACT }, mark: 5 },
    { name: 'an old Alpaca stock quote', adapter: () => alpaca({ stockQuote: { bp: 19.9, ap: 20.1, t: OLD } }), instrument: { kind: 'equity', symbol: 'XYZ' }, mark: 20 },
  ] as const)('Max Loss still prices a position from $name', async ({ adapter, instrument, mark }) => {
    expect(await adapter().broker.getMark(instrument)).toBeCloseTo(mark);
  });

  it('a Robinhood session that dies on the option quote asks for a reconnect', async () => {
    const adapter = robinhood({
      quote: () => {
        throw new BrokerUnavailableError('Robinhood authorization required — reconnect Robinhood in Settings');
      },
    });

    const decision = await buyOption(adapter);

    expect(adapter.sent).toEqual([]);
    expect(decision).toMatchObject({ kind: 'execution_failed', code: 'broker_unavailable' });
    expect(decision.reason).toMatch(/reconnect/);
  });
});

describe('submitOrder', () => {
  it('refuses a buy with no limit price, whoever sends it', async () => {
    const broker = makeFakeBroker();
    const atMarket: SubmittedOrder = {
      symbol: 'XYZ', side: 'buy', assetType: 'option', quantity: 1, orderType: 'market',
      limitPrice: null, option: CONTRACT, orderId: null, status: null,
    };

    await expect(submitOrder(atMarket, broker)).rejects.toThrow(/no limit price/);
    expect(broker.placeOrder).not.toHaveBeenCalled();
    await submitOrder({ ...atMarket, side: 'sell' }, broker);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });
});
