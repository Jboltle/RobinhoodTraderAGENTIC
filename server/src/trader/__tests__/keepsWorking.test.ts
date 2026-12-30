/**
 * The trader keeps working when something around it fails. Four rules, each
 * run through the real pipeline, Max Loss sweep, poller or HTTP routes:
 *
 * 1. A dropped database connection retries the step. No order goes out twice.
 * 2. An order whose answer is lost is looked up by our id, not sent again.
 * 3. Every failure reaches the page as a plain message.
 * 4. One bad alert, account or connection never stops the next.
 */
import { DrizzleQueryError } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Callout, CalloutParser, Decision, DiscordEnvelope, SubmittedOrder } from '../../shared/types.js';
import type { AlpacaHttpClient } from '../alpaca/client.js';
import { adoptDeploymentKeys } from '../alpaca/deploymentKeys.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { OrderUnconfirmedError } from '../broker/errors.js';
import { BROKER_CALL_TIMEOUT_MS } from '../broker/orderSafety.js';
import type { OrderLookup, OrderRequest, PlacedOrder } from '../broker/types.js';
import type { TraderDb } from '../db.js';
import { DatabaseError, guardDatabase } from '../db/errors.js';
import { TraderEvents } from '../events.js';
import { FLATTEN_RETRY_MS, sweepMaxLoss } from '../maxLoss.js';
import { createMessageProcessor, type MessageProcessor } from '../pipeline/index.js';
import { MAX_TRIES_PER_MESSAGE, drainOnce } from '../poller.js';
import { createLoginSaver } from '../robinhood/loginSaver.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { SupabaseOAuthProvider } from '../robinhood/oauthProvider.js';
import { FOLLOW_UP_AFTER_MS, createSendingSweep } from '../sendingMonitor.js';
import { buildServer } from '../server.js';
import { BUYING, callerIdOf, createFakeDb, fakeAlpacaPaperAccount, fakeTokens, type FakeDb } from './fakeDb.js';
import {
  equityPosition,
  makeFakeBroker,
  makeFakeRegistry,
  makeHarness,
  optionPosition,
  placedOrders,
  type FakeBroker,
  type Harness,
} from './harness.js';

const ACCOUNT = 'account-1';
const SECOND = 'account-2';
const AUTHOR = 'caller-a';
const NOW = new Date('2026-09-08T14:30:00.000Z');
const PLACED: PlacedOrder = { orderId: 'order-1', status: 'filled' };
const FOUND: OrderLookup = { kind: 'found', order: PLACED };
const ENCRYPTED_LOGIN = 'v1:encrypted-broker-login';

const CONNECTION_LOST = new DrizzleQueryError(
  'insert into "trades" ("order_payload") values ($1)',
  [ENCRYPTED_LOGIN],
  Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' })
);

const BUY: Callout = {
  isCallout: true,
  ticker: 'XYZ',
  action: 'buy',
  assetType: 'equity',
  orderType: 'limit',
  limitPrice: 20,
  size: null,
  portion: null,
  isAddition: false,
  option: null,
  confidence: 0.9,
  rationale: 'buying XYZ',
} as unknown as Callout;

const envelope = (messageId: string): DiscordEnvelope => ({
  messageId,
  channelId: 'channel-1',
  guildId: null,
  authorId: AUTHOR,
  authorName: 'Caller A',
  authorAvatarUrl: null,
  content: 'buying XYZ 20 limit',
  timestamp: NOW.toISOString(),
});

const session = {
  isConnected: () => true,
  ensureReady: async () => undefined,
} as unknown as RobinhoodMcpClient;

const registryOver = (brokers: Record<string, FakeBroker>) =>
  makeFakeRegistry((accountId) => ({ session, broker: brokers[accountId]! }), 'immediate', ['robinhood', 'alpaca']);

const connectRobinhood = (db: FakeDb, accountId: string): void =>
  db.seedBrokerTokens(accountId, fakeTokens(`token-${accountId}`));

