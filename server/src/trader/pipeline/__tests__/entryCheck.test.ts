/**
 * Each account checks an entry at its own broker. No broker is ever asked on
 * another account's behalf, and one that gives no price costs only the
 * comparison. Contracts and prices are invented.
 */
import { describe, expect, it, vi } from 'vitest';

import type { Callout, Decision, SubmittedOrder, TradeSettings } from '../../../shared/types.js';
import { BrokerUnavailableError, SymbolNotFoundError } from '../../broker/errors.js';
import { TraderEvents } from '../../events.js';
import type { RobinhoodMcpClient } from '../../robinhood/mcpClient.js';
import { BUYING, callerIdOf, createFakeDb, fakeTokens } from '../../__tests__/fakeDb.js';
import { makeFakeBroker, makeFakeRegistry, markReads, placedOrders, type FakeBroker, type FakeBrokerOptions } from '../../__tests__/harness.js';
import { createMessageProcessor } from '../index.js';
import { summarize } from '../summarize.js';

const FIRST = 'account-1';
const SECOND = 'account-2';
const CALLER = 'caller-1';
const NOT_CHECKED = 'Not checked: your broker gave no price.';
const CONTRACT = { kind: 'option', symbol: 'XYZ', optionType: 'call', strike: 100, expiration: '2030-03-15' } as const;

const STATED: Callout = {
  isCallout: true,
  assetType: 'option',
  action: 'buy',
  isAddition: false,
  ticker: 'XYZ',
  orderType: 'limit',
  limitPrice: 0.2,
  sizeHint: null,
  positionSize: null,
  option: { optionType: 'call', strike: 100, expiration: '2030-03-15' },
  confidence: 0.95,
  rationale: 'test',
};
const UNSTATED: Callout = { ...STATED, orderType: 'market', limitPrice: null };

const SETTINGS: TradeSettings = {
  ...BUYING,
  executionMode: 'immediate',
  followedCallerIds: [callerIdOf(CALLER)],
  regularHoursOnly: false,
  cooldownSeconds: 0,
};

const fails = (err: Error) => (): never => {
  throw err;
};
const pricing = (optionMark: FakeBrokerOptions['optionMark'] = 0.2, equityMark = 100): FakeBroker =>
  makeFakeBroker({ buyingPowerUsd: 10_000, equityMark, optionMark });

/** Every account over its own broker; what each one's latest trade says. */
async function follow(
  callout: Callout,
  brokers: Record<string, FakeBroker>,
  settings: Partial<TradeSettings> = {}
): Promise<Record<string, Decision>> {
  const db = createFakeDb();
  for (const accountId of Object.keys(brokers)) {
    db.seedBrokerTokens(accountId, fakeTokens(`token-${accountId}`));
    db.seedSettings(accountId, { ...SETTINGS, ...settings });
  }
  const session = { isConnected: () => true, ensureReady: async () => undefined } as unknown as RobinhoodMcpClient;
  await createMessageProcessor({
    parser: { parse: vi.fn(async () => callout) },
    db,
    events: new TraderEvents(),
    brokers: makeFakeRegistry((accountId) => ({ session, broker: brokers[accountId]! })),
    executionMode: 'immediate',
  }).process({
    messageId: 'message-1',
    channelId: 'channel-1',
    guildId: null,
    authorId: CALLER,
    authorName: 'Caller A',
    authorAvatarUrl: null,
    content: 'XYZ 100c',
    timestamp: new Date().toISOString(),
  });
  const decided = await Promise.all(
    Object.keys(brokers).map(async (accountId) => [accountId, (await db.listDecisions(accountId, 1))[0]!] as const)
  );
  return Object.fromEntries(decided);
}

const only = async (callout: Callout, broker: FakeBroker, settings: Partial<TradeSettings> = {}): Promise<Decision> =>
  (await follow(callout, { [FIRST]: broker }, settings))[FIRST]!;

describe('two users follow one Caller, and only the first one\'s broker gives a price', () => {
  const pair = () => ({ [FIRST]: pricing(), [SECOND]: pricing(null) });

  it('with a stated price both buy, and only the second says it was not checked', async () => {
    const brokers = pair();
    const trades = await follow(STATED, brokers);

    expect(trades[FIRST]).toMatchObject({ kind: 'submitted', order: { limitPrice: 0.2 } });
    expect(trades[FIRST]!.order).not.toHaveProperty('isUnchecked');
    expect(trades[FIRST]!.reason).not.toContain(NOT_CHECKED);
    expect(trades[SECOND]).toMatchObject({ kind: 'submitted', order: { limitPrice: 0.2, isUnchecked: true } });
    expect(trades[SECOND]!.reason).toContain(NOT_CHECKED);
    // One price each, from its own broker: nobody was asked twice or for someone else.
    expect(markReads(brokers[FIRST]!, 'option')).toEqual([CONTRACT]);
    expect(markReads(brokers[SECOND]!, 'option')).toEqual([CONTRACT]);
  });

  it('with no stated price only the first buys', async () => {
    const brokers = pair();
    const trades = await follow(UNSTATED, brokers, { buyUnpricedCallouts: true });

    expect(trades[FIRST]).toMatchObject({ kind: 'submitted' });
    expect(trades[SECOND]).toMatchObject({ kind: 'risk_rejected', code: 'no_quote' });
    expect(brokers[FIRST]!.getBuyQuote).toHaveBeenCalledOnce();
    expect(placedOrders(brokers[SECOND]!, 'option')).toEqual([]);
  });
});

