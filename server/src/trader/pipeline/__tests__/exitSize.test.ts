/** Every exit is sized from what the account holds. Contracts and prices are invented. */
import { describe, expect, it, vi } from 'vitest';

import type { Callout } from '../../../shared/types.js';
import { createQuoteSource } from '../../broker/quotes.js';
import type { Broker } from '../../broker/types.js';
import { TraderEvents } from '../../events.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { BUYING, callerIdOf, createFakeDb, fakeTokens, type FakeDb } from '../../__tests__/fakeDb.js';
import { equityPosition, makeFakeBroker, makeFakeRegistry, optionPosition } from '../../__tests__/harness.js';
import { createMessageProcessor } from '../index.js';

const ACCOUNT = 'account-1';
const CALLER = 'caller-1';
const EXPIRATION = '2030-03-15';
const STOCK_PRICE = 20;
const PREMIUM = 0.2;

const STOCK_BUY: Callout = {
  isCallout: true,
  assetType: 'equity',
  action: 'buy',
  isAddition: false,
  ticker: 'XYZ',
  orderType: 'limit',
  limitPrice: STOCK_PRICE,
  sizeHint: null,
  positionSize: null,
  option: null,
  confidence: 0.95,
  rationale: 'test',
};
const OPTION_BUY: Callout = {
  ...STOCK_BUY,
  assetType: 'option',
  limitPrice: PREMIUM,
  option: { optionType: 'call', strike: 100, expiration: EXPIRATION },
};
/** What a $10,000 account that enters with 2.5% buys. */
const SHARES_BOUGHT = 12;
const CONTRACTS_BOUGHT = 12;

const sells = (entry: Callout): Callout => ({ ...entry, action: 'sell', orderType: 'market', limitPrice: null });
const shares = (value: number): Partial<Callout> => ({ sizeHint: { kind: 'shares', value } });
const contracts = (value: number): Partial<Callout> => ({ sizeHint: { kind: 'contracts', value } });
const usd = (value: number): Partial<Callout> => ({ sizeHint: { kind: 'usd', value } });

interface Step {
  readonly callout: Partial<Callout>;
  readonly text?: string;
}
const exit = (callout: Partial<Callout> = {}, text = 'sold XYZ'): Step => ({ callout, text });

/** An account whose broker really holds what the orders before left it with. */
function trader(entry: Callout, options: { held?: number; settings?: Parameters<FakeDb['seedSettings']>[1] } = {}) {
  const isStock = entry.assetType === 'equity';
  let held = options.held ?? 0;
  let stockPrice = STOCK_PRICE;
  let buyingPowerUsd = 10_000;
  let sent = 0;
  const sold: number[] = [];
  const broker = makeFakeBroker({ optionMark: PREMIUM });
  broker.getAccount.mockImplementation(async () => ({ buyingPowerUsd, portfolioValueUsd: null }));
  broker.getMark.mockImplementation(async ({ kind }) => {
    if (kind === 'option') return PREMIUM;
    return isStock ? stockPrice : 100;
  });
  broker.getPositions.mockImplementation(async (kind) => {
    if (held === 0 || (kind !== undefined && kind !== entry.assetType)) return [];
    return [isStock ? equityPosition('XYZ', held) : optionPosition('XYZ', 'call', 100, EXPIRATION, held)];
  });
  broker.placeOrder.mockImplementation(async ({ side, quantity }: Parameters<Broker['placeOrder']>[0]) => {
    if (side === 'sell') {
      sold.push(quantity);
      expect(quantity).toBeLessThanOrEqual(held);
    }
    held += side === 'buy' ? quantity : -quantity;
    return { orderId: `order-${++sent}`, status: 'filled' };
  });

  const db = createFakeDb();
  db.seedBrokerTokens(ACCOUNT, fakeTokens('token'));
  db.seedSettings(ACCOUNT, {
    executionMode: 'immediate',
    regularHoursOnly: false,
    cooldownSeconds: 0,
    followedCallerIds: [callerIdOf(CALLER)],
    ...BUYING,
    entryPct: 2.5,
    ...options.settings,
  });
  const brokers = makeFakeRegistry(() => ({
    session: {
      isConnected: vi.fn().mockReturnValue(true),
      ensureReady: vi.fn().mockResolvedValue(undefined),
    } as unknown as RobinhoodMcpClient,
    broker,
  }));

  let messages = 0;
  const post = async (callout: Callout, content: string) => {
    const messageId = `message-${++messages}`;
    const timestamp = `2030-03-11T15:${String(messages).padStart(2, '0')}:00.000Z`;
    db.seedMessage({ messageId, sentAt: timestamp, authorId: CALLER, content });
    await createMessageProcessor({
      parser: { parse: vi.fn().mockResolvedValue(callout) },
      db,
      events: new TraderEvents(),
      brokers,
      quotes: createQuoteSource({ db, brokers }),
      executionMode: 'immediate',
    }).process({
      messageId,
      channelId: 'channel-1',
      guildId: null,
      authorId: CALLER,
      authorName: 'Caller One',
      authorAvatarUrl: null,
      content,
      timestamp,
    });
    return (await db.decisionsByMessageId(ACCOUNT, [messageId])).get(messageId);
  };

  return {
    db,
    sold,
    held: () => held,
    priceFallsTo: (price: number) => { stockPrice = price; },
    cashRunsOut: () => { buyingPowerUsd = 0; },
    buy: (callout: Partial<Callout> = {}) => post({ ...entry, ...callout }, 'bought XYZ'),
    sell: ({ callout, text = 'sold XYZ' }: Step) => post({ ...sells(entry), ...callout }, text),
  };
}