/** Accounts that buy whatever AUTHOR calls out, each over its own broker. */
function world(
  brokers: Record<string, FakeBroker>,
  guard: (db: FakeDb) => TraderDb = (db) => db,
  addAccount: (db: FakeDb, accountId: string) => void = connectRobinhood
) {
  const fake = createFakeDb();
  for (const accountId of Object.keys(brokers)) {
    addAccount(fake, accountId);
    fake.seedSettings(accountId, {
      ...BUYING,
      executionMode: 'immediate',
      followedCallerIds: [callerIdOf(AUTHOR)],
      regularHoursOnly: false,
      cooldownSeconds: 0,
      maxLossPct: 20,
    });
  }
  const db = guard(fake);
  const registry = registryOver(brokers);
  const events = new TraderEvents();
  const parser: CalloutParser = { parse: vi.fn(async () => BUY) };
  const processor = createMessageProcessor({
    parser, db, events, brokers: registry, executionMode: 'immediate', accountsWaitMs: 100,
  });
  const flattening = new Map<string, number>();
  const memory = { unconfirmed: new Map(), scanning: new Set<string>() };
  /** One Max Loss sweep of the same monitor, `minutes` after NOW. */
  const sweep = (minutes = 0) =>
    sweepMaxLoss(
      { db, brokers: registry, events, enqueue: (id, run) => processor.enqueue(id, run), now: () => new Date(NOW.getTime() + minutes * 60_000) },
      flattening,
      new Map(),
      memory
    );
  return { fake, db, processor, sweep, events, registry };
}

const decisionsOf = (db: FakeDb, accountId: string): Promise<Decision[]> => db.listDecisions(accountId, 10);

/** Runs `method` on the real fake, but drops the connection the first `times`. */
function dropConnection(db: FakeDb, method: 'recordDecision' | 'getSettings' | 'saveSending' | 'settleSending', times: number): void {
  const spy = vi.spyOn(db, method);
  for (let i = 0; i < times; i += 1) spy.mockRejectedValueOnce(CONNECTION_LOST);
}

const losing = (overrides = {}) =>
  makeFakeBroker({ positions: [equityPosition('XYZ', 10, 100)], equityMark: 40, overrides });