it('one callout is bought on one account and waits on another whose broker prices it far off', async () => {
  const brokers = { [FIRST]: pricing(), [SECOND]: pricing(4) };
  const trades = await follow(STATED, brokers);

  expect(trades[FIRST]).toMatchObject({ kind: 'submitted' });
  expect(trades[SECOND]).toMatchObject({ kind: 'pending_approval', reason: expect.stringContaining('caller premium 0.2, mark 4') });
  expect(placedOrders(brokers[SECOND]!, 'option')).toEqual([]);
});

it('one account whose broker does not know the contract does not stop the other', async () => {
  const unknowing = pricing();
  unknowing.confirmInstrument.mockRejectedValue(new SymbolNotFoundError('no match'));
  const trades = await follow(STATED, { [FIRST]: unknowing, [SECOND]: pricing() });

  expect(trades[FIRST]).toMatchObject({ kind: 'risk_rejected', code: 'price_mismatch' });
  expect(trades[SECOND]).toMatchObject({ kind: 'submitted' });
});

it('one account whose price never arrives does not hold up the other', async () => {
  const hanging = pricing(() => new Promise<never>(() => undefined));
  const db = createFakeDb();
  const working = pricing();
  for (const accountId of [FIRST, SECOND]) {
    db.seedBrokerTokens(accountId, fakeTokens(accountId));
    db.seedSettings(accountId, SETTINGS);
  }
  const session = { isConnected: () => true, ensureReady: async () => undefined } as unknown as RobinhoodMcpClient;
  await createMessageProcessor({
    parser: { parse: vi.fn(async () => STATED) },
    db,
    events: new TraderEvents(),
    brokers: makeFakeRegistry((accountId) => ({ session, broker: accountId === FIRST ? hanging : working })),
    executionMode: 'immediate',
    accountsWaitMs: 100,
  }).process({
    messageId: 'message-1', channelId: 'channel-1', guildId: null, authorId: CALLER, authorName: 'Caller A',
    authorAvatarUrl: null, content: 'XYZ 100c', timestamp: new Date().toISOString(),
  });

  expect(await db.listDecisions(SECOND, 1)).toMatchObject([{ kind: 'submitted' }]);
});

describe('a broker that gives no price', () => {
  it.each([
    { name: 'none', mark: null },
    { name: 'zero', mark: 0 },
    { name: 'something unreadable', mark: Number.NaN },
    { name: 'an error', mark: fails(new Error('fetch failed')) },
    { name: 'a lost session', mark: fails(new BrokerUnavailableError('authorization required')) },
  ])('answers $name: the buy goes out at the stated price, unchecked', async ({ mark }) => {
    const broker = pricing(mark);

    expect(await only(STATED, broker)).toMatchObject({ kind: 'submitted', order: { limitPrice: 0.2, isUnchecked: true } });
    expect(markReads(broker, 'option')).toHaveLength(1);
  });

  it('for the stock only: the strike is not compared, the option price still is', async () => {
    const equityMark = fails(new SymbolNotFoundError('no quote'));
    const broker = makeFakeBroker({ buyingPowerUsd: 10_000, equityMark, optionMark: 4 });

    expect(await only(STATED, broker)).toMatchObject({ kind: 'pending_approval', reason: expect.stringContaining('mark 4') });
  });

  it('and a contract lookup that fails in transit does not refuse the buy', async () => {
    const broker = pricing();
    broker.confirmInstrument.mockRejectedValue(new Error('transport closed'));

    const trade = await only(STATED, broker);
    expect(trade.kind).toBe('submitted');
    expect(trade.order).not.toHaveProperty('isUnchecked');
  });

  it('is said on a buy that waits for approval, and stays on it', async () => {
    const trade = await only(STATED, pricing(null), { executionMode: 'approval' });

    expect(trade).toMatchObject({ kind: 'pending_approval', order: { isUnchecked: true } });
    expect(trade.reason).toContain(NOT_CHECKED);
    const approved: SubmittedOrder = { ...trade.order!, orderId: 'order-1', status: 'queued' };
    expect(summarize(approved, null)).toContain(NOT_CHECKED);
  });
});

it('a callout with no price, on an account that skips those, never reaches the broker', async () => {
  const broker = pricing();

  expect(await only(UNSTATED, broker)).toMatchObject({ kind: 'risk_rejected', code: 'no_stated_price' });
  expect(broker.getMark).not.toHaveBeenCalled();
  expect(broker.getBuyQuote).not.toHaveBeenCalled();
});