describe("an exit stating a number sells the Caller's fraction of what the account holds", () => {
  it.each([
    { name: 'buys 100 shares, sells 100', entry: STOCK_BUY, size: shares(100), exits: [shares(100)], sold: [12] },
    { name: 'buys 100 shares, sells 50 twice', entry: STOCK_BUY, size: shares(100), exits: [shares(50), shares(50)], sold: [6, 6] },
    { name: 'buys 5 shares, sells 5', entry: STOCK_BUY, size: shares(5), exits: [shares(5)], sold: [12] },
    { name: 'buys 10 shares, sells 3, 3 and 4', entry: STOCK_BUY, size: shares(10), exits: [shares(3), shares(3), shares(4)], sold: [3, 3, 6] },
    { name: 'buys 100 shares, sells 500', entry: STOCK_BUY, size: shares(100), exits: [shares(500)], sold: [12] },
    { name: 'buys $5,000 of stock, sells $2,500', entry: STOCK_BUY, size: usd(5_000), exits: [usd(2_500)], sold: [6] },
    { name: 'buys 10 contracts, trims 5, sells 5', entry: OPTION_BUY, size: contracts(10), exits: [contracts(5), contracts(5)], sold: [6, 6] },
    { name: 'buys 1 contract, sells 1', entry: OPTION_BUY, size: contracts(1), exits: [contracts(1)], sold: [12] },
  ])('$name', async ({ entry, size, exits, sold }) => {
    const account = trader(entry);
    await account.buy(size);
    for (const callout of exits) await account.sell(exit(callout));

    expect(account.sold).toEqual(sold);
    expect(account.held()).toBe((entry === STOCK_BUY ? SHARES_BOUGHT : CONTRACTS_BOUGHT) - sold.reduce((sum, n) => sum + n, 0));
  });

  it("counts an Average into the Caller's position", async () => {
    const account = trader(STOCK_BUY);
    await account.buy(shares(100));
    await account.buy({ ...shares(100), isAddition: true });
    await account.sell(exit(shares(100)));

    expect(account.sold).toEqual([SHARES_BOUGHT]);
    expect(account.held()).toBe(SHARES_BOUGHT);
  });

  it('starts again from the next entry once the Caller has closed', async () => {
    const account = trader(STOCK_BUY);
    await account.buy(shares(100));
    await account.sell(exit(shares(100)));
    await account.buy(shares(40));
    await account.sell(exit(shares(20)));

    expect(account.sold).toEqual([12, 6]);
  });

  it("never counts the Caller's position in another contract", async () => {
    const account = trader(OPTION_BUY);
    await account.buy(contracts(10));
    account.db.seedMessage({
      messageId: 'other-contract',
      sentAt: '2030-03-11T15:01:30.000Z',
      authorId: CALLER,
      disposition: 'callout',
      parse: { ...OPTION_BUY, ...contracts(90), option: { ...OPTION_BUY.option!, strike: 120 } },
    });
    await account.sell(exit(contracts(10)));

    expect(account.sold).toEqual([CONTRACTS_BOUGHT]);
  });

  it('takes "Sold 4 of 20" as a fifth, whatever the entry said', async () => {
    const account = trader(STOCK_BUY, { held: 20 });
    await account.sell(exit(shares(4), 'Sold 4 of 20 XYZ'));

    expect(account.sold).toEqual([4]);
  });

  it('sells everything when the Caller never said how much they hold', async () => {
    const account = trader(OPTION_BUY);
    await account.buy();
    await account.sell(exit(contracts(1)));

    expect(account.sold).toEqual([CONTRACTS_BOUGHT]);
  });

  it("still sells when the Caller's earlier callouts cannot be read", async () => {
    const account = trader(STOCK_BUY);
    await account.buy(shares(100));
    vi.spyOn(account.db, 'listCallerCallouts').mockRejectedValue(new Error('database down'));
    await account.sell(exit(shares(50)));

    expect(account.sold).toEqual([SHARES_BOUGHT]);
  });
});