describe('1. a dropped database connection', () => {
  const retrying = (db: FakeDb): TraderDb => guardDatabase<TraderDb>(db, { retryDelaysMs: [0, 0] });

  it('retries the save of a placed buy; the broker hears of it once', async () => {
    const broker = makeFakeBroker({ equityMark: 20 });
    const { fake, processor } = world({ [ACCOUNT]: broker }, retrying);
    dropConnection(fake, 'saveSending', 2);
    dropConnection(fake, 'settleSending', 2);

    await processor.process(envelope('message-1'));

    expect(await decisionsOf(fake, ACCOUNT)).toMatchObject([{ kind: 'submitted', order: { orderId: 'eq-001' } }]);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it('that hides the answer to "saved as sending" still sends the order, once', async () => {
    const broker = makeFakeBroker({ equityMark: 20 });
    const { fake, processor } = world({ [ACCOUNT]: broker }, retrying);
    const save = fake.saveSending.bind(fake);
    vi.spyOn(fake, 'saveSending').mockImplementationOnce(async (...args) => {
      await save(...args);
      throw CONNECTION_LOST;
    });

    await processor.process(envelope('message-1'));

    expect(await decisionsOf(fake, ACCOUNT)).toMatchObject([{ kind: 'submitted' }]);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it('that keeps a trade from being saved sends nothing, and the page says so', async () => {
    const broker = makeFakeBroker({ equityMark: 20 });
    const { fake, processor, events } = world({ [ACCOUNT]: broker }, retrying);
    const shown: Decision[] = [];
    events.subscribe(ACCOUNT, { onDecision: (decision) => shown.push(decision) });
    dropConnection(fake, 'saveSending', 3);

    await processor.process(envelope('message-1'));

    expect(broker.placeOrder).not.toHaveBeenCalled();
    expect(shown).toMatchObject([
      { kind: 'execution_failed', reason: 'The database did not answer. Try again in a moment. No order was sent.' },
    ]);
  });

  it("after the broker answered leaves the order as sent; it is finished from the broker's own record", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      const broker = makeFakeBroker({ equityMark: 20, overrides: { findOrder: vi.fn(async () => FOUND) } });
      const { fake, processor, events, registry } = world({ [ACCOUNT]: broker }, retrying);
      vi.spyOn(fake, 'settleSending').mockRejectedValueOnce(new DatabaseError('refused', false, null));
      const shown: Decision[] = [];
      events.subscribe(ACCOUNT, { onDecision: (decision) => shown.push(decision) });

      await processor.process(envelope('message-1'));
      expect(shown.at(-1)).toMatchObject({ kind: 'sending', code: 'order_unknown', reason: expect.stringMatching(/may have been placed/) });

      // A restarted trader has nothing but the row.
      vi.setSystemTime(NOW.getTime() + FOLLOW_UP_AFTER_MS + 1);
      await createSendingSweep({ db: fake, brokers: registry, events })();

      expect(await decisionsOf(fake, ACCOUNT)).toMatchObject([{ kind: 'submitted', order: PLACED }]);
      expect(broker.placeOrder).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('while Max Loss sells: the sale is not sent again, and is saved once the database is back', async () => {
    vi.useFakeTimers();
    try {
      const broker = losing();
      const { fake, sweep } = world({ [ACCOUNT]: broker });
      dropConnection(fake, 'recordDecision', 2);

      await sweep();
      await sweep(1);
      await vi.advanceTimersByTimeAsync(FLATTEN_RETRY_MS);

      expect(broker.placeOrder).toHaveBeenCalledOnce();
      expect(await decisionsOf(fake, ACCOUNT)).toMatchObject([{ kind: 'max_loss_exit' }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('2. an order whose answer is lost', () => {
  const answerLost = () => vi.fn(async () => Promise.reject(new OrderUnconfirmedError('socket hang up')));

  it('is finished from what the broker says about our id', async () => {
    const placeOrder = answerLost();
    const findOrder = vi.fn(async () => FOUND);
    const broker = makeFakeBroker({ equityMark: 20, overrides: { placeOrder, findOrder } });
    const { fake, processor } = world({ [ACCOUNT]: broker });

    await processor.process(envelope('message-1'));

    expect(await decisionsOf(fake, ACCOUNT)).toMatchObject([{ kind: 'submitted', order: PLACED }]);
    expect(placeOrder).toHaveBeenCalledOnce();
    expect(findOrder).toHaveBeenCalledWith(broker.placeOrder.mock.calls[0]![0].clientOrderId, { kind: 'equity', symbol: 'XYZ' });
  });

  it('nobody can find is recorded as unknown, never as a failure that may be tried again', async () => {
    const broker = makeFakeBroker({ equityMark: 20, overrides: { placeOrder: answerLost() } });
    const { fake, processor } = world({ [ACCOUNT]: broker });

    await processor.process(envelope('message-1'));

    expect(await decisionsOf(fake, ACCOUNT)).toMatchObject([
      { kind: 'sending', code: 'order_unknown', order: { symbol: 'XYZ' } },
    ]);
    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it('is found by the next Max Loss sweep, which then sells nothing', async () => {
    const findOrder = vi.fn(async (): Promise<OrderLookup> => ({ kind: 'not_found' }));
    const broker = losing({ placeOrder: answerLost(), findOrder });
    const { fake, sweep } = world({ [ACCOUNT]: broker });

    await sweep();
    findOrder.mockResolvedValue(FOUND);
    await sweep(1);

    expect(broker.placeOrder).toHaveBeenCalledOnce();
    expect(await decisionsOf(fake, ACCOUNT)).toContainEqual(expect.objectContaining({ kind: 'max_loss_exit' }));
  });

  it('that never reached the broker is sent under the same id, so Max Loss stays on', async () => {
    const placeOrder = vi.fn().mockRejectedValueOnce(new OrderUnconfirmedError('socket hang up')).mockResolvedValue(PLACED);
    const broker = losing({ placeOrder });
    const { sweep } = world({ [ACCOUNT]: broker });

    await sweep();
    await sweep(1);

    const ids = broker.placeOrder.mock.calls.map(([order]) => order.clientOrderId);
    expect(ids).toEqual([ids[0], ids[0]]);
  });
});

it('a Max Loss sale given up while its broker was connecting is sent by the next sweep, once', async () => {
  vi.useFakeTimers();
  try {
    const posted: string[] = [];
    let connected = new Promise<void>(() => undefined);
    let finishConnecting = (): void => undefined;
    const broker = losing({
      placeOrder: vi.fn(async (order: OrderRequest, beforeSend?: () => void) => {
        await connected;
        beforeSend?.();
        posted.push(order.clientOrderId);
        return PLACED;
      }),
    });
    const { fake, sweep } = world({ [ACCOUNT]: broker });
    connected = new Promise((resolve) => {
      finishConnecting = resolve;
    });

    const first = sweep();
    await vi.advanceTimersByTimeAsync(BROKER_CALL_TIMEOUT_MS);
    await first;
    finishConnecting();
    await vi.advanceTimersByTimeAsync(1);
    expect(posted).toEqual([]);

    await sweep(1);
    expect(posted).toHaveLength(1);
    expect(await decisionsOf(fake, ACCOUNT)).toContainEqual(expect.objectContaining({ kind: 'max_loss_exit' }));
  } finally {
    vi.useRealTimers();
  }
});

describe('3. a failure reaches the page as a plain message', () => {
  const USER = { id: 'user-1', email: 'user@example.test' };
  const TOKEN = 'token';
  const HELD: SubmittedOrder = {
    symbol: 'XYZ', side: 'buy', assetType: 'equity', quantity: 1, orderType: 'limit',
    limitPrice: 20, option: null, orderId: null, status: null,
  };
  const NOT_FOR_THE_PAGE = /select |insert |update |\$1|"trades"|encrypted|CONNECTION_CLOSED/i;
  let harness: Harness;

  beforeEach(() => {
    harness = makeHarness();
    harness.db.addUser(USER, TOKEN, ACCOUNT);
    harness.db.seedBrokerTokens(ACCOUNT, fakeTokens('access'));
    harness.db.seedSettings(ACCOUNT, BUYING);
  });
  afterEach(() => harness.app.close());

  const send = (method: 'GET' | 'PUT' | 'POST', url: string, body?: object) =>
    harness.as(TOKEN, { method, url, headers: { [VIEWED_ACCOUNT_HEADER]: ACCOUNT }, ...(body ? { payload: body } : {}) });

  it.each([
    { name: 'settings', url: '/api/settings', method: 'PUT', body: { maxLossPct: 10 }, fails: 'saveSettings' },
    { name: 'Following', url: '/api/settings/following', method: 'PUT', body: { followedCallerIds: [] }, fails: 'saveFollowing' },
    { name: 'the trading switch', url: '/api/settings/trading', method: 'POST', body: { enabled: false }, fails: 'setTradingEnabled' },
  ] as const)('a failed save of $name', async ({ url, method, body, fails }) => {
    vi.spyOn(harness.db, fails).mockRejectedValue(new DatabaseError('The database did not answer.', true, CONNECTION_LOST));

    const response = await send(method, url, body);

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'The database did not answer.' });
  });

  it('a raw query error nobody expected', async () => {
    vi.spyOn(harness.db, 'getSettings').mockRejectedValue(CONNECTION_LOST);

    const response = await send('GET', '/api/settings');

    expect(response.body).not.toMatch(NOT_FOR_THE_PAGE);
    expect((response.json() as { error: string }).error).toMatch(/server log|try again/i);
  });

  it('an order the broker refuses, on an approval', async () => {
    harness.configureBroker(ACCOUNT, { overrides: { placeOrder: vi.fn().mockRejectedValue(new Error('insufficient buying power')) } });
    harness.db.seedDecision(ACCOUNT, {
      at: NOW.toISOString(), messageId: 'message-1', kind: 'pending_approval', code: null, reason: 'held', ticker: 'XYZ', action: 'buy', order: HELD,
    });

    const response = await send('POST', '/api/trades/message-1/approve', {});

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ decision: { kind: 'execution_failed', reason: 'insufficient buying power' } });
  });

  it('a trade that should wait for approval but cannot be saved, instead of a request nobody can answer', async () => {
    const { fake, processor, events } = world({ [ACCOUNT]: makeFakeBroker({ equityMark: 20 }) });
    fake.seedSettings(ACCOUNT, { ...(await fake.getSettings(ACCOUNT)), executionMode: 'approval' });
    vi.spyOn(fake, 'recordDecision').mockRejectedValueOnce(new DatabaseError('refused', false, null));
    const shown: Decision[] = [];
    events.subscribe(ACCOUNT, { onDecision: (decision) => shown.push(decision) });

    await processor.process(envelope('message-1'));

    expect(shown).toMatchObject([{ kind: 'execution_failed', reason: 'This trade could not be saved. No order was sent.' }]);
    expect(await decisionsOf(fake, ACCOUNT)).toEqual(shown);
  });

  it('a broker that is down', async () => {
    harness.configureBroker(ACCOUNT, {
      connected: true,
      overrides: { getAccount: vi.fn().mockRejectedValue(new Error('<html>502 Bad Gateway</html>')) },
    });

    const response = await send('GET', '/api/portfolio');

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'Robinhood did not answer. Its figures come back on their own once it does.' });
  });

  it('a trader still waiting for its database', async () => {
    const app = buildServer({
      db: harness.db, events: harness.events, brokers: harness.brokers, executionMode: 'immediate', alpaca: null, isReady: () => false,
    });
    const response = await app.inject({ method: 'GET', url: '/api/settings', headers: { authorization: `Bearer ${TOKEN}` } });

    expect(response.statusCode).toBe(503);
    expect((response.json() as { error: string }).error).toMatch(/starting/i);
    await app.close();
  });
});

describe('4. one that is stuck does not stop the next', () => {
  const stuckBroker = () => makeFakeBroker({ overrides: { getAccount: vi.fn(() => new Promise<never>(() => undefined)) } });

  it('an account whose broker hangs holds up neither the other account nor the next callout', async () => {
    const working = makeFakeBroker({ equityMark: 20 });
    const { fake, processor } = world({ [ACCOUNT]: stuckBroker(), [SECOND]: working });

    await processor.process(envelope('message-1'));
    await processor.process(envelope('message-2'));

    expect(await decisionsOf(fake, SECOND)).toHaveLength(2);
    expect(working.placeOrder).toHaveBeenCalled();
  });

  it('an account Max Loss cannot read does not keep it from selling for the other', async () => {
    const working = losing();
    const broken = losing({ getPositions: vi.fn().mockRejectedValue(new Error('down')) });
    const { sweep } = world({ [ACCOUNT]: broken, [SECOND]: working });

    await sweep();

    expect(working.placeOrder).toHaveBeenCalledOnce();
  });

  describe('an alert', () => {
    const seeded = () => {
      const db = createFakeDb();
      for (const [index, messageId] of ['bad', 'good'].entries()) {
        db.seedMessage({ messageId, sentAt: new Date(NOW.getTime() + index).toISOString() });
      }
      const processed: string[] = [];
      const failWith = (err: Error): MessageProcessor => ({
        process: async ({ messageId }) => {
          if (messageId === 'bad') throw err;
          processed.push(messageId);
        },
        enqueue: (_accountId, run) => run(),
      });
      const drain = (processor: MessageProcessor, tries: Map<string, number>) =>
        drainOnce({ db, processor, recapChannelIds: [], now: () => NOW }, tries).catch(() => 0);
      return { db, processed, failWith, drain };
    };

    it('that keeps failing is set aside, and the one after it goes on', async () => {
      const { db, processed, failWith, drain } = seeded();
      const tries = new Map<string, number>();

      for (let i = 0; i < MAX_TRIES_PER_MESSAGE; i += 1) await drain(failWith(new Error('cannot be handled')), tries);

      expect(processed).toEqual(['good']);
      expect(db.getMessage('bad')).toMatchObject({ disposition: 'failed', processedAt: expect.any(String) });
    });

    it('is never set aside because the database was away', async () => {
      const { db, failWith, drain } = seeded();
      const tries = new Map<string, number>();
      const away = new DatabaseError('The database did not answer.', true, null);

      for (let i = 0; i < 2 * MAX_TRIES_PER_MESSAGE; i += 1) await drain(failWith(away), tries);

      expect(db.getMessage('bad')).toMatchObject({ disposition: null, processedAt: null });
    });
  });
});

describe('Max Loss after this change', () => {
  /** A broker that replaces its login in the middle of every read, as Robinhood does. */
  function refreshingBroker(db: FakeDb) {
    const logins = createLoginSaver(db, { retryDelaysMs: [0] });
    const provider = new SupabaseOAuthProvider({
      accountId: ACCOUNT, logins, clientName: 'test', redirectUri: 'http://127.0.0.1/callback', onAuthorizationUrl: () => undefined,
    });
    const refresh = () => provider.saveTokens(fakeTokens('refreshed').tokens!);
    const positions = [equityPosition('XYZ', 10, 100)];
    const broker = makeFakeBroker({
      equityMark: 40,
      overrides: {
        getPositions: vi.fn(async () => {
          await refresh();
          return positions;
        }),
      },
    });
    return { broker, logins };
  }

  it('sells while the refreshed login waits for a locked account, and the login is saved after', async () => {
    const brokers: Record<string, FakeBroker> = { [ACCOUNT]: makeFakeBroker() };
    const { fake, sweep } = world(brokers);
    let unlock = (): void => undefined;
    const locked = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const save = fake.saveRefreshedLogin.bind(fake);
    vi.spyOn(fake, 'saveRefreshedLogin').mockImplementation(async (id, state) => {
      await locked;
      return save(id, state);
    });
    const { broker, logins } = refreshingBroker(fake);
    brokers[ACCOUNT] = broker;

    await sweep();

    expect(placedOrders(broker, 'equity')).toMatchObject([{ side: 'sell', quantity: 10 }]);
    unlock();
    await logins.flush();
    expect((await fake.getBrokerTokens(ACCOUNT))?.tokens).toEqual(fakeTokens('refreshed').tokens);
  });

  it('sells for an Alpaca account connected before accounts kept their own keys, once it has them', async () => {
    const PAPER = fakeAlpacaPaperAccount('account-paper', 'user-paper');
    const broker = losing();
    const { fake, sweep } = world({ [PAPER.id]: broker }, undefined, (db) => db.addAccount(PAPER));
    const keys = { apiKey: 'PKTEST', apiSecret: 'secret-test', paper: true };
    await sweep();
    expect(broker.placeOrder).not.toHaveBeenCalled();

    const client = { paper: true, getAccount: async () => ({ id: PAPER.externalAccountId }) } as unknown as AlpacaHttpClient;
    await adoptDeploymentKeys(fake, { client, keys });
    await sweep();

    expect(broker.placeOrder).toHaveBeenCalledOnce();
  });

  it('still finds and sells every open position, stock and options', async () => {
    const broker = makeFakeBroker({
      positions: [equityPosition('XYZ', 10, 100), optionPosition('QQQ', 'call', 710, '2026-10-16', 3)],
      equityMark: 40,
      optionMark: 0.5,
      orders: [
        {
          orderId: 'buy-1', instrument: { kind: 'option', symbol: 'QQQ', optionType: 'call', strike: 710, expiration: '2026-10-16' },
          side: 'buy', quantity: 3, status: 'filled', fillPrice: 2, fillPricePerShare: true, createdAt: '2026-09-07T14:30:00.000Z',
        } as never,
      ],
    });
    const { fake, sweep } = world({ [ACCOUNT]: broker });

    await sweep();

    expect(broker.placeOrder.mock.calls.map(([{ instrument, side, quantity }]) => [instrument.symbol, side, quantity])).toEqual([
      ['XYZ', 'sell', 10],
      ['QQQ', 'sell', 3],
    ]);
    expect((await decisionsOf(fake, ACCOUNT)).map((d) => d.kind)).toEqual(['max_loss_exit', 'max_loss_exit']);
  });

  it.each(['buy', 'sell'] as const)('sells the whole position while a %s of it has no answer yet', async (side) => {
    const broker = losing();
    const { fake, sweep } = world({ [ACCOUNT]: broker });
    fake.seedDecision(ACCOUNT, {
      at: NOW.toISOString(), messageId: 'unanswered', kind: 'sending', code: null, reason: 'sent', ticker: 'XYZ', action: side,
      order: { symbol: 'XYZ', side, assetType: 'equity', quantity: 10, orderType: 'limit', limitPrice: 100, option: null, orderId: null, status: null },
    });

    await sweep();

    expect(broker.placeOrder.mock.calls.map(([{ side, quantity }]) => [side, quantity])).toEqual([['sell', 10]]);
  });

  it('sells an option while a sale of it has no answer yet', async () => {
    const broker = makeFakeBroker({ positions: [optionPosition('QQQ', 'call', 710, '2026-10-16', 3)], optionMark: 0.5 });
    const { fake, sweep } = world({ [ACCOUNT]: broker });
    const contract = {
      symbol: 'QQQ', assetType: 'option', quantity: 3, orderType: 'limit', limitPrice: 2,
      option: { optionType: 'call', strike: 710, expiration: '2026-10-16' },
    } as const;
    fake.seedMessage({ messageId: 'bought', authorId: AUTHOR, sentAt: NOW.toISOString() });
    fake.seedDecision(ACCOUNT, {
      at: NOW.toISOString(), messageId: 'bought', kind: 'submitted', code: null, reason: 'bought', ticker: 'QQQ', action: 'buy',
      order: { ...contract, side: 'buy', orderId: 'buy-1', status: 'filled', filledQuantity: 3, averageFillPrice: 1.9 },
    });
    fake.seedDecision(ACCOUNT, {
      at: NOW.toISOString(), messageId: 'selling', kind: 'sending', code: null, reason: 'sent', ticker: 'QQQ', action: 'sell',
      order: { ...contract, side: 'sell', orderId: null, status: null, lots: [{ lotId: 'bought', quantity: 3 }] },
    });

    await sweep();

    expect(broker.placeOrder.mock.calls.map(([{ side, quantity }]) => [side, quantity])).toEqual([['sell', 3]]);
    expect((await decisionsOf(fake, ACCOUNT)).map(({ kind }) => kind)).toContain('max_loss_exit');
  });
});
