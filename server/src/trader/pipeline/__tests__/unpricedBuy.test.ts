/**
 * A buy whose callout states no price, from message to recorded outcome: it is
 * skipped unless the account buys those, and then goes out as a limit set from
 * a live quote and the account's slippage, or not at all.
 *
 * Options run through the real Jev decider with a mocked Jev. Contracts and
 * prices are invented.
 */
import { describe, expect, it, vi } from 'vitest';

import type { Callout, CalloutParser, Decision, DiscordEnvelope, TradeSettings } from '../../../shared/types.js';
import { createFakeDb, fakeTokens } from '../../__tests__/fakeDb.js';
import {
  makeFakeBroker,
  makeFakeRegistry,
  optionPosition,
  placedOrders,
  type FakeBroker,
  type FakeBrokerOptions,
} from '../../__tests__/harness.js';
import { BrokerUnavailableError } from '../../broker/errors.js';
import { createQuoteSource } from '../../broker/quotes.js';
import { TraderEvents } from '../../events.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { JevCalloutDecider } from '../decide.js';
import { createMessageProcessor } from '../index.js';
import { ACTIONS, type Action, type JevVerdict } from '../jev.js';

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
  const db = createFakeDb();
  db.seedBrokerTokens(ACCOUNT, fakeTokens('token'));
  db.seedSettings(ACCOUNT, { ...SETTINGS, ...settings });
  const fake = makeFakeBroker({ equityMark: SPOT, optionMark: 1, ...broker });
  const brokers = makeFakeRegistry(() => ({
    session: {
      isConnected: vi.fn().mockReturnValue(true),
      ensureReady: vi.fn().mockResolvedValue(undefined),
    } as unknown as RobinhoodMcpClient,
    broker: fake,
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
  return { decision: decision!, broker: fake };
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
    { quote: 0.1, limit: 0.11 },
    { quote: 4.1, limit: 4.35 },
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

  it('is skipped rather than held when there is no quote to size it from', async () => {
    const { decision } = await runOption({ optionMark: null }, { executionMode: 'approval' });

    expect(decision).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
  });
});

describe('an unpriced stock buy', () => {
  it.each([
    { quote: 20, limit: 21 },
    { quote: 33.33, limit: 35 },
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

  it('is skipped with a reason when the quote goes away after the ticker check', async () => {
    let reads = 0;
    const { decision, broker } = await runStock({ equityMark: () => (++reads === 1 ? 20 : null) });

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