describe('an exit stating no number', () => {
  it('a stock Sell closes the shares held, whatever they are worth by then', async () => {
    const account = trader(STOCK_BUY);
    await account.buy();
    account.priceFallsTo(STOCK_PRICE / 2);
    await account.sell(exit());

    expect(account.sold).toEqual([SHARES_BOUGHT]);
    expect(account.held()).toBe(0);
  });

  it('a stock exit needs no buying power', async () => {
    const account = trader(STOCK_BUY);
    await account.buy();
    account.cashRunsOut();
    await account.sell(exit());

    expect(account.held()).toBe(0);
  });

  it('a stock exit with nothing held sends no order', async () => {
    const account = trader(STOCK_BUY);

    expect(await account.sell(exit())).toMatchObject({ kind: 'risk_rejected', reason: 'no open XYZ shares to sell' });
    expect(account.sold).toEqual([]);
  });

  it.each([
    { text: 'trimming XYZ here', sold: 6 },
    { text: 'sold half my XYZ', sold: 6 },
    { text: 'runners only on XYZ', sold: 11 },
    { text: 'TRIM\nXYZ position closed', sold: 12 },
  ])('a stock exit saying "$text" sells $sold of 12', async ({ text, sold }) => {
    const account = trader(STOCK_BUY);
    await account.buy();
    await account.sell(exit({}, text));

    expect(account.sold).toEqual([sold]);
  });

  it('an option Sell closes every contract held', async () => {
    const account = trader(OPTION_BUY);
    await account.buy(contracts(1));
    await account.sell(exit());

    expect(account.sold).toEqual([CONTRACTS_BOUGHT]);
  });

  it('an option Trim still sells one contract', async () => {
    const account = trader(OPTION_BUY, { held: 5 });
    await account.sell(exit({}, 'Close or Trim & Set SL to BE'));

    expect(account.sold).toEqual([1]);
  });
});

describe('a Jev exit', () => {
  it.each([
    { exitPortion: { kind: 'all' }, sold: [5] },
    { exitPortion: { kind: 'all_but_one' }, sold: [4] },
    { exitPortion: { kind: 'fraction', value: 0.5 }, sold: [2] },
  ] as const)('keeps the portion Jev gave it: $exitPortion.kind', async ({ exitPortion, sold }) => {
    const account = trader(OPTION_BUY, { held: 5 });
    await account.sell(exit({ engine: 'jev', exitPortion }, 'sold all'));

    expect(account.sold).toEqual(sold);
  });

  it('any other exit that already has a portion keeps it too', async () => {
    const account = trader(OPTION_BUY, { held: 5 });
    await account.sell(exit({ exitPortion: { kind: 'fraction', value: 0.5 } }, 'sold all'));

    expect(account.sold).toEqual([2]);
  });
});
